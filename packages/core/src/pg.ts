import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { BmError, type ProjectConfig } from '@bm/shared';
import { assertSqlIdent } from './config/templates';
import { t } from './i18n';

type PgCfg = ProjectConfig['postgres'];

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** Safety rule 1: only the local Postgres published by Docker (external or the app's own, managed). */
function assertLocal(cfg: PgCfg): void {
  if (!LOCAL_HOSTS.has(cfg.host)) {
    throw new BmError('PG_NOT_LOCAL', t('pg.notLocal', { host: cfg.host }));
  }
}

/**
 * `localhost` resolves to ::1 and 127.0.0.1: when both refuse, Node throws an AggregateError with an empty message
 * (the status page showed «()»), so the codes of the inner errors are used instead.
 */
function connectErrorText(err: unknown): string {
  const e = err as Error & { code?: string; errors?: Array<Error & { code?: string; address?: string; port?: number }> };
  if (e.message) return e.message;
  const inner = (e.errors ?? []).map((x) => x.message || [x.code, x.address && `${x.address}:${x.port}`].filter(Boolean).join(' '));
  return inner.filter(Boolean).join('; ') || e.code || String(err);
}

/** How long a job waits for Postgres to answer again (D78) — as long as `ensurePostgres` waits for a started one. */
export const PG_WAIT_MS = 90_000;
const PG_RETRY_MS = 2000;

interface PgPatience {
  waitMs: number;
  signal?: AbortSignal;
  /** Where «waiting for Postgres» lines go: the job log, a build re-targets it to build.log. */
  say: (line: string) => void;
}

const patience = new AsyncLocalStorage<PgPatience>();

/**
 * D78: inside `fn` a failed connection to Postgres is retried for `waitMs` instead of failing at once — Docker Desktop
 * that is still settling after a restart drops the published port for a few seconds, and a build used to fail on its
 * database step. Only jobs run with it: the status page and other quick reads must still answer at once.
 */
export function withPgPatience<T>(opts: PgPatience, fn: () => Promise<T>): Promise<T> {
  return patience.run({ ...opts }, fn);
}

/** The job's waits for Postgres are written to `say` from now on (a build writes them to its build.log). */
export function reportPgWaitsTo(say: (line: string) => void): void {
  const p = patience.getStore();
  if (p) p.say = say;
}

/** Code with its own wait loop (`ensurePostgres`) — and its first check must fail fast to start a stopped container. */
export function withoutPgPatience<T>(fn: () => Promise<T>): Promise<T> {
  return patience.exit(fn);
}

/**
 * Worth waiting for: the network side (refused, reset, «timeout expired», «Connection terminated») and a server that
 * is starting or shutting down (SQLSTATE 08…, 57P01–57P03). Wrong password or a missing database will not heal.
 */
export function transientPgError(err: unknown): boolean {
  if (!(err instanceof pg.DatabaseError)) return true;
  return /^(08|57P0[1-3])/.test(err.code ?? '');
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function connect(cfg: PgCfg, database: string): Promise<pg.Client> {
  const p = patience.getStore();
  let since = 0;
  for (;;) {
    const client = new pg.Client({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      database,
      connectionTimeoutMillis: 5000,
      application_name: 'odoo-branch-manager',
    });
    try {
      await client.connect();
      if (since && p) p.say(t('pg.back', { host: cfg.host, port: cfg.port, sec: Math.round((Date.now() - since) / 1000) }));
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      const error = connectErrorText(err);
      const fail = new BmError('PG_CONNECT', t('pg.connect', { host: cfg.host, port: cfg.port, error }));
      if (!p || p.signal?.aborted || !transientPgError(err)) throw fail;
      if (!since) {
        since = Date.now();
        p.say(t('pg.waiting', { host: cfg.host, port: cfg.port, error, sec: Math.round(p.waitMs / 1000) }));
      }
      if (Date.now() - since >= p.waitMs) throw fail;
      await pause(PG_RETRY_MS, p.signal);
      if (p.signal?.aborted) throw fail;
    }
  }
}

export async function withPg<T>(cfg: PgCfg, database: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  assertLocal(cfg);
  if (!cfg.password) {
    throw new BmError('PG_NO_PASSWORD', t('pg.noPassword'));
  }
  const client = await connect(cfg, database);
  client.on('error', () => {});
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export async function pgPing(cfg: PgCfg): Promise<string> {
  return withPg(cfg, 'postgres', async (c) => {
    const r = await c.query<{ v: string }>("SELECT current_setting('server_version') AS v");
    return r.rows[0]?.v ?? '?';
  });
}

export async function listDatabases(cfg: PgCfg): Promise<string[]> {
  return withPg(cfg, 'postgres', async (c) => {
    const r = await c.query<{ datname: string }>('SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname');
    return r.rows.map((x) => x.datname);
  });
}

export async function dbExists(cfg: PgCfg, db: string): Promise<boolean> {
  return withPg(cfg, 'postgres', async (c) => {
    const r = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [db]);
    return (r.rowCount ?? 0) > 0;
  });
}

export async function dbSize(cfg: PgCfg, db: string): Promise<number | null> {
  return withPg(cfg, 'postgres', async (c) => {
    const r = await c.query<{ s: string }>('SELECT pg_database_size($1)::text AS s', [db]);
    return r.rows[0] ? Number(r.rows[0].s) : null;
  }).catch(() => null);
}

export async function terminateConnections(c: pg.Client, db: string): Promise<void> {
  await c.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [db]);
}

/** `CREATE DATABASE "<db>" TEMPLATE "<src>" OWNER <user>` (spec 8.3, cloneMethod template). Idempotent. */
export async function createFromTemplate(cfg: PgCfg, db: string, src: string): Promise<void> {
  assertSqlIdent(db);
  assertSqlIdent(src, 'srcDb');
  await withPg(cfg, 'postgres', async (c) => {
    const exists = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [db]);
    if ((exists.rowCount ?? 0) > 0) return;
    // Connections to the template (e.g. a running Odoo) block the copy: terminate, then retry briefly.
    for (let attempt = 0; ; attempt++) {
      await terminateConnections(c, src);
      try {
        await c.query(`CREATE DATABASE "${db}" TEMPLATE "${src}" OWNER "${assertSqlIdent(cfg.user, 'dbUser')}"`);
        return;
      } catch (err) {
        const msg = (err as Error).message;
        if (attempt < 5 && /being accessed by other users/.test(msg)) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        throw new BmError('PG_CLONE', t('pg.clone', { src, db, error: msg }));
      }
    }
  });
}

