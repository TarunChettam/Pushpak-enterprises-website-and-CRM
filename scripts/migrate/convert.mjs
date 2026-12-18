// Pure helpers for the one-time Firestore -> Supabase copy (no network).
// Used by copy-auth.mjs, copy-storage.mjs and copy-firestore.mjs, and
// tested in tests/unit/migrate-convert.test.mjs.
import crypto from 'node:crypto';

// Firestore value (from firebase-admin) -> JSON stored in Postgres.
//   Timestamp        -> {"$ts": "YYYY-MM-DDTHH:MM:SS.ffffffZ"}
//   DocumentReference-> its path ("users/abc"), as the Postgres adapter writes it
//   GeoPoint         -> {latitude, longitude}
//   Bytes / Buffer   -> base64 text
// Strings that are Firebase Storage download links are passed to rewriteUrl.
export function toPg(v, rewriteUrl = (s) => s) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return rewriteUrl(v);
  if (typeof v !== 'object') return Number.isNaN(v) ? null : v;
  if (Array.isArray(v)) return v.map((x) => toPg(x, rewriteUrl));
  if (typeof v.toDate === 'function' && typeof v.seconds === 'number' && typeof v.nanoseconds === 'number') {
    const base = new Date(v.seconds * 1000).toISOString().slice(0, 19);
    return { $ts: `${base}.${String(Math.floor(v.nanoseconds / 1000)).padStart(6, '0')}Z` };
  }
  if (v instanceof Date) return toPg({ seconds: Math.floor(v.getTime() / 1000), nanoseconds: (v.getTime() % 1000) * 1e6, toDate: () => v }, rewriteUrl);
  if (typeof v.path === 'string' && v.firestore && typeof v.collection === 'function') return v.path;
  if (typeof v.latitude === 'number' && typeof v.longitude === 'number' && Object.keys(v).length <= 2) return { latitude: v.latitude, longitude: v.longitude };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('base64');
  if (typeof v.toBase64 === 'function') return v.toBase64();
  const out = {};
  for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = toPg(x, rewriteUrl);
  return out;
}

// Path inside the bucket from a Firebase Storage download link, or null.
//   https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<encoded path>?alt=media&token=...
export function storagePathOf(url) {
  const m = /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/[^/]+\/o\/([^?#]+)/.exec(String(url));
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
}

// Firestore collection name -> table name (same rule as app.table_name).
export const tableName = (c) => c.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

// Stable Supabase user id (uuid v5) for a Firebase uid, so a re-run of the
// copy finds the same accounts.
const NAMESPACE = '6f0c6c8e-3f5a-4b8e-9d4e-6a1e2b3c4d5e';
export function userIdFor(firebaseUid) {
  const ns = Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex');
  const h = crypto.createHash('sha1').update(Buffer.concat([ns, Buffer.from(String(firebaseUid))])).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// Firebase's scrypt password hash in the form Supabase Auth checks at sign-in,
// so staff keep their passwords. params: Firebase console > Authentication >
// Users > ⋮ > Password hash parameters (keep them out of the repository).
export function firebaseScryptHash(user, params) {
  if (!user.passwordHash || !user.passwordSalt) return null;
  const { signerKey, saltSeparator, rounds, memCost } = params;
  return `$fbscrypt$v=1,n=${memCost},r=${rounds},p=1,ss=${saltSeparator},sk=${signerKey}$${user.passwordSalt}$${user.passwordHash}`;
}

// Firebase Auth user (admin listUsers) -> body for POST /auth/v1/admin/users.
export function authUserBody(user, params) {
  const body = {
    id: userIdFor(user.uid),
    app_metadata: { uid: user.uid, migrated_from: 'firebase' },
    user_metadata: user.displayName ? { name: user.displayName } : {}
  };
  if (user.email) { body.email = user.email; body.email_confirm = true; }
  if (user.phoneNumber) { body.phone = String(user.phoneNumber).replace(/^\+/, ''); body.phone_confirm = true; }
  const hash = params && firebaseScryptHash(user, params);
  if (hash) body.password_hash = hash;
  if (user.disabled) body.ban_duration = '876000h'; // 100 years, as the admin shim does
  return body;
}

// Checks a password against a Firebase scrypt hash (for the copy's own
// self-test with a known account; Supabase does this itself at sign-in).
export function checkFirebasePassword(password, saltB64, hashB64, params) {
  const N = 2 ** Number(params.memCost);
  const salt = Buffer.concat([Buffer.from(saltB64, 'base64'), Buffer.from(params.saltSeparator, 'base64')]);
  const derived = crypto.scryptSync(Buffer.from(password, 'utf8'), salt, 32, { N, r: Number(params.rounds), p: 1, maxmem: 256 * N * Number(params.rounds) });
  const cipher = crypto.createCipheriv('aes-256-ctr', derived, Buffer.alloc(16, 0));
  const out = Buffer.concat([cipher.update(Buffer.from(params.signerKey, 'base64')), cipher.final()]);
  return out.toString('base64') === hashB64;
}
