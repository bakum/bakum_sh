/**
 * License keys and their revocation (docs/decisions.md D79).
 *
 * A key is `BM1.` + base64url(payload ‖ Ed25519 signature); the payload carries the key number, kind, dates, name and
 * email. The author signs keys and the revocation list with a private key that never leaves their computer; the app
 * checks both with the public key below. Without a network nothing is checked online: the app keeps working, a key
 * once seen revoked stays revoked, and if GitHub answers while the list does not come for LIST_BLOCKED_GRACE_DAYS,
 * a user key becomes `unverified`.
 *
 * Self-contained on purpose (node:* only, type-only imports): main imports it as `@bm/core/license` and the author's
 * `scripts/license.mjs` loads this very file with Node type stripping.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LicenseHolder, LicenseIssued, LicenseStatus } from '@bm/shared';

/** Raw Ed25519 public key (base64) of the author; `pnpm license keygen` prints it. */
export const LICENSE_PUBLIC_KEY = 'fMEBXvtafknWRzWT3pjEcDY7vu481uG7L/qv1GE9aXE=';
/** Where the revocation list lives; fixed so a changed `updates.repository` cannot point the check elsewhere. */
export const LICENSE_REPO = 'bakum/bakum_sh';
export const LICENSE_LIST_PATH = 'licenses/revoked.json';
export const LICENSE_LIST_URLS: readonly string[] = [
  `https://raw.githubusercontent.com/${LICENSE_REPO}/master/${LICENSE_LIST_PATH}`,
  `https://api.github.com/repos/${LICENSE_REPO}/contents/${LICENSE_LIST_PATH}`,
];
/** GitHub answers but the list does not come for this long → a user key is `unverified`. */
export const LIST_BLOCKED_GRACE_DAYS = 3;

const KEY_PREFIX = 'BM1.';
const KEY_VERSION = 1;
const LIST_DOMAIN = 'bm-revoked-v1';
const SIG_LEN = 64;
const DAY_MS = 86_400_000;
// DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows it.
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export type LicenseData = LicenseHolder;

// ---------- keys ----------

export function publicKeyFromRaw(raw: string): crypto.KeyObject {
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length !== 32) throw new Error('license: the public key must be 32 bytes');
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, bytes]), format: 'der', type: 'spki' });
}

/** Raw 32-byte public key (base64) of a private or public Ed25519 key. */
export function rawPublicKey(key: crypto.KeyObject): string {
  const pub = key.type === 'private' ? crypto.createPublicKey(key) : key;
  return (pub.export({ format: 'der', type: 'spki' }) as Buffer).subarray(SPKI_PREFIX.length).toString('base64');
}

let embedded: crypto.KeyObject | null = null;
/** The app's public key; null while the build carries the placeholder (then every key is invalid). */
export function embeddedPublicKey(): crypto.KeyObject | null {
  if (embedded) return embedded;
  try {
    embedded = publicKeyFromRaw(LICENSE_PUBLIC_KEY);
  } catch {
    return null;
  }
  return embedded;
}

const toSec = (iso: string): number => Math.floor(Date.parse(iso) / 1000);
const fromSec = (s: number): string => new Date(s * 1000).toISOString();

function packPayload(d: LicenseData): Buffer {
  const name = Buffer.from(d.name.trim(), 'utf8');
  const email = Buffer.from(d.email.trim().toLowerCase(), 'utf8');
  if (!name.length || name.length > 255) throw new Error('license: the name must be 1–255 bytes');
  if (!email.length || email.length > 255) throw new Error('license: the email must be 1–255 bytes');
  if (!Number.isInteger(d.id) || d.id < 1 || d.id > 0xffffffff) throw new Error('license: bad key number');
  const b = Buffer.alloc(16 + name.length + email.length);
  b[0] = KEY_VERSION;
  b.writeUInt32BE(d.id, 1);
  b[5] = d.kind === 'developer' ? 1 : 0;
  b.writeUInt32BE(toSec(d.issuedAt), 6);
  b.writeUInt32BE(d.expiresAt ? toSec(d.expiresAt) : 0, 10);
  b[14] = name.length;
  name.copy(b, 15);
  b[15 + name.length] = email.length;
  email.copy(b, 16 + name.length);
  return b;
}

