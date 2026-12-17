// Stand-in for firebase-auth.js over Supabase Auth.
// Staff sign in with email and password; customers with a phone code (SMS).
// A user's uid is the Firebase uid they had before the move (kept in
// app_metadata.uid), or the Supabase user id for accounts made since.
// Only the default app keeps its session (in localStorage, shared by tabs);
// a second app, as the Super Admin page uses to create staff accounts,
// signs in only in memory so the admin stays signed in.

import { transport, getSession, setSession, onSession } from './transport.js';

function jwtClaims(token) {
  try {
    const b = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(escape(atob(b + '==='.slice((b.length + 3) % 4)))));
  } catch { return {}; }
}

// Supabase error -> Firebase auth error code (the pages show messages by code).
const ERRORS = [
  [/invalid.?credentials|invalid login|invalid_grant/i, 'auth/invalid-credential'],
  [/user.?already.?exists|already registered|email_exists/i, 'auth/email-already-in-use'],
  [/phone_exists|phone.*already/i, 'auth/credential-already-in-use'],
  [/weak.?password|password should be/i, 'auth/weak-password'],
  [/email_address_invalid|invalid.*email|unable to validate email/i, 'auth/invalid-email'],
  [/otp_expired|token has expired|expired/i, 'auth/code-expired'],
  [/invalid.*(otp|token)|otp.*invalid/i, 'auth/invalid-verification-code'],
  [/invalid.*phone|phone.*invalid/i, 'auth/invalid-phone-number'],
  [/rate|too many|over_.*limit/i, 'auth/too-many-requests'],
  [/provider.?disabled|signups? not allowed|not enabled/i, 'auth/operation-not-allowed'],
  [/captcha/i, 'auth/captcha-check-failed'],
  [/user.?not.?found/i, 'auth/user-not-found']
];
function authError(e) {
  if (e && e.code === 'unavailable') return Object.assign(new Error(e.message), { code: 'auth/network-request-failed', name: 'FirebaseError' });
  const body = (e && e.body) || {};
  const text = [body.error_code, body.code, body.error, body.msg, body.error_description, e && e.message].filter((x) => typeof x === 'string').join(' ');
  const hit = (e && e.status === 429) ? 'auth/too-many-requests' : (ERRORS.find(([re]) => re.test(text)) || [])[1];
  return Object.assign(new Error(text || 'Sign-in failed'), { code: hit || 'auth/internal-error', name: 'FirebaseError' });
}
async function call(path, body, method) {
  try { return await transport().authRequest(path, body, method); } catch (e) { throw authError(e); }
}

function makeUser(auth, s) {
  if (!s || !s.access_token) return null;
  const u = s.user || {};
  const c = jwtClaims(s.access_token);
  const meta = u.app_metadata || c.app_metadata || {};
  const phone = u.phone || c.phone;
  return {
    uid: meta.uid || u.id || c.sub,
    email: u.email || c.email || null,
    emailVerified: !!u.email_confirmed_at,
    phoneNumber: phone ? '+' + String(phone).replace(/^\+/, '') : null,
    displayName: (u.user_metadata && u.user_metadata.name) || null,
    isAnonymous: false,
    providerData: [],
    metadata: { creationTime: u.created_at, lastSignInTime: u.last_sign_in_at },
    async getIdToken() { return auth._token(); },
    async getIdTokenResult() {
      const token = await auth._token();
      const claims = { ...jwtClaims(token) };
      if (claims.phone) claims.phone_number = '+' + String(claims.phone).replace(/^\+/, '');
      return { token, claims, expirationTime: new Date((claims.exp || 0) * 1000).toISOString() };
    },
    async reload() { const fresh = await call('user', undefined, 'GET'); auth._set({ ...auth._session, user: fresh }); },
    toJSON() { return { uid: this.uid, email: this.email, phoneNumber: this.phoneNumber }; }
  };
}

