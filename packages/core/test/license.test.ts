import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyList,
  EMPTY_SAVED,
  encodeKey,
  evaluate,
  generateKeyPair,
  issueKey,
  LIST_BLOCKED_GRACE_DAYS,
  loadIssued,
  loadPrivateKey,
  noteActivated,
  noteGithubReachable,
  parseKey,
  parseSaved,
  publicKeyFromRaw,
  revokeKeys,
  signRevocationList,
  verifyRevocationList,
  type LicenseData,
  type LicenseSaved,
} from '../src/license';

// A test pair, never the author's key.
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const other = crypto.generateKeyPairSync('ed25519');

const NOW = new Date('2026-12-01T12:00:00Z');
const DAY = 86_400_000;
const at = (days: number): Date => new Date(NOW.getTime() + days * DAY);

const user: LicenseData = {
  id: 4242,
  kind: 'user',
  name: 'Іван Петренко',
  email: 'ivan@example.com',
  issuedAt: '2026-11-01T00:00:00.000Z',
  expiresAt: null,
};
const dev: LicenseData = { ...user, id: 7, kind: 'developer', name: 'Author' };

const keyOf = (d: LicenseData): string => encodeKey(d, privateKey);
const ev = (key: string | null, saved: LicenseSaved, now = NOW) => evaluate(key, saved, now, publicKey);
const activated = (d: LicenseData, when = NOW): LicenseSaved => noteActivated(EMPTY_SAVED, d.id, when);

describe('license keys (D79)', () => {
  it('round-trips a key with Cyrillic name and lower-cased email', () => {
    const p = parseKey(keyOf({ ...user, email: 'Ivan@Example.com' }), publicKey);
    expect(p).toEqual({ ok: true, data: { ...user, email: 'ivan@example.com' } });
  });

  it('ignores spaces and line breaks of a pasted key', () => {
    const k = keyOf(user);
    const pasted = `  ${k.slice(0, 40)}\n${k.slice(40, 90)}\r\n ${k.slice(90)}  `;
    expect(parseKey(pasted, publicKey).ok).toBe(true);
  });

  it('rejects a key signed by somebody else', () => {
    expect(parseKey(encodeKey(user, other.privateKey), publicKey)).toEqual({ ok: false, reason: 'signature' });
  });

  it('rejects a damaged key', () => {
    const k = keyOf(user);
    expect(parseKey(k.slice(0, -5), publicKey).ok).toBe(false);
    expect(parseKey(k.replace('BM1.', 'BM2.'), publicKey)).toEqual({ ok: false, reason: 'format' });
    expect(parseKey('hello', publicKey)).toEqual({ ok: false, reason: 'format' });
    // One changed character of the payload breaks the signature.
    const i = 10;
    const flipped = k.slice(0, i) + (k[i] === 'A' ? 'B' : 'A') + k.slice(i + 1);
    expect(parseKey(flipped, publicKey).ok).toBe(false);
  });

  it('reads the public key from its raw form', () => {
    const raw = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('base64');
    expect(parseKey(keyOf(user), publicKeyFromRaw(raw)).ok).toBe(true);
  });
});

describe('revocation list (D79)', () => {
  it('verifies a signed list and refuses a foreign or edited one', () => {
    const list = signRevocationList([5, 3, 5], NOW.toISOString(), privateKey);
    expect(list.revoked).toEqual([3, 5]);
    expect(verifyRevocationList(JSON.stringify(list), publicKey)).toEqual(list);
    expect(verifyRevocationList(JSON.stringify({ ...list, revoked: [3] }), publicKey)).toBeNull();
    expect(verifyRevocationList(JSON.stringify(signRevocationList([], NOW.toISOString(), other.privateKey)), publicKey)).toBeNull();
    expect(verifyRevocationList('<html>', publicKey)).toBeNull();
  });

  it('does not take a list older than the one already seen', () => {
    const newer = signRevocationList([1], at(1).toISOString(), privateKey);
    const older = signRevocationList([], at(-1).toISOString(), privateKey);
    const s1 = applyList(EMPTY_SAVED, newer, NOW).saved;
    const r = applyList(s1, older, at(2));
    expect(r.accepted).toBe(false);
    expect(r.saved).toBe(s1);
  });
});

