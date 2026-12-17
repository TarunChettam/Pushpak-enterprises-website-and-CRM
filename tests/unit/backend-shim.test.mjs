// assets/db: the browser's Firebase stand-ins talking to Supabase over
// fetch. A fake Supabase (Auth, REST, Functions, Storage) checks what is
// sent and answers like the real one. The database side is tested on a
// real Postgres in tests/postgres/browser-shim.test.mjs.
import test from 'node:test';
import assert from 'node:assert';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
globalThis.CRM_BACKEND = { url: 'https://proj.supabase.co/', anonKey: 'anon-key' };

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => `h.${b64(claims)}.s`;
const sessionFor = (sub, extra = {}, ttl = 3600) => ({
  access_token: jwt({ sub, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + ttl, ...extra }),
  refresh_token: 'r-' + sub, expires_in: ttl, user: { id: sub, email: extra.email, phone: extra.phone, app_metadata: extra.app_metadata || {} }
});

const sent = [];
let reply = () => ({ status: 404, body: { message: 'unhandled' } });
globalThis.fetch = async (url, init = {}) => {
  const req = { url, method: init.method || 'GET', headers: init.headers || {}, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body };
  sent.push(req);
  const { status = 200, body = null } = reply(req) || {};
  return { ok: status < 400, status, statusText: 'x', text: async () => (body == null ? '' : JSON.stringify(body)) };
};

const { initializeApp, deleteApp } = await import('../../assets/db/firebase-app.js');
const auth$ = await import('../../assets/db/firebase-auth.js');
const fs = await import('../../assets/db/firebase-firestore.js');
const { getFunctions, httpsCallable } = await import('../../assets/db/firebase-functions.js');
const st = await import('../../assets/db/firebase-storage.js');

const app = initializeApp({ apiKey: 'ignored' });
const auth = auth$.getAuth(app);

