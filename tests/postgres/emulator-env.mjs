// Postgres twin of tests/emulator/env.mjs for workflows.test.mjs: the same
// helpers, but every step runs on the migrated Postgres database and the
// real functions/index.js through functions/pg/runtime.js.
//
// It also serves the two emulator HTTP APIs the workflow tests call:
//   - Auth (phone and email sign-up) - issues test tokens
//   - callable functions (POST /<project>/<region>/<name>) - runtime.call()
// and runs the change-event handlers after every write, as the Functions
// emulator does.
import http from 'node:http';
import pg from 'pg';
import { createRequire } from 'node:module';
import { USERS as BASE_USERS } from '../emulator/env.mjs';
import { toPg } from './runner.mjs';

const require = createRequire(import.meta.url);
const { load } = require('../../functions/pg/runtime.js');
const { Timestamp, decode, tableName } = require('../../functions/pg/firestore.js');

const URL = process.env.PG_TEST_URL || 'postgres://postgres@localhost:54329/postgres';
export const PROJECT = 'demo-pushpak';
export const USERS = BASE_USERS;
export const ROOT = new globalThis.URL('../..', import.meta.url).pathname;

const DAY = 86400000;
export const ts = (ms) => Timestamp.fromMillis(ms);
export const past = (days) => ts(Date.now() - days * DAY);
export const future = (days) => ts(Date.now() + days * DAY);
export function hydrate(v) { return toPg(v); }

const pool = new pg.Pool({ connectionString: URL, max: 6 });
// PG_RUNTIME=bundle runs the exact file deployed as Edge Functions.
const rt = process.env.PG_RUNTIME === 'bundle'
  ? (await import('../../supabase/functions/_shared/crm-runtime.js')).createCrmRuntime({ pool })
  : load({ pool });

// ---- background event processing -----------------------------------------
let draining = Promise.resolve();
const drain = () => (draining = draining.then(() => rt.drain()).catch((e) => console.error('drain', e.message)));
const ticker = setInterval(drain, 150);
ticker.unref();

// ---- test tokens ----------------------------------------------------------
const tokenOf = (claims) => Buffer.from(JSON.stringify(claims)).toString('base64url');
const claimsOf = (idToken) => JSON.parse(Buffer.from(idToken, 'base64url').toString());
const codes = [];

const statusName = (code) => String(code || 'internal').toUpperCase().replace(/-/g, '_');

