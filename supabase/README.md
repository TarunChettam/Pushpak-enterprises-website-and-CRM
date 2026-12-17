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
- Browsers read through row-level security and write only through
  `app.doc_write(collection, id, op, data)` and `app.doc_batch(ops)`, which keep
  Firestore's set / merge / update / delete behaviour and apply the write rule.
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
