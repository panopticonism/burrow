// Database pages (bases-view.js draws them): their rows, their columns and what's saved.
import { splitFrontmatter, fmSet, fmAdd, fmInner, orderFm, removeFm, renameFm, retypeFm } from './fm.js';
import { parentOf } from './util.js';
import { columns } from './dbcolumns.js';
import { fillTemplate } from './journal.js';
import { S, cur, U, editor } from './state.js';
import { el, I } from './dom.js';
import { join, isNote, stem, base, isLead, fileUrl } from './paths.js';
import { editAt, manageIn, pageItem, inRel } from './access.js';
import { api } from './api.js';
import { toastErr, askConfirm, toast } from './menus.js';

// The app's own, handed over as it starts.
let JOURNALS, flush, reloadNote, loadTree, openNote, setHash, newDay, deleteRow, duplicateNote, move, renamePage, fileCard;
let COL; // column changes, written to every row (dbcolumns.js)
export function useInDatabases(app) {
  ({ JOURNALS, flush, reloadNote, loadTree, openNote, setHash, newDay, deleteRow, duplicateNote, move, renamePage, fileCard } = app);
  COL = columns({ page: () => cur, allPaths, fmAdd, fmSet, api, askConfirm, base, baseText, editBaseFile, flush, orderFm, propsChanged, propsRows, reloadNote, removeFm, renameFm, retypeFm, splitFrontmatter, templatesIn, toast, toastErr });
}

