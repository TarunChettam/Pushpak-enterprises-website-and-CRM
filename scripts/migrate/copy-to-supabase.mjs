#!/usr/bin/env node
// One-time copy of everything from Firebase to Supabase, run by the owner at
// cut-over (see supabase/README.md, "Cut-over"). Safe to run again: every
// step overwrites by id/path, so a second run only brings changes across.
//
//   node scripts/migrate/copy-to-supabase.mjs --dry-run      count only, writes nothing
//   node scripts/migrate/copy-to-supabase.mjs                auth, then files, then documents
//   node scripts/migrate/copy-to-supabase.mjs --only=firestore
//
// Environment (never commit these values):
//   GOOGLE_APPLICATION_CREDENTIALS  Firebase service-account JSON (Project settings > Service accounts)
//   FIREBASE_STORAGE_BUCKET         default makwell-websiteandcrm.firebasestorage.app
//   FIREBASE_HASH_SIGNER_KEY, FIREBASE_HASH_SALT_SEPARATOR, FIREBASE_HASH_ROUNDS, FIREBASE_HASH_MEM_COST
//                                   Firebase console > Authentication > Users > ⋮ > Password hash parameters
//                                   (without them staff must reset their passwords)
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   Supabase > Project settings > API
//   SUPABASE_DB_URL                 Supabase > Project settings > Database (session pooler)
//
// Change handlers do not run for copied documents (app.importing), so no SMS,
// notification or stock movement is repeated.
import { createRequire } from 'node:module';
import pg from 'pg';
import { toPg, storagePathOf, tableName, authUserBody } from './convert.mjs';

const require = createRequire(new URL('../../functions/package.json', import.meta.url));
const admin = require('firebase-admin');

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7);
const env = (k, fallback) => {
  const v = process.env[k] || fallback;
  if (!v) { console.error(`Missing ${k} (see the top of this file).`); process.exit(2); }
  return v;
};

admin.initializeApp({ storageBucket: process.env.FIREBASE_STORAGE_BUCKET || 'makwell-websiteandcrm.firebasestorage.app' });
const fdb = admin.firestore();
const SUPA = DRY ? '' : env('SUPABASE_URL').replace(/\/$/, '');
const KEY = DRY ? '' : env('SUPABASE_SERVICE_ROLE_KEY');
const pool = DRY ? null : new pg.Pool({ connectionString: env('SUPABASE_DB_URL'), max: 4 });
const TEN_YEARS = 10 * 365 * 24 * 3600;
const SUBCOLLECTIONS = { statusLog: ['serviceJobs', 'centerRequests', 'publicServiceRequests'] };
const report = { auth: {}, storage: {}, firestore: {}, warnings: [] };
const warn = (m) => { report.warnings.push(m); console.warn('  ! ' + m); };

