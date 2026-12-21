// Answers the pages' database calls (the same api.* calls the browser makes)
// in the Windows app: reads come from the PC's copy, writes go to the server
// when online and are queued on the PC when not (only for the collections
// allowed offline; anything else needs the internet).
import { isSynced, offlineWritable } from './offline-config.js';

const OFFLINE_MSG = 'This needs the internet. It works again as soon as the PC is back online.';
const err = (code, message) => Object.assign(new Error(message), { code });

export function createRouter({ store, remote, engine, isOnline = () => true }) {
  const kick = () => { if (engine && isOnline()) engine.sync().catch(() => {}); };

  async function remoteWrite(name, args) {
    const out = await remote.rpc(name, args);
    // Keep the copy current with what the server stored.
    const rows = name === 'doc_write' ? [{ collection: args.collection, ...out }] : (out || []).map((r, i) => ({ collection: args.ops.filter((o) => o.op !== 'verify')[i].collection, ...r }));
    for (const r of rows) if (isSynced(r.collection)) store.applyServer(r.collection, [{ id: r.id, data: r.data }]);
    return out;
  }

  function queue(ops) {
    const plain = ops.filter((o) => o.op !== 'verify'); // offline, the last change to a field wins (design)
    const res = store.write(plain);
    kick();
    return res;
  }

  return async function rpc(name, args) {
    switch (name) {
      case 'doc_get': {
        if (isSynced(args.collection)) {
          const local = store.get(args.collection, args.id);
          if (local.exists || !isOnline()) return local;
        }
        if (!isOnline()) throw err('unavailable', OFFLINE_MSG);
        return remote.rpc(name, args);
      }
      case 'doc_query': {
        if (isSynced(args.collection)) return store.query(args.collection, args.filters, args.order_by, args.max_rows, args.count_only);
        if (!isOnline()) throw err('unavailable', OFFLINE_MSG);
        return remote.rpc(name, args);
      }
      case 'doc_write':
      case 'doc_batch': {
        const ops = name === 'doc_write' ? [{ collection: args.collection, id: args.id, op: args.op, data: args.data }] : args.ops;
        const canQueue = ops.every((o) => offlineWritable(o.collection));
        if (isOnline()) {
          // Older queued changes go first, so the server sees them in order.
          if (store.pending().length && engine) await engine.sync().catch(() => {});
          if (!store.pending().length) {
            try { return await remoteWrite(name, args); } catch (e) {
              if (!(e.code === 'unavailable' && canQueue)) throw e;
            }
          }
        }
        // Offline, or older changes are still waiting (keep the order).
        if (!canQueue) throw err('unavailable', OFFLINE_MSG);
        const res = queue(ops);
        return name === 'doc_write' ? res[0] : res;
      }
      default:
        if (!isOnline()) throw err('unavailable', OFFLINE_MSG);
        return remote.rpc(name, args);
    }
  };
}
