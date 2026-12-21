// Bridge between the CRM pages and the app (see main.js). The pages only get
// these few calls; they cannot reach Node or the file system.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__CRM_DESKTOP', {
  rpc: (name, args, session) => ipcRenderer.invoke('crm:rpc', name, args, session),
  tick: (session) => ipcRenderer.send('crm:tick', session),
  signedOut: () => ipcRenderer.send('crm:signed-out'),
  status: () => ipcRenderer.invoke('crm:status'),
  discard: (seq) => ipcRenderer.invoke('crm:discard', seq)
});

// A small bar at the bottom: offline / changes waiting / changes refused.
function describe(op) {
  const what = op.op === 'create' ? 'New' : op.op === 'delete' ? 'Delete' : 'Change to';
  return `${what} ${op.collection.replace(/\/.*\//, ' › ')} ${op.id}`;
}
function render(st) {
  let bar = document.getElementById('crm-sync-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'crm-sync-bar';
    bar.setAttribute('role', 'status');
    bar.style.cssText = 'position:fixed;left:16px;bottom:24px;z-index:2147483000;padding:8px 12px;border-radius:10px;font:13px/1.3 system-ui,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.2);display:none;cursor:default';
    document.body.appendChild(bar);
  }
  const rejected = st.rejected || [];
  const parts = [];
  if (!st.online) parts.push('Offline: changes are saved on this PC');
  if (st.pending) parts.push(`${st.pending} change(s) waiting to upload`);
  if (rejected.length) parts.push(`${rejected.length} change(s) could not be saved (tap to see)`);
  bar.textContent = parts.join(' · ');
  bar.style.display = parts.length ? 'block' : 'none';
  bar.style.background = rejected.length ? '#fde8e8' : st.online ? '#e8f1fd' : '#fff4d6';
  bar.style.color = '#1d2433';
  bar.style.cursor = rejected.length ? 'pointer' : 'default';
  bar.onclick = rejected.length ? () => showRejected(rejected) : null;
}
function showRejected(list) {
  const dlg = document.createElement('dialog');
  dlg.style.cssText = 'max-width:560px;border:none;border-radius:12px;padding:20px;font:14px/1.4 system-ui,sans-serif';
  const h = document.createElement('h2'); h.textContent = 'Unsynced changes'; h.style.marginTop = '0'; dlg.appendChild(h);
  const p = document.createElement('p'); p.textContent = 'The server refused these changes made on this PC. Make them again online if they are still needed, then remove them here.'; dlg.appendChild(p);
  for (const r of list) {
    const row = document.createElement('div'); row.style.cssText = 'border-top:1px solid #e3e6ec;padding:8px 0';
    const t = document.createElement('div'); t.textContent = r.ops.map(describe).join(', '); row.appendChild(t);
    const why = document.createElement('div'); why.textContent = `${new Date(r.createdAt).toLocaleString()} · ${r.error}`; why.style.cssText = 'color:#6b7280;font-size:12px'; row.appendChild(why);
    const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Remove';
    b.onclick = async () => { render({ ...(await ipcRenderer.invoke('crm:discard', r.seq)), online: navigator.onLine }); row.remove(); };
    row.appendChild(b); dlg.appendChild(row);
  }
  const close = document.createElement('button'); close.type = 'button'; close.textContent = 'Close'; close.onclick = () => dlg.close(); dlg.appendChild(close);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg); dlg.showModal();
}
ipcRenderer.on('crm:status', (e, st) => { if (document.body) render(st); });
window.addEventListener('DOMContentLoaded', async () => render(await ipcRenderer.invoke('crm:status')));
