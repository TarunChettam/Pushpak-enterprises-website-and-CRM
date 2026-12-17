// Stand-in for firebase-firestore.js (v10 modular API) over Postgres.
// Reads and writes go through the database's api.* functions, which apply
// the same access rules firestore.rules did. Live listeners (onSnapshot)
// poll, because the CRM only uses them for notifications.

import { transport } from './transport.js';
import * as codec from './codec.js';

const { encode, decode } = codec;
export const Timestamp = codec.Timestamp;
export const FieldValue = codec.FieldValue;
export const serverTimestamp = codec.serverTimestamp;
export const deleteField = codec.deleteField;
export const increment = codec.increment;
export const arrayUnion = codec.arrayUnion;
export const arrayRemove = codec.arrayRemove;

const POLL_MS = 15000;

// ---- references ---------------------------------------------------------
class Firestore { constructor(app) { this.app = app; this.type = 'firestore'; } toJSON() { return { type: 'firestore' }; } }
const dbs = new Map();
export function getFirestore(app) {
  const key = (app && app.name) || '[DEFAULT]';
  if (!dbs.has(key)) dbs.set(key, new Firestore(app));
  return dbs.get(key);
}
export const initializeFirestore = (app) => getFirestore(app);

export class FieldPath { constructor(...segments) { this.segments = segments; } toString() { return this.segments.join('.'); } }
export const documentId = () => new FieldPath('__name__');
const fieldName = (f) => (f instanceof FieldPath ? (f.segments[0] === '__name__' ? '__name__' : f.segments.join('.')) : String(f));

const splitPath = (parts) => parts.flatMap((p) => String(p).split('/')).filter(Boolean);
const AUTO = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function autoId() {
  const bytes = new Uint8Array(20);
  (globalThis.crypto || {}).getRandomValues ? globalThis.crypto.getRandomValues(bytes) : bytes.forEach((_, i) => { bytes[i] = Math.floor(Math.random() * 256); });
  return Array.from(bytes, (b) => AUTO[b % AUTO.length]).join('');
}

export class CollectionReference {
  constructor(firestore, segments) {
    if (segments.length % 2 !== 1) throw invalid('A collection path has an odd number of segments: ' + segments.join('/'));
    this.firestore = firestore; this.type = 'collection'; this._segments = segments;
    this._constraints = { filters: [], order: [], limit: null };
  }
  get id() { return this._segments[this._segments.length - 1]; }
  get path() { return this._segments.join('/'); }
  get parent() { return this._segments.length > 1 ? new DocumentReference(this.firestore, this._segments.slice(0, -1)) : null; }
}

export class DocumentReference {
  constructor(firestore, segments) {
    if (segments.length % 2 !== 0 || !segments.length) throw invalid('A document path has an even number of segments: ' + segments.join('/'));
    this.firestore = firestore; this.type = 'document'; this._segments = segments; this.__docRef = true;
  }
  get id() { return this._segments[this._segments.length - 1]; }
  get path() { return this._segments.join('/'); }
  get parent() { return new CollectionReference(this.firestore, this._segments.slice(0, -1)); }
  get _collection() { return this._segments.slice(0, -1).join('/'); }
}

export class Query {
  constructor(coll, constraints) { this.firestore = coll.firestore; this.type = 'query'; this._coll = coll; this._constraints = constraints; }
  get _segments() { return this._coll._segments; }
}

const dbOf = (x) => (x instanceof Firestore ? x : x && x.firestore);
export function collection(parent, ...path) {
  const base = parent instanceof Firestore ? [] : parent._segments;
  return new CollectionReference(dbOf(parent), base.concat(splitPath(path)));
}
export function collectionGroup() { throw invalid('collectionGroup is not supported'); }
export function doc(parent, ...path) {
  if (parent instanceof CollectionReference && !path.length) return new DocumentReference(parent.firestore, parent._segments.concat(autoId()));
  const base = parent instanceof Firestore ? [] : parent._segments;
  return new DocumentReference(dbOf(parent), base.concat(splitPath(path)));
}

// ---- query constraints ----------------------------------------------------
const OPS = new Set(['==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains', 'array-contains-any']);
export function where(field, op, value) {
  if (!OPS.has(op)) throw invalid('Unsupported query operator ' + op);
  return { _kind: 'where', field: fieldName(field), op, value };
}
export const orderBy = (field, dir = 'asc') => ({ _kind: 'orderBy', field: fieldName(field), dir: dir === 'desc' ? 'desc' : 'asc' });
export const limit = (n) => ({ _kind: 'limit', n });
export function query(q, ...constraints) {
  const c = { filters: q._constraints.filters.slice(), order: q._constraints.order.slice(), limit: q._constraints.limit };
  for (const k of constraints.flat()) {
    if (!k) continue;
    if (k._kind === 'where') {
      let v = k.value;
      if (k.field === '__name__') v = Array.isArray(v) ? v.map((x) => (x && x.__docRef ? x.id : x)) : v && v.__docRef ? v.id : v;
      c.filters.push([k.field, k.op, encode(v)]);
    } else if (k._kind === 'orderBy') c.order.push([k.field, k.dir]);
    else if (k._kind === 'limit') c.limit = k.n;
    else throw invalid('Unsupported query constraint');
  }
  return new Query(q instanceof Query ? q._coll : q, c);
}

