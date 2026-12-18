// The Windows app's offline copy and sync (desktop/src) against the migrated
// Postgres database. Each "PC" is a SQLite copy (node:sqlite here; the app
// uses an encrypted better-sqlite3) signed in as a test user. Going offline
// = every server call fails with 'unavailable'.
import test from 'node:test';
import assert from 'node:assert';
import pg from 'pg';
import { DatabaseSync } from 'node:sqlite';
import { seedDocs } from '../emulator/env.mjs';
import { toPg } from '../postgres/runner.mjs';
import { LocalStore, applyOp } from '../../desktop/src/local-store.js';
import { SyncEngine } from '../../desktop/src/sync.js';
import { createRouter } from '../../desktop/src/router.js';

const URL = process.env.PG_TEST_URL || 'postgres://postgres@localhost:54329/postgres';
const tableName = (c) => c.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const PG_CODES = { 42501: 'permission-denied', 23505: 'already-exists', P0002: 'not-found', 40001: 'aborted', 22023: 'invalid-argument' };
const pool = new pg.Pool({ connectionString: URL, max: 4 });
const claimsFor = (u) => ({ role: 'authenticated', sub: u, app_metadata: { uid: u } });

async function call(who, name, args) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query('set local role authenticated');
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claimsFor(who))]);
    const keys = Object.keys(args);
    const { rows } = await c.query(`select api.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`,
      keys.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k])));
    await c.query('commit');
    return rows[0].r;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw Object.assign(new Error(e.message), { code: PG_CODES[e.code] || e.code || 'unknown' });
  } finally { c.release(); }
}

// A PC signed in as `who`.
function pc(who, collections) {
  const state = { online: true };
  const remote = { rpc: async (name, args) => { if (!state.online) throw Object.assign(new Error('offline'), { code: 'unavailable' }); return call(who, name, args); } };
  const store = new LocalStore(new DatabaseSync(':memory:'));
  const engine = new SyncEngine({ store, remote, collections });
  const rpc = createRouter({ store, remote, engine, isOnline: () => state.online });
  return { state, store, engine, rpc };
}
const serverDoc = async (coll, id) => (await pool.query(`select data from public."${tableName(coll)}" where id = $1`, [id])).rows[0]?.data;

test.before(async () => {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const { rows: tabs } = await c.query("select tablename from pg_tables where schemaname = 'public'");
    for (const t of tabs) await c.query(`truncate public."${t.tablename}"`);
    await c.query('truncate app.doc_events, app.doc_tombstones');
    for (const [p, data] of Object.entries(seedDocs())) {
      const s = p.split('/');
      await c.query(`insert into public."${tableName(s[0])}" (id, data) values ($1, $2)`, [s[1], toPg(data)]);
    }
    await c.query('commit');
  } finally { c.release(); }
});
test.after(() => pool.end());

