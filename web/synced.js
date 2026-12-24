// Synced blocks: a block of one page, shown and edited on others.
import { Editor } from './editor.js';
import { partMarkdown, parse, HEADINGS, inlineToText, sameHeading, headingRef, replacePart } from './md.js';
import { cur, editor } from './state.js';
import { el } from './dom.js';
import { editAt } from './access.js';
import { api } from './api.js';
import { toast, toastErr, askConfirm } from './menus.js';

// The app's own, handed over as it starts.
let makePageLink, FILES, linkSearch, followLink, followWiki;
export const useInSynced = app => { ({ makePageLink, FILES, linkSearch, followLink, followWiki } = app); };

// A synced block is a block written on one page and shown on others: the original gets an Obsidian block
// id ("Anna Berg ^contact", or "^budget" on the line after a table), and other pages show it with
// ![[Trip#^contact]] on a line of its own. A heading's section (![[Trip#Who to call]]) and a whole page
// (![[Trip]]) work the same way. Each copy on screen is an editor of that block inside the page's
// editor; what's typed there is put back into the original page, in place of that block only. Obsidian
// shows the same embeds.
export const SYNCED = new Set(); // mounted: {host, path, sub, ed, ro, version, dirty, timer, saving, loaded}
const SYNC_CACHE = new Map(); // path -> {content, version}: the page's last known text, so a re-render shows it at once
const SYNC_Q = new Map(); // path -> the save to it in progress (saves to one page go one after another)
const syncPart = (m, page) => (m.sub ? partMarkdown(page, m.sub) : page);
// ![[Page#^id]] or ![[Page#Heading]] for a part of the open page ("Copy as synced block")
export const syncRef = sub => (cur && !cur.file ? '![[' + makePageLink({ path: cur.path }).wikilink + '#' + sub + ']]' : null);
const lastHead = sub => String(sub).split('#').filter(s => s.trim()).pop() ?? '';
const headsOf = md => parse(md).filter(b => HEADINGS.includes(b.type) && !(b.indent > 0)).map(b => inlineToText(b.text));

