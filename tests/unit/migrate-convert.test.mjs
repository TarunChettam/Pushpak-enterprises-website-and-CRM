// scripts/migrate/convert.mjs: how Firebase data and accounts are turned
// into Supabase data at the one-time copy.
import test from 'node:test';
import assert from 'node:assert';
import { toPg, storagePathOf, tableName, userIdFor, authUserBody, checkFirebasePassword, firebaseScryptHash } from '../../scripts/migrate/convert.mjs';

// Firebase's own published sample (github.com/firebase/scrypt).
const PARAMS = { signerKey: 'jxspr8Ki0RYycVU8zykbdLGjFQ3McFUH0uiiTvC8pVMXAn210wjLNmdZJzxUECKbm0QsEmYUSDzZvpjeJ9WmXA==', saltSeparator: 'Bw==', rounds: 8, memCost: 14 };
const SAMPLE = { salt: '42xEC+ixf3L2lw==', hash: 'lSrfV15cpx95/sZS2W9c9Kp6i/LVgQNDNC/qzrCnh1SAyZvqmZqAjTdn3aoItz+VHjoZilo78198JAdRuid5lQ==' };

test('Firestore values become the stored JSON (timestamps to the microsecond, references as paths)', () => {
  const ts = { seconds: 1767323045, nanoseconds: 123456789, toDate() { return new Date(this.seconds * 1000); } };
  const ref = { path: 'users/abc', firestore: {}, collection() {} };
  const out = toPg({ at: ts, who: ref, geo: { latitude: 16.2, longitude: 77.3 }, list: [ts, null, 1], nested: { gone: undefined, ok: true }, bad: NaN });
  assert.deepStrictEqual(out, {
    at: { $ts: '2026-01-02T03:04:05.123456Z' }, who: 'users/abc', geo: { latitude: 16.2, longitude: 77.3 },
    list: [{ $ts: '2026-01-02T03:04:05.123456Z' }, null, 1], nested: { ok: true }, bad: null
  });
});

test('Firebase Storage download links are found and rewritten anywhere in a document', () => {
  const link = 'https://firebasestorage.googleapis.com/v0/b/makwell-websiteandcrm.firebasestorage.app/o/claims%2Ft1%2Fbill%201.jpg?alt=media&token=x';
  assert.strictEqual(storagePathOf(link), 'claims/t1/bill 1.jpg');
  assert.strictEqual(storagePathOf('https://example.com/a.jpg'), null);
  const out = toPg({ invoiceUrl: link, docs: [{ fileUrl: link }], note: 'plain' }, (s) => (storagePathOf(s) ? 'NEW:' + storagePathOf(s) : s));
  assert.deepStrictEqual(out, { invoiceUrl: 'NEW:claims/t1/bill 1.jpg', docs: [{ fileUrl: 'NEW:claims/t1/bill 1.jpg' }], note: 'plain' });
});

test('collection names map to the same tables as the database', () => {
  assert.strictEqual(tableName('serviceJobs'), 'service_jobs');
  assert.strictEqual(tableName('distributorProductRegistrations'), 'distributor_product_registrations');
  assert.strictEqual(tableName('users'), 'users');
});

test('accounts keep their Firebase uid and get the same Supabase id on every run', () => {
  assert.strictEqual(userIdFor('abc'), userIdFor('abc'));
  assert.notStrictEqual(userIdFor('abc'), userIdFor('abd'));
  assert.match(userIdFor('abc'), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const staff = authUserBody({ uid: 'fb1', email: 'sa@pe.test', passwordHash: SAMPLE.hash, passwordSalt: SAMPLE.salt, disabled: true }, PARAMS);
  assert.deepStrictEqual(staff.app_metadata, { uid: 'fb1', migrated_from: 'firebase' });
  assert.strictEqual(staff.email_confirm, true);
  assert.strictEqual(staff.ban_duration, '876000h', 'switched-off accounts stay off');
  assert.strictEqual(staff.password_hash, `$fbscrypt$v=1,n=14,r=8,p=1,ss=Bw==,sk=${PARAMS.signerKey}$${SAMPLE.salt}$${SAMPLE.hash}`);
  const customer = authUserBody({ uid: 'fb2', phoneNumber: '+919000000001' }, PARAMS);
  assert.strictEqual(customer.phone, '919000000001');
  assert.strictEqual(customer.phone_confirm, true);
  assert.ok(!('password_hash' in customer) && !('email' in customer));
  assert.strictEqual(firebaseScryptHash({}, PARAMS), null);
});

test('the Firebase password hash check matches Firebase\'s published sample', () => {
  assert.strictEqual(checkFirebasePassword('user1password', SAMPLE.salt, SAMPLE.hash, PARAMS), true);
  assert.strictEqual(checkFirebasePassword('user1Password', SAMPLE.salt, SAMPLE.hash, PARAMS), false);
});
