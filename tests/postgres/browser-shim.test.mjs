// The browser's Firebase stand-ins (assets/db/*.js) against the migrated
// Postgres database: the same api.* functions the REST API exposes, called
// as a chosen user, so the access rules apply exactly as in production.
import test from 'node:test';
import assert from 'node:assert';
import pg from 'pg';
import { createRequire } from 'node:module';
import { seedDocs } from '../emulator/env.mjs';
import { toPg } from './runner.mjs';
import { BackendError, codeForPg } from '../../assets/db/transport.js';
import * as fs from '../../assets/db/firebase-firestore.js';
import { initializeApp } from '../../assets/db/firebase-app.js';
import { getFunctions, httpsCallable } from '../../assets/db/firebase-functions.js';

const require = createRequire(import.meta.url);
const { load } = require('../../functions/pg/runtime.js');
const URL = process.env.PG_TEST_URL || 'postgres://postgres@localhost:54329/postgres';
const tableName = (c) => c.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

const pool = new pg.Pool({ connectionString: URL, max: 4 });
const rt = load({ pool });
let who = 'sa';
const claimsFor = (u) => (u === 'anon' ? { role: 'anon' } : { role: 'authenticated', sub: u, app_metadata: { uid: u } });
const calls = [];

// Before each rpc: an optional hook (used to simulate another user's write
// landing in the middle of a transaction).
let beforeRpc = null;
globalThis.__CRM_TRANSPORT = {
  async rpc(name, args) {
    calls.push(name);
    if (beforeRpc) await beforeRpc(name, args);
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query(`set local role ${who === 'anon' ? 'anon' : 'authenticated'}`);
      await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claimsFor(who))]);
      const keys = Object.keys(args);
      const sql = `select api.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
      const { rows } = await c.query(sql, keys.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k])));
      await c.query('commit');
      return rows[0].r;
    } catch (e) {
      await c.query('rollback').catch(() => {});
      throw new BackendError(codeForPg(e.code, e.message), e.message);
    } finally { c.release(); }
  },
  async callFunction(name, data) {
    const auth = who === 'anon' ? null : { uid: who, token: claimsFor(who) };
    try { return await rt.call(name, auth, data); } catch (e) {
      throw new BackendError('functions/' + (e.httpsError ? e.code : 'internal'), e.message);
    } finally { await rt.drain().catch(() => {}); }
  }
};

const app = initializeApp({});
const db = fs.getFirestore(app);
const as = (u) => { who = u; };

test.before(async () => {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const { rows: tabs } = await c.query("select tablename from pg_tables where schemaname = 'public'");
    for (const t of tabs) await c.query(`truncate public."${t.tablename}"`);
    await c.query('truncate app.doc_events');
    for (const [p, data] of Object.entries(seedDocs())) {
      const s = p.split('/');
      await c.query(`insert into public."${tableName(s[0])}" (id, data) values ($1, $2)`, [s[1], toPg(data)]);
    }
    await c.query('commit');
  } finally { c.release(); }
});
test.after(async () => { await pool.end(); });

test.describe('browser stand-ins on Postgres', () => {
  test('getDoc returns the document, its id and Timestamps', async () => {
    as('sa');
    const ref = fs.doc(db, 'brands', 'mw');
    await fs.setDoc(ref, { name: 'MakWell', createdAt: fs.serverTimestamp(), launched: new Date('2024-01-02T03:04:05.678Z') });
    const snap = await fs.getDoc(ref);
    assert.ok(snap.exists());
    assert.strictEqual(snap.id, 'mw');
    assert.strictEqual(snap.get('name'), 'MakWell');
    assert.ok(snap.data().createdAt instanceof fs.Timestamp);
    assert.ok(Math.abs(snap.data().createdAt.toMillis() - Date.now()) < 60000);
    assert.strictEqual(snap.data().launched.toDate().toISOString(), '2024-01-02T03:04:05.678Z');
    const missing = await fs.getDoc(fs.doc(db, 'brands/none'));
    assert.strictEqual(missing.exists(), false);
    assert.strictEqual(missing.data(), undefined);
  });

  test('a read the rules refuse fails with permission-denied', async () => {
    as('sc2');
    await assert.rejects(fs.getDoc(fs.doc(db, 'centerRequests', 'cr1')), (e) => e.code === 'permission-denied');
    as('anon');
    await assert.rejects(fs.getDoc(fs.doc(db, 'users', 'sa')), (e) => e.code === 'permission-denied');
  });

  test('getDocs returns only what the caller may read, filtered, ordered and limited', async () => {
    as('sc2');
    const mine = await fs.getDocs(fs.query(fs.collection(db, 'centerRequests'), fs.where('serviceCenterUid', '==', 'sc2')));
    assert.deepStrictEqual(mine.docs.map((d) => d.id).sort(), ['cr2', 'cr3', 'crK']);
    const all = await fs.getDocs(fs.collection(db, 'centerRequests'));
    assert.ok(all.docs.every((d) => d.data().serviceCenterUid === 'sc2'), 'other centers\' tickets stay hidden');
    as('sa');
    const open = await fs.getDocs(fs.query(fs.collection(db, 'centerRequests'),
      fs.where('status', 'in', ['new', 'assigned']), fs.where('serviceCenterUid', 'not-in', ['scOff']),
      fs.orderBy('requestId', 'desc'), fs.limit(3)));
    assert.deepStrictEqual(open.docs.map((d) => d.get('requestId')), ['PE-CR-K', 'PE-CR-A', 'PE-CR-2']);
    assert.strictEqual(open.size, 3);
    assert.strictEqual(open.empty, false);
    const byId = await fs.getDocs(fs.query(fs.collection(db, 'centerRequests'), fs.where(fs.documentId(), 'in', ['cr1', 'cr2'])));
    assert.deepStrictEqual(byId.docs.map((d) => d.id), ['cr1', 'cr2']);
    const notClosed = await fs.getDocs(fs.query(fs.collection(db, 'centerRequests'), fs.where('status', '!=', 'closed')));
    assert.ok(notClosed.docs.length && notClosed.docs.every((d) => d.get('status') !== 'closed'));
  });

  test('getCountFromServer counts what the caller may read', async () => {
    as('sa');
    const n = await fs.getCountFromServer(fs.query(fs.collection(db, 'centerRequests'), fs.where('status', '==', 'new')));
    assert.strictEqual(n.data().count, 4);
  });

  test('addDoc, updateDoc (field paths, increment, arrayUnion/Remove, deleteField) and deleteDoc', async () => {
    as('sa');
    const ref = await fs.addDoc(fs.collection(db, 'brands'), { name: 'Skevia', tags: ['a'], stats: { views: 1 }, note: 'x' });
    assert.strictEqual(ref.id.length, 20);
    await fs.updateDoc(ref, { 'stats.views': fs.increment(2), tags: fs.arrayUnion('b', 'a'), note: fs.deleteField() });
    await fs.updateDoc(ref, 'tags', fs.arrayRemove('a'), 'stats.likes', 5);
    const d = (await fs.getDoc(ref)).data();
    assert.deepStrictEqual(d.stats, { views: 3, likes: 5 });
    assert.deepStrictEqual(d.tags, ['b']);
    assert.ok(!('note' in d));
    await fs.setDoc(ref, { extra: true }, { merge: true });
    assert.strictEqual((await fs.getDoc(ref)).get('name'), 'Skevia');
    await fs.deleteDoc(ref);
    assert.strictEqual((await fs.getDoc(ref)).exists(), false);
    await assert.rejects(fs.updateDoc(fs.doc(db, 'brands', 'nope'), { a: 1 }), (e) => e.code === 'not-found');
  });

  test('writes the rules refuse fail and change nothing', async () => {
    as('d1');
    await assert.rejects(fs.setDoc(fs.doc(db, 'brands', 'mw'), { name: 'hacked' }), (e) => e.code === 'permission-denied');
    as('sa');
    assert.strictEqual((await fs.getDoc(fs.doc(db, 'brands', 'mw'))).get('name'), 'MakWell');
  });

  test('writeBatch is all or nothing', async () => {
    as('sa');
    const b = fs.writeBatch(db);
    b.set(fs.doc(db, 'brands', 'b1'), { name: 'one' });
    b.set(fs.doc(db, 'brands', 'b2'), { name: 'two' });
    await b.commit();
    assert.strictEqual((await fs.getDoc(fs.doc(db, 'brands', 'b2'))).get('name'), 'two');
    as('wh');
    const bad = fs.writeBatch(db);
    bad.update(fs.doc(db, 'brands', 'b1'), { name: 'changed' });
    bad.set(fs.doc(db, 'users', 'sa'), { role: 'customer' }); // not allowed
    await assert.rejects(bad.commit(), (e) => e.code === 'permission-denied');
    as('sa');
    assert.strictEqual((await fs.getDoc(fs.doc(db, 'brands', 'b1'))).get('name'), 'one');
  });

  test('runTransaction retries when a document it read changes before commit', async () => {
    as('sa');
    const ref = fs.doc(db, 'brands', 'tx');
    await fs.setDoc(ref, { n: 0 });
    let attempts = 0; let interfered = false;
    beforeRpc = async (name) => {
      if (name === 'doc_batch' && !interfered) {
        interfered = true; // another user adds 10 between our read and our write
        await pool.query("update public.brands set data = jsonb_set(data, '{n}', to_jsonb((data->>'n')::int + 10)) where id = 'tx'");
      }
    };
    try {
      const out = await fs.runTransaction(db, async (tx) => {
        attempts++;
        const s = await tx.get(ref);
        tx.update(ref, { n: s.get('n') + 1 });
        return s.get('n') + 1;
      });
      assert.strictEqual(attempts, 2);
      assert.strictEqual(out, 11);
      assert.strictEqual((await fs.getDoc(ref)).get('n'), 11, 'no update lost');
    } finally { beforeRpc = null; }
  });

  test('statusLog sub-collections read and write under their parent', async () => {
    as('t1');
    const log = fs.collection(db, 'centerRequests', 'cr1', 'statusLog');
    assert.strictEqual(log.path, 'centerRequests/cr1/statusLog');
    as('sa');
    await fs.setDoc(fs.doc(log, 'e1'), { status: 'assigned', at: fs.serverTimestamp() });
    as('t1');
    const snap = await fs.getDocs(fs.query(log, fs.limit(30)));
    assert.deepStrictEqual(snap.docs.map((d) => d.id), ['e1']);
    as('sc2');
    assert.strictEqual((await fs.getDocs(log)).size, 0, 'another center sees no entries');
  });

  test('onSnapshot reports added, then modified (own writes marked pending) and removed', async () => {
    as('sa');
    const events = [];
    const q = fs.query(fs.collection(db, 'brands'), fs.where('group', '==', 'live'));
    await fs.setDoc(fs.doc(db, 'brands', 'l1'), { group: 'live', v: 1 });
    let resolve; let wait = new Promise((r) => (resolve = r));
    const stop = fs.onSnapshot(q, (s) => { events.push(s.docChanges().map((c) => [c.type, c.doc.id, c.doc.metadata.hasPendingWrites])); resolve(); });
    await wait;
    wait = new Promise((r) => (resolve = r));
    await fs.updateDoc(fs.doc(db, 'brands', 'l1'), { v: 2 });
    await wait;
    wait = new Promise((r) => (resolve = r));
    await fs.deleteDoc(fs.doc(db, 'brands', 'l1'));
    await wait;
    stop();
    assert.deepStrictEqual(events, [[['added', 'l1', false]], [['modified', 'l1', true]], [['removed', 'l1', false]]]);
  });

  test('httpsCallable posts to the server functions and keeps Firebase error codes', async () => {
    as('sa');
    const fns = getFunctions(app, 'asia-south1');
    await assert.rejects(httpsCallable(fns, 'noSuchFunction')({}), (e) => e.code === 'functions/not-found');
  });

  test('unsupported operators are refused before reaching the database', () => {
    assert.throws(() => fs.where('a', '=~', 1), /Unsupported/);
  });
});
