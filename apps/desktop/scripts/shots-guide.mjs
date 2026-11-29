// Screenshots for the user guide (docs/guide/*.png, used by scripts/make-guide.mjs). Drives the built app in the dev
// profile on a throw-away «Odoo in Docker» project (own Postgres bm-demo-db, odoo:19.0) made from a local repository:
// the wizard, a Production build, two Development builds (live + dropped, with tests), a snapshot, requests for
// Monitor. Everything is deleted at the end (KEEP=1 keeps the project). The guide is for users: nothing about license
// keys gets into it.
// Run: pnpm build, then `node shots-guide.mjs` from apps/desktop/scripts (Docker must be running; ~15 minutes).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { launch, bm, appDir } from './pw.mjs';
import { SANDBOX, waitJob, waitJobs, branch, lastBuild } from './sandbox.mjs';
import { httpReq } from './odoo-http.mjs';

const ID = 'demo';
const ROOT = `${SANDBOX}/guide`;
const WORK = `${ROOT}/work`;
const OUT = path.resolve(appDir, '../../docs/guide');
const DEV_CONFIG = path.join(process.env.APPDATA, 'Odoo Branch Manager (dev)');
const APP_YAML = path.join(DEV_CONFIG, 'app.yaml');
const W = 1440;
const H = 880;

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const pause = (ms = 2000) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, author, ...args) =>
  execFileSync('git', ['-c', `user.name=${author[0]}`, '-c', `user.email=${author[1]}`, ...args], { cwd, encoding: 'utf8' }).trim();
const OLENA = ['Олена Коваль', 'olena@example.com'];
const IVAN = ['Іван Петренко', 'ivan@example.com'];

function write(rel, text) {
  const f = path.join(WORK, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}

/** Local «GitHub»: main with one module, two Development branches; returns the file:// URL of the bare repository. */
function makeOrigin() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });
  const manifest = (name, depends) =>
    `{\n    'name': '${name}',\n    'version': '19.0.1.0.0',\n    'depends': ${JSON.stringify(depends).replace(/"/g, "'")},\n    'license': 'LGPL-3',\n}\n`;
  write('addons/demo_base/__manifest__.py', manifest('Demo base', ['base']));
  write('addons/demo_base/__init__.py', '');
  write('modules_to_install.txt', 'demo_base\n');
  write('.gitignore', '__pycache__/\n*.pyc\n');
  execFileSync('git', ['init', '-q', '-b', 'main', WORK]);
  git(WORK, OLENA, 'add', '-A');
  git(WORK, OLENA, 'commit', '-q', '-m', 'Demo base module');

  git(WORK, IVAN, 'checkout', '-q', '-b', '19.0-sale-discount');
  write('addons/demo_discount/__manifest__.py', manifest('Demo discount', ['base', 'demo_base']));
  write('addons/demo_discount/__init__.py', '');
  write('addons/demo_discount/tests/__init__.py', 'from . import test_discount\n');
  write(
    'addons/demo_discount/tests/test_discount.py',
    'from odoo.tests import TransactionCase\n\n\nclass TestDiscount(TransactionCase):\n    def test_admin_exists(self):\n        self.assertTrue(self.env.ref("base.user_admin"))\n',
  );
  write('modules_to_install.txt', 'demo_base\ndemo_discount\n');
  git(WORK, IVAN, 'add', '-A');
  git(WORK, IVAN, 'commit', '-q', '-m', 'Discount module skeleton');

  git(WORK, OLENA, 'checkout', '-q', 'main');
  git(WORK, OLENA, 'checkout', '-q', '-b', '19.0-portal-docs');
  write('addons/demo_base/README.md', '# Portal documents\n');
  git(WORK, OLENA, 'add', '-A');
  git(WORK, OLENA, 'commit', '-q', '-m', 'Portal documents: notes');
  git(WORK, OLENA, 'checkout', '-q', 'main');

  execFileSync('git', ['clone', '-q', '--bare', WORK, `${ROOT}/origin.git`]);
  git(WORK, OLENA, 'remote', 'add', 'origin', `${ROOT}/origin.git`);
  return `file:///${ROOT}/origin.git`;
}

async function waitFor(what, fn, timeoutMs = 300000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > until) throw new Error(`не дождались: ${what}`);
    await pause(2000);
  }
}