async function supa(path, { method = 'POST', body, headers = {} } = {}) {
  const res = await fetch(SUPA + path, {
    method,
    headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, ...(body && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { ok: res.ok, status: res.status, json };
}

// ---- 1. accounts -----------------------------------------------------------
async function copyAuth() {
  console.log('Accounts (Firebase Auth -> Supabase Auth)');
  const params = process.env.FIREBASE_HASH_SIGNER_KEY ? {
    signerKey: process.env.FIREBASE_HASH_SIGNER_KEY, saltSeparator: env('FIREBASE_HASH_SALT_SEPARATOR'),
    rounds: env('FIREBASE_HASH_ROUNDS'), memCost: env('FIREBASE_HASH_MEM_COST')
  } : null;
  if (!params) warn('No password hash parameters: staff will have to use "Forgot password" once.');
  const r = report.auth = { total: 0, created: 0, updated: 0, withPassword: 0, failed: 0 };
  let token;
  do {
    const page = await admin.auth().listUsers(1000, token);
    for (const u of page.users) {
      r.total++;
      const body = authUserBody(u, params);
      if (body.password_hash) r.withPassword++;
      if (DRY) continue;
      let out = await supa('/auth/v1/admin/users', { body });
      if (!out.ok && (out.status === 422 || out.status === 409)) {
        const { id, ...rest } = body; // already copied: bring it up to date
        out = await supa('/auth/v1/admin/users/' + id, { method: 'PUT', body: rest });
        if (out.ok) r.updated++;
      } else if (out.ok) r.created++;
      if (!out.ok) { r.failed++; warn(`account ${u.uid} (${u.email || u.phoneNumber || 'no email/phone'}): ${JSON.stringify(out.json).slice(0, 200)}`); }
    }
    token = page.pageToken;
  } while (token);
  console.log('  ', r);
}

// ---- 2. files ----------------------------------------------------------------
const newUrls = new Map(); // storage path -> new signed link
async function copyStorage() {
  console.log('Files (Firebase Storage -> bucket "uploads")');
  const r = report.storage = { total: 0, copied: 0, failed: 0, bytes: 0 };
  const [files] = await admin.storage().bucket().getFiles();
  for (const f of files) {
    if (f.name.endsWith('/')) continue;
    r.total++;
    r.bytes += Number(f.metadata.size || 0);
    if (DRY) continue;
    const [data] = await f.download();
    const enc = f.name.split('/').map(encodeURIComponent).join('/');
    const up = await supa('/storage/v1/object/uploads/' + enc, {
      body: new Uint8Array(data), headers: { 'Content-Type': f.metadata.contentType || 'application/octet-stream', 'x-upsert': 'true' }
    });
    if (!up.ok) { r.failed++; warn(`file ${f.name}: ${JSON.stringify(up.json).slice(0, 200)}`); continue; }
    const sign = await supa('/storage/v1/object/sign/uploads/' + enc, { body: { expiresIn: TEN_YEARS } });
    if (sign.ok && sign.json && sign.json.signedURL) newUrls.set(f.name, SUPA + '/storage/v1' + sign.json.signedURL);
    r.copied++;
  }
  console.log('  ', r);
}

// Firebase download links stored in documents -> the new links.
function rewriteUrl(s) {
  const p = storagePathOf(s);
  if (!p) return s;
  const u = newUrls.get(p);
  if (!u && !DRY) warn(`link to a file that was not copied: ${p}`);
  return u || s;
}

// ---- 3. documents ---------------------------------------------------------------
async function writeRows(table, rows, parent) {
  if (DRY || !rows.length) return;
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query("set local app.importing = 'on'");
    for (const row of rows) {
      if (parent) {
        await c.query(`insert into public.status_log (parent_collection, parent_id, id, data, created_at) values ($1, $2, $3, $4, $5)
                       on conflict (parent_collection, parent_id, id) do update set data = excluded.data`,
        [parent.collection, parent.id, row.id, row.data, row.created]);
      } else {
        await c.query(`insert into public."${table}" (id, data, created_at) values ($1, $2, $3)
                       on conflict (id) do update set data = excluded.data`, [row.id, row.data, row.created]);
      }
    }
    await c.query('commit');
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}

async function copyFirestore() {
  console.log('Documents (Firestore -> Postgres)');
  const known = DRY ? null : new Set((await pool.query("select tablename from pg_tables where schemaname = 'public'")).rows.map((x) => x.tablename));
  for (const coll of await fdb.listCollections()) {
    const name = coll.id;
    const table = tableName(name);
    if (known && !known.has(table)) { warn(`collection ${name} has no table; not copied`); continue; }
    const snap = await coll.get();
    const rows = snap.docs.map((d) => ({ id: d.id, data: toPg(d.data(), rewriteUrl), created: d.createTime ? d.createTime.toDate() : new Date() }));
    for (let i = 0; i < rows.length; i += 500) await writeRows(table, rows.slice(i, i + 500));
    let sub = 0;
    for (const d of snap.docs) {
      for (const sc of await d.ref.listCollections()) {
        if (!(SUBCOLLECTIONS[sc.id] || []).includes(name)) { warn(`${name}/${d.id}/${sc.id} is not a known sub-collection; not copied`); continue; }
        const ss = await sc.get();
        sub += ss.size;
        await writeRows('status_log', ss.docs.map((x) => ({ id: x.id, data: toPg(x.data(), rewriteUrl), created: x.createTime ? x.createTime.toDate() : new Date() })), { collection: name, id: d.id });
      }
    }
    report.firestore[name] = sub ? { docs: rows.length, statusLog: sub } : rows.length;
    console.log(`   ${name}: ${rows.length}${sub ? ` (+${sub} status log entries)` : ''}`);
  }
}

// ---- 4. check -----------------------------------------------------------------
async function verify() {
  if (DRY) return;
  console.log('Check: document counts in Postgres');
  let bad = 0;
  for (const [name, n] of Object.entries(report.firestore)) {
    const want = typeof n === 'number' ? n : n.docs;
    const { rows } = await pool.query(`select count(*)::int n from public."${tableName(name)}"`);
    if (rows[0].n < want) { bad++; warn(`${name}: ${rows[0].n} in Postgres, ${want} in Firestore`); }
  }
  console.log(bad ? `   ${bad} collection(s) short, see warnings` : '   every collection is complete');
}

try {
  if (DRY) console.log('Dry run: reading Firebase only, nothing is written.');
  if (!ONLY || ONLY === 'auth') await copyAuth();
  if (!ONLY || ONLY === 'storage') await copyStorage();
  if (ONLY === 'firestore' && !DRY) {
    // Documents alone: reuse the links of files copied earlier.
    const { rows } = await pool.query("select name from storage.objects where bucket_id = 'uploads'");
    for (const { name } of rows) {
      const sign = await supa('/storage/v1/object/sign/uploads/' + name.split('/').map(encodeURIComponent).join('/'), { body: { expiresIn: TEN_YEARS } });
      if (sign.ok) newUrls.set(name, SUPA + '/storage/v1' + sign.json.signedURL);
    }
  }
  if (!ONLY || ONLY === 'firestore') { await copyFirestore(); await verify(); }
  console.log(`\nDone with ${report.warnings.length} warning(s).`);
} finally {
  if (pool) await pool.end();
}
