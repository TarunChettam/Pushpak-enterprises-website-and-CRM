// Starts the Windows app (any OS, under xvfb-run on Linux) and checks the
// window, the page bridge and local answers. Needs desktop/ installed and
// its site copied:  cd desktop && npm install && npm run copy-site
//   xvfb-run -a node tests/desktop/app-smoke.cjs
// Uses an in-memory copy (CRM_DESKTOP_TEST=1), so it needs neither the
// encrypted SQLite module nor a backend.
const path = require('node:path');
const assert = require('node:assert');
const { _electron } = require('playwright');
const DESKTOP = path.resolve(__dirname, '../../desktop');
(async () => {
  const app = await _electron.launch({ args: [DESKTOP, '--no-sandbox'], env: { ...process.env, CRM_DESKTOP_TEST: '1' }, executablePath: require(path.join(DESKTOP, 'node_modules/electron')) });
  const win = await app.firstWindow();
  await win.waitForLoadState('domcontentloaded');
  assert.strictEqual(win.url(), 'app://crm/crm/login.html');
  assert.match(await win.title(), /CRM/);
  assert.strictEqual(await win.evaluate(() => typeof window.__CRM_DESKTOP), 'object', 'page bridge present');
  assert.strictEqual(await win.evaluate(() => typeof require), 'undefined', 'pages cannot reach Node');
  assert.strictEqual(await win.evaluate(() => document.querySelector('.logo-box img').naturalWidth > 0), true, 'logo served');
  const st = await win.evaluate(() => window.__CRM_DESKTOP.status());
  assert.deepStrictEqual([st.pending, st.rejected.length], [0, 0]);
  const local = await win.evaluate(() => window.__CRM_DESKTOP.rpc('doc_query', { collection: 'serviceJobs', filters: [], order_by: [], max_rows: 5, count_only: false }, null));
  assert.deepStrictEqual(local, { value: [] }, 'jobs come from the local copy');
  const online = await win.evaluate(() => window.__CRM_DESKTOP.rpc('doc_query', { collection: 'payments', filters: [], order_by: [], max_rows: 5, count_only: false }, null));
  assert.strictEqual(online.error.code, 'unavailable', 'money stays online-only');
  console.log('desktop smoke test passed');
  await app.close();
})().catch((e) => { console.error(e); process.exit(1); });
