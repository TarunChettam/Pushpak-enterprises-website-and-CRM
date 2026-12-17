// Postgres twin of tests/emulator/runner.mjs: runs the same access cases
// [who, op, target, data, expected] against the ported rules. Each case runs
// in a transaction that is rolled back, so every case sees the same seed.
// Cases on collections whose rules are not ported yet are skipped.
import test from 'node:test';
import assert from 'node:assert';
import pg from 'pg';
import { USERS, seedDocs, Timestamp } from '../emulator/env.mjs';

const URL = process.env.PG_TEST_URL || 'postgres://postgres@localhost:54329/postgres';
const tableName = (c) => c.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

export function toPg(v) {
  if (v === '__ST__') return { $op: 'serverTimestamp' };
  if (v instanceof Timestamp) return { $ts: v.toDate().toISOString().replace('Z', '000Z') };
  if (Array.isArray(v)) return v.map(toPg);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toPg(x)]));
  return v;
}

// 'a/b' -> {coll:'a', id:'b'}; 'a/b/statusLog/c' -> {coll:'a/b/statusLog', id:'c'}; 'a' or 'a/b/statusLog' -> collection paths
function split(path, isCollection) {
  const p = path.split('/');
  if (isCollection) return { coll: p.join('/'), id: null };
  return { coll: p.slice(0, -1).join('/'), id: p.at(-1) };
}
const ruleTable = (coll) => (coll.endsWith('/statusLog') ? 'status_log' : tableName(coll));

let pool, ported;
async function setup() {
  if (pool) return;
  pool = new pg.Pool({ connectionString: URL, max: 2 });
  const { rows } = await pool.query("select p.proname from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'rules'");
  ported = new Set(rows.map((r) => r.proname));
  const c = await pool.connect();
  try {
    await c.query('begin');
    const { rows: tabs } = await c.query("select tablename from pg_tables where schemaname = 'public'");
    for (const t of tabs) await c.query(`truncate public."${t.tablename}"`);
    for (const [path, data] of Object.entries(seedDocs())) {
      const { coll, id } = split(path, false);
      await c.query(`insert into public."${tableName(coll)}" (id, data) values ($1, $2)`, [id, toPg(data)]);
    }
    await c.query('commit');
  } finally { c.release(); }
}

function claimsFor(who) {
  if (who === 'anon') return { role: 'anon' };
  const u = USERS[who] || {};
  const c = { role: 'authenticated', sub: who, app_metadata: { uid: who } };
  if (u.email) c.email = u.email;
  if (u.phone10) c.phone = '91' + u.phone10;
  return c;
}

async function as(who, fn) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${who === 'admin' ? 'service_role' : who === 'anon' ? 'anon' : 'authenticated'}`);
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(who === 'admin' ? { role: 'service_role' } : claimsFor(who))]);
    return await fn(c);
  } finally {
    await c.query('rollback').catch(() => {});
    c.release();
  }
}

function where(conds) {
  const sql = []; const vals = [];
  for (const [field, op, value] of conds) {
    vals.push(JSON.stringify(value));
    const ref = `data -> '${field.replace(/'/g, "''")}'`;
    if (op === '==') sql.push(`${ref} = $${vals.length}::jsonb`);
    else if (op === 'in') sql.push(`${ref} in (select jsonb_array_elements($${vals.length}::jsonb))`);
    else if (op === 'array-contains') sql.push(`${ref} @> jsonb_build_array($${vals.length}::jsonb)`);
    else throw new Error('unsupported where op ' + op);
  }
  return { sql: sql.length ? ' and ' + sql.join(' and ') : '', vals };
}

async function count(who, coll, conds) {
  const sub = coll.match(/^(\w+)\/([^/]+)\/statusLog$/);
  const w = where(conds);
  const base = sub ? `select count(*)::int n from public.status_log where parent_collection = '${sub[1]}' and parent_id = '${sub[2]}'`
                   : `select count(*)::int n from public."${tableName(coll)}" where true`;
  return as(who, async (c) => (await c.query(base + w.sql, w.vals)).rows[0].n);
}

export async function attempt(who, op, target, data) {
  if (op === 'list') {
    const [coll, ...conds] = target;
    const [mine, all] = [await count(who, coll, conds), await count('admin', coll, conds)];
    if (all === 0) {
      // Nothing to hide: ask the rule whether this caller could list such rows at all.
      const sub = coll.endsWith('/statusLog');
      const ok = await as(who, async (c) => (await c.query(sub
        ? "select rules.status_log_read($1, $2, '', '{}'::jsonb) ok"
        : `select rules.${tableName(coll)}_read('', '{}'::jsonb) ok`, sub ? coll.split('/').slice(0, 2) : [])).rows[0].ok);
      if (!ok) { const e = new Error('permission-denied (rule)'); e.denied = true; throw e; }
      return;
    }
    if (mine < all) { const e = new Error('permission-denied (list hides ' + (all - mine) + ' rows)'); e.denied = true; throw e; }
    return;
  }
  const isColl = op === 'add';
  const { coll, id } = split(target, isColl);
  const pgOp = { get: 'get', create: 'set', set: 'set', merge: 'merge', update: 'update', delete: 'delete', add: 'create' }[op];
  return as(who, async (c) => {
    try {
      if (pgOp === 'get') await c.query('select app.doc_get($1, $2)', [coll, id]);
      else await c.query('select app.doc_write($1, $2, $3, $4)', [coll, id, pgOp, toPg(data || {})]);
    } catch (e) {
      if (e.code === '42501') e.denied = true;
      throw e;
    }
  });
}

export function runCases(title, cases) {
  test.describe(title, () => {
    test.before(setup);
    test.after(async () => { if (pool) { await pool.end(); pool = null; } });
    for (const [who, op, target, data, expected, note] of cases) {
      const t0 = Array.isArray(target) ? target[0] : target;
      const coll = op === 'add' || op === 'list' ? t0 : split(t0, false).coll;
      const label = `${who} ${op} ${Array.isArray(target) ? target.map((t) => (Array.isArray(t) ? t.join(' ') : t)).join(' where ') : target} -> ${expected}${note ? ' (' + note + ')' : ''}`;
      test(label, async (t) => {
        await setup();
        const rt = ruleTable(coll);
        const need = op === 'get' || op === 'list' ? [`${rt}_read`, `${rt}_get`] : [`${rt}_write`];
        if (!need.some((f) => ported.has(f))) { t.skip('rules not ported yet'); return; }
        let err = null;
        try { await attempt(who, op, target, data); } catch (e) { err = e; }
        if (expected === 'allow') assert.ifError(err);
        else assert.ok(err && err.denied, err ? 'failed for another reason: ' + err.message : 'expected a denial, but it was allowed');
      });
    }
  });
}
