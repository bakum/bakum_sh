import fs from 'node:fs';
import path from 'node:path';
import { net } from 'electron';
import type { Logger } from 'pino';
import type { LicenseActivateResult, LicenseState } from '@bm/shared';
import {
  applyList,
  evaluate,
  LIST_BLOCKED_GRACE_DAYS,
  noteActivated,
  noteGithubReachable,
  parseKey,
  parseSaved,
  verifyRevocationList,
  type LicenseSaved,
} from '@bm/core/license';

export interface LicenseOptions {
  configDir: string;
  userDataDir: string;
  log: Logger;
  /** Packaged app (or BM_LICENSE_ENFORCE=1): without a valid key Core does not start. */
  enforced: boolean;
  /** Revocation list addresses, tried in turn. */
  listUrls: readonly string[];
  /** The author's page is available (private key on this computer, D79). */
  admin: (s: { kind: 'user' | 'developer' | null }) => boolean;
  userAgent: string;
  onChange: (s: LicenseState) => void;
}

const CHECK_EVERY_MS = 6 * 3_600_000;
/** A sign that GitHub answers asks for the list at once, but not more often than this. */
const RECHECK_ON_GITHUB_MS = 3_600_000;

export type ActivateResult = LicenseActivateResult;

/**
 * License key and its revocation check (docs/decisions.md D79). The key lives in `<configDir>/license.key`, the check
 * state in `userData/license.json`. Only outgoing HTTPS to GitHub; offline nothing changes.
 */
export class License {
  state: LicenseState;
  private keyText: string | null;
  private saved: LicenseSaved;
  private checking = false;
  private listError: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly keyFile: string;
  private readonly stateFile: string;

  constructor(private readonly o: LicenseOptions) {
    this.keyFile = path.join(o.configDir, 'license.key');
    this.stateFile = path.join(o.userDataDir, 'license.json');
    this.keyText = readText(this.keyFile);
    this.saved = parseSaved(readText(this.stateFile));
    // A key put in place by hand (another computer of the author) starts its grace on the first start.
    const p = this.keyText ? parseKey(this.keyText) : null;
    if (p?.ok) this.setSaved(noteActivated(this.saved, p.data.id, new Date()));
    this.state = this.compute();
  }

  private compute(): LicenseState {
    const { status, holder } = evaluate(this.keyText, this.saved, new Date());
    return {
      status,
      enforced: this.o.enforced,
      holder,
      listOkAt: this.saved.listOkAt,
      githubOkAt: this.saved.githubOkAt,
      checking: this.checking,
      listError: this.listError,
      graceDays: LIST_BLOCKED_GRACE_DAYS,
      admin: this.o.admin({ kind: holder?.kind ?? null }),
    };
  }

  /** Recomputes and tells main when anything visible changed. */
  refresh(): void {
    const next = this.compute();
    const changed = JSON.stringify(next) !== JSON.stringify(this.state);
    this.state = next;
    if (changed) this.o.onChange(next);
  }

  /** Core may run: always for runs from the sources. */
  get open(): boolean {
    return !this.state.enforced || this.state.status === 'valid';
  }

  private setSaved(s: LicenseSaved): void {
    if (s === this.saved) return;
    this.saved = s;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(s, null, 2));
    } catch (err) {
      this.o.log.warn({ err }, 'license state not saved');
    }
  }

  activate(text: string): ActivateResult {
    const p = parseKey(text);
    if (!p.ok) return { ok: false, reason: p.reason };
    if (this.saved.revoked.includes(p.data.id)) return { ok: false, reason: 'revoked' };
    if (p.data.expiresAt && Date.parse(p.data.expiresAt) <= Date.now()) return { ok: false, reason: 'expired' };
    const key = text.replace(/\s+/g, '');
    fs.mkdirSync(path.dirname(this.keyFile), { recursive: true });
    fs.writeFileSync(this.keyFile, `${key}\n`);
    this.keyText = key;
    this.setSaved(noteActivated(this.saved, p.data.id, new Date()));
    this.o.log.info({ id: p.data.id, kind: p.data.kind }, 'license activated');
    this.refresh();
    void this.check();
    return { ok: true, state: this.state };
  }

  /** Downloads the revocation list; any failure leaves the state as it is (offline the app keeps working). */
  async check(): Promise<LicenseState> {
    if (this.checking) return this.state;
    this.checking = true;
    this.refresh();
    const errors: string[] = [];
    try {
      for (const url of this.o.listUrls) {
        try {
          const res = await net.fetch(url, {
            headers: { Accept: 'application/vnd.github.raw', 'User-Agent': this.o.userAgent, 'Cache-Control': 'no-cache' },
            signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const list = verifyRevocationList(await res.text());
          if (!list) throw new Error('bad signature');
          const r = applyList(this.saved, list, new Date());
          if (!r.accepted) throw new Error(`older list (${list.issuedAt})`);
          this.setSaved(r.saved);
          this.o.log.info({ url, issuedAt: list.issuedAt, revoked: list.revoked.length }, 'license list checked');
          errors.length = 0;
          break;
        } catch (err) {
          errors.push(`${new URL(url).host}: ${(err as Error).name === 'TimeoutError' ? 'timeout' : (err as Error).message}`);
        }
      }
      this.listError = errors.length ? errors.join('; ') : null;
      if (errors.length) this.o.log.warn({ errors }, 'license list not received');
    } finally {
      this.checking = false;
      this.refresh();
    }
    return this.state;
  }

  /** A fetch from github.com or an update check succeeded (D79). */
  githubReachable(at = new Date()): void {
    this.setSaved(noteGithubReachable(this.saved, at));
    this.refresh();
    const last = this.saved.listOkAt ? Date.parse(this.saved.listOkAt) : 0;
    if (Date.now() - last > RECHECK_ON_GITHUB_MS) void this.check();
  }

  start(): void {
    setTimeout(() => void this.check(), 5_000);
    this.timer = setInterval(() => void this.check(), CHECK_EVERY_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}