function unpackPayload(b: Buffer): LicenseData | null {
  if (b.length < 18 || b[0] !== KEY_VERSION || (b[5] !== 0 && b[5] !== 1)) return null;
  const nameLen = b[14]!;
  if (15 + nameLen >= b.length) return null;
  const emailLen = b[15 + nameLen]!;
  if (16 + nameLen + emailLen !== b.length) return null;
  const expires = b.readUInt32BE(10);
  return {
    id: b.readUInt32BE(1),
    kind: b[5] === 1 ? 'developer' : 'user',
    issuedAt: fromSec(b.readUInt32BE(6)),
    expiresAt: expires ? fromSec(expires) : null,
    name: b.subarray(15, 15 + nameLen).toString('utf8'),
    email: b.subarray(16 + nameLen, 16 + nameLen + emailLen).toString('utf8'),
  };
}

export function encodeKey(d: LicenseData, privateKey: crypto.KeyObject): string {
  const payload = packPayload(d);
  const sig = crypto.sign(null, payload, privateKey);
  return KEY_PREFIX + Buffer.concat([payload, sig]).toString('base64url');
}

export type ParsedKey = { ok: true; data: LicenseData } | { ok: false; reason: 'format' | 'signature' };

/** Checks a pasted key: spaces and line breaks of a copied message are ignored. */
export function parseKey(text: string, publicKey: crypto.KeyObject | null = embeddedPublicKey()): ParsedKey {
  const s = text.replace(/\s+/g, '');
  if (!s.startsWith(KEY_PREFIX)) return { ok: false, reason: 'format' };
  const body = s.slice(KEY_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return { ok: false, reason: 'format' };
  const raw = Buffer.from(body, 'base64url');
  if (raw.length <= SIG_LEN) return { ok: false, reason: 'format' };
  const payload = raw.subarray(0, raw.length - SIG_LEN);
  const data = unpackPayload(payload);
  if (!data) return { ok: false, reason: 'format' };
  if (!publicKey || !crypto.verify(null, payload, publicKey, raw.subarray(raw.length - SIG_LEN))) return { ok: false, reason: 'signature' };
  return { ok: true, data };
}

// ---------- revocation list ----------

export interface RevocationList {
  v: 1;
  issuedAt: string;
  revoked: number[];
  signature: string;
}

const listMessage = (issuedAt: string, revoked: number[]): Buffer =>
  Buffer.from(`${LIST_DOMAIN}\n${issuedAt}\n${[...revoked].sort((a, b) => a - b).join(',')}`, 'utf8');

export function signRevocationList(revoked: number[], issuedAt: string, privateKey: crypto.KeyObject): RevocationList {
  const ids = [...new Set(revoked)].sort((a, b) => a - b);
  return { v: 1, issuedAt, revoked: ids, signature: crypto.sign(null, listMessage(issuedAt, ids), privateKey).toString('base64') };
}

/** The list from its JSON text, or null when it is malformed or not signed by the author. */
export function verifyRevocationList(text: string, publicKey: crypto.KeyObject | null = embeddedPublicKey()): RevocationList | null {
  if (!publicKey) return null;
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const o = j as Record<string, unknown>;
  if (o.v !== 1 || typeof o.issuedAt !== 'string' || Number.isNaN(Date.parse(o.issuedAt)) || typeof o.signature !== 'string') return null;
  if (!Array.isArray(o.revoked) || !o.revoked.every((x) => Number.isInteger(x) && (x as number) > 0)) return null;
  const revoked = o.revoked as number[];
  if (!crypto.verify(null, listMessage(o.issuedAt, revoked), publicKey, Buffer.from(o.signature, 'base64'))) return null;
  return { v: 1, issuedAt: o.issuedAt, revoked, signature: o.signature };
}

// ---------- state ----------

/** What main keeps between starts (`userData/license.json`). */
export interface LicenseSaved {
  /** Key the app was last activated with and when: the grace for the list counts from there. */
  activatedId: number | null;
  activatedAt: string | null;
  listOkAt: string | null;
  listIssuedAt: string | null;
  githubOkAt: string | null;
  /** Every key number ever seen in the list: stays revoked offline. */
  revoked: number[];
}

export const EMPTY_SAVED: LicenseSaved = { activatedId: null, activatedAt: null, listOkAt: null, listIssuedAt: null, githubOkAt: null, revoked: [] };

export function parseSaved(text: string | null): LicenseSaved {
  if (!text) return { ...EMPTY_SAVED };
  try {
    const j = JSON.parse(text) as Partial<LicenseSaved>;
    const str = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
    return {
      activatedId: Number.isInteger(j.activatedId) ? (j.activatedId as number) : null,
      activatedAt: str(j.activatedAt),
      listOkAt: str(j.listOkAt),
      listIssuedAt: str(j.listIssuedAt),
      githubOkAt: str(j.githubOkAt),
      revoked: Array.isArray(j.revoked) ? j.revoked.filter((x): x is number => Number.isInteger(x)) : [],
    };
  } catch {
    return { ...EMPTY_SAVED };
  }
}

/** A key starts its own grace: a different key number than the saved one resets `activatedAt`. */
export function noteActivated(saved: LicenseSaved, id: number, now: Date): LicenseSaved {
  if (saved.activatedId === id && saved.activatedAt) return saved;
  return { ...saved, activatedId: id, activatedAt: now.toISOString() };
}

/** Takes a received list; an older one than already seen (a rolled-back file) is not accepted. */
export function applyList(saved: LicenseSaved, list: RevocationList, now: Date): { saved: LicenseSaved; accepted: boolean } {
  if (saved.listIssuedAt && Date.parse(list.issuedAt) < Date.parse(saved.listIssuedAt)) return { saved, accepted: false };
  return {
    saved: {
      ...saved,
      listOkAt: now.toISOString(),
      listIssuedAt: list.issuedAt,
      revoked: [...new Set([...saved.revoked, ...list.revoked])].sort((a, b) => a - b),
    },
    accepted: true,
  };
}

export function noteGithubReachable(saved: LicenseSaved, at: Date): LicenseSaved {
  if (saved.githubOkAt && Date.parse(saved.githubOkAt) >= at.getTime()) return saved;
  return { ...saved, githubOkAt: at.toISOString() };
}

const later = (a: string | null, b: string | null): number | null => {
  const x = a ? Date.parse(a) : NaN;
  const y = b ? Date.parse(b) : NaN;
  if (Number.isNaN(x) && Number.isNaN(y)) return null;
  return Math.max(Number.isNaN(x) ? -Infinity : x, Number.isNaN(y) ? -Infinity : y);
};

export function evaluate(
  keyText: string | null,
  saved: LicenseSaved,
  now: Date,
  publicKey: crypto.KeyObject | null = embeddedPublicKey(),
): { status: LicenseStatus; holder: LicenseData | null } {
  if (!keyText?.trim()) return { status: 'missing', holder: null };
  const p = parseKey(keyText, publicKey);
  if (!p.ok) return { status: 'invalid', holder: null };
  const d = p.data;
  if (saved.revoked.includes(d.id)) return { status: 'revoked', holder: d };
  if (d.expiresAt && Date.parse(d.expiresAt) <= now.getTime()) return { status: 'expired', holder: d };
  if (d.kind === 'user' && saved.githubOkAt) {
    const base = later(saved.listOkAt, saved.activatedId === d.id ? saved.activatedAt : null);
    if (base !== null && Date.parse(saved.githubOkAt) - base > LIST_BLOCKED_GRACE_DAYS * DAY_MS) return { status: 'unverified', holder: d };
  }
  return { status: 'valid', holder: d };
}

// ---------- author's tools (issue / revoke), used by scripts/license.mjs and the app's author page ----------

export type LicenseAdminCode = 'noPrivateKey' | 'keyExists' | 'badInput' | 'badList';

// No parameter properties: Node type stripping (scripts/license.mjs) does not support them.
export class LicenseAdminError extends Error {
  readonly code: LicenseAdminCode;
  constructor(code: LicenseAdminCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** `~/.bm-license` (or BM_LICENSE_DIR): private key, issued keys, author settings. Never inside the repository. */
export function adminDir(): string {
  return process.env.BM_LICENSE_DIR || path.join(os.homedir(), '.bm-license');
}

export function privateKeyPath(dir = adminDir()): string {
  return process.env.BM_LICENSE_KEY || path.join(dir, 'private.pem');
}

/** One-time: creates the key pair; refuses to overwrite an existing private key. Returns the raw public key. */
export function generateKeyPair(dir = adminDir()): string {
  const file = privateKeyPath(dir);
  if (fs.existsSync(file)) throw new LicenseAdminError('keyExists', `private key already exists: ${file}`);
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
  return rawPublicKey(privateKey);
}

export function loadPrivateKey(dir = adminDir()): crypto.KeyObject {
  const file = privateKeyPath(dir);
  if (!fs.existsSync(file)) throw new LicenseAdminError('noPrivateKey', `no private key: ${file}`);
  const key = crypto.createPrivateKey(fs.readFileSync(file));
  if (key.asymmetricKeyType !== 'ed25519') throw new LicenseAdminError('noPrivateKey', `not an Ed25519 key: ${file}`);
  return key;
}

/** True when the private key signs keys this build accepts. */
export function matchesEmbedded(privateKey: crypto.KeyObject): boolean {
  return rawPublicKey(privateKey) === LICENSE_PUBLIC_KEY;
}

const issuedFile = (dir: string): string => path.join(dir, 'issued.json');

export function loadIssued(dir = adminDir()): LicenseIssued[] {
  try {
    const j = JSON.parse(fs.readFileSync(issuedFile(dir), 'utf8')) as unknown;
    return Array.isArray(j) ? (j as LicenseIssued[]) : [];
  } catch {
    return [];
  }
}

export function saveIssued(list: LicenseIssued[], dir = adminDir()): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(issuedFile(dir), `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

export function issueKey(
  input: { name: string; email: string; kind: 'user' | 'developer'; expiresAt?: string | null },
  opts: { dir?: string; privateKey?: crypto.KeyObject; now?: Date } = {},
): LicenseIssued {
  const dir = opts.dir ?? adminDir();
  const privateKey = opts.privateKey ?? loadPrivateKey(dir);
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  if (!name) throw new LicenseAdminError('badInput', 'name is empty');
  if (!EMAIL_RE.test(email)) throw new LicenseAdminError('badInput', `bad email: ${input.email}`);
  const now = opts.now ?? new Date();
  let expiresAt: string | null = null;
  if (input.expiresAt) {
    const t = Date.parse(input.expiresAt);
    if (Number.isNaN(t) || t <= now.getTime()) throw new LicenseAdminError('badInput', `bad expiry date: ${input.expiresAt}`);
    expiresAt = new Date(t).toISOString();
  }
  const issued = loadIssued(dir);
  const used = new Set(issued.map((e) => e.id));
  let id = crypto.randomInt(1, 0xffffffff);
  while (used.has(id)) id = crypto.randomInt(1, 0xffffffff);
  // Whole seconds: what the key can carry.
  const issuedAt = fromSec(Math.floor(now.getTime() / 1000));
  const data: LicenseData = { id, kind: input.kind, name, email, issuedAt, expiresAt: expiresAt && fromSec(toSec(expiresAt)) };
  const entry: LicenseIssued = { ...data, key: encodeKey(data, privateKey), revokedAt: null };
  saveIssued([...issued, entry], dir);
  return entry;
}

/** Key numbers matching a number or an email (all keys of that person). */
export function findIssued(query: string, dir = adminDir()): LicenseIssued[] {
  const q = query.trim().toLowerCase();
  return loadIssued(dir).filter((e) => String(e.id) === q || e.email === q);
}

/**
 * Adds key numbers to the revocation list file (`<repo>/licenses/revoked.json`) and signs it again; marks them in
 * the local registry. Publishing (commit, push) is a separate step.
 */
export function revokeKeys(
  ids: number[],
  listFile: string,
  opts: { dir?: string; privateKey?: crypto.KeyObject; now?: Date } = {},
): RevocationList {
  const dir = opts.dir ?? adminDir();
  const privateKey = opts.privateKey ?? loadPrivateKey(dir);
  const now = opts.now ?? new Date();
  let current: number[] = [];
  if (fs.existsSync(listFile)) {
    const list = verifyRevocationList(fs.readFileSync(listFile, 'utf8'), crypto.createPublicKey(privateKey));
    if (!list) throw new LicenseAdminError('badList', `${listFile} is not a list signed with this private key`);
    current = list.revoked;
  }
  const next = signRevocationList([...current, ...ids], now.toISOString(), privateKey);
  fs.mkdirSync(path.dirname(listFile), { recursive: true });
  fs.writeFileSync(listFile, `${JSON.stringify(next, null, 2)}\n`);
  const issued = loadIssued(dir);
  const set = new Set(ids);
  if (issued.some((e) => set.has(e.id) && !e.revokedAt)) {
    saveIssued(
      issued.map((e) => (set.has(e.id) && !e.revokedAt ? { ...e, revokedAt: now.toISOString() } : e)),
      dir,
    );
  }
  return next;
}

/** Author settings of the app's page: the clone of the app repository where `licenses/revoked.json` is written. */
export function loadAdminConfig(dir = adminDir()): { repoDir: string | null } {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as { repoDir?: unknown };
    return { repoDir: typeof j.repoDir === 'string' && j.repoDir ? j.repoDir : null };
  } catch {
    return { repoDir: null };
  }
}

export function saveAdminConfig(cfg: { repoDir: string | null }, dir = adminDir()): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`);
}
