// License key and revocation (D79) in the built app, from the sources with BM_LICENSE_ENFORCE=1 and a local revocation
// list (BM_LICENSE_LIST_URL). Keys are signed with the author's real private key (~/.bm-license/private.pem) into a
// temporary registry (BM_LICENSE_DIR), so the real issued.json is not touched. The dev profile's license files are
// saved and restored. Run: pnpm build, then `node check-license.mjs` from apps/desktop/scripts.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launch, shot } from './pw.mjs';
import { issueKey, loadPrivateKey, parseKey, signRevocationList, verifyRevocationList } from '../../../packages/core/src/license.ts';

const results = [];
const check = (name, ok, extra = '') => {
  results.push(ok);
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v || Date.now() > end) return v;
    await pause(300);
  }
}

const AUTHOR = path.join(os.homedir(), '.bm-license');
const PK = loadPrivateKey(AUTHOR);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-lic-check-'));
const CONFIG = path.join(process.env.APPDATA, 'Odoo Branch Manager (dev)', 'license.key');
const STATE = path.join(process.env.LOCALAPPDATA, 'Odoo Branch Manager (dev)', 'electron', 'license.json');
const saved = Object.fromEntries([CONFIG, STATE].map((f) => [f, fs.existsSync(f) ? fs.readFileSync(f) : null]));
for (const f of [CONFIG, STATE]) fs.rmSync(f, { force: true });

const keyA = issueKey({ name: 'Перевірка А', email: 'a@example.com', kind: 'user' }, { dir: TMP, privateKey: PK });
const keyB = issueKey({ name: 'Перевірка Б', email: 'b@example.com', kind: 'user' }, { dir: TMP, privateKey: PK });

