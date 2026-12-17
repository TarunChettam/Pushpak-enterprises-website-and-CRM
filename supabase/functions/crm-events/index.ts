// Runs the change-event handlers (Firestore triggers in functions/index.js)
// for every pending row of app.doc_events. Called by the database after
// changes and by the one-minute sweep; service role only.
import { rt, json, isService } from '../_shared/runtime.ts';

Deno.serve(async (req) => {
  if (!isService(req)) return json(403, { error: 'service role only' });
  try {
    const ran = await rt.drain();
    return json(200, { ran: ran.length });
  } catch (e) {
    return json(500, { error: String(e && (e as Error).message) });
  }
});
