// Firestore Admin SDK stand-in backed by the Supabase Postgres port
// (supabase/migrations). It covers the part of the Admin API that
// functions/index.js uses, so the existing function code can run against
// Postgres unchanged:
//   db.collection(c).doc(id?) / .add() / .where(f, '==', v) / .limit(n) / .get()
//   ref.get() / .set(d, {merge}) / .update(d) / .create(d) / .delete() / .collection('statusLog')
//   db.getAll(...refs), db.batch(), db.runTransaction(fn)
//   FieldValue.serverTimestamp / increment / arrayUnion / arrayRemove / delete, Timestamp
// Writes go through app.apply_write, the same SQL that applies browser
// writes, as the service role (rules do not apply, as with the Admin SDK).
'use strict';
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

class Timestamp {
  constructor(seconds, nanoseconds = 0) { this.seconds = seconds; this.nanoseconds = nanoseconds; }
  static now() { return Timestamp.fromMillis(Date.now()); }
  static fromDate(d) { return Timestamp.fromMillis(d.getTime()); }
  static fromMillis(ms) { return new Timestamp(Math.floor(ms / 1000), Math.round((ms % 1000) * 1e6)); }
  static fromIso(iso) {
    const m = String(iso).match(/\.(\d+)Z$/);
    const ms = Date.parse(iso);
    const sec = Math.floor(ms / 1000);
    const nanos = m ? Number((m[1] + '000000000').slice(0, 9)) : 0;
    return new Timestamp(sec, nanos);
  }
  toMillis() { return this.seconds * 1000 + Math.floor(this.nanoseconds / 1e6); }
  toDate() { return new Date(this.toMillis()); }
  isEqual(o) { return o instanceof Timestamp && o.seconds === this.seconds && o.nanoseconds === this.nanoseconds; }
  valueOf() { return String(this.toMillis()).padStart(20, '0'); }
  toIso() {
    const base = new Date(this.seconds * 1000).toISOString().slice(0, 19);
    return `${base}.${String(Math.floor(this.nanoseconds / 1000)).padStart(6, '0')}Z`;
  }
  toJSON() { return { $ts: this.toIso() }; }
}

class Sentinel { constructor(json) { this.json = json; } }
const FieldValue = {
  serverTimestamp: () => new Sentinel({ $op: 'serverTimestamp' }),
  delete: () => new Sentinel({ $op: 'delete' }),
  increment: (n) => new Sentinel({ $op: 'increment', n }),
  arrayUnion: (...v) => new Sentinel({ $op: 'arrayUnion', v: v.map(encode) }),
  arrayRemove: (...v) => new Sentinel({ $op: 'arrayRemove', v: v.map(encode) })
};

function encode(v) {
  if (v instanceof Sentinel) return v.json;
  if (v instanceof Timestamp) return { $ts: v.toIso() };
  if (v instanceof Date) return { $ts: Timestamp.fromDate(v).toIso() };
  if (v instanceof DocRef) return v.path;
  if (Array.isArray(v)) return v.map(encode);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = encode(x);
    return out;
  }
  return v;
}

function decode(v) {
  if (Array.isArray(v)) return v.map(decode);
  if (v && typeof v === 'object') {
    if (typeof v.$ts === 'string' && Object.keys(v).length === 1) return Timestamp.fromIso(v.$ts);
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = decode(x);
    return out;
  }
  return v;
}

const tableName = (c) => c.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const autoId = () => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(20);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
};

function fsError(code, name, message) {
  const e = new Error(`${code} ${name}: ${message}`);
  e.code = code; e.status = name;
  return e;
}

// ---------------------------------------------------------------------------
// References and snapshots
// ---------------------------------------------------------------------------

class DocSnapshot {
  constructor(ref, raw) {
    this.ref = ref; this.id = ref.id; this.exists = raw != null;
    this._d = raw == null ? undefined : decode(raw);
  }
  data() { return this._d === undefined ? undefined : this._d; }
  get(field) {
    if (!this._d) return undefined;
    return String(field).split('.').reduce((o, k) => (o == null ? undefined : o[k]), this._d);
  }
}

class QuerySnapshot {
  constructor(docs) { this.docs = docs; this.size = docs.length; this.empty = docs.length === 0; }
  forEach(fn) { this.docs.forEach(fn); }
}

class Query {
  constructor(db, path, filters = [], max = null) { this._db = db; this.path = path; this._filters = filters; this._max = max; }
  where(field, op, value) {
    if (op !== '==') throw new Error(`where op ${op} is not supported by the Postgres adapter`);
    return new Query(this._db, this.path, [...this._filters, [field, value]], this._max);
  }
  limit(n) { return new Query(this._db, this.path, this._filters, n); }
  _sql() {
    const vals = [];
    const sub = this.path.match(/^([^/]+)\/([^/]+)\/statusLog$/);
    let sql;
    if (sub) {
      vals.push(sub[1], sub[2]);
      sql = 'select id, data from public.status_log where parent_collection = $1 and parent_id = $2';
    } else {
      if (this.path.includes('/')) throw new Error('unsupported collection path ' + this.path);
      sql = `select id, data from public."${tableName(this.path)}" where true`;
    }
    for (const [field, value] of this._filters) {
      vals.push(field.split('.'), JSON.stringify(encode(value)));
      sql += ` and data #> $${vals.length - 1}::text[] = $${vals.length}::jsonb`;
    }
    sql += ' order by id';
    if (this._max) sql += ` limit ${Number(this._max)}`;
    return { sql, vals };
  }
  async get() { return this._db._query(this, null); }
}

class CollRef extends Query {
  constructor(db, path) { super(db, path); this.id = path.split('/').at(-1); }
  doc(id) { return new DocRef(this._db, this.path, id || autoId()); }
  async add(data) { const r = this.doc(); await r.create(data); return r; }
}

