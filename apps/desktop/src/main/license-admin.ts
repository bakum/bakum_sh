import fs from 'node:fs';
import path from 'node:path';
import { execa } from 'execa';
import type { Logger } from 'pino';
import type { LicenseAdminErrorCode, LicenseAdminOverview, LicenseAdminResult, LicenseIssued } from '@bm/shared';
import {
  issueKey,
  LicenseAdminError,
  LICENSE_LIST_PATH,
  loadAdminConfig,
  loadIssued,
  loadPrivateKey,
  matchesEmbedded,
  revokeKeys,
  saveAdminConfig,
} from '@bm/core/license';

/**
 * The author's page «Ліцензії (автор)» (D79): issue and revoke keys on the author's computer. The private key stays in
 * main (`~/.bm-license/private.pem`); the renderer only gets issued keys and results.
 */
type AdminErrorCode = LicenseAdminErrorCode;
type AdminResult<T> = LicenseAdminResult<T>;
type AdminOverview = LicenseAdminOverview;

let keyMatches: boolean | null = null;

/** The private key on this computer signs keys this build accepts (checked once, again after a failure). */
export function authorKeyPresent(): boolean {
  if (keyMatches !== null) return keyMatches;
  try {
    keyMatches = matchesEmbedded(loadPrivateKey());
  } catch {
    keyMatches = false;
  }
  return keyMatches;
}

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' };

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  const r = await execa('git', args, { cwd, reject: false, timeout: 120_000, env: GIT_ENV, windowsHide: true });
  return { ok: r.exitCode === 0, out: String(r.exitCode === 0 ? r.stdout : r.stderr || r.stdout).trim() };
}

function fail<T>(err: unknown): AdminResult<T> {
  if (err instanceof LicenseAdminError) {
    const code: AdminErrorCode = err.code === 'keyExists' ? 'badInput' : err.code;
    return { ok: false, code, message: err.message };
  }
  return { ok: false, code: 'git', message: (err as Error).message };
}

export class LicenseAdmin {
  constructor(private readonly log: Logger) {}

  async overview(): Promise<AdminResult<AdminOverview>> {
    const { repoDir } = loadAdminConfig();
    let unpublished = false;
    if (repoDir && fs.existsSync(repoDir)) {
      const st = await git(repoDir, ['status', '--porcelain', '--', LICENSE_LIST_PATH]);
      const ahead = await git(repoDir, ['log', '--oneline', '@{u}..HEAD', '--', LICENSE_LIST_PATH]);
      unpublished = (st.ok && st.out !== '') || (ahead.ok && ahead.out !== '');
    }
    return { ok: true, result: { issued: loadIssued().reverse(), repoDir, unpublished } };
  }

  issue(input: { name: string; email: string; kind: 'user' | 'developer'; expiresAt: string | null }): AdminResult<LicenseIssued> {
    try {
      const e = issueKey(input);
      this.log.info({ id: e.id, kind: e.kind }, 'license key issued');
      return { ok: true, result: e };
    } catch (err) {
      return fail(err);
    }
  }

  async setRepoDir(dir: string): Promise<AdminResult<string>> {
    const top = await git(dir, ['rev-parse', '--show-toplevel']);
    if (!top.ok) return { ok: false, code: 'notRepo', message: top.out };
    const root = path.resolve(top.out);
    saveAdminConfig({ repoDir: root });
    return { ok: true, result: root };
  }

  revoke(id: number): AdminResult<number> {
    const { repoDir } = loadAdminConfig();
    if (!repoDir) return { ok: false, code: 'noRepo', message: '' };
    try {
      const list = revokeKeys([id], path.join(repoDir, LICENSE_LIST_PATH));
      this.log.info({ id, total: list.revoked.length }, 'license key revoked (not published yet)');
      return { ok: true, result: list.revoked.length };
    } catch (err) {
      return fail(err);
    }
  }

  /** commit + push of `licenses/revoked.json` only, from the master branch of the author's clone. */
  async publish(): Promise<AdminResult<string>> {
    const { repoDir } = loadAdminConfig();
    if (!repoDir) return { ok: false, code: 'noRepo', message: '' };
    const branch = await git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (!branch.ok) return { ok: false, code: 'notRepo', message: branch.out };
    if (branch.out !== 'master') return { ok: false, code: 'notMaster', message: branch.out };
    // The push takes every local commit of master: only revocation commits may be waiting, the rest is the author's call.
    const files = await git(repoDir, ['log', '--name-only', '--format=', '@{u}..HEAD']);
    if (!files.ok) return { ok: false, code: 'git', message: files.out };
    const foreign = files.out.split('\n').map((s) => s.trim()).filter((s) => s && s !== LICENSE_LIST_PATH);
    if (foreign.length) return { ok: false, code: 'otherCommits', message: [...new Set(foreign)].slice(0, 5).join(', ') };
    const st = await git(repoDir, ['status', '--porcelain', '--', LICENSE_LIST_PATH]);
    if (st.ok && st.out) {
      const add = await git(repoDir, ['add', '--', LICENSE_LIST_PATH]);
      if (!add.ok) return { ok: false, code: 'git', message: add.out };
      // With a path the commit takes only this file, whatever else is staged.
      const commit = await git(repoDir, ['commit', '-m', 'Revoke license keys', '--', LICENSE_LIST_PATH]);
      if (!commit.ok) return { ok: false, code: 'git', message: commit.out };
    }
    const ahead = await git(repoDir, ['log', '--oneline', '@{u}..HEAD']);
    if (ahead.ok && !ahead.out && !st.out) return { ok: false, code: 'nothing', message: '' };
    const push = await git(repoDir, ['push', 'origin', 'master']);
    if (!push.ok) return { ok: false, code: 'git', message: push.out };
    this.log.info({ repoDir }, 'license revocation list published');
    return { ok: true, result: repoDir };
  }
}