// A heading renamed: links to it (![[Plan#Who to call]], [[Plan#Who to call]]) on other pages follow, as links do
// when a page is renamed; copies on screen follow at once. Renames typed letter by letter go to the server as one.
let headRen = null; // {path, from, to, timer}
function headingRenamed(path, from, to) {
  if (!to || sameHeading(from, to)) return;
  for (const m of SYNCED) {
    if (m.path !== path || !m.sub || m.sub[0] === '^' || !sameHeading(lastHead(m.sub), from)) continue;
    const parts = m.sub.split('#'); parts[parts.length - 1] = to; m.sub = parts.join('#');
    // the embed it's in is written anew in its page, the open one or a copy's
    const x = m.host.closest('.md-embed'), root = x?.closest('.bw-editor');
    const owner = root === editor?.root ? editor : [...SYNCED].find(o => o.ed?.root === root)?.ed;
    const raw = x?.dataset.mdRaw || '', bar = raw.indexOf('|'), stop = bar >= 0 ? bar : raw.lastIndexOf(']]'), k = raw.lastIndexOf('#', stop);
    if (owner && k > 0) owner.retarget(x, raw.slice(0, k + 1) + to + raw.slice(stop));
  }
  if (headRen && headRen.path === path && sameHeading(headRen.to, from)) headRen.to = to;
  else { sendHeadRen(); headRen = { path, from, to }; }
  clearTimeout(headRen.timer);
  headRen.timer = setTimeout(sendHeadRen, 1500);
}
export async function sendHeadRen() {
  const r = headRen; headRen = null;
  if (!r) return;
  clearTimeout(r.timer);
  if (sameHeading(r.from, r.to)) return;
  try {
    const res = await api('POST', '/api/heading-renamed', { path: r.path, from: r.from, to: r.to, skip: cur && !cur.file ? [cur.path] : [] });
    for (const p of res.updated || []) SYNC_CACHE.delete(p);
  } catch (e) { console.warn('heading rename', e); }
}
// the open page saved: a heading of it renamed? (one heading changed, the rest as they were; one emptied
// on the way to its new name counts from its old one)
let headHold = null; // {path, i, text}
export function headingsAfterSave(path, before, after) {
  const a = headsOf(before), b = headsOf(after);
  if (a.length !== b.length) { headHold = null; return; }
  const diff = a.map((t, i) => i).filter(i => a[i] !== b[i]);
  if (diff.length !== 1) return;
  const i = diff[0], hold = headHold?.path === path && headHold.i === i ? headHold.text : null;
  const from = hold ?? a[i];
  if (!headingRef(b[i])) { headHold = { path, i, text: from }; return; }
  headHold = null;
  if (!headingRef(from) || b.some(t => sameHeading(t, from))) return;
  headingRenamed(path, headingRef(from), headingRef(b[i]));
}
function sweepSynced() {
  for (const m of SYNCED) if (!m.host.isConnected && !m.dirty && !m.saving) { clearTimeout(m.timer); m.ed?.destroy(); SYNCED.delete(m); }
}
export async function flushSynced() {
  for (const m of [...SYNCED]) { if (m.dirty) { clearTimeout(m.timer); await saveSynced(m); } else if (m.saving) await m.saving.catch(() => {}); }
  sweepSynced();
}
function saveSynced(m) {
  const prev = SYNC_Q.get(m.path) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => saveSyncedNow(m));
  SYNC_Q.set(m.path, run);
  m.saving = run.finally(() => { if (SYNC_Q.get(m.path) === run) SYNC_Q.delete(m.path); m.saving = null; });
  return m.saving;
}
async function saveSyncedNow(m) {
  if (!m.dirty) return;
  const part = m.ed.markdown();
  m.dirty = false;
  try {
    let saved = null;
    if (!m.sub) {
      const r = await api('PUT', '/api/note', { path: m.path, content: part, version: m.version });
      saved = { content: part, version: r.version };
    } else {
      // the page as it is now, with only this block (or section) replaced: edits elsewhere on it (or to its
      // other synced blocks) are kept; if it changes in between, again
      let renamed = null;
      for (let tries = 0; tries < 4 && !saved; tries++) {
        const r = await api('GET', '/api/note?path=' + encodeURIComponent(m.path));
        const rep = replacePart(r.content, m.sub, part);
        if (rep == null) { toast('The original of this synced block is gone, so this change wasn’t saved.', 'err'); return; }
        // a section's heading emptied on the way to a new name: saved with the next change
        if (rep.heading != null && !headingRef(rep.heading)) { m.dirty = true; return; }
        if (rep.heading != null && !sameHeading(rep.heading, lastHead(m.sub)) && !headsOf(rep.page).some(t => sameHeading(t, lastHead(m.sub)))) renamed = headingRef(rep.heading);
        if (rep.page === r.content) { saved = { content: r.content, version: r.version }; break; }
        try { const w = await api('PUT', '/api/note', { path: m.path, content: rep.page, version: r.version }); saved = { content: rep.page, version: w.version }; }
        catch (e) { if (e.status !== 409) throw e; }
      }
      if (!saved) throw new Error('the page kept changing');
      if (renamed) headingRenamed(m.path, lastHead(m.sub), renamed);
    }
    m.version = saved.version;
    SYNC_CACHE.set(m.path, saved);
    // the same block elsewhere on screen follows (unless it's being edited too)
    for (const o of SYNCED) {
      if (o === m || o.path !== m.path || !o.loaded || o.dirty || !o.host.isConnected) continue;
      o.version = saved.version;
      const t = syncPart(o, saved.content);
      if (t != null && !o.host.contains(document.activeElement) && t !== o.ed.markdown()) o.ed.load(t);
    }
  } catch (e) {
    if (e.status === 409 && !m.sub) {
      toast('This synced page was changed somewhere else; it now shows that version.', 'err');
      return reloadSynced(m);
    }
    m.dirty = true; // kept: tried again with the next change, or when leaving the page
    toastErr(e, 'Couldn’t save the synced block.');
  }
}
async function reloadSynced(m) {
  const r = await api('GET', '/api/note?path=' + encodeURIComponent(m.path));
  m.version = r.version; SYNC_CACHE.set(m.path, { content: r.content, version: r.version });
  const t = syncPart(m, r.content);
  if (m.host.isConnected && t != null) m.ed.load(t);
}
const syncNote = (host, text) => host.replaceChildren(el('p.bw-sync-note', { text }));
export function mountSynced(host, { path, sub = null, readOnly }) {
  sweepSynced();
  // a page shown inside itself (directly or through other synced blocks) would never end
  const chain = [cur && !cur.file ? cur.path : null];
  for (let p = host.parentElement; p; p = p.parentElement) if (p.dataset?.syncPath) chain.push(p.dataset.syncPath);
  host.dataset.syncPath = path;
  const here = cur && !cur.file && path === cur.path;
  if (!sub && chain.includes(path)) return syncNote(host, 'This page is shown inside itself here, so it isn’t repeated.');
  // a block of the open page itself: shown as it is (edit the original, above or below)
  const ro = readOnly || here || chain.slice(1).includes(path) || !editAt(path);
  const m = { host, path, sub, ro, ed: null, version: null, dirty: false, timer: 0, saving: null, loaded: false };
  m.ed = new Editor(host, {
    readOnly: ro, confirm: askConfirm, files: FILES,
    links: { search: linkSearch, navigate: followLink, navigateWiki: followWiki, makePageLink },
    onChange: () => { if (!m.loaded || m.ro) return; m.dirty = true; clearTimeout(m.timer); m.timer = setTimeout(() => saveSynced(m), 600); },
  });
  SYNCED.add(m);
  const show = page => {
    const t = syncPart(m, page);
    if (t == null) { m.loaded = false; syncNote(host, sub[0] === '^' ? 'The original of this synced block is gone: it was deleted, or its ' + sub + ' was removed.' : 'The section “' + lastHead(sub) + '” isn’t on that page any more.'); return false; }
    if (!m.loaded || t !== m.ed.markdown()) m.ed.load(t);
    m.loaded = true;
    return true;
  };
  if (here) { show(editor.markdown()); return; }
  const c = SYNC_CACHE.get(path);
  if (c) { m.version = c.version; show(c.content); }
  api('GET', '/api/note?path=' + encodeURIComponent(path)).then(r => {
    SYNC_CACHE.set(path, { content: r.content, version: r.version });
    if (m.dirty) return;
    m.version = r.version;
    show(r.content);
  }, e => {
    if (m.loaded) return;
    syncNote(host, e.status === 404 || e.status === 403 ? 'This synced block isn’t available here.' : 'Couldn’t load this synced block.');
  });
}