class DocRef {
  constructor(db, collPath, id) {
    this._db = db; this.id = id; this._coll = collPath; this.path = collPath + '/' + id;
    this.parent = new CollRef(db, collPath);
  }
  collection(name) {
    if (name !== 'statusLog') throw new Error('only the statusLog sub-collection exists');
    return new CollRef(this._db, this.path + '/' + name);
  }
  isEqual(o) { return o instanceof DocRef && o.path === this.path; }
  get() { return this._db._getDoc(null, this); }
  set(data, opts) { return this._db._write(null, this, opts && opts.merge ? 'merge' : 'set', data); }
  update(data) { return this._db._write(null, this, 'update', data); }
  create(data) { return this._db._write(null, this, 'create', data); }
  delete() { return this._db._write(null, this, 'delete', {}); }
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

class PgFirestore {
  // pool: a pg.Pool connected as a role that may write every table
  // (the Supabase service role / the database owner).
  constructor(pool) { this._pool = pool; }
  collection(path) { return new CollRef(this, path); }
  doc(path) { const p = path.split('/'); return new DocRef(this, p.slice(0, -1).join('/'), p.at(-1)); }

  async _client(c, fn) {
    if (c) return fn(c);
    const own = await this._pool.connect();
    try {
      await own.query("select set_config('request.jwt.claims', '{\"role\":\"service_role\"}', false)");
      return await fn(own);
    } finally { own.release(); }
  }

  _docSql(ref, lock) {
    const sub = ref._coll.match(/^([^/]+)\/([^/]+)\/statusLog$/);
    if (sub) return { sql: `select data from public.status_log where parent_collection = $1 and parent_id = $2 and id = $3${lock ? ' for update' : ''}`, vals: [sub[1], sub[2], ref.id] };
    return { sql: `select data from public."${tableName(ref._coll)}" where id = $1${lock ? ' for update' : ''}`, vals: [ref.id] };
  }

  async _getDoc(c, ref, lock = false) {
    return this._client(c, async (cl) => {
      // A missing row cannot be locked, so a transaction also takes a lock on
      // the document path; two transactions creating the same document queue.
      if (lock) await cl.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [ref.path]);
      const { sql, vals } = this._docSql(ref, lock);
      const { rows } = await cl.query(sql, vals);
      return new DocSnapshot(ref, rows.length ? rows[0].data : null);
    });
  }

  async _query(q, c, lock = false) {
    return this._client(c, async (cl) => {
      const { sql, vals } = q._sql();
      const { rows } = await cl.query(sql + (lock ? ' for update' : ''), vals);
      return new QuerySnapshot(rows.map((r) => new DocSnapshot(new DocRef(this, q.path, r.id), r.data)));
    });
  }

  async _write(c, ref, op, data) {
    return this._client(c, async (cl) => {
      try {
        await cl.query('select app.apply_write($1, $2, $3, $4, false)', [ref._coll, ref.id, op, JSON.stringify(encode(data || {}))]);
      } catch (e) {
        if (e.code === '23505') throw fsError(6, 'ALREADY_EXISTS', ref.path);
        if (e.code === 'P0002') throw fsError(5, 'NOT_FOUND', ref.path);
        throw e;
      }
      return { writeTime: Timestamp.now() };
    });
  }

  async getAll(...refs) {
    return this._client(null, async (cl) => Promise.all(refs.map((r) => this._getDoc(cl, r))));
  }

  batch() {
    const writes = [];
    const b = {
      set: (ref, data, opts) => { writes.push([ref, opts && opts.merge ? 'merge' : 'set', data]); return b; },
      update: (ref, data) => { writes.push([ref, 'update', data]); return b; },
      create: (ref, data) => { writes.push([ref, 'create', data]); return b; },
      delete: (ref) => { writes.push([ref, 'delete', {}]); return b; },
      commit: () => this._inTx(async (cl) => { for (const [r, op, d] of writes) await this._write(cl, r, op, d); })
    };
    return b;
  }

  async _inTx(fn) {
    return this._client(null, async (cl) => {
      await cl.query('begin');
      try {
        const out = await fn(cl);
        await cl.query('commit');
        return out;
      } catch (e) {
        await cl.query('rollback').catch(() => {});
        throw e;
      }
    });
  }

  // Reads lock the rows they read (select ... for update); writes are
  // buffered and applied, in order, just before commit - as in Firestore.
  async runTransaction(fn, { maxAttempts = 5 } = {}) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this._inTx(async (cl) => {
          const writes = [];
          const tx = {
            get: (target) => (target instanceof DocRef ? this._getDoc(cl, target, true) : this._query(target, cl, true)),
            getAll: (...refs) => Promise.all(refs.map((r) => this._getDoc(cl, r, true))),
            set: (ref, data, opts) => { writes.push([ref, opts && opts.merge ? 'merge' : 'set', data]); return tx; },
            update: (ref, data) => { writes.push([ref, 'update', data]); return tx; },
            create: (ref, data) => { writes.push([ref, 'create', data]); return tx; },
            delete: (ref) => { writes.push([ref, 'delete', {}]); return tx; }
          };
          const out = await fn(tx);
          for (const [r, op, d] of writes) await this._write(cl, r, op, d);
          return out;
        });
      } catch (e) {
        // 40001 serialization failure, 40P01 deadlock: retry like Firestore does on contention.
        if ((e.code === '40001' || e.code === '40P01') && attempt < maxAttempts) continue;
        throw e;
      }
    }
  }
}

module.exports = { PgFirestore, Timestamp, FieldValue, DocRef, CollRef, DocSnapshot, encode, decode, tableName };