// ---- snapshots ------------------------------------------------------------
const META = Object.freeze({ hasPendingWrites: false, fromCache: false });
export class DocumentSnapshot {
  constructor(ref, raw, metadata = META) { this.ref = ref; this.id = ref.id; this._raw = raw; this.metadata = metadata; }
  exists() { return this._raw != null; }
  data() { return this._raw == null ? undefined : decode(this._raw); }
  get(field) {
    if (this._raw == null) return undefined;
    let v = this._raw;
    for (const k of fieldName(field).split('.')) { if (v == null || typeof v !== 'object') return undefined; v = v[k]; }
    return decode(v);
  }
}
export class QueryDocumentSnapshot extends DocumentSnapshot {}
export class QuerySnapshot {
  constructor(q, docs, changes) { this.query = q; this.docs = docs; this._changes = changes; this.metadata = META; }
  get size() { return this.docs.length; }
  get empty() { return this.docs.length === 0; }
  forEach(fn, thisArg) { this.docs.forEach(fn, thisArg); }
  docChanges() { return this._changes || this.docs.map((doc, i) => ({ type: 'added', doc, oldIndex: -1, newIndex: i })); }
}

function invalid(msg) { return Object.assign(new Error(msg), { code: 'invalid-argument', name: 'FirebaseError' }); }
const collOf = (q) => (q instanceof Query ? q._coll : q);

// ---- reads ------------------------------------------------------------------
export async function getDoc(ref) {
  const out = await transport().rpc('doc_get', { collection: ref._collection, id: ref.id });
  return new DocumentSnapshot(ref, out && out.exists ? out.data : null);
}
export const getDocFromServer = getDoc;
export const getDocFromCache = getDoc;

async function runQuery(q, countOnly = false) {
  const c = q._constraints;
  return transport().rpc('doc_query', {
    collection: collOf(q).path, filters: c.filters, order_by: c.order, max_rows: c.limit, count_only: countOnly
  });
}
export async function getDocs(q) {
  const rows = (await runQuery(q)) || [];
  const coll = collOf(q);
  return new QuerySnapshot(q, rows.map((r) => new QueryDocumentSnapshot(doc(coll, r.id), r.data)));
}
export const getDocsFromServer = getDocs;
export const getDocsFromCache = getDocs;
export async function getCountFromServer(q) {
  const out = await runQuery(q, true);
  return { data: () => ({ count: Number((out && out.count) || 0) }) };
}

// ---- writes -----------------------------------------------------------------
const written = new Set(); // paths this page just wrote, so listeners mark them as our own
function noteWrite(paths) { paths.forEach((p) => written.add(p)); pokeListeners(); }

function writeOp(ref, kind, data, options) {
  if (kind === 'set') return { collection: ref._collection, id: ref.id, op: options && (options.merge || options.mergeFields) ? 'merge' : 'set', data: encode(data) };
  if (kind === 'update') return { collection: ref._collection, id: ref.id, op: 'update', data: encode(data) };
  if (kind === 'create') return { collection: ref._collection, id: ref.id, op: 'create', data: encode(data) };
  return { collection: ref._collection, id: ref.id, op: 'delete', data: {} };
}
function updateArgs(fieldOrData, value, more) {
  if (typeof fieldOrData === 'string' || fieldOrData instanceof FieldPath) {
    const out = { [fieldName(fieldOrData)]: value };
    for (let i = 0; i < more.length; i += 2) out[fieldName(more[i])] = more[i + 1];
    return out;
  }
  return fieldOrData;
}
async function single(o, path) {
  await transport().rpc('doc_write', { collection: o.collection, id: o.id, op: o.op, data: o.data });
  noteWrite([path]);
}
export async function setDoc(ref, data, options) { await single(writeOp(ref, 'set', data, options), ref.path); }
export async function updateDoc(ref, fieldOrData, value, ...more) { await single(writeOp(ref, 'update', updateArgs(fieldOrData, value, more)), ref.path); }
export async function deleteDoc(ref) { await single(writeOp(ref, 'delete'), ref.path); }
export async function addDoc(coll, data) {
  const ref = doc(coll);
  await single(writeOp(ref, 'create', data), ref.path);
  return ref;
}

export class WriteBatch {
  constructor() { this._ops = []; this._paths = []; this._done = false; }
  set(ref, data, options) { this._ops.push(writeOp(ref, 'set', data, options)); this._paths.push(ref.path); return this; }
  update(ref, f, v, ...more) { this._ops.push(writeOp(ref, 'update', updateArgs(f, v, more))); this._paths.push(ref.path); return this; }
  delete(ref) { this._ops.push(writeOp(ref, 'delete')); this._paths.push(ref.path); return this; }
  async commit() {
    if (this._done) throw invalid('A write batch can only be committed once');
    this._done = true;
    if (!this._ops.length) return;
    await transport().rpc('doc_batch', { ops: this._ops });
    noteWrite(this._paths);
  }
}
export const writeBatch = () => new WriteBatch();

