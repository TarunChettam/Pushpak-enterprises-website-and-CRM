// Keeps the PC's copy in step with Supabase:
//   push  - uploads queued changes in the order they were made
//   pull  - fetches what changed on the server since the last sync
//   prune - drops local copies the user may no longer see (every hour)
// remote.rpc(name, args) calls the api.* functions; it throws errors with a
// Firestore-style code ('unavailable' when there is no internet).
import { SYNCED } from './offline-config.js';

const PAGE = 1000;
const OVERLAP_MS = 60 * 1000; // a write can commit a little after its timestamp
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const RETRY_LATER = new Set(['unavailable', 'aborted', 'unauthenticated', 'internal', 'unknown', 'deadline-exceeded', 'resource-exhausted']);

const splitLog = (full) => { const p = full.split('/'); return { collection: `${p[0]}/${p[1]}/statusLog`, id: p.slice(2).join('/') }; };

export class SyncEngine {
  constructor({ store, remote, collections = SYNCED, log = () => {} }) {
    this.store = store; this.remote = remote; this.collections = collections; this.log = log;
    this.running = null;
  }

  status() {
    return {
      pending: this.store.pending().length,
      rejected: this.store.rejected(),
      lastSync: this.store.getMeta('lastSync'),
      lastError: this.store.getMeta('lastError')
    };
  }

  // One sync at a time; a call while one runs starts another right after it
  // (so a change made during a sync is not left waiting).
  sync(opts = {}) {
    if (this.running) return this.running.then(() => this.sync(opts));
    const { prune } = opts;
    {
      this.running = (async () => {
        try {
          const pushed = await this.push();
          if (pushed === 'offline') return this.status();
          await this.pull();
          const last = Number(this.store.getMeta('lastPrune') || 0);
          if (prune || Date.now() - last > PRUNE_EVERY_MS) { await this.prune(); this.store.setMeta('lastPrune', Date.now()); }
          this.store.setMeta('lastSync', new Date().toISOString());
          this.store.setMeta('lastError', '');
        } catch (e) {
          this.store.setMeta('lastError', e.code || e.message);
          if (!RETRY_LATER.has(e.code)) this.log('sync failed', e);
        }
        return this.status();
      })().finally(() => { this.running = null; });
    }
    return this.running;
  }

  async push() {
    for (const { seq, ops } of this.store.pending()) {
      try {
        await this.remote.rpc('doc_batch', { ops });
        this.store.done(seq);
      } catch (e) {
        if (RETRY_LATER.has(e.code)) return e.code === 'unavailable' ? 'offline' : 'later';
        // The server refused it (rules, a missing document, ...): keep it in
        // "Unsynced changes" for the user, and put the server's version back.
        this.store.reject(seq, `${e.code}: ${e.message}`);
        for (const o of ops) await this.refresh(o.collection, o.id);
      }
    }
    return 'done';
  }

  async refresh(collection, id) {
    try {
      const got = await this.remote.rpc('doc_get', { collection, id });
      this.store.applyServer(collection, [{ id, data: got && got.exists ? got.data : null }]);
    } catch (e) {
      if (e.code === 'permission-denied') this.store.applyServer(collection, [{ id, data: null }]);
    }
  }

  async pull() {
    for (const c of this.collections) {
      let since = this.store.getMeta('since:' + c);
      let first = true;
      for (;;) {
        const from = since && first ? new Date(Date.parse(since) - OVERLAP_MS).toISOString() : since;
        let rows;
        try {
          rows = await this.remote.rpc('doc_changes', { collection: c, since: from, max_rows: PAGE });
        } catch (e) {
          if (e.code === 'permission-denied') break; // nothing there for this user
          throw e;
        }
        rows = rows || [];
        if (c === 'statusLog') {
          const groups = new Map();
          for (const r of rows) { const { collection, id } = splitLog(r.id); if (!groups.has(collection)) groups.set(collection, []); groups.get(collection).push({ id, data: r.data }); }
          for (const [coll, list] of groups) this.store.applyServer(coll, list);
        } else {
          this.store.applyServer(c, rows);
        }
        const newest = rows.reduce((m, r) => (r.updated_at > m ? r.updated_at : m), since || '');
        if (newest) { since = newest; this.store.setMeta('since:' + c, since); }
        first = false;
        if (rows.length < PAGE) break;
      }
    }
  }

  // Drops local documents the server no longer shows this user (deleted
  // before the last sync window, or moved to another center).
  async prune() {
    const pendingKeys = new Set(this.store.pending().flatMap(({ ops }) => ops.map((o) => o.collection + '\u0000' + o.id)));
    for (const c of this.collections) {
      let ids;
      try { ids = await this.remote.rpc('doc_ids', { collection: c }); } catch (e) { if (e.code === 'permission-denied') ids = []; else throw e; }
      const keep = new Set(ids || []);
      const locals = c === 'statusLog'
        ? this.store.db.prepare("select collection, id from docs where collection like '%/statusLog'").all()
        : this.store.ids(c).map((id) => ({ collection: c, id }));
      for (const { collection, id } of locals) {
        const key = c === 'statusLog' ? collection.replace(/\/statusLog$/, '') + '/' + id : id;
        if (!keep.has(key) && !pendingKeys.has(collection + '\u0000' + id)) this.store.put(collection, id, null);
      }
    }
  }
}
