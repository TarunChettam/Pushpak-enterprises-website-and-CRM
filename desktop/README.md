# Makwell CRM for Windows (offline)

The CRM pages in a Windows app that keeps working without internet. Built for
service centers, technicians and the warehouse (agreed in the design doc).

## How it works

- **Same pages.** `npm run copy-site` copies the website and CRM into `site/`;
  the app serves them from `app://crm/`. Nothing is rewritten for the app.
- **Local copy.** `src/local-store.js` keeps, in one SQLite file, the documents
  the signed-in user may read (the server's read rules decide) and a queue of
  changes not yet uploaded. The file is encrypted (SQLCipher); its key is
  protected by Windows (DPAPI). Signing out, or a different person signing in,
  wipes it.
- **Reads** come from the local copy for the collections in
  `src/offline-config.js` (`SYNCED`); anything else is read from the server.
- **Writes** go straight to the server when online. Offline, changes to jobs,
  status history, notifications, availability and feedback (`OFFLINE_WRITES`)
  are saved on the PC and upload in order when the internet is back. Stock,
  money, approvals and accounts need the internet and say so.
- **Sync** (`src/sync.js`, every 30 s and when the connection returns): upload
  the queue through the same `api.doc_batch` as the browser (same rules, same
  change handlers), then fetch changes since the last sync
  (`api.doc_changes`, migration `…_sync.sql`), and hourly drop local copies
  the user may no longer see (`api.doc_ids`).
- **Conflicts.** Changes upload field by field, so two people changing
  different fields of a job both keep their change; on the same field the
  later upload wins. A change the server refuses (for example the account was
  switched off) is kept in **Unsynced changes** (the bar at the bottom of the
  window), never dropped silently.
- **Updates.** The installer (NSIS) updates itself from GitHub Releases. It is
  unsigned, so Windows SmartScreen warns on first install; a code-signing
  certificate removes that.

## Build and release (the owner)

```bash
cd desktop
npm install
npm run rebuild     # builds the encrypted SQLite module for Electron
npm start           # try it
npm run dist        # installer in desktop/dist/
GH_TOKEN=… npm run release   # publish a GitHub Release the installed apps update from
```

`assets/db/config.js` must hold the Supabase URL and anon key (cut-over step 4
in `supabase/README.md`) before building a release.

## Tests

- `tests/desktop/sync.test.mjs` (in `npm run test:pg`): two "PCs" on the
  migrated database: offline edits, upload, field-level merge, refused changes,
  deletions, moved tickets, status history.
- `tests/desktop/app-smoke.cjs`: starts the real app window (CI: Linux, under
  xvfb) and checks the page bridge and offline answers.
- CI also builds the Windows installer on every PR that touches the app.