export async function createEmpty(cfg: PgCfg, db: string, opts: { collateC?: boolean } = {}): Promise<void> {
  assertSqlIdent(db);
  await withPg(cfg, 'postgres', async (c) => {
    const exists = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [db]);
    if ((exists.rowCount ?? 0) > 0) return;
    // LC_COLLATE 'C' — what Odoo's own restore (`_create_empty_database`) uses: more useful indexes.
    const collate = opts.collateC ? ` LC_COLLATE 'C'` : '';
    await c.query(`CREATE DATABASE "${db}" OWNER "${assertSqlIdent(cfg.user, 'dbUser')}" ENCODING 'UTF8'${collate} TEMPLATE template0`);
  });
}

/** ALTER DATABASE … RENAME TO … (connections terminated first). Callers must pass ownership checks for both names. */
export async function renameDatabase(cfg: PgCfg, from: string, to: string): Promise<void> {
  assertSqlIdent(from);
  assertSqlIdent(to);
  if (cfg.protectedDbs.includes(from) || cfg.protectedDbs.includes(to)) throw new BmError('PROTECTED', t('pg.protected', { db: from }));
  await withPg(cfg, 'postgres', async (c) => {
    for (let attempt = 0; ; attempt++) {
      await terminateConnections(c, from);
      try {
        await c.query(`ALTER DATABASE "${from}" RENAME TO "${to}"`);
        return;
      } catch (err) {
        if (attempt < 5 && /being accessed by other users/.test((err as Error).message)) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        throw new BmError('PG_RENAME', t('pg.rename', { from, to, error: (err as Error).message }));
      }
    }
  });
}

/** DROP DATABASE IF EXISTS. Callers must pass ownership checks (assertOwned) first. */
export async function dropDatabase(cfg: PgCfg, db: string): Promise<void> {
  assertSqlIdent(db);
  if (cfg.protectedDbs.includes(db)) throw new BmError('PROTECTED', t('pg.protected', { db }));
  await withPg(cfg, 'postgres', async (c) => {
    await terminateConnections(c, db);
    await c.query(`DROP DATABASE IF EXISTS "${db}"`);
  });
}

const TABLES_SQL =
  "SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND s.nspname NOT IN ('pg_catalog', 'information_schema') AND s.nspname NOT LIKE 'pg_toast%'";
const MODULES_SQL = "SELECT CASE WHEN to_regclass('ir_module_module') IS NULL THEN -1 ELSE (SELECT count(*)::int FROM ir_module_module WHERE state = 'installed') END AS n";

/** Tables and installed Odoo modules (-1 — not an Odoo database): compares a database copy with its source. */
export async function dbFingerprint(cfg: PgCfg, db: string): Promise<{ tables: number; modules: number }> {
  const [t] = await query<{ n: number }>(cfg, db, TABLES_SQL);
  const [m] = await query<{ n: number }>(cfg, db, MODULES_SQL);
  return { tables: t?.n ?? 0, modules: m?.n ?? -1 };
}

export async function query<T extends pg.QueryResultRow = Record<string, unknown>>(cfg: PgCfg, db: string, sql: string, params: unknown[] = []): Promise<T[]> {
  assertSqlIdent(db);
  return withPg(cfg, db, async (c) => (await c.query<T>(sql, params)).rows);
}

/** Runs a multi-statement SQL script in one transaction. */
export async function runScript(cfg: PgCfg, db: string, sql: string): Promise<void> {
  assertSqlIdent(db);
  await withPg(cfg, db, async (c) => {
    await c.query('BEGIN');
    try {
      await c.query(sql);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw new BmError('PG_SQL', t('pg.sql', { db, error: (err as Error).message }));
    }
  });
}

export async function installedModules(cfg: PgCfg, db: string): Promise<Set<string>> {
  const rows = await query<{ name: string }>(cfg, db, "SELECT name FROM ir_module_module WHERE state = 'installed'");
  return new Set(rows.map((r) => r.name));
}

export async function pendingModules(cfg: PgCfg, db: string, names: string[] | null): Promise<string[]> {
  const rows = names
    ? await query<{ name: string }>(cfg, db, "SELECT name FROM ir_module_module WHERE state IN ('to upgrade', 'to install') AND name = ANY($1)", [names])
    : await query<{ name: string }>(cfg, db, "SELECT name FROM ir_module_module WHERE state IN ('to upgrade', 'to install')");
  return rows.map((r) => r.name);
}
