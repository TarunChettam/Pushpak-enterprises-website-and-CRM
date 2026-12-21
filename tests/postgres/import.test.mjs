// The one-time copy writes with app.importing on, so change handlers (SMS,
// notifications, stock) do not fire again for old data. Browsers cannot use it.
import test from 'node:test';
import assert from 'node:assert';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.PG_TEST_URL || 'postgres://postgres@localhost:54329/postgres', max: 2 });
test.after(() => pool.end());

async function eventsFor(id, setup) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await setup(c);
    await c.query("insert into public.brands (id, data) values ($1, '{\"name\":\"x\"}')", [id]);
    const { rows } = await c.query('select count(*)::int n from app.doc_events where doc_id = $1', [id]);
    return rows[0].n;
  } finally { await c.query('rollback'); c.release(); }
}

test('a normal write records a change event', async () => {
  assert.strictEqual(await eventsFor('imp-1', async () => {}), 1);
});
test('the copy (app.importing on, as the owner) records none', async () => {
  assert.strictEqual(await eventsFor('imp-2', (c) => c.query("set local app.importing = 'on'")), 0);
});
test('a browser request cannot skip the handlers', async () => {
  const n = await eventsFor('imp-3', async (c) => {
    await c.query("set local app.importing = 'on'");
    await c.query(`select set_config('request.jwt.claims', '{"role":"authenticated","sub":"sa","app_metadata":{"uid":"sa"}}', true)`);
  });
  assert.strictEqual(n, 1);
});
