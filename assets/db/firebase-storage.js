// Stand-in for firebase-storage.js over Supabase Storage (bucket "uploads",
// same paths as before). Who may read or add a file is decided by the
// policies in supabase/migrations/*_storage.sql.
//
// getDownloadURL returns a signed link that lasts ten years. Firebase's
// download links never expired and the pages store them in documents
// (invoiceUrl, fileUrl, ...), so a short-lived link would break them.
import { transport } from './transport.js';

const BUCKET = 'uploads';
const TEN_YEARS = 10 * 365 * 24 * 3600;

export const getStorage = (app) => ({ app, bucket: BUCKET });
export function ref(storage, path = '') {
  const clean = String(path).replace(/^\/+|\/+$/g, '');
  const parts = clean.split('/');
  return { storage, bucket: BUCKET, fullPath: clean, name: parts[parts.length - 1], toString: () => `gs://${BUCKET}/${clean}` };
}

function storageError(e) {
  const status = e && (e.status || (e.body && Number(e.body.statusCode)));
  const code = e && e.code === 'unavailable' ? 'storage/retry-limit-exceeded'
    : status === 403 || status === 401 || /row-level security|unauthori[sz]ed/i.test(e && e.message) ? 'storage/unauthorized'
    : status === 404 ? 'storage/object-not-found'
    : status === 413 || /size/i.test(e && e.message) ? 'storage/quota-exceeded'
    : status === 409 ? 'storage/unauthorized'
    : 'storage/unknown';
  return Object.assign(new Error((e && e.message) || code), { code, name: 'FirebaseError' });
}

export async function uploadBytes(r, data, metadata = {}) {
  const type = metadata.contentType || (data && data.type) || 'application/octet-stream';
  try {
    await transport().upload(r.bucket, r.fullPath, data, type);
  } catch (e) {
    throw storageError(e);
  }
  return { ref: r, metadata: { fullPath: r.fullPath, name: r.name, contentType: type, size: data && (data.size ?? data.byteLength) } };
}
export async function uploadString(r, value, format, metadata = {}) {
  let blob = value;
  if (format === 'data_url') {
    const [head, b64] = String(value).split(',');
    const bin = atob(b64);
    blob = new Blob([Uint8Array.from(bin, (ch) => ch.charCodeAt(0))], { type: (head.match(/data:([^;]+)/) || [])[1] });
  }
  return uploadBytes(r, blob, metadata);
}
export async function getDownloadURL(r) {
  try { return await transport().signedUrl(r.bucket, r.fullPath, TEN_YEARS); } catch (e) { throw storageError(e); }
}
export async function deleteObject(r) {
  try { await transport().remove(r.bucket, r.fullPath); } catch (e) { throw storageError(e); }
}
