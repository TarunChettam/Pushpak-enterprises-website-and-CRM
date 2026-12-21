// The Windows app's local copy: documents and the queue of changes waiting
// to upload, in one SQLite file (encrypted in the app, see main.js).
// Works with any better-sqlite3-style handle (prepare().get/all/run, exec):
// better-sqlite3-multiple-ciphers in the app, node:sqlite in tests.
//
// Documents use the same JSON as Postgres ({"$ts": ...} timestamps), and
// writes use the same ops and {"$op": ...} markers as api.doc_write, so a
// queued change uploads exactly as the browser would have sent it.

const nowTs = () => ({ $ts: new Date().toISOString().replace('Z', '000Z') });
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !('$ts' in v) && !('$op' in v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- the server's write semantics, in JS (mirrors app.resolve_sentinels,
// app.deep_merge, app.apply_update in supabase/migrations) -----------------
export function resolveSentinels(v, old) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
  if (v.$op) {
    switch (v.$op) {
      case 'serverTimestamp': return nowTs();
      case 'increment': return (typeof old === 'number' ? old : 0) + (Number(v.n) || 0);
      case 'arrayUnion': { const base = Array.isArray(old) ? old.slice() : []; for (const e of v.v || []) if (!base.some((x) => same(x, e))) base.push(e); return base; }
      case 'arrayRemove': { const base = Array.isArray(old) ? old : []; return base.filter((x) => !(v.v || []).some((e) => same(x, e))); }
      case 'delete': return v;
      default: throw Object.assign(new Error('unknown write marker ' + v.$op), { code: 'invalid-argument' });
    }
  }
  if ('$ts' in v) return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = resolveSentinels(x, old && typeof old === 'object' ? old[k] : undefined);
  return out;
}
function deepMerge(a, b) {
  const out = { ...(a || {}) };
  for (const [k, v] of Object.entries(b)) {
    if (v && v.$op === 'delete') delete out[k];
    else if (isMap(out[k]) && isMap(v)) out[k] = deepMerge(out[k], v);
    else out[k] = v;
  }
  return out;
}
const getPath = (o, path) => path.reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), o);
function applyUpdate(old, patch) {
  const out = JSON.parse(JSON.stringify(old));
  for (const [k, v] of Object.entries(patch)) {
    const path = k.split('.');
    let node = out;
    for (let i = 0; i < path.length - 1; i++) {
      if (!isMap(node[path[i]])) { if (v && v.$op === 'delete') { node = null; break; } node[path[i]] = {}; }
      node = node[path[i]];
    }
    if (!node) continue;
    if (v && v.$op === 'delete') delete node[path.at(-1)];
    else node[path.at(-1)] = v;
  }
  return out;
}
function stripDeletes(v) {
  if (!isMap(v)) return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) if (!(x && x.$op === 'delete')) out[k] = stripDeletes(x);
  return out;
}
export function applyOp(old, op, payload) {
  switch (op) {
    case 'set': return stripDeletes(resolveSentinels(payload, null));
    case 'create':
      if (old) throw Object.assign(new Error('already-exists'), { code: 'already-exists' });
      return stripDeletes(resolveSentinels(payload, null));
    case 'merge': {
      const patch = {};
      for (const [k, v] of Object.entries(payload)) patch[k] = resolveSentinels(v, old ? old[k] : undefined);
      return deepMerge(old, patch);
    }
    case 'update': {
      if (!old) throw Object.assign(new Error('not-found'), { code: 'not-found' });
      const patch = {};
      for (const [k, v] of Object.entries(payload)) patch[k] = resolveSentinels(v, getPath(old, k.split('.')));
      return applyUpdate(old, patch);
    }
    case 'delete': return null;
    default: throw Object.assign(new Error('unknown op ' + op), { code: 'invalid-argument' });
  }
}

// ---- Firestore-style queries over local documents ---------------------------
const typeOf = (v) => (v === null || v === undefined ? 'null' : Array.isArray(v) ? 'array' : v && v.$ts ? 'ts' : typeof v);
function cmp(a, b) {
  const ta = typeOf(a); const tb = typeOf(b);
  const rank = { null: 0, boolean: 1, number: 2, ts: 3, string: 4, array: 5, object: 6 };
  if (ta !== tb) return rank[ta] - rank[tb];
  if (ta === 'ts') return a.$ts < b.$ts ? -1 : a.$ts > b.$ts ? 1 : 0;
  if (ta === 'number' || ta === 'string' || ta === 'boolean') return a < b ? -1 : a > b ? 1 : 0;
  return JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0;
}
function matches(id, d, [field, op, val]) {
  const v = field === '__name__' ? id : getPath(d, field.split('.'));
  const has = v !== undefined;
  switch (op) {
    case '==': return has && same(v, val);
    case '!=': return has && !same(v, val);
    case 'in': return has && (val || []).some((x) => same(x, v));
    case 'not-in': return has && !(val || []).some((x) => same(x, v));
    case 'array-contains': return Array.isArray(v) && v.some((x) => same(x, val));
    case 'array-contains-any': return Array.isArray(v) && v.some((x) => (val || []).some((y) => same(x, y)));
    case '<': return has && typeOf(v) === typeOf(val) && cmp(v, val) < 0;
    case '<=': return has && typeOf(v) === typeOf(val) && cmp(v, val) <= 0;
    case '>': return has && typeOf(v) === typeOf(val) && cmp(v, val) > 0;
    case '>=': return has && typeOf(v) === typeOf(val) && cmp(v, val) >= 0;
    default: throw Object.assign(new Error('unsupported filter ' + op), { code: 'invalid-argument' });
  }
}