export class Transaction {
  constructor() { this._reads = new Map(); this._batch = new WriteBatch(); }
  async get(ref) {
    const snap = await getDoc(ref);
    if (!this._reads.has(ref.path)) this._reads.set(ref.path, { collection: ref._collection, id: ref.id, op: 'verify', expect: snap._raw });
    return snap;
  }
  set(ref, data, options) { this._batch.set(ref, data, options); return this; }
  update(ref, f, v, ...more) { this._batch.update(ref, f, v, ...more); return this; }
  delete(ref) { this._batch.delete(ref); return this; }
}
export async function runTransaction(firestore, updateFn, options = {}) {
  const attempts = options.maxAttempts || 5;
  for (let i = 1; ; i++) {
    const tx = new Transaction();
    const result = await updateFn(tx);
    const ops = tx._batch._ops;
    if (!ops.length) return result;
    try {
      await transport().rpc('doc_batch', { ops: [...tx._reads.values(), ...ops] });
      noteWrite(tx._batch._paths);
      return result;
    } catch (e) {
      if (e.code !== 'aborted' || i >= attempts) throw e;
      await new Promise((r) => setTimeout(r, 50 * i + Math.random() * 100));
    }
  }
}

// ---- live listeners (polling) ---------------------------------------------
const active = new Set();
let timer = null;
function pokeListeners() { active.forEach((l) => l.poll()); }
function schedule() {
  if (timer || !active.size) return;
  timer = setInterval(() => {
    if (globalThis.document && globalThis.document.hidden) return;
    pokeListeners();
    written.clear();
  }, POLL_MS);
}
if (globalThis.document && globalThis.addEventListener) {
  globalThis.document.addEventListener('visibilitychange', () => { if (!globalThis.document.hidden) pokeListeners(); });
}

export function onSnapshot(target, ...args) {
  if (args[0] && typeof args[0] === 'object' && typeof args[0].next !== 'function' && typeof args[0] !== 'function') args.shift(); // options
  let next = args[0]; let error = args[1];
  if (next && typeof next === 'object') { error = next.error; next = next.next; }
  const isDoc = target instanceof DocumentReference;
  let known = null; // id -> json of data
  let busy = false; let again = false; let stopped = false;

  const l = {
    async poll() {
      if (stopped) return;
      if (busy) { again = true; return; }
      busy = true;
      try {
        if (isDoc) {
          const snap = await getDoc(target);
          const j = JSON.stringify(snap._raw);
          if (known === null || known !== j) {
            snap.metadata = { hasPendingWrites: known !== null && written.has(target.path), fromCache: false };
            known = j;
            if (!stopped && next) next(snap);
          }
        } else {
          const rows = (await runQuery(target)) || [];
          const coll = collOf(target);
          const first = known === null; // the first snapshot is the server's data, never "pending"
          const docs = []; const changes = []; const now = new Map();
          rows.forEach((r, i) => {
            const d = new QueryDocumentSnapshot(doc(coll, r.id), r.data);
            d.metadata = { hasPendingWrites: !first && written.has(d.ref.path), fromCache: false };
            const j = JSON.stringify(r.data);
            now.set(r.id, j);
            docs.push(d);
            if (!known || !known.has(r.id)) changes.push({ type: 'added', doc: d, oldIndex: -1, newIndex: i });
            else if (known.get(r.id) !== j) changes.push({ type: 'modified', doc: d, oldIndex: i, newIndex: i });
          });
          if (known) {
            for (const [id, j] of known) {
              if (!now.has(id)) changes.push({ type: 'removed', doc: new QueryDocumentSnapshot(doc(coll, id), JSON.parse(j)), oldIndex: -1, newIndex: -1 });
            }
          }
          known = now;
          if (!stopped && next && (first || changes.length)) next(new QuerySnapshot(target, docs, changes));
        }
      } catch (e) {
        if (!stopped && error) error(e);
        else if (!stopped) console.warn('onSnapshot', e);
      } finally {
        busy = false;
        if (again) { again = false; l.poll(); }
      }
    }
  };
  active.add(l);
  l.poll();
  schedule();
  return () => {
    stopped = true;
    active.delete(l);
    if (!active.size && timer) { clearInterval(timer); timer = null; }
  };
}

// Odds and ends some code paths touch.
export const enableIndexedDbPersistence = async () => {};
export const enableMultiTabIndexedDbPersistence = async () => {};
export const persistentLocalCache = () => ({});
export const persistentMultipleTabManager = () => ({});
export const connectFirestoreEmulator = () => {};
export const terminate = async () => {};
export const waitForPendingWrites = async () => {};
