// Runs functions/index.js on Supabase instead of Firebase, unchanged.
//
// load() hands index.js stand-ins for the Firebase modules it requires:
//   firebase-functions/v2/firestore|https|scheduler -> a registry of handlers
//   firebase-admin/firestore                         -> PgFirestore (pg/firestore.js)
//   firebase-admin/auth                              -> switches Supabase sign-ins on/off
//   firebase-admin/storage                           -> looks up Supabase Storage objects
// and returns { dispatch(event), call(name, auth, data), schedule(name), handlers }.
// The `events`, `call` and `cron` Edge Functions are thin wrappers around these.
'use strict';
const Module = require('module');
const path = require('path');
const { PgFirestore, Timestamp, FieldValue, DocRef, DocSnapshot } = require('./firestore');

class HttpsError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details; this.httpsError = true; }
}

// Firebase callable error codes -> HTTP status (as the Firebase client expects them).
const HTTP_STATUS = {
  'invalid-argument': 400, 'failed-precondition': 400, 'out-of-range': 400, unauthenticated: 401,
  'permission-denied': 403, 'not-found': 404, 'already-exists': 409, aborted: 409,
  'resource-exhausted': 429, cancelled: 499, unavailable: 503, 'deadline-exceeded': 504, internal: 500, unknown: 500
};

function makeRegistry() {
  const handlers = [];
  const trigger = (type, withAuth) => (opts, handler) => {
    const o = typeof opts === 'string' ? { document: opts } : opts;
    const h = { kind: 'firestore', type, withAuth, document: o.document, handler };
    handlers.push(h);
    return h;
  };
  const firestore = {
    onDocumentCreated: trigger('created', false),
    onDocumentCreatedWithAuthContext: trigger('created', true),
    onDocumentUpdated: trigger('updated', false),
    onDocumentUpdatedWithAuthContext: trigger('updated', true),
    onDocumentDeleted: trigger('deleted', false),
    onDocumentDeletedWithAuthContext: trigger('deleted', true),
    onDocumentWritten: trigger('written', false),
    onDocumentWrittenWithAuthContext: trigger('written', true)
  };
  const https = {
    HttpsError,
    onCall: (opts, handler) => { const h = { kind: 'call', handler: handler || opts }; handlers.push(h); return h; }
  };
  const scheduler = {
    onSchedule: (opts, handler) => { const h = { kind: 'schedule', schedule: opts.schedule || opts, timeZone: opts.timeZone, handler }; handlers.push(h); return h; }
  };
  return { handlers, firestore, https, scheduler };
}

// 'serviceJobs/{jobId}' -> { coll: 'serviceJobs', param: 'jobId' }
function parsePattern(doc) {
  const m = String(doc).match(/^([A-Za-z]+)\/\{([A-Za-z]+)\}$/);
  if (!m) throw new Error('unsupported trigger path ' + doc);
  return { coll: m[1], param: m[2] };
}

// Node: hand index.js the stand-ins through a require hook.
function requireIndex(modules, indexPath = path.join(__dirname, '..', 'index.js')) {
  const orig = Module._load;
  const resolved = require.resolve(indexPath);
  delete require.cache[resolved];
  // The hook stays installed: handlers require some modules lazily.
  Module._load = function (request, parent, ...rest) {
    if (Object.prototype.hasOwnProperty.call(modules, request)) return modules[request];
    return orig.call(this, request, parent, ...rest);
  };
  return require(resolved);
}

function load(opts = {}) {
  return createRuntime({ ...opts, loadIndex: opts.loadIndex || ((modules) => requireIndex(modules, opts.indexPath)) });
}

