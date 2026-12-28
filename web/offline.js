// Working without the server: what's kept on this device, and sending it when the server is back.
import { parentOf } from './util.js';
import { S, lsGet, lsKey, cur, saveP, U } from './state.js';
import { el, I } from './dom.js';
import { underLock, stem, base, join, leadOf, isNotePath } from './paths.js';
import { api } from './api.js';
import { toast, ensureToasts } from './menus.js';
import { propsChanged } from './databases.js';

// The app's own, handed over as it starts.
let setStatus, loadTree;
export const useInOffline = app => { ({ setStatus, loadTree } = app); };

// A quiet pill above the toasts while the network or the server is gone; saves keep retrying
// (doSave) and go through once a request succeeds again.
export let offline = false;
// Accounts only (never a share link). In this browser's storage: the account (OFF_ME), the sidebar
// tree, favorites, copies of the pages opened here (the latest OFF_N, plus favorites and recent pages
// fetched in the background) and saves made offline (off:q, path -> {content, base version}). Back
// online, the saves are sent; a page changed elsewhere in the meantime keeps both versions, the offline
// one beside it as "Name (offline copy)". Logging out wipes it all.
export const OFF_ME = 'burrow:off:me', OFF_N = 80;
export const offOn = () => !S.token && !!S.me;
export const offGet = (k, d) => (offOn() ? lsGet('off:' + k, d) : d);
// -> whether it's stored (this browser's storage can be full or switched off)
export function offSet(k, v) {
  if (!offOn()) return false;
  const put = () => { localStorage.setItem(lsKey('off:' + k), JSON.stringify(v)); return true; };
  try { return put(); } catch { offTrim(); try { return put(); } catch { return false; } }
}
const offDrop = k => { try { localStorage.removeItem(lsKey('off:' + k)); } catch {} };
export function offNote(path, content, version) {
  if (!offOn() || underLock(path)) return;
  const idx = offGet('idx', []).filter(p => p !== path);
  idx.unshift(path);
  for (const p of idx.splice(OFF_N)) if (!offGet('q', {})[p]) offDrop('n:' + p);
  offSet('n:' + path, { content, version });
  offSet('idx', idx);
}
// storage full: let go of the older half of the page copies (never one with an unsent save)
function offTrim() {
  const idx = offGet('idx', []), q = offGet('q', {});
  for (const p of idx.splice(Math.ceil(idx.length / 2))) if (!q[p]) offDrop('n:' + p);
  try { localStorage.setItem(lsKey('off:idx'), JSON.stringify(idx)); } catch {}
}
export function offQueue(path, content, base) {
  if (!offOn()) return false;
  const q = offGet('q', {});
  q[path] = { content, base: q[path] ? q[path].base : base };
  const kept = offSet('q', q);
  offNote(path, content, base);
  return kept;
}
export const offWaiting = path => offGet('q', {})[path] || null;
export function offDone(path) { const q = offGet('q', {}); if (q[path]) { delete q[path]; offSet('q', q); } }
export let offFlushing = null;
export function offFlush() {
  if (!offOn() || offline) return Promise.resolve();
  return (offFlushing ??= (async () => {
    const q = offGet('q', {});
    let sent = 0;
    for (const path of Object.keys(q)) {
      const it = offWaiting(path); // sent by its page's own save since?
      if (!it) continue;
      if (cur && cur.path === path && (cur.dirty || saveP)) continue; // the open page's own save sends it
      try {
        const r = await api('PUT', '/api/note', { path, content: it.content, version: it.base });
        offDone(path); offNote(path, it.content, r.version); sent++;
        if (cur && cur.path === path) { cur.version = r.version; cur.saved = it.content; if (!cur.dirty) setStatus('Saved'); }
      } catch (e) {
        // no answer, logged out or a server in trouble: everything waits for the next try
        if (e.status === 0 || e.status === 401 || e.status === 429 || e.status >= 500) break;
        if (e.status === 409) {
          // it may have arrived after all (a save sent as the connection dropped, its answer lost)
          try { const n = await api('GET', '/api/note?path=' + encodeURIComponent(path)); if (n.content === it.content) { offDone(path); offNote(path, n.content, n.version); if (cur && cur.path === path) cur.version = n.version; continue; } } catch {}
        }
        if (e.status === 409 || e.status === 404) {
          // changed or deleted elsewhere meanwhile: keep the offline version beside it
          const name = stem(base(path)) + ' (offline copy).md';
          const make = dir => api('POST', '/api/note', { path: join(dir, name), unique: true });
          try {
            const c = await make(parentOf(path)).catch(x => { if (x.status >= 400 && x.status < 500 && x.status !== 401) return make(S.home); throw x; });
            await api('PUT', '/api/note', { path: c.path, content: it.content, version: null });
            offDone(path);
            toast(`“${stem(base(path))}” changed while you were offline. Your version is in “${stem(base(c.path))}”.`);
          } catch {}
        }
        // anything else (view only now, a locked folder, too large) stays until its page is opened
      }
    }
    if (sent) { toast(`Sent ${sent} change${sent === 1 ? '' : 's'} made offline`); propsChanged(); loadTree().catch(() => {}); }
  })().finally(() => { offFlushing = null; }));
}
// a copy of your favorites and recent pages, fetched quietly, so they open offline
export async function offPrefetch() {
  if (!offOn() || offline || !S.nodes) return;
  const favs = (S.favs || []).map(p => { const n = S.nodes.get(p), l = leadOf(n); return l ? l.path : p; });
  const want = [...new Set([...favs, ...lsGet('recent', [])])].filter(p => isNotePath(p) && S.nodes.has(p) && !offGet('n:' + p, null)).slice(0, 25);
  for (const p of want) {
    try { const r = await api('GET', '/api/note?path=' + encodeURIComponent(p)); offNote(p, r.content, r.version); } catch { return; }
    await new Promise(res => setTimeout(res, 150));
  }
}
export function offForget() {
  try {
    const pre = lsKey('off:');
    for (const k of Object.keys(localStorage)) if (k.startsWith(pre) || k === OFF_ME) localStorage.removeItem(k);
  } catch {}
}

export function setOffline(on) {
  if (on === offline) return;
  offline = on;
  document.documentElement.classList.toggle('offline', on);
  if (on) {
    if (!S.started) return;
    ensureToasts();
    U.offline = el('div.offline-pill', { role: 'status' }, el('span', { html: I.offline }),
      el('span', { text: navigator.onLine === false ? (S.canEdit ? 'You’re offline. Changes are kept on this device.' : 'You’re offline.') : 'Can’t reach the server. Changes are kept on this device.' }));
    U.toasts.prepend(U.offline);
  } else {
    if (U.offline) { U.offline.remove(); U.offline = null; }
    if (S.started) setTimeout(offFlush, 500); // the server is back, perhaps without an 'online' event
  }
}