export class LocalStore {
  constructor(db) {
    this.db = db;
    db.exec(`
      create table if not exists docs (collection text not null, id text not null, data text not null,
        primary key (collection, id));
      create table if not exists outbox (seq integer primary key autoincrement, ops text not null,
        created_at text not null, status text not null default 'pending', error text);
      create table if not exists meta (key text primary key, value text);
    `);
  }

  // documents
  read(collection, id) {
    const r = this.db.prepare('select data from docs where collection = ? and id = ?').get(collection, id);
    return r ? JSON.parse(r.data) : null;
  }
  put(collection, id, data) {
    if (data === null) this.db.prepare('delete from docs where collection = ? and id = ?').run(collection, id);
    else this.db.prepare('insert into docs (collection, id, data) values (?, ?, ?) on conflict (collection, id) do update set data = excluded.data').run(collection, id, JSON.stringify(data));
  }
  ids(collection) { return this.db.prepare('select id from docs where collection = ?').all(collection).map((r) => r.id); }
  get(collection, id) {
    const data = this.read(collection, id);
    return { id, exists: data !== null, data };
  }
  query(collection, filters = [], order = [], max = null, countOnly = false) {
    let rows = this.db.prepare('select id, data from docs where collection = ?').all(collection).map((r) => ({ id: r.id, data: JSON.parse(r.data) }));
    rows = rows.filter((r) => filters.every((f) => matches(r.id, r.data, f)));
    for (const [field] of order) if (field !== '__name__') rows = rows.filter((r) => getPath(r.data, field.split('.')) !== undefined);
    if (countOnly) return { count: rows.length };
    rows.sort((a, b) => {
      for (const [field, dir] of order) {
        const c = field === '__name__' ? cmp(a.id, b.id) : cmp(getPath(a.data, field.split('.')), getPath(b.data, field.split('.')));
        if (c) return dir === 'desc' ? -c : c;
      }
      return cmp(a.id, b.id);
    });
    return max == null ? rows : rows.slice(0, Math.max(0, max));
  }

  // Applies writes locally (all or nothing) and, with queue, keeps them for upload.
  write(ops, { queue = true } = {}) {
    const results = [];
    this.db.exec('begin');
    try {
      for (const o of ops) {
        if (o.op === 'verify') continue;
        const data = applyOp(this.read(o.collection, o.id), o.op, o.data || {});
        this.put(o.collection, o.id, data);
        results.push({ id: o.id, data });
      }
      if (queue) this.db.prepare('insert into outbox (ops, created_at) values (?, ?)').run(JSON.stringify(ops), new Date().toISOString());
      this.db.exec('commit');
    } catch (e) { this.db.exec('rollback'); throw e; }
    return results;
  }

  // outbox
  pending() { return this.db.prepare("select seq, ops from outbox where status = 'pending' order by seq").all().map((r) => ({ seq: r.seq, ops: JSON.parse(r.ops) })); }
  rejected() { return this.db.prepare("select seq, ops, error, created_at from outbox where status = 'rejected' order by seq").all().map((r) => ({ seq: r.seq, ops: JSON.parse(r.ops), error: r.error, createdAt: r.created_at })); }
  done(seq) { this.db.prepare('delete from outbox where seq = ?').run(seq); }
  reject(seq, error) { this.db.prepare("update outbox set status = 'rejected', error = ? where seq = ?").run(String(error), seq); }
  discardRejected(seq) { this.db.prepare("delete from outbox where seq = ? and status = 'rejected'").run(seq); }

  // Server documents arrive: store them, then re-apply this PC's changes that
  // have not uploaded yet, so they stay visible until they do.
  applyServer(collection, rows) {
    const touched = new Set();
    this.db.exec('begin');
    try {
      for (const r of rows) { this.put(collection, r.id, r.data); touched.add(collection + '\u0000' + r.id); }
      for (const { ops } of this.pending()) {
        for (const o of ops) {
          if (o.op === 'verify' || !touched.has(o.collection + '\u0000' + o.id)) continue;
          try { this.put(o.collection, o.id, applyOp(this.read(o.collection, o.id), o.op, o.data || {})); } catch { /* shown on upload */ }
        }
      }
      this.db.exec('commit');
    } catch (e) { this.db.exec('rollback'); throw e; }
  }

  getMeta(key) { const r = this.db.prepare('select value from meta where key = ?').get(key); return r ? r.value : null; }
  setMeta(key, value) { this.db.prepare('insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value').run(key, String(value)); }

  wipe() { this.db.exec('delete from docs; delete from outbox; delete from meta;'); }
}