// /api/props rows are cached (same array until something changes) and shared by every view.
export const PROPS = { p: null, at: 0, json: '', rows: null, subs: new Set() };
export const fmHead = t => (splitFrontmatter(t || '') || '');
let basesP = null;
export const basesMod = () => (basesP ??= import('./bases-view.js').catch(e => { basesP = null; throw e; }));
function propsRows() {
  if (S.fileShare) { const e = new Error('not available'); e.status = 403; return Promise.reject(e); }
  if (!PROPS.p || Date.now() - PROPS.at > 15000) {
    PROPS.at = Date.now();
    const p = PROPS.p = api('GET', '/api/props').then(r => {
      const j = JSON.stringify(r);
      if (j !== PROPS.json || !PROPS.rows) { PROPS.json = j; PROPS.rows = Array.isArray(r) ? r : []; }
      return PROPS.rows;
    }, e => { if (PROPS.p === p) PROPS.p = null; throw e; });
  }
  return PROPS.p;
}
// something changed on disk: refetch on next use, and redraw the views showing now (notify)
export function propsChanged() {
  PROPS.at = 0;
  JOURNALS.clear(); // a base may have become (or stopped being) a journal
  for (const f of [...PROPS.subs]) f();
}
const allPaths = () => S.paths || (S.paths = [...S.nodes.values()].filter(n => !n.dir).map(n => n.path));
const textVer = new Map();
export async function baseText(path) {
  const r = await api('GET', '/api/text?path=' + encodeURIComponent(path));
  textVer.set(path, r.version);
  return r.content;
}
async function updateProp(path, key, value) {
  if (cur && !cur.file && cur.path === path) await flush();
  for (let i = 0; ; i++) {
    const r = await api('GET', '/api/note?path=' + encodeURIComponent(path));
    const fm = splitFrontmatter(r.content), next = fm ? fmSet(fm, key, value) : fmAdd('', key, value);
    if (next === fm || !next) throw new Error('This note’s properties use YAML that can’t be edited here.');
    const content = next + (fm ? r.content.slice(fm.length) : r.content);
    try { await api('PUT', '/api/note', { path, content, version: r.version }); break; }
    catch (e) {
      if (e.status === 409 && e.message !== 'deleted' && i < 2) continue; // changed meanwhile: redo on the new text
      if (e.status === 409) e.message = e.message === 'deleted' ? 'That note was deleted or moved.' : 'That note keeps changing elsewhere. Try again.';
      propsChanged(); throw e;
    }
  }
  if (cur && !cur.file && cur.path === path && !cur.dirty) await reloadNote();
  propsChanged();
  // a cell edited in a table: that row's saved formulas follow
  const d = dbOf(path);
  if (d && editAt(d.bp)) COL.computeRows(d.bp, d.dir, [path]).catch(() => {});
}
// Row templates: the pages in a database's Templates folder (Trips/Templates/Packing.md). A new row
// from one gets its text and properties, the view's own properties added where the template has none,
// with {{title}}, {{date}} and {{time}} filled in.
export const templatesIn = dir => (S.nodes.get(join(dir, 'Templates'))?.children || []).filter(n => isNote(n)).map(n => ({ path: n.path, name: stem(base(n.path)) }));
function withProps(text, props) {
  const keys = Object.entries(props || {});
  if (!keys.length) return text;
  const m = /^---\r?\n([\s\S]*?)\r?\n?---(\r?\n|$)/.exec(text);
  if (!m) return '---\n' + keys.map(([k, v]) => k + ': ' + v).join('\n') + '\n---\n' + text;
  const have = new Set(m[1].split(/\r?\n/).map(l => (/^([^\s#:][^:]*):/.exec(l) || [])[1]?.trim()).filter(Boolean));
  const add = keys.filter(([k]) => !have.has(k)).map(([k, v]) => k + ': ' + v);
  const nl = text.indexOf('\n') + 1;
  return add.length ? text.slice(0, nl) + add.join('\n') + '\n' + text.slice(nl) : text;
}
async function newTemplate(dir) {
  try {
    const t = join(dir, 'Templates');
    if (!S.nodes.get(t)?.dir) await api('POST', '/api/folder', { path: t });
    const r = await api('POST', '/api/note', { path: join(t, 'Untitled template.md'), unique: true });
    await loadTree();
    await openNote(r.path);
    if (cur && cur.path === r.path) { U.title.focus(); U.title.select(); }
  } catch (e) { toastErr(e); }
}
async function createBaseNote(folder, props, tpl) {
  const r = await api('POST', '/api/note', { path: join(folder, 'Untitled.md'), unique: true });
  const keys = Object.entries(props || {});
  if (tpl) {
    const t = await api('GET', '/api/note?path=' + encodeURIComponent(tpl));
    await api('PUT', '/api/note', { path: r.path, content: withProps(fillTemplate(t.content, stem(base(r.path))), props), version: null });
  } else if (keys.length) await api('PUT', '/api/note', { path: r.path, content: '---\n' + keys.map(([k, v]) => k + ': ' + v).join('\n') + '\n---\n', version: null });
  try { await loadTree(); } catch {}
  propsChanged();
  return r.path;
}
// A page that's a row of a database (Projects/X.md, or Projects/X/X.md, with Projects/Projects.base)
// shows the database's select and multi-select columns as such in its properties.
let fieldsSeq = 0;
async function dbFields(path) {
  const d = dbOf(path);
  if (!d) return new Map();
  const { bp, dir } = d;
  const [B, text, rows] = await Promise.all([import('./bases.js'), baseText(bp), propsRows()]);
  const config = B.parseBase(text || '').config || {};
  const notes = B.toNotes(rows.filter(r => r.path?.startsWith(dir + '/') && B.dbRow(bp, r.path)));
  const keys = new Set(notes.flatMap(n => Object.keys(n.props || {})));
  for (const id of Object.keys(config.properties || {})) if (/^note\./.test(id) || !/^(file|formula)\./.test(id)) keys.add(id.replace(/^note\./, ''));
  const out = new Map();
  for (const k of keys) {
    const f = B.propertyField(config, notes, 'note.' + k);
    if (f.type === 'date' || f.type === 'number') (out.hints ||= new Map()).set(k, f.type);
    if (f.type === 'select' || f.type === 'multiselect') out.set(k, { type: f.type, options: f.options.map(o => ({ value: o.value, color: o.color })) });
  }
  for (const c of B.computedCols(config)) out.set(c.key, { type: 'computed', computed: c.sheet || c.expr });
  return out;
}
// A page in a database with saved formulas: after its properties change, the formulas' values in
// it are worked out again and put in the editor (and saved with it). Not while a property is being typed.
export async function computedForOpen(c) {
  const d = dbOf(c.path);
  if (!d || !editAt(c.path)) return;
  const [B, text, rows] = await Promise.all([import('./bases.js'), baseText(d.bp), propsRows()]);
  const config = B.parseBase(text || '').config || {};
  if (!B.computedCols(config).length || c !== cur || !editor || editor.propEditing || editor.propDraft) return;
  const fm = editor.doc.frontmatter || '', res = B.makeResolver(allPaths());
  const all = B.toNotes(rows.filter(r => r.path !== c.path).concat({ ...(rows.find(r => r.path === c.path) || {}), path: c.path, fm: fmInner(fm) }), res);
  const me = all.filter(n => n.path === c.path);
  const ups = B.computeUpdates(config, me, { notes: all, resolve: res, thisPath: d.bp, basePath: d.bp, now: new Date() });
  if (!ups.length || c !== cur || editor.doc.frontmatter !== (fm || null) && editor.doc.frontmatter !== fm) return;
  let next = fm;
  for (const [k, v] of Object.entries(ups[0].set)) next = fm ? fmSet(next, k, v) : fmAdd(next, k, v);
  editor.propStep(next);
}
// the database a page is a row of: its .base path and folder, or null
function dbOf(path) {
  if (S.fileShare || !/\.md$/i.test(path)) return null;
  let dir = parentOf(path);
  if (isLead(path)) dir = parentOf(dir);
  const bp = dir && join(dir, base(dir) + '.base');
  return bp && S.nodes.get(bp) ? { bp, dir } : null;
}
// a page's property type changed: so does its database's column (the other pages keep their values)
// one edit of a .base file, from its latest text (retried when it changed meanwhile)
async function editBaseFile(bp, make) {
  for (let i = 0; ; i++) {
    const text = await baseText(bp), next = make(text);
    if (next === text) return;
    try { const r = await api('PUT', '/api/text', { path: bp, content: next, version: textVer.get(bp) ?? null }); textVer.set(bp, r.version); return; }
    catch (e) { if (e.status !== 409 || i >= 2) throw e; }
  }
}

export async function refreshFields() {
  const seq = ++fieldsSeq, path = cur && !cur.file ? cur.path : null;
  if (!path || !editor) return;
  let m = new Map();
  try { m = await dbFields(path); } catch {}
  const d = dbOf(path);
  const db = d && {
    name: base(d.dir),
    setType: editAt(d.bp) ? (k, t) => COL.setColumnType(d.bp, d.dir, k, t, path) : null,
    rename: editAt(d.bp) ? (k, to) => COL.renameColumn(d.bp, d.dir, k, to, path) : null,
    remove: editAt(d.bp) ? k => COL.removeColumn(d.bp, d.dir, k, path) : null,
    reorder: keys => COL.reorderColumns(d.bp, d.dir, keys, path),
  };
  if (seq === fieldsSeq && cur && cur.path === path && editor) editor.setPropFields(m, db);
}
PROPS.subs.add(() => { if (cur && !cur.file) refreshFields(); });
const BASE_DATA = {
  props: propsRows,
  paths: allPaths,
  url: p => fileUrl(p),
  open: p => setHash(p),
  updateProp,
  toast: e => toastErr(e),
  notify: m => toast(m),
  subscribe(f) { PROPS.subs.add(f); return () => PROPS.subs.delete(f); },
};
const ownDb = path => { const d = parentOf(path); return !!d && base(path).replace(/\.base$/i, '') === base(d); };
function baseData(path) {
  return {
    ...BASE_DATA,
    createNote: manageIn(parentOf(path)) ? (folder, props, tpl) => { if (!manageIn(folder)) throw new Error('You can’t add pages there.'); return createBaseNote(folder, props, tpl); } : null,
    templates: () => templatesIn(parentOf(path)),
    // a column renamed or retyped from the table: every row the base sees, and its templates
    renameRows: editAt(path) ? (paths, from, to) => COL.renameRows(paths.concat(templatesIn(parentOf(path)).map(t => t.path)), from, to) : null,
    retypeRows: editAt(path) ? (paths, key, type) => COL.retypeRows(paths.concat(templatesIn(parentOf(path)).map(t => t.path)), key, type) : null,
    // a property column deleted from the table: asks, then out of every row (and template)
    removeRows: editAt(path) ? async (paths, key, used) => {
      const all = paths.concat(ownDb(path) ? await COL.dbRowPaths(path, parentOf(path)) : templatesIn(parentOf(path)).map(t => t.path));
      if (!await COL.confirmRemove(key, base(path).replace(/\.base$/i, ''), Math.max(await COL.countWith(all, key), 1), used)) return false;
      return () => COL.removeRows(all, key);
    } : null,
    confirmDelete: name => askConfirm({ title: `Delete “${name}”?`, body: 'The formula is deleted from this table and all its views. No page changes.', ok: 'Delete column', danger: true }),
    // saved formulas: worked out and written into the rows that differ (`only`: some paths)
    // (a folder's own database only: another base's rows are whatever its filters find)
    computeRows: editAt(path) && ownDb(path) ? (only, say) => COL.computeRows(path, parentOf(path), only, say) : null,
    // a new column, put in every row's page
    addRows: editAt(path) && ownDb(path) ? (key, type) => COL.addRows(path, parentOf(path), key, type) : null,
    newDay: manageIn(parentOf(path)) ? tpl => newDay(parentOf(path), tpl) : null,
    deleteRow: S.canManage ? p => deleteRow(p) : null,
    duplicateRow: S.canManage ? p => duplicateNote(p, false) : null,
    newTemplate: manageIn(parentOf(path)) ? () => newTemplate(parentOf(path)) : null,
    rename: S.person ? null : S.canManage ? async (from, to) => { if (!(await move(from, to))) throw new Error('Couldn’t rename that note.'); } : null,
    // a row renamed: its name may be taken in the folder (renamePage gives it an id then)
    renamePage: S.person ? null : S.canManage ? async (path, name) => { if (!(await renamePage(path, name))) throw new Error('Couldn’t rename that note.'); } : null,
    title: p => S.nodes.get(p)?.title || null,
    saveBase: editAt(path) ? async text => {
      try { const r = await api('PUT', '/api/text', { path, content: text, version: textVer.get(path) ?? null }); textVer.set(path, r.version); }
      catch (e) { if (e.status === 409) e.message = 'This base changed somewhere else. Reopen it and try again.'; throw e; }
    } : null,
  };
}
// Shared pages: each embedded view's rows come from /api/base-rows, filtered on the server, with
// only the keys the view shows and no paths. The first answer also carries the .base text.
const pageShare = () => (S.fileShare && !S.rootFile) || (!!cur && !cur.file && pageItem(cur.path));
// a person share can hold several pages: say which one embeds the base
const pageQ = () => ((S.person || inRel(cur && cur.path) != null) && cur && !cur.file ? '&page=' + encodeURIComponent(cur.path) : '');
function shareBaseData(ref, first) {
  const cache = new Map([[first.key, Promise.resolve(first.r)]]);
  const get = view => {
    if (!cache.has(view)) {
      const p = api('GET', '/api/base-rows?ref=' + encodeURIComponent(ref) + '&view=' + encodeURIComponent(view) + pageQ());
      cache.set(view, p); p.catch(() => cache.delete(view));
    }
    return cache.get(view);
  };
  return { viewRows: get, paths: () => [], url: () => null, toast: e => toastErr(e) };
}
function baseUnavailable(host, o, msg) {
  host.classList.add('bv');
  host.replaceChildren(el('div.bv-unavail', {}, el('span.bv-state-ic', { html: I.base }),
    el('span.bv-unavail-tx', {}, el('span.bv-unavail-name', { text: stem(base(String(o.path || o.ref || ''))).replace(/\.base$/i, '') || 'Base' }), el('span.bv-state-m', { text: msg }))));
}
// a base view, in the file viewer or in place of an ![[x.base]] embed
export async function mountBase(host, o) {
  if (pageShare() && o.embed && o.ref) return mountSharedBase(host, o);
  // other shared links: a base lists other notes, so it shows as a card (without loading the bases code)
  if (S.fileShare) {
    host.classList.add('bv');
    return host.replaceChildren(el('div.bv-unavail', {}, el('span.bv-state-ic', { html: I.base }),
      el('span.bv-unavail-tx', {}, el('span.bv-unavail-name', { text: stem(base(String(o.path || ''))).replace(/\.base$/i, '') || 'Base' }), el('span.bv-state-m', { text: 'Bases aren’t shown in shared links.' }))));
  }
  // the same bars bases-view draws, shown while its code loads
  if (!host.firstChild) host.replaceChildren(el('div.bv-skel', { 'aria-busy': 'true', 'aria-label': 'Loading' }, el('span'), el('span'), el('span'), el('span')));
  const m = await basesMod().catch(e => { host.textContent = 'Couldn’t load bases: ' + e.message; });
  if (!m) return;
  let text;
  try { text = await baseText(o.path); }
  catch (e) { host.classList.add('bv'); host.replaceChildren(el('p.bv-state.bv-loading', { text: e.status === 404 ? 'This base doesn’t exist anymore.' : 'Couldn’t load this base: ' + e.message })); return; }
  m.renderBase(host, { ...o, text, readOnly: !editAt(o.path), data: baseData(o.path) });
}
// a database that's still being made, as it will look: nothing in it works yet
export async function previewBase(host, path, text) {
  const m = await basesMod().catch(() => null);
  if (m && host.isConnected) m.renderBase(host, { path, thisPath: path, embed: true, text, readOnly: !editAt(path), data: { ...baseData(path), props: async () => [], subscribe: null, computeRows: null } });
}
async function mountSharedBase(host, o) {
  const ref = String(o.ref).split('|')[0].split('#')[0].trim(), view = o.viewName || '0';
  if (!host.firstChild) host.replaceChildren(el('div.bv-skel', { 'aria-busy': 'true', 'aria-label': 'Loading' }, el('span'), el('span'), el('span'), el('span')));
  let r, m;
  try { [r, m] = await Promise.all([api('GET', '/api/base-rows?ref=' + encodeURIComponent(ref) + '&view=' + encodeURIComponent(view) + pageQ()), basesMod()]); }
  catch (e) {
    if (e.status === 422 || e.status === 404 || e.status === 403) return baseUnavailable(host, { ...o, ref }, 'This database view can’t be shown on a shared page.');
    host.classList.add('bv'); return host.replaceChildren(el('p.bv-state.bv-loading', { text: 'Couldn’t load this view: ' + e.message }));
  }
  // the view asked for by name or index answers for that view's key, as the view module asks for it
  const parsed = (await import('./bases.js')).parseBase(r.base || '').config || {};
  const vs = Array.isArray(parsed.views) ? parsed.views : [];
  let i = vs.findIndex(x => x && String(x.name) === String(o.viewName)); if (i < 0) i = 0;
  const key = vs[i] && vs[i].name != null ? String(vs[i].name) : i;
  m.renderBase(host, { ...o, path: o.path || ref, ref, text: r.base || '', readOnly: true, data: shareBaseData(ref, { key, r }) });
}
export function showBase(body, f, source) {
  if (!source) return mountBase(body, { path: f.path, thisPath: f.path, embed: false });
  const pre = el('pre.fv-text', {}, el('span.muted', { text: 'Loading…' }));
  body.classList.remove('bv'); body.replaceChildren(pre);
  baseText(f.path).then(t => { pre.textContent = t || ''; if (!t) pre.replaceChildren(el('span.muted', { text: 'This file is empty.' })); }, e => pre.replaceWith(fileCard(f, e.message)));
}
