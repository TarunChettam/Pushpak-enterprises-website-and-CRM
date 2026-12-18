// Makwell CRM for Windows: the CRM pages in a window, with a local encrypted
// copy of the user's data so service work goes on without internet.
//
//  - The pages are the same files as the website (copied into site/ by
//    scripts/copy-site.mjs) and served from app://crm/.
//  - assets/db/transport.js sees window.__CRM_DESKTOP (preload.cjs) and sends
//    document calls here; router.js answers them from the local copy and
//    sync.js keeps it in step with Supabase.
//  - The SQLite file is encrypted (SQLCipher); its key is kept with Windows'
//    own protection (DPAPI, via safeStorage). Signing out wipes it.
import { app, BrowserWindow, ipcMain, protocol, net, safeStorage, dialog } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { LocalStore } from './local-store.js';
import { SyncEngine } from './sync.js';
import { createRouter } from './router.js';
import { makeRemote } from './remote-http.js';

const SITE = path.join(app.getAppPath(), 'site');
const START = 'app://crm/crm/login.html';

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
if (!app.requestSingleInstanceLock()) app.quit();

function databaseKey() {
  const file = path.join(app.getPath('userData'), 'crm.key');
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows data protection is not available');
  if (fs.existsSync(file)) return safeStorage.decryptString(fs.readFileSync(file));
  const key = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, safeStorage.encryptString(key));
  return key;
}

async function openStore() {
  // Smoke tests only (no native module, no key store): an unencrypted copy in memory.
  if (process.env.CRM_DESKTOP_TEST === '1') {
    const { DatabaseSync } = await import('node:sqlite');
    return new LocalStore(new DatabaseSync(':memory:'));
  }
  const { default: Database } = await import('better-sqlite3-multiple-ciphers');
  const db = new Database(path.join(app.getPath('userData'), 'crm.db'));
  db.pragma("cipher='sqlcipher'");
  db.pragma(`key='${databaseKey()}'`);
  db.pragma('journal_mode = WAL');
  return new LocalStore(db);
}

async function main() {
  await app.whenReady();
  const { BACKEND } = await import(pathToFileURL(path.join(SITE, 'assets/db/config.js')).href);
  const store = await openStore();
  let session = null;
  let reachable = true;
  const remote0 = makeRemote({ url: BACKEND.url, anonKey: BACKEND.anonKey, getToken: () => session && session.access_token, fetchFn: (...a) => net.fetch(...a) });
  // Notice when the server cannot be reached, and when it can again.
  const remote = {
    async rpc(name, args) {
      try { const v = await remote0.rpc(name, args); reachable = true; return v; } catch (e) { if (e.code === 'unavailable') reachable = false; throw e; }
    }
  };
  const isOnline = () => net.isOnline() && reachable;
  const engine = new SyncEngine({ store, remote, log: (...a) => console.error(...a) });
  const rpc = createRouter({ store, remote, engine, isOnline });

  // A different person signing in on this PC never sees the last one's copy.
  const uidOf = (s) => { try { const c = JSON.parse(Buffer.from(s.access_token.split('.')[1], 'base64url')); return (c.app_metadata && c.app_metadata.uid) || c.sub; } catch { return null; } };
  function useSession(s) {
    if (!s || !s.access_token) return;
    const uid = uidOf(s);
    const prev = store.getMeta('uid');
    if (prev && uid && prev !== uid) store.wipe();
    if (uid) store.setMeta('uid', uid);
    session = s;
  }

  const send = (win) => win && !win.isDestroyed() && win.webContents.send('crm:status', { ...engine.status(), online: isOnline() });
  ipcMain.handle('crm:rpc', async (e, name, args, s) => {
    useSession(s);
    try { return { value: await rpc(name, args) }; } catch (err) { return { error: { code: err.code || 'unknown', message: err.message } }; } finally { send(BrowserWindow.fromWebContents(e.sender)); }
  });
  ipcMain.on('crm:tick', async (e, s) => {
    useSession(s);
    if (!net.isOnline()) { send(BrowserWindow.fromWebContents(e.sender)); return; }
    reachable = true; // try again
    await engine.sync();
    send(BrowserWindow.fromWebContents(e.sender));
  });
  ipcMain.handle('crm:status', () => ({ ...engine.status(), online: isOnline() }));
  ipcMain.handle('crm:discard', (e, seq) => { store.discardRejected(seq); return engine.status(); });
  ipcMain.on('crm:signed-out', async (e) => {
    if (session && store.pending().length && isOnline()) await engine.sync().catch(() => {});
    const left = store.pending().length;
    store.wipe();
    session = null;
    if (left) dialog.showMessageBox({ type: 'warning', message: `${left} change(s) made offline could not be uploaded before signing out and were removed from this PC.` });
  });

  // Serve the site files; nothing outside site/ can be reached.
  protocol.handle('app', (req) => {
    const u = new URL(req.url);
    const file = path.normalize(path.join(SITE, decodeURIComponent(u.pathname)));
    if (!file.startsWith(SITE)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).href);
  });

  const win = new BrowserWindow({
    width: 1400, height: 900, title: 'Makwell CRM',
    webPreferences: { preload: path.join(import.meta.dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false }
  });
  // Links to other sites open in the normal browser, not in the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith('app://')) import('electron').then(({ shell }) => shell.openExternal(url));
    return { action: url.startsWith('app://') ? 'allow' : 'deny' };
  });
  win.loadURL(START);

  if (app.isPackaged) {
    const mod = await import('electron-updater');
    const autoUpdater = mod.autoUpdater || mod.default.autoUpdater;
    autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  }
}

app.on('window-all-closed', () => app.quit());
main().catch((e) => { dialog.showErrorBox('Makwell CRM could not start', String(e && e.stack || e)); app.quit(); });
