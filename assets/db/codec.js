// Values as the pages see them (Firebase style) <-> values as stored in
// Postgres (JSON). Timestamps are stored as {"$ts": "ISO with 6 digits"};
// serverTimestamp(), increment(), arrayUnion() and friends travel as
// {"$op": ...} markers that the database resolves.

export class Timestamp {
  constructor(seconds, nanoseconds = 0) { this.seconds = seconds; this.nanoseconds = nanoseconds; }
  static now() { return Timestamp.fromMillis(Date.now()); }
  static fromDate(d) { return Timestamp.fromMillis(d.getTime()); }
  static fromMillis(ms) {
    const sec = Math.floor(ms / 1000);
    return new Timestamp(sec, Math.round((ms - sec * 1000) * 1e6));
  }
  static fromIso(iso) {
    const ms = Date.parse(iso);
    const m = String(iso).match(/\.(\d+)Z$/);
    return new Timestamp(Math.floor(ms / 1000), m ? Number((m[1] + '000000000').slice(0, 9)) : 0);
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
  toString() { return `Timestamp(seconds=${this.seconds}, nanoseconds=${this.nanoseconds})`; }
}

export class FieldValue { constructor(json) { this._json = json; } isEqual(o) { return o instanceof FieldValue && JSON.stringify(o._json) === JSON.stringify(this._json); } }
export const serverTimestamp = () => new FieldValue({ $op: 'serverTimestamp' });
export const deleteField = () => new FieldValue({ $op: 'delete' });
export const increment = (n) => new FieldValue({ $op: 'increment', n });
export const arrayUnion = (...v) => new FieldValue({ $op: 'arrayUnion', v: v.map(encode) });
export const arrayRemove = (...v) => new FieldValue({ $op: 'arrayRemove', v: v.map(encode) });

export function encode(v) {
  if (v instanceof FieldValue) return v._json;
  if (v instanceof Timestamp) return { $ts: v.toIso() };
  if (v instanceof Date) return { $ts: Timestamp.fromDate(v).toIso() };
  if (v && typeof v === 'object' && v.__docRef) return v.path;
  if (Array.isArray(v)) return v.map(encode);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = encode(x);
    return out;
  }
  return v === undefined ? null : v;
}

export function decode(v) {
  if (Array.isArray(v)) return v.map(decode);
  if (v && typeof v === 'object') {
    if (typeof v.$ts === 'string' && Object.keys(v).length === 1) return Timestamp.fromIso(v.$ts);
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = decode(x);
    return out;
  }
  return v;
}