class Auth {
  constructor(app) {
    this.app = app;
    this.name = (app && app.name) || '[DEFAULT]';
    this._primary = this.name === '[DEFAULT]';
    this._listeners = new Set();
    this._session = this._primary ? getSession() : null;
    this.languageCode = null;
    this.settings = { appVerificationDisabledForTesting: false };
    if (this._primary) onSession((s) => { this._session = s; this._emit(); });
  }
  get currentUser() { return makeUser(this, this._session); }
  _set(s) {
    if (this._primary) setSession(s); // notifies via onSession
    else { this._session = s && s.access_token ? s : null; this._emit(); }
  }
  _emit() { const u = this.currentUser; this._listeners.forEach((fn) => fn(u)); }
  async _token() {
    if (this._primary) { this._session = getSession(); }
    const s = this._session;
    if (!s) return null;
    if (this._primary && s.expires_at - 60 < Date.now() / 1000) {
      try { this._set(await call('token?grant_type=refresh_token', { refresh_token: s.refresh_token })); } catch { /* keep */ }
    }
    return this._session && this._session.access_token;
  }
  onAuthStateChanged(fn) {
    const cb = typeof fn === 'function' ? fn : fn && fn.next;
    this._listeners.add(cb);
    Promise.resolve().then(() => cb(this.currentUser));
    return () => this._listeners.delete(cb);
  }
  async signOut() {
    // The server logout uses the default session's token, so only the default app calls it.
    if (this._primary && this._session) { try { await transport().authRequest('logout?scope=local', {}, 'POST'); } catch { /* already gone */ } }
    this._set(null);
  }
}

const auths = new Map();
export function getAuth(app) {
  const key = (app && app.name) || '[DEFAULT]';
  if (!auths.has(key)) auths.set(key, new Auth(app));
  return auths.get(key);
}
export const initializeAuth = (app) => getAuth(app);
export const onAuthStateChanged = (auth, fn) => auth.onAuthStateChanged(fn);
export const onIdTokenChanged = onAuthStateChanged;
export const signOut = (auth) => auth.signOut();

const credential = (auth, operationType) => ({ user: auth.currentUser, providerId: null, operationType });
function withSession(auth, out, uidFallback) {
  if (out && out.access_token) { auth._set(out); return credential(auth, 'signIn'); }
  // Sign-up without a session (email confirmation switched on in Supabase).
  const u = (out && (out.user || out)) || {};
  return { user: { uid: (u.app_metadata && u.app_metadata.uid) || u.id || uidFallback, email: u.email || null }, providerId: null, operationType: 'signIn' };
}

export async function signInWithEmailAndPassword(auth, email, password) {
  return withSession(auth, await call('token?grant_type=password', { email, password }));
}
export async function createUserWithEmailAndPassword(auth, email, password) {
  return withSession(auth, await call('signup', { email, password }));
}
export async function sendPasswordResetEmail(auth, email) {
  await call('recover', { email });
}

// Phone sign-in. Supabase sends the SMS; RecaptchaVerifier is kept so the
// pages need no change (Supabase's own captcha can be switched on later).
export class RecaptchaVerifier {
  constructor(auth, container, params) { this.type = 'recaptcha'; this._params = params || {}; }
  async render() { return 0; }
  async verify() { return ''; }
  clear() {}
}
const digits = (phone) => String(phone).replace(/[^\d]/g, '');
export async function signInWithPhoneNumber(auth, phoneNumber) {
  const phone = digits(phoneNumber);
  await call('otp', { phone });
  return {
    verificationId: phone,
    async confirm(code) { return withSession(auth, await call('verify', { type: 'sms', phone, token: String(code) })); }
  };
}
export async function linkWithPhoneNumber(user, phoneNumber) {
  const auth = getAuth();
  const phone = digits(phoneNumber);
  await call('user', { phone }, 'PUT');
  return {
    verificationId: phone,
    async confirm(code) {
      const out = await call('verify', { type: 'phone_change', phone, token: String(code) });
      if (out && out.access_token) auth._set(out);
      else await auth.currentUser.reload();
      return credential(auth, 'link');
    }
  };
}
export async function updatePassword(user, password) { await call('user', { password }, 'PUT'); }
export async function updateEmail(user, email) { await call('user', { email }, 'PUT'); }
export async function updateProfile(user, profile) { await call('user', { data: { name: profile.displayName } }, 'PUT'); }
export const setPersistence = async () => {};
export const browserLocalPersistence = { type: 'LOCAL' };
export const browserSessionPersistence = { type: 'SESSION' };
export const inMemoryPersistence = { type: 'NONE' };
export const connectAuthEmulator = () => {};
