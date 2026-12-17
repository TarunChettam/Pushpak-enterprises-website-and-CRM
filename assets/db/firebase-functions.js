// Stand-in for firebase-functions.js: httpsCallable(fns, name)(data) posts to
// the crm-call Edge Function. Errors carry Firebase's codes
// ('functions/permission-denied', ...), so the pages' handling still works.
import { transport } from './transport.js';

export const getFunctions = (app, region) => ({ app, region });
export function httpsCallable(functions, name) {
  return async (data) => ({ data: await transport().callFunction(name, data) });
}
