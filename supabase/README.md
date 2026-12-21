# Supabase (Postgres) port

Work in progress: moving the CRM from Firestore to Supabase Postgres. Nothing
here is live yet; the site and CRM still run on Firebase until the single
cut-over deploy. Design: see the "Makwell CRM: Postgres and offline Windows
design" doc linked from the project.

## How it is laid out

- One table per Firestore collection, same document ids: `id text`, `data jsonb`
  (the document), `created_at`, `updated_at`. Table names are the collection
  names in snake_case (`serviceJobs` → `service_jobs`). `statusLog`
  sub-collections share one `status_log` table keyed by parent.
- `firestore.rules` is ported one-for-one into schema `rules`:
  `rules.<table>_read(id, data)`, optional `rules.<table>_get(id, data)` (where
  Firestore allows `get` but not `list`) and `rules.<table>_write(op, id, old, new)`.
  Role helpers (`isSignedIn`, `isAdmin`, `inMyArea`, …) are `app.*` functions.
- Browsers reach only schema `api` (the REST API exposes nothing else):
  `api.doc_get`, `api.doc_query` (filters, order, limit, count; runs under
  row-level security, so the read rules decide what comes back),
  `api.doc_write(collection, id, op, data)` and `api.doc_batch(ops)`, which keep
  Firestore's set / merge / update / delete behaviour and apply the write rule.
  A batch may carry `verify` entries (the documents a transaction read); it
  fails with "aborted" if one changed, and the browser retries, as Firestore does.
  Server code uses the service role and bypasses both, like the Admin SDK.
- Timestamps are stored as `{"$ts": "<ISO time>"}`. Writes may carry
  `{"$op": "serverTimestamp" | "delete" | "increment" | "arrayUnion" | "arrayRemove"}`.

## Tests

The access cases in `tests/emulator/rules.test.mjs` and `roles.test.mjs` run
unchanged against Postgres (`tests/postgres/runner.mjs` stands in for the
Firebase runner):

```bash
# a local Postgres 16; PG_TEST_URL defaults to postgres://postgres@localhost:54329/postgres
npm install && npm --prefix tests/emulator install
npm run db:migrate:test      # rebuilds the test database from supabase/migrations
npm run test:pg
```

## Server functions

`functions/index.js` runs unchanged on Postgres through `functions/pg/`:
`firestore.js` is a stand-in for the Firestore Admin SDK, and `runtime.js`
hands index.js stand-ins for the Firebase modules and exposes
`dispatch` (change events), `call` (callable functions) and `schedule`.
Every document change is recorded in `app.doc_events`
(migration `…_doc_events.sql`) for the handlers to pick up.

`npm run test:pg` also runs `tests/emulator/workflows.test.mjs` (whole
journeys through rules and functions) on Postgres, via
`tests/postgres/emulator-env.mjs`, plus adapter tests.

## Edge Functions

`npm run build:edge` bundles `functions/index.js` with the runtime into
`supabase/functions/_shared/crm-runtime.js` (CI fails if it is stale, and runs
the workflow journeys on that exact file with `PG_RUNTIME=bundle`). Three
functions wrap it:

| Function | Called by | Does |
| --- | --- | --- |
| `crm-events` | the database after changes, and a one-minute sweep | runs trigger handlers for pending `app.doc_events` |
| `crm-call/<name>` | the browser | callable functions, Firebase request/response shape |
| `crm-cron` | pg_cron | `escalationSweep` hourly, `documentExpiryCheck` 08:00 IST |

Scheduling (`…_schedules.sql`) needs two Vault secrets per project:
`crm_project_url` and `crm_service_role_key`.

While both backends exist, a change to `firestore.rules` needs the same change
in `supabase/migrations` (a new migration file), and the shared case tables
keep the two in step.

## The browser side

The pages still call the Firebase v10 functions (`getDoc`, `onSnapshot`,
`httpsCallable`, `signInWithPhoneNumber`, …) but import them from
`assets/db/firebase-*.js`, stand-ins that talk to Supabase over `fetch`
(no SDK, no build step). `assets/db/config.js` holds the project URL and the
anon key (both public by design). Notes:

- `onSnapshot` polls every 15 s (and right after this page writes); the CRM
  uses it only for pop-up notifications.
- Errors keep Firebase's codes (`permission-denied`, `functions/not-found`,
  `auth/invalid-credential`, `storage/unauthorized`), so the pages' messages work.
- The session lives in localStorage (`makwell-crm-session`), shared by tabs.
  The Super Admin page's second app (used to create staff accounts) signs in
  only in memory.
- `getDownloadURL` returns a ten-year signed link, because the pages store
  these links in documents (Firebase links never expired).

Tests: `tests/unit/backend-shim.test.mjs` (a fake Supabase: what is sent and
how answers and errors map) and `tests/postgres/browser-shim.test.mjs` (the
stand-ins against the real migrated database, as different users).

## Files (Storage)

`storage.rules` is ported in `…_storage.sql`: one private bucket `uploads`
with the same paths, and policies on `storage.objects` calling
`app.storage_read(path)` / `app.storage_write(op, path, size, type)`. The
bucket itself caps files at 10 MB, images and PDF. `tests/postgres/storage.test.mjs`
runs the same cases as `tests/emulator/storage.test.mjs` (shared in
`storage-cases.mjs`).

## Cut-over (the owner does this, once)

1. Create the Supabase project (region Mumbai, `ap-south-1`), then
   `supabase link` and `supabase db push` (applies `migrations/`).
2. Vault secrets `crm_project_url` and `crm_service_role_key` (see Edge
   Functions above); `supabase functions deploy crm-events crm-call crm-cron`;
   function secrets: the same ones `functions/.env` has today (MSG91 key, …).
3. Auth settings: phone sign-in on, with an SMS provider (still to be chosen;
   MSG91 can be used through Supabase's "Send SMS" hook). Site URL = the live site.
4. Fill in `assets/db/config.js` (project URL and anon key).
5. Freeze writes on Firebase (or pick a quiet hour), then run the copy:
   `node scripts/migrate/copy-to-supabase.mjs --dry-run`, then without
   `--dry-run`. It copies accounts (staff keep their passwords when the
   Firebase password hash parameters are given; everyone keeps their uid),
   files (stored links are rewritten) and documents, without re-running any
   change handler, and checks the counts. It can be run again safely.
6. Merge to `main` (publishes the site).
