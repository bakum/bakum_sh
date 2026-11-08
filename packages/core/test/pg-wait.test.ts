import net from 'node:net';
import { describe, expect, it } from 'vitest';
import pgLib from 'pg';
import { transientPgError, withoutPgPatience, withPg, withPgPatience } from '../src/pg';

// D78: inside a job a lost connection to Postgres is waited out; elsewhere it fails at once.

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

/** Just enough of the Postgres protocol for `client.connect()`: AuthenticationOk + ReadyForQuery on the startup. */
const fakePostgres = (port: number): Promise<net.Server> =>
  new Promise((resolve) => {
    const s = net.createServer((sock) => {
      sock.once('data', () => {
        const auth = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
        const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
        sock.write(Buffer.concat([auth, ready]));
      });
      sock.on('error', () => {});
    });
    s.listen(port, '127.0.0.1', () => resolve(s));
  });

const cfgFor = (port: number) => ({ host: '127.0.0.1', port, user: 'u', password: 'p' }) as never;

describe('waiting for Postgres in jobs (D78)', () => {
  it('fails at once outside a job', async () => {
    const port = await freePort();
    const t0 = Date.now();
    await expect(withPg(cfgFor(port), 'postgres', async () => 1)).rejects.toMatchObject({ code: 'PG_CONNECT' });
    expect(Date.now() - t0).toBeLessThan(6000);
  });

  it('waits until Postgres answers again and says so', async () => {
    const port = await freePort();
    const lines: string[] = [];
    let server: net.Server | null = null;
    const timer = setTimeout(() => void fakePostgres(port).then((s) => (server = s)), 2500);
    try {
      const v = await withPgPatience({ waitMs: 20_000, say: (l) => lines.push(l) }, () => withPg(cfgFor(port), 'postgres', async () => 'ok'));
      expect(v).toBe('ok');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(`Postgres 127.0.0.1:${port} не отвечает`);
      expect(lines[0]).toContain('жду до 20 с');
      expect(lines[1]).toContain(`Postgres 127.0.0.1:${port} снова отвечает`);
    } finally {
      clearTimeout(timer);
      (server as net.Server | null)?.close();
    }
  }, 30_000);

  it('gives up after the wait with the usual error', async () => {
    const port = await freePort();
    const lines: string[] = [];
    const t0 = Date.now();
    await expect(
      withPgPatience({ waitMs: 3000, say: (l) => lines.push(l) }, () => withPg(cfgFor(port), 'postgres', async () => 1)),
    ).rejects.toMatchObject({ code: 'PG_CONNECT', message: expect.stringContaining('Нет подключения к Postgres') });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3000);
    expect(lines).toHaveLength(1);
  }, 30_000);

  it('stops waiting when the job is cancelled', async () => {
    const port = await freePort();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1000);
    const t0 = Date.now();
    await expect(
      withPgPatience({ waitMs: 60_000, signal: ac.signal, say: () => {} }, () => withPg(cfgFor(port), 'postgres', async () => 1)),
    ).rejects.toMatchObject({ code: 'PG_CONNECT' });
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 30_000);

  it('does not wait inside withoutPgPatience (ensurePostgres has its own loop)', async () => {
    const port = await freePort();
    const lines: string[] = [];
    await expect(
      withPgPatience({ waitMs: 60_000, say: (l) => lines.push(l) }, () =>
        withoutPgPatience(() => withPg(cfgFor(port), 'postgres', async () => 1)),
      ),
    ).rejects.toMatchObject({ code: 'PG_CONNECT' });
    expect(lines).toEqual([]);
  }, 30_000);

  it('waits only for errors that can pass', () => {
    const dbErr = (code: string) => Object.assign(new pgLib.DatabaseError('x', 1, 'error'), { code });
    expect(transientPgError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(transientPgError(new Error('timeout expired'))).toBe(true);
    expect(transientPgError(dbErr('57P03'))).toBe(true); // the database system is starting up
    expect(transientPgError(dbErr('08006'))).toBe(true);
    expect(transientPgError(dbErr('28P01'))).toBe(false); // wrong password
    expect(transientPgError(dbErr('3D000'))).toBe(false); // no such database
  });
});
