// Callable functions (onCall in functions/index.js) over HTTP:
//   POST /functions/v1/crm-call/<name>   body {"data": ...}
// Answers {"result": ...} or {"error": {"message", "status"}} like Firebase.
import { rt, json, claims, cors, HTTP_STATUS } from '../_shared/runtime.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json(405, { error: { message: 'POST only', status: 'INVALID_ARGUMENT' } });
  const name = new URL(req.url).pathname.split('/').filter(Boolean).pop() || '';
  const c = claims(req);
  // Signed-in callers only; the anon key is a signed-out visitor.
  const auth = c.role === 'authenticated'
    ? {
        uid: (c.app_metadata && c.app_metadata.uid) || c.sub,
        token: { ...c, phone_number: c.phone ? '+' + String(c.phone).replace(/^\+/, '') : undefined, email: c.email }
      }
    : null;
  let body: any = {};
  try { body = await req.json(); } catch { /* empty body */ }
  try {
    const result = await rt.call(name, auth, body.data, { headers: Object.fromEntries(req.headers), ip: (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() });
    await rt.drain().catch(() => {}); // run the handlers the call's writes started
    return json(200, { result: result === undefined ? null : result });
  } catch (e: any) {
    const code = e && e.httpsError ? e.code : 'internal';
    if (!(e && e.httpsError)) console.error(name, e);
    return json(HTTP_STATUS[code] || 500, {
      error: { message: e && e.httpsError ? e.message : 'Internal error', status: String(code).toUpperCase().replace(/-/g, '_') }
    });
  }
});