describe('license state (D79)', () => {
  it('missing, valid, expired', () => {
    expect(ev(null, EMPTY_SAVED).status).toBe('missing');
    expect(ev('garbage', EMPTY_SAVED).status).toBe('invalid');
    expect(ev(keyOf(user), activated(user)).status).toBe('valid');
    expect(ev(keyOf({ ...user, expiresAt: at(-1).toISOString() }), activated(user)).status).toBe('expired');
    expect(ev(keyOf({ ...user, expiresAt: at(1).toISOString() }), activated(user)).status).toBe('valid');
  });

  it('a revoked key stays revoked offline', () => {
    const list = signRevocationList([user.id], NOW.toISOString(), privateKey);
    const saved = applyList(activated(user), list, NOW).saved;
    expect(ev(keyOf(user), saved).status).toBe('revoked');
    // Later, no list at all (offline) and the saved state reloaded from disk.
    expect(ev(keyOf(user), parseSaved(JSON.stringify(saved)), at(30)).status).toBe('revoked');
    // Removing the number from a later list does not bring the key back.
    const cleared = applyList(saved, signRevocationList([], at(1).toISOString(), privateKey), at(1)).saved;
    expect(ev(keyOf(user), cleared, at(1)).status).toBe('revoked');
  });

  it('offline: no list and no sign of GitHub → valid', () => {
    expect(ev(keyOf(user), activated(user, at(-100))).status).toBe('valid');
  });

  it('GitHub answers but the list does not come: valid within the grace, unverified after it', () => {
    const list = signRevocationList([], NOW.toISOString(), privateKey);
    const base = applyList(activated(user), list, NOW).saved;
    expect(ev(keyOf(user), noteGithubReachable(base, at(2)), at(2)).status).toBe('valid');
    const blocked = noteGithubReachable(base, at(LIST_BLOCKED_GRACE_DAYS + 1));
    expect(ev(keyOf(user), blocked, at(4)).status).toBe('unverified');
    // The list comes again → valid at once.
    const back = applyList(blocked, signRevocationList([], at(4).toISOString(), privateKey), at(4)).saved;
    expect(ev(keyOf(user), back, at(4)).status).toBe('valid');
  });

  it('offline for long after the last list: GitHub sign not newer → valid', () => {
    const list = signRevocationList([], NOW.toISOString(), privateKey);
    const saved = noteGithubReachable(applyList(activated(user), list, NOW).saved, NOW);
    expect(ev(keyOf(user), saved, at(60)).status).toBe('valid');
  });

  it('the developer key ignores the grace rule', () => {
    const saved = noteGithubReachable(activated(dev, at(-30)), NOW);
    expect(ev(keyOf(dev), saved).status).toBe('valid');
  });

  it('just after activation → valid even with an old GitHub sign and no list ever', () => {
    const saved = noteActivated(noteGithubReachable(EMPTY_SAVED, at(-10)), user.id, NOW);
    expect(ev(keyOf(user), noteGithubReachable(saved, at(1)), at(1)).status).toBe('valid');
    expect(ev(keyOf(user), noteGithubReachable(saved, at(4)), at(4)).status).toBe('unverified');
  });

  it('another key starts its own grace', () => {
    const s = noteActivated(activated(user, at(-30)), 99, NOW);
    expect(s.activatedId).toBe(99);
    expect(s.activatedAt).toBe(NOW.toISOString());
    expect(noteActivated(s, 99, at(5))).toBe(s);
  });

  it('a broken state file reads as empty', () => {
    expect(parseSaved('{oops')).toEqual(EMPTY_SAVED);
    expect(parseSaved(null)).toEqual(EMPTY_SAVED);
  });
});

describe('author tools (D79)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-license-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keygen, issue, revoke', () => {
    const raw = generateKeyPair(dir);
    expect(() => generateKeyPair(dir)).toThrow(/already exists/);
    const pk = loadPrivateKey(dir);
    const pub = publicKeyFromRaw(raw);

    const e = issueKey({ name: ' Ivan ', email: 'IVAN@example.com', kind: 'user' }, { dir, privateKey: pk, now: NOW });
    expect(e).toMatchObject({ name: 'Ivan', email: 'ivan@example.com', kind: 'user', revokedAt: null });
    expect(parseKey(e.key, pub)).toEqual({ ok: true, data: { id: e.id, kind: 'user', name: 'Ivan', email: 'ivan@example.com', issuedAt: NOW.toISOString(), expiresAt: null } });
    expect(() => issueKey({ name: 'X', email: 'not-an-email', kind: 'user' }, { dir, privateKey: pk })).toThrow();
    expect(() => issueKey({ name: 'X', email: 'x@y.z', kind: 'user', expiresAt: '2000-01-01' }, { dir, privateKey: pk })).toThrow();

    const listFile = path.join(dir, 'repo', 'licenses', 'revoked.json');
    revokeKeys([e.id], listFile, { dir, privateKey: pk, now: NOW });
    const again = revokeKeys([e.id], listFile, { dir, privateKey: pk, now: at(1) });
    expect(again.revoked).toEqual([e.id]);
    expect(verifyRevocationList(fs.readFileSync(listFile, 'utf8'), pub)?.revoked).toEqual([e.id]);
    expect(loadIssued(dir)[0]?.revokedAt).toBe(NOW.toISOString());

    // A list file signed with another key is not silently overwritten.
    fs.writeFileSync(listFile, JSON.stringify(signRevocationList([], NOW.toISOString(), other.privateKey)));
    expect(() => revokeKeys([1], listFile, { dir, privateKey: pk })).toThrow(/not a list signed/);
  });
});

describe('GitHub sign from fetch (D79)', () => {
  it('recognises github.com remotes only', async () => {
    const { isGithubUrl } = await import('../src/services/fetch');
    expect(isGithubUrl('https://github.com/acme/repo.git')).toBe(true);
    expect(isGithubUrl('https://x-access-token@github.com/acme/repo.git')).toBe(true);
    expect(isGithubUrl('git@github.com:acme/repo.git')).toBe(true);
    expect(isGithubUrl('ssh://git@github.com/acme/repo.git')).toBe(true);
    expect(isGithubUrl('https://gitlab.com/acme/repo.git')).toBe(false);
    expect(isGithubUrl('https://github.com.evil.io/acme/repo.git')).toBe(false);
    expect(isGithubUrl('E:/repos/github.com/x')).toBe(false);
    expect(isGithubUrl(undefined)).toBe(false);
  });
});