let listDown = false;
let revoked = [];
let hits = 0;
const server = http.createServer((req, res) => {
  hits++;
  if (listDown) return res.writeHead(503).end('down');
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(signRevocationList(revoked, new Date().toISOString(), PK)));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ENV = {
  BM_LICENSE_ENFORCE: '1',
  BM_LICENSE_LIST_URL: `http://127.0.0.1:${server.address().port}/revoked.json`,
  BM_LICENSE_DIR: TMP,
  BM_LICENSE_KEY: path.join(AUTHOR, 'private.pem'),
};

const state = (win) => win.evaluate(() => window.bm.desktop.license.get());
const corePid = async (win) => (await win.evaluate(() => window.bm.desktop.info())).corePid;
const screenShown = (win) => win.locator('[data-testid=license-screen]').isVisible();

let app;
let win;
try {
  console.log('=== без ключа');
  ({ app, win } = await launch(ENV));
  check('экран лицензии', !!(await until(() => screenShown(win))));
  check('статус missing, Core не запущен', (await state(win)).status === 'missing' && (await corePid(win)) === null);
  await shot(win, 'license-missing');

  console.log('=== ввод ключа');
  await win.fill('[data-testid=license-key]', 'BM1.not-a-key');
  await win.click('[data-testid=license-activate]');
  check('мусор не принят, экран остаётся', !!(await until(() => win.locator('.mantine-Textarea-error').isVisible(), 5000)) && (await screenShown(win)));
  await win.fill('[data-testid=license-key]', `  ${keyA.key.slice(0, 50)}\n${keyA.key.slice(50)}  `);
  await win.click('[data-testid=license-activate]');
  check('ключ принят — приложение открылось', !!(await until(async () => !(await screenShown(win)) && (await state(win)).status === 'valid')));
  check('Core запущен', !!(await until(() => corePid(win))));
  check('список получен', !!(await until(async () => (await state(win)).listOkAt)), `запросов: ${hits}`);
  check('ключ сохранён', fs.readFileSync(CONFIG, 'utf8').trim() === keyA.key);
  await shot(win, 'license-valid');

  console.log('=== отзыв во время работы');
  revoked = [keyA.id];
  await win.evaluate(() => window.bm.desktop.license.check());
  check('статус revoked, экран лицензии', !!(await until(async () => (await state(win)).status === 'revoked' && (await screenShown(win)))));
  check('Core остановлен', !!(await until(async () => (await corePid(win)) === null)));
  await shot(win, 'license-revoked');
  await app.close();

  console.log('=== отзыв помнится без сети');
  listDown = true;
  ({ app, win } = await launch(ENV));
  check('после перезапуска без списка — revoked', !!(await until(async () => (await state(win)).status === 'revoked' && (await screenShown(win)))));
  const again = await win.evaluate((k) => window.bm.desktop.license.activate(k), keyA.key);
  check('отозванный ключ не активируется снова', !again.ok && again.reason === 'revoked');

  console.log('=== новый ключ, сети нет');
  const rb = await win.evaluate((k) => window.bm.desktop.license.activate(k), keyB.key);
  check('ключ Б принят без сети', rb.ok && !!(await until(async () => !(await screenShown(win)))));
  const sb = await win.evaluate(() => window.bm.desktop.license.check());
  check('список недоступен — работает дальше', sb.status === 'valid' && !!sb.listError, sb.listError ?? '');
  await app.close();

  console.log('=== GitHub отвечает, список нет > 3 дней');
  const day = 86_400_000;
  const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  st.listOkAt = new Date(Date.now() - 5 * day).toISOString();
  st.activatedAt = new Date(Date.now() - 5 * day).toISOString();
  st.githubOkAt = new Date().toISOString();
  fs.writeFileSync(STATE, JSON.stringify(st));
  ({ app, win } = await launch(ENV));
  check('статус unverified, экран лицензии', !!(await until(async () => (await state(win)).status === 'unverified' && (await screenShown(win)))));
  check('Core не запущен', (await corePid(win)) === null);
  await shot(win, 'license-unverified');
  listDown = false;
  await win.evaluate(() => window.bm.desktop.license.check());
  check('список снова доступен — разблокировано', !!(await until(async () => (await state(win)).status === 'valid' && !(await screenShown(win)))));
  check('Core запущен снова', !!(await until(() => corePid(win))));

  console.log('=== страница автора');
  const repo = path.join(TMP, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'master'], { cwd: repo });
  fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({ repoDir: repo }));
  check('admin доступен', (await state(win)).admin === true);
  await win.evaluate(() => (location.hash = '#/settings/app'));
  check('карточки лицензии и автора видны', !!(await until(() => win.locator('[data-testid=license-admin]').isVisible())) && (await win.locator('[data-testid=license-card]').isVisible()));
  await win.fill('[data-testid=lic-admin-name]', 'Нова Людина');
  await win.fill('[data-testid=lic-admin-email]', 'new@example.com');
  await win.click('[data-testid=lic-admin-issue]');
  const shown = await until(() => win.locator('[data-testid=lic-admin-key]').textContent(), 10000);
  const parsed = shown ? parseKey(shown) : null;
  check('выданный ключ проходит проверку', !!parsed?.ok && parsed.data.email === 'new@example.com');
  await shot(win, 'license-admin');
  const rv = await win.evaluate((id) => window.bm.desktop.license.admin.revoke(id), parsed?.ok ? parsed.data.id : 0);
  const listText = fs.readFileSync(path.join(repo, 'licenses', 'revoked.json'), 'utf8');
  check('отзыв записан в revoked.json репозитория', rv.ok && !!verifyRevocationList(listText)?.revoked.includes(parsed.data.id));
  const ov = await win.evaluate(() => window.bm.desktop.license.admin.overview());
  check('список помечен неопубликованным', ov.ok && ov.result.unpublished === true);
  await app.close();

  console.log('=== без закрытого ключа страницы автора нет');
  ({ app, win } = await launch({ ...ENV, BM_LICENSE_KEY: path.join(TMP, 'none.pem') }));
  await until(async () => (await state(win))?.status === 'valid');
  check('admin недоступен', (await state(win)).admin === false);
  const denied = await win.evaluate(() => window.bm.desktop.license.admin.overview());
  check('IPC автора отказывает', denied.ok === false);
} catch (err) {
  check('сценарий без исключений', false, err.stack);
} finally {
  await app?.close().catch(() => {});
  server.close();
  for (const [f, data] of Object.entries(saved)) {
    if (data) fs.writeFileSync(f, data);
    else fs.rmSync(f, { force: true });
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  const own = path.join(process.env.LOCALAPPDATA, 'Odoo Branch Manager', 'traefik', 'compose.yml');
  if (fs.existsSync(own)) execFileSync('docker', ['compose', '-p', 'bm-traefik', '-f', own, 'up', '-d'], { stdio: 'ignore' });
}
console.log(`Итого: ${results.filter(Boolean).length} из ${results.length}`);
process.exit(results.every(Boolean) ? 0 : 1);