// loadIndex(modules) must evaluate functions/index.js with `modules` standing
// in for the Firebase packages and return its exports (Node: requireIndex;
// the Edge Function bundle: see pg/edge-entry.js).
function createRuntime({ pool, loadIndex, adminAuth, storage }) {
  const db = new PgFirestore(pool);
  const reg = makeRegistry();
  const authShim = {
    // Switching an account off: Supabase bans the sign-in and ends its sessions.
    getAuth: () => ({
      updateUser: async (uid, { disabled }) => {
        if (adminAuth) return adminAuth.setDisabled(uid, disabled);
        await pool.query(
          "update auth.users set banned_until = case when $2 then 'infinity'::timestamptz else null end " +
          "where id::text = $1 or raw_app_meta_data ->> 'uid' = $1", [uid, !!disabled]);
      },
      revokeRefreshTokens: async (uid) => {
        if (adminAuth) return adminAuth.revokeSessions(uid);
        await pool.query(
          'delete from auth.sessions where user_id in (select id from auth.users where id::text = $1 or raw_app_meta_data ->> \'uid\' = $1)', [uid]);
      }
    })
  };
  const storageShim = {
    getStorage: () => ({
      bucket: (name) => ({
        file: (p) => ({
          exists: async () => {
            if (storage) return [await storage.exists(name, p)];
            const { rows } = await pool.query('select 1 from storage.objects where bucket_id = $1 and name = $2', [name || 'uploads', p]);
            return [rows.length > 0];
          }
        })
      })
    })
  };
  const modules = {
    'firebase-functions/v2/firestore': reg.firestore,
    'firebase-functions/v2/https': reg.https,
    'firebase-functions/v2/scheduler': reg.scheduler,
    'firebase-admin/app': { initializeApp() {} },
    'firebase-admin/firestore': { getFirestore: () => db, FieldValue, Timestamp },
    'firebase-admin/auth': authShim,
    'firebase-admin/storage': storageShim
  };
  const exportsObj = loadIndex(modules);
  const byName = new Map(Object.entries(exportsObj));
  const nameOf = new Map([...byName].map(([n, h]) => [h, n]));
  for (const h of reg.handlers) { h.name = nameOf.get(h); if (h.kind === 'firestore') Object.assign(h, parsePattern(h.document)); }

  const snap = (coll, id, data) => new DocSnapshot(new DocRef(db, coll, id), data == null ? null : data);

  // ev: a row of app.doc_events
  async function dispatch(ev) {
    const before = snap(ev.collection, ev.doc_id, ev.before);
    const after = snap(ev.collection, ev.doc_id, ev.after);
    const matches = reg.handlers.filter((h) => h.kind === 'firestore' && h.coll === ev.collection
      && (h.type === 'written' || h.type === ev.kind));
    const errors = [];
    for (const h of matches) {
      const event = {
        params: { [h.param]: ev.doc_id },
        data: h.type === 'created' ? after : h.type === 'deleted' ? before : { before, after },
        authId: ev.auth_uid || undefined,
        authType: ev.auth_uid ? 'app_user' : 'unauthenticated',
        time: new Date(ev.created_at || Date.now()).toISOString()
      };
      try { await h.handler(event); } catch (e) { errors.push(`${h.name}: ${e && e.message}`); }
    }
    return { ran: matches.map((h) => h.name), errors };
  }

  // auth: { uid, token } or null
  async function call(name, auth, data, rawRequest) {
    const h = byName.get(name);
    if (!h || h.kind !== 'call') throw new HttpsError('not-found', 'Unknown function ' + name);
    return h.handler({ auth: auth || undefined, data, rawRequest });
  }

  async function schedule(name, scheduleTime = new Date().toISOString()) {
    const h = byName.get(name);
    if (!h || h.kind !== 'schedule') throw new Error('Unknown schedule ' + name);
    return h.handler({ scheduleTime });
  }

  // Runs pending events until none are left (tests, and the sweep).
  async function drain({ maxRounds = 50 } = {}) {
    const ran = [];
    for (let round = 0; round < maxRounds; round++) {
      const { rows } = await pool.query('select * from app.claim_doc_events(50)');
      if (!rows.length) return ran;
      for (const ev of rows) {
        const r = await dispatch(ev);
        ran.push(...r.ran);
        await pool.query('select app.finish_doc_event($1, $2)', [ev.id, r.errors.length ? r.errors.join('; ') : null]);
      }
    }
    throw new Error('events still pending after ' + maxRounds + ' rounds (a handler loop?)');
  }

  return { db, handlers: reg.handlers, exports: exportsObj, dispatch, call, schedule, drain, HttpsError, HTTP_STATUS };
}

module.exports = { load, createRuntime, HttpsError, HTTP_STATUS };