/** The guide shows the released app: no «профиль dev» / «-dirty» in the footer, no toasts over the page. */
async function save(win, name, clip) {
  await win.evaluate(() => {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (/профиль|-dirty|Manager \(dev\)/.test(n.nodeValue)) {
        n.nodeValue = n.nodeValue.replace(/ · профиль \S+/, '').replace(/-dirty/g, '').replace(/Manager \(dev\)/g, 'Manager');
      }
    }
  });
  const p = path.join(OUT, `${name}.png`);
  await win.screenshot({ path: p, clip });
  console.log('screenshot', p);
}

async function go(win, hash, wait = 2500) {
  await win.evaluate((h) => (location.hash = h), hash);
  await win.waitForTimeout(wait);
}

async function sizeWindow(app) {
  await app.evaluate(({ BrowserWindow }, [w, h]) => {
    const b = BrowserWindow.getAllWindows()[0];
    if (b.isMaximized()) b.unmaximize();
    b.setContentSize(w, h);
    b.center();
  }, [W, H]);
}

async function hideToasts(win) {
  await win.addStyleTag({ content: '.mantine-Notifications-root{display:none!important}' });
}

async function run(app, win) {
  if ((await bm(win, 'projects.list')).some((p) => p.id === ID)) throw new Error(`проект ${ID} уже есть в профиле dev — удалите его`);
  const url = makeOrigin();

  // 1. First-run wizard.
  await go(win, '#/welcome');
  await save(win, 'welcome');

  // 2. Add-project wizard: by URL → access → load → «Odoo in Docker»; the project is created from the wizard.
  await go(win, '#/projects/new');
  await win.getByLabel('Адрес репозитория').fill(url);
  await win.getByRole('button', { name: 'Проверить доступ' }).click();
  await win.getByText(/Доступ есть/).waitFor({ timeout: 60000 });
  await win.getByRole('button', { name: 'Загрузить' }).click();
  await win.getByText('Копия приложения').first().waitFor({ timeout: 600000 });
  await win.getByLabel('id проекта').fill(ID);
  await win.getByLabel('Название', { exact: true }).fill('Demo');
  await win.getByText('Что поднимет приложение').evaluate((e) => e.closest('.mantine-Card-root')?.scrollIntoView({ block: 'start' }));
  await win.waitForTimeout(800);
  await save(win, 'add-project');
  await win.getByRole('button', { name: 'Создать проект' }).click();
  await waitFor('проект создан', async () => (await bm(win, 'projects.list')).some((p) => p.id === ID), 120000);
  await waitJobs(win, ID, 900000);

  // 3. Builds: Production (fresh database with my modules), then a Development branch twice (live + dropped).
  const prodBr = await waitFor('ветка main', () => branch(win, ID, 'main'));
  const devBr = await waitFor('ветка 19.0-sale-discount', () => branch(win, ID, '19.0-sale-discount'));
  const pj = await waitJob(win, (await bm(win, 'builds.rebuild', { branchId: prodBr.id })).jobId);
  if (pj.status !== 'success') throw new Error('Production: ' + pj.error);
  const dj = await waitJob(win, (await bm(win, 'builds.rebuild', { branchId: devBr.id })).jobId);
  if (dj.status !== 'success') throw new Error('Development: ' + dj.error);

  git(WORK, IVAN, 'checkout', '-q', '19.0-sale-discount');
  write('addons/demo_discount/__manifest__.py', fs.readFileSync(path.join(WORK, 'addons/demo_discount/__manifest__.py'), 'utf8').replace("'Demo discount'", "'Demo discount rules'"));
  git(WORK, IVAN, 'commit', '-q', '-am', 'Rename the discount module');
  git(WORK, IVAN, 'push', '-q', 'origin', '19.0-sale-discount');
  git(WORK, IVAN, 'checkout', '-q', 'main');
  await bm(win, 'git.fetch', { projectId: ID });
  await waitFor('вторая сборка ветки', async () => (await lastBuild(win, devBr.id))?.number >= 2, 120000);
  await waitJobs(win, ID, 1800000);
  const dev = await lastBuild(win, devBr.id);
  if (dev.status !== 'running') throw new Error('вторая сборка: ' + dev.status + ' ' + (dev.errorMessage ?? ''));

  const sj = await waitJob(win, (await bm(win, 'snapshots.create', { branchId: devBr.id, name: 'Перед демонстрацией' })).jobId);
  if (sj.status !== 'success') throw new Error('снапшот: ' + sj.error);

  // Requests through Traefik for Monitor; samples come every 30 s.
  const prod = await lastBuild(win, prodBr.id);
  for (let i = 0; i < 25; i++) await httpReq(`${prod.url}/web/login`).catch(() => null);
  await waitFor('замеры Monitor', async () => {
    const m = await bm(win, 'monitor.get', { buildId: prod.id });
    return m.requests.reduce((a, r) => a + r.count, 0) > 0 && m.resources.length >= 3 ? m : null;
  }, 240000);

  // 4. Branch page.
  const B = `#/projects/${ID}/branches`;
  await go(win, `${B}/${devBr.id}/history`, 3500);
  await save(win, 'branch-history');
  await win.getByRole('button', { name: 'Ещё' }).first().click();
  await win.waitForTimeout(800);
  await save(win, 'connect-menu');
  await win.keyboard.press('Escape');
  await win.getByRole('button', { name: 'Ещё' }).first().click();
  await win.locator('[data-testid="connect-as"]').click();
  await win.getByRole('dialog').getByText('admin').first().waitFor({ timeout: 60000 }).catch(() => null);
  await win.waitForTimeout(1500);
  await save(win, 'connect-as');
  await win.keyboard.press('Escape');

  for (const tab of ['editor', 'logs', 'backups', 'tools', 'settings']) {
    await go(win, `${B}/${devBr.id}/${tab}`, 3500);
    await save(win, `tab-${tab}`);
  }
  await go(win, `${B}/${prodBr.id}/monitor`, 4000);
  await save(win, 'tab-monitor');
  await go(win, `${B}/${prodBr.id}/backups`, 3000);
  await save(win, 'prod-backups');

  // 5. Top pages.
  await go(win, `#/projects/${ID}/builds`);
  await save(win, 'builds');
  await go(win, '#/status', 4000);
  await save(win, 'status', { x: 0, y: 0, width: W, height: 330 });
  await go(win, `#/projects/${ID}/settings/stages`);
  await save(win, 'settings-project');
  // License cards (the key, and the author's list of issued keys with names and emails) stay out of the guide: they are
  // removed and the page opens on the general settings.
  await go(win, '#/settings/app');
  await win.evaluate(() => {
    document.querySelectorAll('[data-testid="license-admin"], [data-testid="license-card"]').forEach((e) => e.remove());
    [...document.querySelectorAll('h5')].find((h) => h.textContent === 'Общее')?.scrollIntoView({ block: 'start' });
  });
  await win.waitForTimeout(800);
  if (await win.locator('[data-testid="license-admin"]').count()) throw new Error('карточка автора лицензий осталась на экране');
  await save(win, 'settings-app');
}

