// How the pages reach the backend (Supabase): the REST API for documents,
// Edge Functions for callable functions, Auth and Storage. Everything goes
// over fetch; there is no SDK and no build step.
//
// Tests replace the whole transport with globalThis.__CRM_TRANSPORT.

import { BACKEND } from './config.js';

const SESSION_KEY = 'makwell-crm-session';
const listeners = new Set();
let session = null;
let loaded = false;
let refreshing = null;

const store = () => { try { return globalThis.localStorage || null; } catch { return null; } };

function loadSession() {
  if (loaded) return;
  loaded = true;
  try { session = JSON.parse((store() && store().getItem(SESSION_KEY)) || 'null'); } catch { session = null; }
  if (globalThis.addEventListener) {
    // Signed in or out in another tab.
    globalThis.addEventListener('storage', (e) => {
      if (e.key !== SESSION_KEY) return;
      try { session = JSON.parse(e.newValue || 'null'); } catch { session = null; }
      listeners.forEach((fn) => fn(session));
    });
  }
}

export function getSession() { loadSession(); return session; }
export function setSession(s) {
  loadSession();
  session = s && s.access_token ? { ...s, expires_at: s.expires_at || Math.floor(Date.now() / 1000) + (s.expires_in || 3600) } : null;
  const st = store();
  if (st) { if (session) st.setItem(SESSION_KEY, JSON.stringify(session)); else st.removeItem(SESSION_KEY); }
  listeners.forEach((fn) => fn(session));
}
export function onSession(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export class BackendError extends Error {
  constructor(code, message, details) { super(message || code); this.code = code; this.details = details; this.name = 'FirebaseError'; }
}

const PG_CODES = {
  '42501': 'permission-denied', '23505': 'already-exists', 'P0002': 'not-found', '40001': 'aborted',
  '40P01': 'aborted', '22023': 'invalid-argument', '22P02': 'invalid-argument', 'PGRST301': 'unauthenticated',
  'PGRST303': 'unauthenticated'
};

// Database error code -> Firestore error code.
export const codeForPg = (code, message = '') => PG_CODES[code] || (/permission-denied/.test(message) ? 'permission-denied' : 'unknown');

function base() {
  const url = (globalThis.CRM_BACKEND && globalThis.CRM_BACKEND.url) || BACKEND.url;
  const key = (globalThis.CRM_BACKEND && globalThis.CRM_BACKEND.anonKey) || BACKEND.anonKey;
  if (!url || !key) throw new BackendError('unavailable', 'The database is not configured (assets/db/config.js).');
  return { url: url.replace(/\/$/, ''), key };
}

async function accessToken() {
  const s = getSession();
  if (!s) return null;
  if (s.expires_at - 60 > Date.now() / 1000) return s.access_token;
  if (!refreshing) {
    refreshing = authRequest('token?grant_type=refresh_token', { refresh_token: s.refresh_token })
      .then((ns) => { setSession(ns); return ns.access_token; })
      .catch((e) => { if (e.code !== 'unavailable') setSession(null); return null; })
      .finally(() => { refreshing = null; });
  }
  return refreshing;
}

async function request(path, { method = 'POST', body, headers = {}, raw = false, auth = true } = {}) {
  const { url, key } = base();
  const token = auth ? await accessToken() : null;
  let res;
  try {
    res = await fetch(url + path, {
      method,
      headers: { apikey: key, Authorization: 'Bearer ' + (token || key), ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body)
    });
  } catch (e) {
    throw new BackendError('unavailable', 'Network error: ' + (e && e.message));
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    const err = new BackendError('unknown', (json && (json.message || json.msg || json.error_description || json.error)) || res.statusText);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

// --- documents ----------------------------------------------------------
async function rpc(name, args) {
  try {
    return await request('/rest/v1/rpc/' + name, { body: args, headers: { 'Content-Profile': 'api', 'Accept-Profile': 'api' } });
  } catch (e) {
    if (e.body && e.body.code) {
      throw new BackendError(codeForPg(e.body.code, e.message), e.message);
    }
    if (e.status === 401) throw new BackendError('unauthenticated', e.message);
    throw e;
  }
}

// --- callable functions ---------------------------------------------------
async function callFunction(name, data) {
  try {
    const out = await request('/functions/v1/crm-call/' + encodeURIComponent(name), { body: { data: data === undefined ? null : data } });
    return out ? out.result : null;
  } catch (e) {
    const status = e.body && e.body.error && e.body.error.status;
    const code = status ? String(status).toLowerCase().replace(/_/g, '-') : e.code === 'unavailable' ? 'unavailable' : 'internal';
    const err = new BackendError('functions/' + code, (e.body && e.body.error && e.body.error.message) || e.message);
    throw err;
  }
}

// --- auth (Supabase GoTrue) ----------------------------------------------
async function authRequest(path, body, method = 'POST') {
  return request('/auth/v1/' + path, { body, method, auth: path === 'user' || path.startsWith('logout') });
}

// --- storage --------------------------------------------------------------
const objPath = (bucket, p) => '/storage/v1/object/' + bucket + '/' + p.split('/').map(encodeURIComponent).join('/');
// A new file is created; if the path is taken, it is overwritten only where
// the policies allow it (product and spare part photos).
async function upload(bucket, p, blob, contentType) {
  const send = (upsert) => request(objPath(bucket, p), { body: blob, raw: true, headers: { 'Content-Type': contentType || (blob && blob.type) || 'application/octet-stream', 'x-upsert': upsert ? 'true' : 'false' } });
  try { return await send(false); } catch (e) {
    const dup = e.status === 409 || (e.body && (e.body.statusCode === '409' || /exists|duplicate/i.test(e.body.error || e.body.message || '')));
    if (!dup) throw e;
    return send(true);
  }
}
async function signedUrl(bucket, p, expiresIn = 3600) {
  const out = await request('/storage/v1/object/sign/' + bucket + '/' + p.split('/').map(encodeURIComponent).join('/'), { body: { expiresIn } });
  return base().url + '/storage/v1' + out.signedURL;
}
async function remove(bucket, p) { return request(objPath(bucket, p), { method: 'DELETE' }); }

const http = { rpc, callFunction, authRequest, upload, signedUrl, remove };

// In the Windows app (desktop/), document calls go to the app's local copy,
// which syncs with the server; sign-in, functions and files stay online.
// The page keeps the session and hands the app a fresh token for its syncs.
let desktop = null;
function desktopTransport(bridge) {
  if (desktop) return desktop;
  const fresh = async () => { await accessToken(); return getSession(); };
  desktop = {
    ...http,
    async rpc(name, args) {
      const out = await bridge.rpc(name, args, await fresh().catch(() => getSession()));
      if (out && out.error) throw new BackendError(out.error.code, out.error.message);
      return out ? out.value : null;
    }
  };
  const tick = () => fresh().then((s) => { if (s) bridge.tick(s); }).catch(() => {});
  setInterval(tick, 30000);
  if (globalThis.addEventListener) globalThis.addEventListener('online', tick);
  onSession((s) => { if (!s) bridge.signedOut(); else bridge.tick(s); });
  tick();
  return desktop;
}

export function transport() {
  if (globalThis.__CRM_TRANSPORT) return globalThis.__CRM_TRANSPORT;
  if (globalThis.__CRM_DESKTOP) return desktopTransport(globalThis.__CRM_DESKTOP);
  return http;
}
