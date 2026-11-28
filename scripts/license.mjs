// License keys of Odoo Branch Manager (docs/decisions.md D79). Runs on the author's computer only, offline.
//
//   pnpm license keygen                                   once: key pair in ~/.bm-license, prints the public key
//   pnpm license issue --name "Name" --email a@b.c [--developer] [--expires YYYY-MM-DD]
//   pnpm license revoke <number|email> [...]             adds to licenses/revoked.json of this repo, signs it again
//   pnpm license list                                     issued keys and whether they are revoked
//   pnpm license sign-list                                re-signs licenses/revoked.json (creates an empty one)
//
// The private key: ~/.bm-license/private.pem (BM_LICENSE_KEY / BM_LICENSE_DIR change it). Keep a backup of it;
// losing or leaking it means a new pair, a release with the new public key and new keys for everybody.
// Needs Node type stripping (built in since Node 22.18; the pnpm script passes the flag for older ones).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  adminDir,
  findIssued,
  generateKeyPair,
  issueKey,
  LICENSE_LIST_PATH,
  LICENSE_PUBLIC_KEY,
  loadIssued,
  loadPrivateKey,
  matchesEmbedded,
  revokeKeys,
} from '../packages/core/src/license.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIST_FILE = path.join(ROOT, LICENSE_LIST_PATH);

const fail = (msg) => {
  console.error(`license: ${msg}`);
  process.exit(1);
};

function warnForeign() {
  const key = loadPrivateKey();
  if (!matchesEmbedded(key)) {
    console.warn(
      'license: WARNING — this private key does not match LICENSE_PUBLIC_KEY in packages/core/src/license.ts;\n' +
        '         the app will not accept what it signs until the public key in the code is replaced.',
    );
  }
  return key;
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  switch (cmd) {
    case 'keygen': {
      const pub = generateKeyPair();
      console.log(`Private key: ${path.join(adminDir(), 'private.pem')} — make a backup (password manager).`);
      console.log(`Public key (put it into LICENSE_PUBLIC_KEY in packages/core/src/license.ts):\n${pub}`);
      if (LICENSE_PUBLIC_KEY === pub) console.log('The code already carries this public key.');
      break;
    }
    case 'issue': {
      const { values } = parseArgs({
        args: rest,
        options: { name: { type: 'string' }, email: { type: 'string' }, developer: { type: 'boolean' }, expires: { type: 'string' } },
      });
      if (!values.name || !values.email) fail('usage: issue --name "Name" --email a@b.c [--developer] [--expires YYYY-MM-DD]');
      const privateKey = warnForeign();
      const e = issueKey(
        { name: values.name, email: values.email, kind: values.developer ? 'developer' : 'user', expiresAt: values.expires ?? null },
        { privateKey },
      );
      console.log(`Key #${e.id} (${e.kind}) for ${e.name} <${e.email}>${e.expiresAt ? `, valid until ${e.expiresAt.slice(0, 10)}` : ''}:\n`);
      console.log(e.key);
      break;
    }
    case 'revoke': {
      if (!rest.length) fail('usage: revoke <number|email> [...]');
      const ids = [];
      for (const q of rest) {
        const found = findIssued(q);
        if (found.length) ids.push(...found.map((e) => e.id));
        else if (/^\d+$/.test(q)) ids.push(Number(q));
        else fail(`no issued key matches «${q}»`);
      }
      const privateKey = warnForeign();
      const list = revokeKeys(ids, LIST_FILE, { privateKey });
      console.log(`Revoked: ${ids.join(', ')}. ${LICENSE_LIST_PATH} now lists ${list.revoked.length} key(s).`);
      console.log(`Publish it: git add ${LICENSE_LIST_PATH} && git commit -m "Revoke license keys" && git push`);
      break;
    }
    case 'sign-list': {
      const privateKey = warnForeign();
      const list = revokeKeys([], LIST_FILE, { privateKey });
      console.log(`${LICENSE_LIST_PATH} signed, ${list.revoked.length} revoked key(s).`);
      break;
    }
    case 'list': {
      const issued = loadIssued();
      if (!issued.length) console.log('No keys issued yet.');
      for (const e of issued) {
        const state = e.revokedAt ? `revoked ${e.revokedAt.slice(0, 10)}` : e.expiresAt ? `until ${e.expiresAt.slice(0, 10)}` : 'active';
        console.log(`#${e.id}\t${e.kind}\t${e.issuedAt.slice(0, 10)}\t${state}\t${e.name} <${e.email}>`);
      }
      break;
    }
    default:
      fail('commands: keygen | issue | revoke | list | sign-list');
  }
} catch (err) {
  fail(err.message);
}
