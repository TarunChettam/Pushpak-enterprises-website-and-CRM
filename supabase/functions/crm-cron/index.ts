// Scheduled functions (onSchedule in functions/index.js), started by pg_cron:
//   POST {"name": "escalationSweep" | "documentExpiryCheck"}. Service role only.
import { rt, json, isService } from '../_shared/runtime.ts';

Deno.serve(async (req) => {
  if (!isService(req)) return json(403, { error: 'service role only' });
  const { name } = await req.json().catch(() => ({}));
  try {
    await rt.schedule(String(name || ''));
    await rt.drain();
    return json(200, { ok: true });
  } catch (e) {
    return json(500, { error: String(e && (e as Error).message) });
  }
});
