// Phase 5 item 2 (Storage) — upload/read rules for photos and documents,
// including the Firestore lookups the Storage rules make (who owns the
// ticket / roster record).
import test from 'node:test';
import { ref, uploadBytes, getBytes, deleteObject } from 'firebase/storage';
import { makeEnv, reset, USERS, assertSucceeds, assertFails } from './env.mjs';
import { STORAGE_CASES as cases, SEEDED, IMG } from './storage-cases.mjs';

const small = () => new Uint8Array([1, 2, 3, 4]);
const big = () => new Uint8Array(10 * 1024 * 1024 + 1);

test.describe('Storage rules', () => {
  let env;
  const as = (who) => {
    if (who === 'anon') return env.unauthenticatedContext().storage();
    return env.authenticatedContext(who, USERS[who] && USERS[who].email ? { email: USERS[who].email } : {}).storage();
  };
  test.before(async () => {
    env = await makeEnv({ storage: true });
    await reset(env);
    await env.withSecurityRulesDisabled(async (ctx) => {
      const s = ctx.storage();
      for (const p of SEEDED) {
        await uploadBytes(ref(s, p), small(), IMG);
      }
    });
  });
  test.after(async () => { if (env) await env.cleanup(); });

  for (const [who, op, p, meta, expected, note] of cases) {
    test(`${who} ${op} ${p} -> ${expected}${note ? ' (' + note + ')' : ''}`, async () => {
      const r = ref(as(who), p);
      const run = op === 'get' ? getBytes(r) : op === 'delete' ? deleteObject(r) : uploadBytes(r, op === 'putBig' ? big() : small(), meta);
      await (expected === 'allow' ? assertSucceeds(run) : assertFails(run));
    });
  }
});
