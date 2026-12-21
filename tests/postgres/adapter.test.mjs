// The Postgres stand-in for the Firestore Admin SDK (functions/pg/firestore.js):
// reads, writes, merge/update semantics, field values, queries, batches and
// transactions, against the migrated test database.
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { PgFirestore, Timestamp, FieldValue } = require('../../functions/pg/firestore.js');

const URL = process.env.PG_TEST_URL || 'postgres://postgres@localhost:54329/postgres';
let pool, db;
test.before(async () => {
  pool = new pg.Pool({ connectionString: URL, max: 4 });
  db = new PgFirestore(pool);
  await pool.query('truncate public.users, public.counters, public.service_jobs, public.status_log, public.settings');
});
test.after(async () => pool.end());

test('set, get, missing document', async () => {
  const ref = db.collection('users').doc('u1');
  await ref.set({ role: 'technician', name: 'A', tags: ['x'], nested: { a: 1 } });
  const s = await ref.get();
  assert.equal(s.exists, true);
  assert.equal(s.id, 'u1');
  assert.deepEqual(s.data(), { role: 'technician', name: 'A', tags: ['x'], nested: { a: 1 } });
  assert.equal(s.get('nested.a'), 1);
  const none = await db.collection('users').doc('nope').get();
  assert.equal(none.exists, false);
  assert.equal(none.data(), undefined);
});

test('set replaces; merge deep-merges; update uses field paths', async () => {
  const ref = db.collection('users').doc('u2');
  await ref.set({ a: 1, m: { x: 1, y: 2 } });
  await ref.set({ b: 2 });
  assert.deepEqual((await ref.get()).data(), { b: 2 });
  await ref.set({ m: { x: 1, y: 2 } }, { merge: true });
  await ref.set({ m: { y: 3, z: 4 } }, { merge: true });
  assert.deepEqual((await ref.get()).data(), { b: 2, m: { x: 1, y: 3, z: 4 } });
  await ref.update({ 'm.x': 9, c: 3 });
  assert.deepEqual((await ref.get()).data(), { b: 2, c: 3, m: { x: 9, y: 3, z: 4 } });
  await ref.update({ b: FieldValue.delete() });
  assert.equal((await ref.get()).get('b'), undefined);
});

test('update and create fail like Firestore', async () => {
  await assert.rejects(db.collection('users').doc('ghost').update({ a: 1 }), (e) => e.code === 5);
  const ref = db.collection('users').doc('u3');
  await ref.create({ a: 1 });
  await assert.rejects(ref.create({ a: 2 }), (e) => e.code === 6);
});

test('field values and timestamps', async () => {
  const ref = db.collection('counters').doc('c1');
  await ref.set({ value: FieldValue.increment(1), list: FieldValue.arrayUnion('a', 'b'), at: FieldValue.serverTimestamp() });
  await ref.update({ value: FieldValue.increment(2), list: FieldValue.arrayUnion('b', 'c') });
  await ref.update({ list: FieldValue.arrayRemove('a') });
  const s = await ref.get();
  assert.equal(s.get('value'), 3);
  assert.deepEqual(s.get('list'), ['b', 'c']);
  assert.ok(s.get('at') instanceof Timestamp);
  assert.ok(Math.abs(s.get('at').toMillis() - Date.now()) < 60000);
  const t = Timestamp.fromMillis(1765000000123);
  await ref.update({ due: t });
  assert.equal((await ref.get()).get('due').toMillis(), 1765000000123);
});

test('where == and limit; add makes an id', async () => {
  const c = db.collection('serviceJobs');
  await c.doc('j1').set({ technicianUid: 't1', status: 'assigned', meta: { d: 'Raichur' } });
  await c.doc('j2').set({ technicianUid: 't1', status: 'closed' });
  await c.doc('j3').set({ technicianUid: 't2', status: 'assigned' });
  const added = await c.add({ technicianUid: 't3' });
  assert.equal(added.id.length, 20);
  assert.equal((await c.where('technicianUid', '==', 't1').get()).size, 2);
  assert.equal((await c.where('technicianUid', '==', 't1').where('status', '==', 'assigned').get()).docs[0].id, 'j1');
  assert.equal((await c.where('meta.d', '==', 'Raichur').get()).size, 1);
  assert.equal((await c.where('technicianUid', '==', 't1').limit(1).get()).size, 1);
  assert.equal((await c.where('technicianUid', '==', 'none').get()).empty, true);
});

test('statusLog sub-collection', async () => {
  const log = db.collection('serviceJobs').doc('j1').collection('statusLog');
  await log.doc().set({ status: 'accepted' });
  await log.add({ status: 'closed' });
  assert.equal((await log.get()).size, 2);
  assert.equal((await log.where('status', '==', 'closed').get()).size, 1);
});

test('batch is all or nothing', async () => {
  const b = db.batch();
  b.set(db.collection('settings').doc('s1'), { a: 1 });
  b.update(db.collection('settings').doc('missing'), { a: 1 });
  await assert.rejects(b.commit());
  assert.equal((await db.collection('settings').doc('s1').get()).exists, false);
  const ok = db.batch();
  ok.set(db.collection('settings').doc('s1'), { a: 1 }).set(db.collection('settings').doc('s2'), { a: 2 });
  await ok.commit();
  assert.deepEqual((await db.getAll(db.collection('settings').doc('s1'), db.collection('settings').doc('s2'))).map((s) => s.get('a')), [1, 2]);
});

test('transactions serialise read-modify-write', async () => {
  const ref = db.collection('counters').doc('race');
  await ref.set({ value: 0 });
  await Promise.all(Array.from({ length: 8 }, () => db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    tx.update(ref, { value: s.get('value') + 1 });
  })));
  assert.equal((await ref.get()).get('value'), 8);
});

test('a failed transaction writes nothing', async () => {
  const ref = db.collection('counters').doc('tx-fail');
  await assert.rejects(db.runTransaction(async (tx) => {
    tx.set(ref, { value: 1 });
    throw new Error('stop');
  }));
  assert.equal((await ref.get()).exists, false);
});