test.describe('assets/db over a fake Supabase', () => {
  test.beforeEach(() => { sent.length = 0; });

  test('email sign-in keeps the session, keeps the old Firebase uid, and signs out', async () => {
    reply = (r) => (r.url.endsWith('/auth/v1/token?grant_type=password')
      ? (r.body.password === 'right' ? { body: sessionFor('uuid-1', { email: 'sa@pe.test', app_metadata: { uid: 'fbUid1' } }) }
        : { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid login credentials' } })
      : { status: 204 });
    const seen = [];
    const off = auth$.onAuthStateChanged(auth, (u) => seen.push(u && u.uid));
    await new Promise((r) => setTimeout(r, 0));
    await assert.rejects(auth$.signInWithEmailAndPassword(auth, 'sa@pe.test', 'wrong'), (e) => e.code === 'auth/invalid-credential');
    const cred = await auth$.signInWithEmailAndPassword(auth, 'sa@pe.test', 'right');
    assert.strictEqual(cred.user.uid, 'fbUid1');
    assert.strictEqual(auth.currentUser.email, 'sa@pe.test');
    assert.ok(mem.get('makwell-crm-session'), 'session saved for other pages and tabs');
    assert.strictEqual(sent[1].headers.apikey, 'anon-key');
    await auth$.signOut(auth);
    assert.strictEqual(auth.currentUser, null);
    assert.ok(sent.some((r) => r.url.includes('/auth/v1/logout')));
    off();
    assert.deepStrictEqual(seen, [null, 'fbUid1', null]);
  });

  test('phone sign-in sends a code, confirms it and exposes phone_number like Firebase', async () => {
    reply = (r) => {
      if (r.url.endsWith('/auth/v1/otp')) return { body: {} };
      if (r.url.endsWith('/auth/v1/verify')) {
        return r.body.token === '123456' ? { body: sessionFor('uuid-c', { phone: '919000000001' }) }
          : { status: 403, body: { error_code: 'otp_expired', msg: 'Token has expired or is invalid' } };
      }
      return { status: 204 };
    };
    const conf = await auth$.signInWithPhoneNumber(auth, '+91 90000 00001', new auth$.RecaptchaVerifier(auth, 'recaptcha', { size: 'invisible' }));
    assert.deepStrictEqual(sent[0].body, { phone: '919000000001' });
    await assert.rejects(conf.confirm('000000'), (e) => e.code === 'auth/code-expired');
    const cred = await conf.confirm('123456');
    assert.strictEqual(cred.user.uid, 'uuid-c');
    assert.strictEqual(cred.user.phoneNumber, '+919000000001');
    const t = await cred.user.getIdTokenResult();
    assert.strictEqual(t.claims.phone_number, '+919000000001');
    await auth$.signOut(auth);
  });

  test('a second app creates an account without signing the admin out', async () => {
    reply = (r) => (r.url.endsWith('password') ? { body: sessionFor('admin', { email: 'sa@pe.test' }) }
      : r.url.endsWith('/auth/v1/signup') ? (r.body.email === 'taken@pe.test' ? { status: 422, body: { code: 'user_already_exists', msg: 'User already registered' } }
        : { body: sessionFor('new-uid', { email: r.body.email }) })
      : { status: 204 });
    await auth$.signInWithEmailAndPassword(auth, 'sa@pe.test', 'x');
    const second = initializeApp({}, 'Secondary');
    const sAuth = auth$.getAuth(second);
    const cred = await auth$.createUserWithEmailAndPassword(sAuth, 'tech@pe.test', 'secret1');
    assert.strictEqual(cred.user.uid, 'new-uid');
    await assert.rejects(auth$.createUserWithEmailAndPassword(sAuth, 'taken@pe.test', 'secret1'), (e) => e.code === 'auth/email-already-in-use');
    sent.length = 0;
    await auth$.signOut(sAuth);
    await deleteApp(second);
    assert.strictEqual(sent.length, 0, 'the second app never logs the admin\'s session out');
    assert.strictEqual(auth.currentUser.uid, 'admin');
  });

  test('document calls go to the api schema with the user\'s token; errors keep Firestore codes', async () => {
    reply = (r) => {
      if (r.url.endsWith('/rest/v1/rpc/doc_get')) return r.body.id === 'locked' ? { status: 403, body: { code: '42501', message: 'permission-denied' } } : { body: { id: r.body.id, exists: true, data: { at: { $ts: '2026-01-02T03:04:05.123456Z' } } } };
      if (r.url.endsWith('/rest/v1/rpc/doc_query')) return { body: [{ id: 'a', data: { n: 1 } }] };
      return { body: [] };
    };
    const db = fs.getFirestore(app);
    const snap = await fs.getDoc(fs.doc(db, 'serviceJobs', 'j1'));
    const req = sent[0];
    assert.strictEqual(req.headers['Content-Profile'], 'api');
    assert.strictEqual(req.headers.Authorization, 'Bearer ' + JSON.parse(mem.get('makwell-crm-session')).access_token);
    assert.deepStrictEqual(req.body, { collection: 'serviceJobs', id: 'j1' });
    assert.strictEqual(snap.data().at.toDate().toISOString(), '2026-01-02T03:04:05.123Z');
    assert.strictEqual(snap.data().at.nanoseconds, 123456000);
    await assert.rejects(fs.getDoc(fs.doc(db, 'serviceJobs', 'locked')), (e) => e.code === 'permission-denied');
    await fs.getDocs(fs.query(fs.collection(db, 'serviceJobs'), fs.where('createdAt', '>=', fs.Timestamp.fromMillis(0)), fs.orderBy('createdAt', 'desc'), fs.limit(5)));
    assert.deepStrictEqual(sent.at(-1).body, { collection: 'serviceJobs', filters: [['createdAt', '>=', { $ts: '1970-01-01T00:00:00.000000Z' }]], order_by: [['createdAt', 'desc']], max_rows: 5, count_only: false });
    await fs.setDoc(fs.doc(db, 'serviceJobs', 'j1'), { status: 'open', at: fs.serverTimestamp(), skip: undefined }, { merge: true });
    assert.deepStrictEqual(sent.at(-1).body, { collection: 'serviceJobs', id: 'j1', op: 'merge', data: { status: 'open', at: { $op: 'serverTimestamp' } } });
  });

  test('an expired token is refreshed before the call', async () => {
    const old = sessionFor('admin', { email: 'sa@pe.test' }, -10);
    mem.set('makwell-crm-session', JSON.stringify({ ...old, expires_at: Math.floor(Date.now() / 1000) - 10 }));
    // reload the session the way a fresh page would
    const fresh = sessionFor('admin', { email: 'sa@pe.test' });
    reply = (r) => (r.url.includes('grant_type=refresh_token') ? { body: fresh } : { body: { id: 'x', exists: false, data: null } });
    const { setSession } = await import('../../assets/db/transport.js');
    setSession(JSON.parse(mem.get('makwell-crm-session')));
    await fs.getDoc(fs.doc(fs.getFirestore(app), 'brands', 'x'));
    assert.ok(sent[0].url.includes('grant_type=refresh_token'));
    assert.deepStrictEqual(sent[0].body, { refresh_token: 'r-admin' });
    assert.strictEqual(sent[1].headers.Authorization, 'Bearer ' + fresh.access_token);
  });

  test('callable functions post {data} and map errors to functions/<code>', async () => {
    reply = (r) => (r.url.endsWith('/functions/v1/crm-call/lookupTicket')
      ? (r.body.data.id === 'bad' ? { status: 403, body: { error: { message: 'That is a staff account', status: 'PERMISSION_DENIED' } } } : { body: { result: { ok: 1 } } })
      : { status: 404, body: {} });
    const call = httpsCallable(getFunctions(app, 'asia-south1'), 'lookupTicket');
    assert.deepStrictEqual(await call({ id: 'good' }), { data: { ok: 1 } });
    await assert.rejects(call({ id: 'bad' }), (e) => e.code === 'functions/permission-denied' && e.message === 'That is a staff account');
  });

  test('storage: create first, overwrite only on a taken path, ten-year signed links', async () => {
    let n = 0;
    reply = (r) => {
      if (r.url.includes('/storage/v1/object/sign/')) return { body: { signedURL: '/object/sign/uploads/claims/t1/a.jpg?token=abc' } };
      if (r.url.includes('/storage/v1/object/uploads/')) return n++ === 0 ? { status: 400, body: { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' } } : { body: { Key: 'x' } };
      return { status: 404, body: {} };
    };
    const s = st.getStorage(app);
    const r = st.ref(s, 'claims/t1/a.jpg');
    await st.uploadBytes(r, new Blob(['x'], { type: 'image/jpeg' }));
    assert.strictEqual(sent[0].headers['x-upsert'], 'false');
    assert.strictEqual(sent[1].headers['x-upsert'], 'true');
    assert.strictEqual(sent[0].headers['Content-Type'], 'image/jpeg');
    const url = await st.getDownloadURL(r);
    assert.strictEqual(url, 'https://proj.supabase.co/storage/v1/object/sign/uploads/claims/t1/a.jpg?token=abc');
    assert.strictEqual(sent[2].body.expiresIn, 10 * 365 * 24 * 3600);
    reply = () => ({ status: 403, body: { statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' } });
    await assert.rejects(st.uploadBytes(st.ref(s, 'claims/t2/b.jpg'), new Blob(['x'])), (e) => e.code === 'storage/unauthorized');
  });
});