fs.mkdirSync(OUT, { recursive: true });
const originalAppYaml = fs.existsSync(APP_YAML) ? fs.readFileSync(APP_YAML) : null;
let failed = false;
const { app, win } = await launch();
try {
  const state = await bm(win, 'system.state');
  if (state.firstRun) await bm(win, 'system.completeFirstRun', {});
  await bm(win, 'config.setLanguage', { language: 'ru' });
  await sizeWindow(app);
  await hideToasts(win);
  await win.waitForTimeout(2000);
  await run(app, win);
} catch (err) {
  failed = true;
  console.error(err.stack ?? err.message);
} finally {
  if (process.env.KEEP !== '1' && (await bm(win, 'projects.list')).some((p) => p.id === ID)) {
    const j = await waitJob(win, (await bm(win, 'projects.delete', { projectId: ID, confirm: ID })).jobId);
    console.log(`проект ${ID} удалён: ${j.status}`);
  }
  await app.close();
  if (originalAppYaml) fs.writeFileSync(APP_YAML, originalAppYaml);
  fs.rmSync(ROOT, { recursive: true, force: true });
  const own = path.join(process.env.LOCALAPPDATA, 'Odoo Branch Manager', 'traefik', 'compose.yml');
  if (fs.existsSync(own)) docker('compose', '-p', 'bm-traefik', '-f', own, 'up', '-d');
}
process.exit(failed ? 1 : 0);
