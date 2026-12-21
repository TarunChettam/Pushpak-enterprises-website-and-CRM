// The app's own calls to Supabase (api.* functions) for syncing, with the
// signed-in user's token. Errors carry Firestore-style codes; no internet
// is 'unavailable'.
const PG_CODES = {
  42501: 'permission-denied', 23505: 'already-exists', P0002: 'not-found', 40001: 'aborted', '40P01': 'aborted',
  22023: 'invalid-argument', '22P02': 'invalid-argument', PGRST301: 'unauthenticated', PGRST303: 'unauthenticated'
};
const fail = (code, message) => Object.assign(new Error(message), { code });

export function makeRemote({ url, anonKey, getToken, fetchFn = globalThis.fetch }) {
  const base = String(url || '').replace(/\/$/, '');
  return {
    async rpc(name, args) {
      if (!base || !anonKey) throw fail('unavailable', 'The database is not configured (assets/db/config.js).');
      const token = getToken();
      if (!token) throw fail('unauthenticated', 'Not signed in');
      let res;
      try {
        res = await fetchFn(`${base}/rest/v1/rpc/${name}`, {
          method: 'POST',
          headers: { apikey: anonKey, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Content-Profile': 'api', 'Accept-Profile': 'api' },
          body: JSON.stringify(args)
        });
      } catch (e) {
        throw fail('unavailable', 'No internet: ' + (e && e.message));
      }
      const text = await res.text();
      let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
      if (res.ok) return json;
      const code = (json && PG_CODES[json.code]) || (res.status === 401 ? 'unauthenticated' : res.status >= 500 ? 'unavailable' : /permission-denied/.test(json && json.message) ? 'permission-denied' : 'unknown');
      throw fail(code, (json && json.message) || res.statusText);
    }
  };
}
