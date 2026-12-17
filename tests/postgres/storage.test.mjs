// The Storage access cases (tests/emulator/storage-cases.mjs) on the
// Postgres port: the policies on storage.objects from
// supabase/migrations/*_storage.sql. Each case runs in a rolled-back
// transaction as the caller, doing what Supabase Storage does for that
// request: select (download), insert or update (upload), delete.
import test from 'node:test';
import assert from 'node:assert';
import pg from 'pg';
import { seedDocs } from '../emulator/env.mjs';
import { STORAGE_CASES, SEEDED, IMG } from '../emulator/storage-cases.mjs';
import { toPg } from './runner.mjs';

const URL = process.env.PG_TEST_URL || 'postgres://postgres@localhost:54329/postgres';
const tableName = (c) => c.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const BIG = 10 * 1024 * 1024 + 1;

let pool;
test.before(async () => {
  pool = new pg.Pool({ connectionString: URL, max: 2 });
  const c = await pool.connect();
  try {
    await c.query('begin');
    const { rows: tabs } = await c.query("select tablename from pg_tables where schemaname = 'public'");
    for (const t of tabs) await c.query(`truncate public."${t.tablename}"`);
    for (const [p, data] of Object.entries(seedDocs())) {
      const s = p.split('/');
      await c.query(`insert into public."${tableName(s[0])}" (id, data) values ($1, $2)`, [s[1], toPg(data)]);
    }
    await c.query("delete from storage.objects where bucket_id = 'uploads'");
    for (const name of SEEDED) {
      await c.query("insert into storage.objects (bucket_id, name, metadata) values ('uploads', $1, $2)",
        [name, { size: 4, mimetype: IMG.contentType }]);
    }
    await c.query('commit');
  } finally { c.release(); }
});
test.after(async () => { if (pool) await pool.end(); });

function claimsFor(who) {
  if (who === 'anon') return { role: 'anon' };
  return { role: 'authenticated', sub: who, app_metadata: { uid: who } };
}

// true when Storage would let the request through.
async function attempt(who, op, name, meta) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${who === 'anon' ? 'anon' : 'authenticated'}`);
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claimsFor(who))]);
    const metadata = { size: op === 'putBig' ? BIG : 4, mimetype: meta && meta.contentType };
    if (op === 'get') {
      const { rowCount } = await c.query("select 1 from storage.objects where bucket_id = 'uploads' and name = $1", [name]);
      return rowCount === 1;
    }
    if (op === 'delete') {
      const { rowCount } = await c.query("delete from storage.objects where bucket_id = 'uploads' and name = $1", [name]);
      return rowCount === 1;
    }
    // Upload: an existing file is overwritten (update), a new one inserted.
    const exists = (await pool.query("select 1 from storage.objects where bucket_id = 'uploads' and name = $1", [name])).rowCount === 1;
    if (exists) {
      const { rowCount } = await c.query("update storage.objects set metadata = $2 where bucket_id = 'uploads' and name = $1", [name, metadata]);
      return rowCount === 1;
    }
    await c.query("insert into storage.objects (bucket_id, name, metadata) values ('uploads', $1, $2)", [name, metadata]);
    return true;
  } catch (e) {
    if (e.code === '42501') return false; // row-level security
    throw e;
  } finally {
    await c.query('rollback').catch(() => {});
    c.release();
  }
}

test.describe('Storage policies (Postgres)', () => {
  for (const [who, op, p, meta, expected, note] of STORAGE_CASES) {
    test(`${who} ${op} ${p} -> ${expected}${note ? ' (' + note + ')' : ''}`, async () => {
      assert.strictEqual(await attempt(who, op, p, meta), expected === 'allow');
    });
  }
  test('signed-out uploads are refused everywhere', async () => {
    assert.strictEqual(await attempt('anon', 'put', 'claims/anon/x.jpg', IMG), false);
    assert.strictEqual(await attempt('anon', 'put', 'products/p1/y.jpg', IMG), false);
  });
});