test.describe('offline Windows app: local copy and sync', () => {
  test('the first sync copies only what the user may read', async () => {
    const a = pc('sc1', ['centerRequests', 'serviceJobs', 'statusLog']);
    await a.engine.sync();
    const mine = a.store.ids('centerRequests').sort();
    assert.ok(mine.includes('cr1') && mine.includes('crA'));
    assert.ok(!mine.includes('cr2') && !mine.includes('crK'), 'another center\'s tickets never reach this PC');
  });

  test('offline: a job change is saved on the PC, shows at once, and uploads when back online', async () => {
    const t = pc('t1', ['serviceJobs']);
    await t.engine.sync();
    t.state.online = false;
    await t.rpc('doc_write', { collection: 'serviceJobs', id: 'j1', op: 'update', data: { visitNote: 'gas leak fixed', 'visit.count': { $op: 'increment', n: 1 }, updatedAt: { $op: 'serverTimestamp' } } });
    const local = await t.rpc('doc_get', { collection: 'serviceJobs', id: 'j1' });
    assert.strictEqual(local.data.visitNote, 'gas leak fixed');
    assert.strictEqual(local.data.visit.count, 1);
    assert.strictEqual(t.store.pending().length, 1);
    assert.strictEqual((await serverDoc('serviceJobs', 'j1')).visitNote, undefined, 'nothing reached the server yet');
    const q = await t.rpc('doc_query', { collection: 'serviceJobs', filters: [['visitNote', '==', 'gas leak fixed']], order_by: [], max_rows: null, count_only: false });
    assert.deepStrictEqual(q.map((r) => r.id), ['j1']);
    t.state.online = true;
    const st = await t.engine.sync();
    assert.strictEqual(st.pending, 0);
    const server = await serverDoc('serviceJobs', 'j1');
    assert.strictEqual(server.visitNote, 'gas leak fixed');
    assert.ok(server.updatedAt.$ts, 'serverTimestamp is set by the server at upload');
  });

  test('offline: stock and money changes are refused with a clear message', async () => {
    const w = pc('wh', ['inventory']);
    w.state.online = false;
    await assert.rejects(w.rpc('doc_write', { collection: 'inventory', id: 'i1', op: 'set', data: { qty: 5 } }), (e) => e.code === 'unavailable' && /needs the internet/.test(e.message));
    await assert.rejects(w.rpc('doc_batch', { ops: [{ collection: 'serviceJobs', id: 'j9', op: 'set', data: {} }, { collection: 'payments', id: 'p1', op: 'set', data: {} }] }), (e) => e.code === 'unavailable');
    assert.strictEqual(w.store.pending().length, 0);
  });

  test('two PCs change different fields of the same job offline: both changes are kept', async () => {
    const a = pc('t1', ['serviceJobs']); const b = pc('sa', ['serviceJobs']);
    await a.engine.sync(); await b.engine.sync();
    a.state.online = false; b.state.online = false;
    await a.rpc('doc_write', { collection: 'serviceJobs', id: 'j1', op: 'update', data: { techRemark: 'from tech' } });
    await b.rpc('doc_write', { collection: 'serviceJobs', id: 'j1', op: 'update', data: { adminRemark: 'from office' } });
    a.state.online = true; b.state.online = true;
    await a.engine.sync(); await b.engine.sync(); await a.engine.sync();
    const server = await serverDoc('serviceJobs', 'j1');
    assert.strictEqual(server.techRemark, 'from tech');
    assert.strictEqual(server.adminRemark, 'from office');
    assert.strictEqual(a.store.read('serviceJobs', 'j1').adminRemark, 'from office', 'each PC gets the other\'s change');
  });

  test('a change the server refuses is kept in "Unsynced changes" and the server version comes back', async () => {
    const t = pc('t1', ['serviceJobs']);
    await t.engine.sync();
    t.state.online = false;
    // j2 belongs to t2: the rules refuse t1's change. It is not in t1's copy,
    // so it reaches the queue only as a "create"-free update attempt on a
    // document the PC was given; simulate a stale copy of it.
    t.store.applyServer('serviceJobs', [{ id: 'j2', data: { technicianUid: 't2', status: 'closed' } }]);
    await t.rpc('doc_write', { collection: 'serviceJobs', id: 'j2', op: 'update', data: { status: 'reopened' } });
    t.state.online = true;
    const st = await t.engine.sync();
    assert.strictEqual(st.pending, 0);
    assert.strictEqual(st.rejected.length, 1);
    assert.match(st.rejected[0].error, /permission-denied/);
    assert.strictEqual(t.store.read('serviceJobs', 'j2'), null, 'the PC drops what it may not see');
    assert.strictEqual((await serverDoc('serviceJobs', 'j2')).status, 'closed');
  });

  test('deletions and tickets moved to another center leave the PC', async () => {
    const s = pc('sc1', ['centerRequests']);
    await s.engine.sync();
    assert.ok(s.store.read('centerRequests', 'crA'));
    await pool.query("delete from public.center_requests where id = 'crA'");
    await pool.query(`update public.center_requests set data = jsonb_set(data, '{serviceCenterUid}', '"sc2"') where id = 'cr1'`);
    await s.engine.sync({ prune: true });
    assert.strictEqual(s.store.read('centerRequests', 'crA'), null, 'deleted on the server');
    assert.strictEqual(s.store.read('centerRequests', 'cr1'), null, 'now another center\'s ticket');
  });

  test('status history entries sync under their job', async () => {
    await pool.query(`insert into public.status_log (parent_collection, parent_id, id, data) values ('serviceJobs', 'j1', 'e1', '{"status":"assigned"}')`);
    const t = pc('t1', ['statusLog']);
    await t.engine.sync();
    const q = await t.rpc('doc_query', { collection: 'serviceJobs/j1/statusLog', filters: [], order_by: [], max_rows: 30, count_only: false });
    assert.deepStrictEqual(q.map((r) => r.id), ['e1']);
    t.state.online = false;
    await t.rpc('doc_write', { collection: 'serviceJobs/j1/statusLog', id: 'e2', op: 'create', data: { status: 'visited', at: { $op: 'serverTimestamp' } } });
    t.state.online = true;
    await t.engine.sync();
    assert.strictEqual((await pool.query("select count(*)::int n from public.status_log where parent_id = 'j1'")).rows[0].n, 2);
  });

  test('a server update to a job with a waiting local change keeps the local change on top', async () => {
    const t = pc('t1', ['serviceJobs']);
    await t.engine.sync();
    t.state.online = false;
    await t.rpc('doc_write', { collection: 'serviceJobs', id: 'j1', op: 'update', data: { localOnly: 'yes' } });
    await pool.query(`update public.service_jobs set data = data || '{"officeNote":"call first"}' where id = 'j1'`);
    t.store.applyServer('serviceJobs', [{ id: 'j1', data: await serverDoc('serviceJobs', 'j1') }]);
    const local = t.store.read('serviceJobs', 'j1');
    assert.strictEqual(local.officeNote, 'call first');
    assert.strictEqual(local.localOnly, 'yes');
  });
});

test('local write rules match the server: merge, update paths, array markers, delete field', () => {
  const old = { a: { b: 1, c: 2 }, tags: ['x'], n: 1, gone: 1 };
  assert.deepStrictEqual(applyOp(old, 'merge', { a: { b: 5 }, gone: { $op: 'delete' } }), { a: { b: 5, c: 2 }, tags: ['x'], n: 1 });
  assert.deepStrictEqual(applyOp(old, 'update', { 'a.d.e': 3, tags: { $op: 'arrayUnion', v: ['y', 'x'] }, n: { $op: 'increment', n: 2 } }),
    { a: { b: 1, c: 2, d: { e: 3 } }, tags: ['x', 'y'], n: 3, gone: 1 });
  assert.deepStrictEqual(applyOp(old, 'update', { tags: { $op: 'arrayRemove', v: ['x'] }, 'a.b': { $op: 'delete' } }), { a: { c: 2 }, tags: [], n: 1, gone: 1 });
  assert.throws(() => applyOp(null, 'update', { a: 1 }), (e) => e.code === 'not-found');
  assert.throws(() => applyOp(old, 'create', {}), (e) => e.code === 'already-exists');
  assert.match(applyOp(null, 'set', { at: { $op: 'serverTimestamp' } }).at.$ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
});