const server = http.createServer(async (req, res) => {
  const body = await new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b ? JSON.parse(b) : {})); });
  const send = (status, j) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
  const u = new globalThis.URL(req.url, 'http://x');
  try {
    if (u.pathname.endsWith('/accounts:sendVerificationCode')) {
      codes.push({ phoneNumber: body.phoneNumber, code: '123456' });
      return send(200, { sessionInfo: body.phoneNumber });
    }
    if (u.pathname.includes('/emulator/v1/projects/') && u.pathname.endsWith('/verificationCodes')) {
      return send(200, { verificationCodes: codes });
    }
    if (u.pathname.endsWith('/accounts:signInWithPhoneNumber')) {
      const phone = body.sessionInfo;
      const uid = 'ph' + phone.replace(/\D/g, '');
      return send(200, { localId: uid, idToken: tokenOf({ uid, phone_number: phone }) });
    }
    if (u.pathname.endsWith('/accounts:signUp')) {
      const uid = 'em' + Buffer.from(body.email).toString('hex').slice(0, 20);
      return send(200, { localId: uid, idToken: tokenOf({ uid, email: body.email }) });
    }
    const m = u.pathname.match(/^\/[^/]+\/[^/]+\/([A-Za-z_]+)$/);
    if (m && req.method === 'POST') {
      const auth = (req.headers.authorization || '').startsWith('Bearer ')
        ? (() => { const c = claimsOf(req.headers.authorization.slice(7)); return { uid: c.uid, token: c }; })()
        : null;
      try {
        const result = await rt.call(m[1], auth, body.data);
        await drain();
        return send(200, { result: result === undefined ? null : result });
      } catch (e) {
        await drain();
        return send(e.httpsError ? (rt.HTTP_STATUS[e.code] || 500) : 500, { error: { message: e.message, status: statusName(e.httpsError ? e.code : 'internal') } });
      }
    }
    send(404, { error: { message: 'not found ' + u.pathname } });
  } catch (e) { send(500, { error: { message: e.message } }); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
server.unref();
const port = server.address().port;
process.env.FUNCTIONS_EMULATOR_ORIGIN = `http://127.0.0.1:${port}`;
process.env.FIREBASE_AUTH_EMULATOR_HOST = `127.0.0.1:${port}`;

// ---- identities and access ------------------------------------------------
function claimsFor(who, token = {}) {
  if (who === 'anon') return { role: 'anon' };
  const u = USERS[who] || {};
  const c = { role: 'authenticated', sub: who, app_metadata: { uid: who } };
  if (token.email || u.email) c.email = token.email || u.email;
  if (token.phone_number) c.phone = token.phone_number.replace('+', '');
  return c;
}

async function as(claims, fn) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${claims.role === 'anon' ? 'anon' : claims.role === 'service_role' ? 'service_role' : 'authenticated'}`);
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally { c.release(); }
}

export async function makeEnv() {
  const env = {
    async clearFirestore() {
      const { rows } = await pool.query("select tablename from pg_tables where schemaname = 'public'");
      for (const t of rows) await pool.query(`truncate public."${t.tablename}"`);
      await pool.query('truncate app.doc_events');
    },
    async cleanup() { clearInterval(ticker); await draining; server.close(); await pool.end(); },
    authenticatedContext: (uid, token = {}) => ({ firestore: () => claimsFor(uid, token) }),
    unauthenticatedContext: () => ({ firestore: () => claimsFor('anon') })
  };
  return env;
}

export function dbAs(env, who, token = {}) { return claimsFor(who, token); }

const split = (p) => { const s = p.split('/'); return { coll: s.slice(0, -1).join('/'), id: s.at(-1) }; };

export async function attempt(claims, op, target, data) {
  if (op === 'list') {
    const [coll, ...conds] = target;
    const vals = []; let where = '';
    for (const [f, o, v] of conds) {
      if (o !== '==') throw new Error('list op ' + o);
      vals.push(JSON.stringify(toPg(v))); where += ` and data -> '${f}' = $${vals.length}::jsonb`;
    }
    const q = `select count(*)::int n from public."${tableName(coll)}" where true${where}`;
    const mine = await as(claims, async (c) => (await c.query(q, vals)).rows[0].n);
    const all = await as({ role: 'service_role' }, async (c) => (await c.query(q, vals)).rows[0].n);
    if (mine < all) throw Object.assign(new Error('permission-denied'), { denied: true });
    return { size: mine };
  }
  const isColl = op === 'add';
  const { coll, id } = isColl ? { coll: target, id: null } : split(target);
  const pgOp = { get: 'get', create: 'set', set: 'set', merge: 'merge', update: 'update', delete: 'delete', add: 'create' }[op];
  try {
    const out = await as(claims, async (c) => (pgOp === 'get'
      ? (await c.query('select app.doc_get($1, $2) r', [coll, id])).rows[0].r
      : (await c.query('select app.doc_write($1, $2, $3, $4) r', [coll, id, pgOp, toPg(data || {})])).rows[0].r));
    if (pgOp !== 'get') await drain();
    return out;
  } catch (e) {
    if (e.code === '42501') e.denied = true;
    throw e;
  }
}

export async function assertSucceeds(p) { return p; }
export async function assertFails(p) {
  try { await p; } catch (e) {
    if (e.denied) return e;
    throw new Error('expected permission-denied, got: ' + e.message);
  }
  throw new Error('expected permission-denied, but it was allowed');
}

// ---- admin helpers --------------------------------------------------------
export async function adminGet(env, p) {
  await draining;
  const s = await rt.db.doc(p).get();
  return s.exists ? s.data() : null;
}
export async function adminQuery(env, coll, ...conds) {
  await draining;
  let q = rt.db.collection(coll);
  for (const c of conds) q = q.where(...c);
  return (await q.get()).docs.map((d) => ({ id: d.id, ...d.data() }));
}
export async function adminSet(env, p, data, merge = false) {
  await rt.db.doc(p).set(data, merge ? { merge: true } : undefined);
  await drain();
}
export { decode };
