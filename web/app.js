import { Editor } from './editor.js';

// ---------- state ----------
const tokenMatch = location.pathname.match(/^\/s\/([^/]+)\/?$/);
const S = {
  token: tokenMatch ? decodeURIComponent(tokenMatch[1]) : null,
  info: null, started: false, tree: [], nodes: new Map(),
  canEdit: true, canManage: true, canShare: true, fileShare: false,
  moving: false, renaming: false, drag: null, pending: null, timers: [],
};
let U = {}, editor = null, cur = null, loading = false, saveTimer = 0, saveP = null, openSeq = 0, searchSeq = 0;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = isMac ? '⌘' : 'Ctrl+';

// ---------- small helpers ----------
const lsKey = k => 'burrow:' + (S.token ? S.token.slice(0, 12) + ':' : '') + k;
function lsGet(k, d) { try { const v = localStorage.getItem(lsKey(k)); return v == null ? d : JSON.parse(v); } catch { return d; } }
function lsSet(k, v) { try { localStorage.setItem(lsKey(k), JSON.stringify(v)); } catch {} }

function el(tag, attrs, ...kids) {
  const [t, ...cls] = tag.split('.');
  const n = document.createElement(t || 'div');
  if (cls.length) n.className = cls.join(' ');
  for (const k in attrs || {}) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'text') n.textContent = v;
    else if (k === 'html') n.innerHTML = v; // constant markup only (icons)
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'readOnly') n[k] = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(9)) if (c != null && c !== false) n.append(c);
  return n;
}
const fill = (n, ...kids) => n.replaceChildren(...kids.flat(9).filter(k => k != null && k !== false));
const svg = d => `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const I = {
  page: svg('<path d="M4 1.75h5.25L12.25 4.75v9.5h-8.25z"/><path d="M9 1.75v3.25h3.25"/>'),
  folder: svg('<path d="M1.75 4.25a1 1 0 0 1 1-1h3.5l1.5 1.5h5.5a1 1 0 0 1 1 1v6.75a1 1 0 0 1-1 1h-10.5a1 1 0 0 1-1-1z"/>'),
  chev: svg('<path d="M6 4l4 4-4 4"/>'),
  more: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>',
  plus: svg('<path d="M8 3v10M3 8h10"/>'),
  newFolder: svg('<path d="M1.75 4.25a1 1 0 0 1 1-1h3.5l1.5 1.5h5.5a1 1 0 0 1 1 1v6.75a1 1 0 0 1-1 1h-10.5a1 1 0 0 1-1-1z"/><path d="M8 7.5v3.5M6.25 9.25h3.5"/>'),
  menu: svg('<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/>'),
  search: svg('<circle cx="7" cy="7" r="4.25"/><path d="M10.25 10.25L13.5 13.5"/>'),
  lock: svg('<rect x="3.25" y="7" width="9.5" height="6.75" rx="1.25"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>'),
  close: svg('<path d="M4 4l8 8M12 4l-8 8"/>'),
  link: svg('<path d="M6.75 9.25a2.75 2.75 0 0 0 3.9 0l2-2a2.75 2.75 0 0 0-3.9-3.9l-.6.6"/><path d="M9.25 6.75a2.75 2.75 0 0 0-3.9 0l-2 2a2.75 2.75 0 0 0 3.9 3.9l.6-.6"/>'),
};
const LOGO = '<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="currentColor"/><path d="M9 24v-6a7 7 0 0 1 14 0v6" fill="none" stroke="var(--bg)" stroke-width="3.2" stroke-linecap="round"/></svg>';

const base = p => p.slice(p.lastIndexOf('/') + 1);
const parentOf = p => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (d, n) => (d ? d + '/' + n : n);
const stem = n => n.replace(/\.md$/i, '');
const label = (path, dir) => (path === '' ? (S.info ? S.info.name : 'All notes') : dir ? base(path) : stem(base(path)));
const inside = (p, root) => p === root || p.startsWith(root + '/');
const remap = (p, from, to) => (p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : p);
const cleanName = v => v.trim().replace(/[/\\]/g, '-').replace(/^\.+/, '').replace(/\.md$/i, '').slice(0, 200).trim();
const encPath = p => p.split('/').map(encodeURIComponent).join('/');

// ---------- page links (pure; tested in isolation) ----------
// Relative href from the page at `from` to the page at `to` (both tree paths).
function relHref(from, to) {
  const a = from.split('/').slice(0, -1), b = to.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i).map(encodeURIComponent)].join('/');
}
// Tree path an href written in the page at `from` points to; null if it isn't a
// relative link or climbs above the root.
function resolveHref(from, href) {
  if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return null;
  const h = href.replace(/[?#].*$/s, '');
  if (!h) return null;
  const parts = h.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const seg of h.split('/')) {
    let d; try { d = decodeURIComponent(seg); } catch { d = seg; }
    if (!d || d === '.') continue;
    if (d === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(d);
  }
  return parts.join('/') || null;
}
function linkScore(title, path, q) {
  if (!q) return 0;
  const t = title.toLowerCase(), p = path.toLowerCase();
  if (t.startsWith(q)) return 0;
  if (t.split(/[\s_.-]+/).some(w => w.startsWith(q))) return 1;
  if (t.includes(q)) return 2;
  if (p.includes(q)) return 3;
  let i = 0; for (const c of t) if (c === q[i]) i++;
  return i === q.length ? 4 : -1;
}
// Obsidian-style [[wikilink]] target -> page path among `paths` (all .md pages), or null.
// Exact vault path first, then a unique basename (or Folder/Name suffix) match, then
// the shortest path among duplicates. Case-insensitive like Obsidian; "#heading" and "|alias" are ignored.
function resolveWikilink(target, paths) {
  let t = target.split('|')[0].split('#')[0].trim().replace(/^\/+/, '');
  if (!t) return null;
  if (!/\.md$/i.test(t)) t += '.md';
  const lt = t.toLowerCase(), low = paths.map(p => p.toLowerCase());
  const exact = paths.indexOf(t) >= 0 ? t : paths[low.indexOf(lt)];
  if (exact) return exact;
  const hits = paths.filter((p, i) => low[i].endsWith('/' + lt));
  hits.sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length || a.localeCompare(b));
  return hits[0] || null;
}
// ---------- end page links ----------

// ---------- API ----------
async function api(method, url, body) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (S.token) headers['X-Burrow-Share'] = S.token;
  let r;
  try {
    r = await fetch(url, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    const e = new Error('Can’t reach the server'); e.status = 0; throw e;
  }
  let data = null;
  try { data = await r.json(); } catch {}
  if (!r.ok) {
    const e = new Error((data && data.error) || r.statusText || 'Request failed');
    e.status = r.status;
    if (r.status === 401 && S.started && !/\/api\/(login|share-unlock)$/.test(url)) authLost(e.message);
    // A share link revoked or expired mid-session answers 404 "share not found".
    if (r.status === 404 && S.token && S.started && e.message === 'share not found') { teardown(); showInvalid(); }
    throw e;
  }
  return data;
}

// ---------- toasts ----------
function toast(msg, kind) {
  const t = el('div.toast' + (kind ? '.' + kind : ''), { role: 'status', text: msg });
  U.toasts.append(t);
  setTimeout(() => t.remove(), 4000);
}
function toastErr(e, msg) { if (e && e.status === 401) return; toast(msg || (e && e.message) || 'Something went wrong', 'err'); }

// ---------- screens ----------
const app = document.getElementById('app');
function ensureToasts() { if (!U.toasts || !U.toasts.isConnected) { U.toasts = el('div.toasts', { 'aria-live': 'polite' }); document.body.append(U.toasts); } }

function teardown() {
  S.started = false;
  S.timers.forEach(clearInterval); S.timers = [];
  clearTimeout(saveTimer);
  cur = null; editor = null; saveP = null;
  closePop();
  document.querySelectorAll('dialog').forEach(d => d.remove());
}

function card(title, sub, ...body) {
  teardown();
  const c = el('div.card', {}, el('div.logo', { html: LOGO }), el('h1', { text: title }), sub && el('p.sub', { text: sub }), ...body);
  app.replaceChildren(el('main.screen', {}, c));
  document.title = title + ' · Burrow';
  ensureToasts();
  return c;
}

function pwForm(btnText, submit) {
  const pw = el('input', { type: 'password', name: 'password', placeholder: 'Password', autocomplete: 'current-password', required: true, 'aria-label': 'Password' });
  const err = el('p.err', { role: 'alert' });
  const btn = el('button.btn.primary.wide', { type: 'submit', text: btnText });
  const f = el('form.stack', {
    onsubmit: async e => {
      e.preventDefault();
      btn.disabled = true; err.textContent = '';
      try { await submit(pw.value); }
      catch (x) { err.textContent = x.status === 401 ? 'That password isn’t right. Try again.' : x.message; btn.disabled = false; pw.select(); }
    },
  }, el('input', { type: 'text', name: 'username', autocomplete: 'username', value: S.token ? 'share' : 'owner', hidden: true, tabindex: '-1' }), pw, btn, err);
  setTimeout(() => pw.focus());
  return f;
}

function showLogin(msg) {
  card('Burrow', msg || 'Enter your password to open your notes.', pwForm('Log in', async pw => {
    await api('POST', '/api/login', { password: pw });
    start();
  }));
}

function showUnlock(msg) {
  card(S.info.name, msg || 'This shared link is protected. Enter its password to continue.', pwForm('Unlock', async pw => {
    await api('POST', '/api/share-unlock', { password: pw });
    S.info = await shareInfo();
    start();
  }));
}

function showInvalid() {
  card('Link unavailable', 'This shared link is invalid or has expired. Ask the person who shared it for a new one.');
}

function authLost() {
  if (!S.started) return;
  if (cur && cur.dirty && editor) S.pending = { path: cur.path, content: editor.markdown(), version: cur.version };
  if (S.token) { teardown(); shareInfo().then(i => { S.info = i; showUnlock('Your access expired. Enter the password again to keep working.'); }, showInvalid); }
  else showLogin('Your session ended. Log in again to keep working.' + (S.pending ? ' Unsaved changes will be restored.' : ''));
}

// ---------- boot ----------
async function shareInfo() {
  const i = await api('GET', '/api/share-info');
  if (i.kind === 'file') i.name = stem(i.name);
  return i;
}
async function boot() {
  ensureToasts();
  try {
    if (S.token) {
      try { S.info = await shareInfo(); }
      catch (e) { if (e.status === 404 || e.status === 400 || e.status === 403) return showInvalid(); throw e; }
      if (S.info.locked) return showUnlock();
      start();
    } else {
      const me = await api('GET', '/api/me');
      if (!me.owner) return showLogin();
      start();
    }
  } catch (e) {
    card('Burrow', 'Couldn’t load: ' + e.message, el('button.btn.wide', { text: 'Try again', onclick: boot }));
  }
}

function setPerms() {
  if (S.token) {
    S.canEdit = S.info.perm === 'edit';
    S.fileShare = S.info.kind === 'file';
    S.canManage = S.canEdit && !S.fileShare;
    S.canShare = false;
  } else Object.assign(S, { canEdit: true, canManage: true, canShare: true, fileShare: false });
}

// ---------- shell ----------
function iconBtn(icon, title, onclick, extra = '') {
  return el('button.icon-btn' + extra, { type: 'button', title, 'aria-label': title, html: I[icon], onclick });
}

function buildShell() {
  const share = !!S.token;
  U.search = el('input.search', { type: 'search', placeholder: 'Search', 'aria-label': 'Search notes', autocomplete: 'off', spellcheck: 'false' });
  U.tree = el('nav.tree', { 'aria-label': 'Pages' });
  U.results = el('div.results', { hidden: true });
  U.title = el('input.title', { type: 'text', placeholder: 'Untitled', 'aria-label': 'Page title', spellcheck: 'false' });
  U.host = el('div.editor-host');
  U.crumbs = el('nav.crumbs', { 'aria-label': 'Breadcrumb' });
  U.status = el('span.status', { 'aria-live': 'polite' });
  U.banner = el('div.banner', { hidden: true, role: 'alert' });
  U.page = el('article.page', { hidden: true }, U.title, U.host);
  U.empty = el('div.empty', { hidden: true });
  U.shareBtn = share ? null : el('button.btn.small', { type: 'button', text: 'Share', disabled: true, onclick: () => cur && shareDialog(cur.path, false) });

  const side = el('aside.side', {},
    el('div.brand', {}, el('span.logo.sm', { html: LOGO }), el('span.brand-name', { text: share ? S.info.name : 'Burrow' })),
    el('label.search-wrap', {}, el('span.search-icon', { html: I.search }), U.search),
    S.canManage && el('div.side-actions', {},
      el('button.side-btn', { type: 'button', onclick: () => createNote('') }, el('span', { html: I.plus }), 'New page'),
      el('button.side-btn', { type: 'button', onclick: () => createFolder('') }, el('span', { html: I.newFolder }), 'New folder')),
    el('div.side-scroll', {}, U.tree, U.results),
    !share && el('div.side-foot', {},
      el('button.side-btn', { type: 'button', onclick: sharedLinks }, el('span', { html: I.link }), 'Shared links'),
      el('button.side-btn', { type: 'button', onclick: logout }, 'Log out')));

  U.helpBtn = iconBtn('help', 'Keyboard shortcuts', e => helpPop(e.currentTarget), '.help');
  U.helpBtn.textContent = '?';
  const top = el('header.top', {},
    !S.fileShare && iconBtn('menu', 'Toggle sidebar', () => U.shell.classList.toggle('side-open'), '.menu-btn'),
    U.crumbs, el('span.grow'), U.status, U.shareBtn, U.helpBtn);

  const shareBar = share && el('div.sharebar', {}, el('span', { html: S.canEdit ? I.link : I.lock }),
    el('span', { text: 'Shared with you · ' }), el('strong', { text: S.canEdit ? 'Can edit' : 'View only' }));

  U.main = el('main.main', {}, top, shareBar, U.banner, el('div.scroll', {}, U.page, U.empty));
  U.shell = el('div.shell' + (S.fileShare ? '.no-side' : '') + (S.canEdit ? '' : '.readonly'), {},
    !S.fileShare && side, el('div.scrim', { onclick: closeSide }), U.main);
  U.scroll = U.main.querySelector('.scroll');
  app.replaceChildren(U.shell);
  ensureToasts();

  bindTree();
  bindTitle();
  let st = 0;
  U.search.addEventListener('input', () => { clearTimeout(st); st = setTimeout(runSearch, 180); });
  U.search.addEventListener('keydown', e => {
    if (e.key === 'Escape') { U.search.value = ''; runSearch(); }
    else if (e.key === 'Enter') { const f = U.results.querySelector('.result'); if (f) f.click(); }
  });
}

function closeSide() { if (U.shell) U.shell.classList.remove('side-open'); }

async function start() {
  setPerms();
  teardown();
  S.started = true;
  buildShell();
  editor = new Editor(U.host, { readOnly: !S.canEdit, onChange, links: { search: linkSearch, navigate: followLink, navigateWiki: followWiki, makePageLink } });
  U.title.readOnly = !S.canManage;
  // Stay blank while the tree and the page load; showing the empty state
  // now would flash "Start your first page" on every reload.
  U.page.hidden = true; U.empty.hidden = true;
  try { await loadTree(); } catch (e) { toastErr(e); }
  const pend = S.pending; S.pending = null;
  const first = parseHash() || (pend && pend.path) || (S.fileShare ? (S.tree[0] || {}).path : null) || lsGet('last', null);
  const target = first && (S.nodes.has(first) || first === parseHash() || (pend && first === pend.path)) ? first : firstFile(S.tree);
  if (target) await openNote(target, { replace: true });
  if (!cur) showEmpty();
  if (pend && cur && cur.path === pend.path && S.canEdit) {
    loading = true; try { editor.load(pend.content); } finally { loading = false; }
    cur.version = pend.version; onChange();
    toast('Restored your unsaved changes');
  }
  S.timers.push(setInterval(poll, 10000), setInterval(() => {
    if (document.visibilityState === 'visible' && !S.renaming && !S.drag && !S.moving) loadTree().catch(() => {});
  }, 30000));
}

function firstFile(nodes) {
  for (const n of nodes) { if (!n.dir) return n.path; const f = firstFile(n.children || []); if (f) return f; }
  return null;
}

function showEmpty() {
  U.page.hidden = true; U.empty.hidden = false;
  if (U.shareBtn) U.shareBtn.disabled = true;
  U.crumbs.replaceChildren(); setStatus('');
  const has = S.tree.length > 0;
  fill(U.empty, 
    el('h2', { text: has ? 'No page open' : S.canManage ? 'Start your first page' : 'Nothing here yet' }),
    el('p', { text: has ? 'Pick a page from the sidebar, or search for one.' : S.canManage ? 'Pages are plain Markdown files saved on your server. Type # for a heading, - for a list, [] for a to-do.' : 'This shared folder is empty.' }),
    S.canManage && el('button.btn.primary', { type: 'button', text: 'New page', onclick: () => createNote('') }));
  document.title = (S.token ? S.info.name : 'Burrow');
}

// ---------- tree ----------
async function loadTree() {
  const t = await api('GET', '/api/tree');
  S.tree = Array.isArray(t) ? t : [];
  S.nodes = new Map();
  const walk = ns => ns.forEach(n => { S.nodes.set(n.path, n); if (n.children) walk(n.children); });
  walk(S.tree);
  renderTree();
}

function openSet() { return new Set(lsGet('open', [])); }
function saveOpen(s) { lsSet('open', [...s]); }

function renderTree() {
  if (!U.tree) return;
  const open = openSet();
  const out = [];
  const walk = (ns, depth) => ns.forEach(n => {
    const isOpen = n.dir && open.has(n.path);
    const row = el('div.row' + (n.dir ? '.dir' : '') + (isOpen ? '.open' : ''), {
      'data-path': n.path, draggable: S.canManage ? 'true' : null, role: 'treeitem', tabindex: '0',
      'aria-expanded': n.dir ? String(isOpen) : null, title: n.path,
    },
    el('span.twisty', { html: n.dir ? I.chev : '' }),
    el('span.ico', { html: n.dir ? I.folder : I.page }),
    el('span.name', { text: label(n.path, n.dir) }),
    (S.canManage || S.canShare) && el('button.more', { type: 'button', title: 'More actions', 'aria-label': 'More actions for ' + label(n.path, n.dir), html: I.more }));
    row.style.setProperty('--depth', depth);
    out.push(row);
    if (isOpen) {
      if (n.children && n.children.length) walk(n.children, depth + 1);
      else { const e = el('div.row.hint', { text: 'Empty folder' }); e.style.setProperty('--depth', depth + 1); out.push(e); }
    }
  });
  walk(S.tree, 0);
  if (!S.tree.length) out.push(el('p.tree-empty', { text: S.canManage ? 'No pages yet.' : 'No pages shared.' }));
  U.tree.replaceChildren(...out);
  markActive();
}

function markActive() {
  if (!U.tree) return;
  U.tree.querySelectorAll('.row.active').forEach(r => r.classList.remove('active'));
  if (cur) { const r = rowFor(cur.path); if (r) { r.classList.add('active'); r.setAttribute('aria-current', 'page'); } }
}
const rowFor = p => [...U.tree.querySelectorAll('.row[data-path]')].find(r => r.dataset.path === p);

function toggleDir(path, force) {
  const s = openSet();
  const want = force ?? !s.has(path);
  if (want === s.has(path)) return;
  want ? s.add(path) : s.delete(path);
  saveOpen(s); renderTree();
}
function expandTo(path) {
  const s = openSet(); let changed = false;
  for (let p = parentOf(path); p; p = parentOf(p)) if (!s.has(p)) { s.add(p); changed = true; }
  if (changed) { saveOpen(s); renderTree(); }
}

function bindTree() {
  const t = U.tree;
  t.addEventListener('click', e => {
    const row = e.target.closest('.row[data-path]');
    if (!row || e.target.closest('input')) return;
    const n = S.nodes.get(row.dataset.path); if (!n) return;
    if (e.target.closest('.more')) { e.stopPropagation(); return itemMenu(n, e.target.closest('.more')); }
    n.dir ? toggleDir(n.path) : openNote(n.path);
  });
  t.addEventListener('keydown', e => {
    const row = e.target.closest('.row[data-path]');
    if (!row || e.target !== row) return;
    const rows = [...t.querySelectorAll('.row[data-path]')], i = rows.indexOf(row), n = S.nodes.get(row.dataset.path);
    if (e.key === 'ArrowDown' && rows[i + 1]) rows[i + 1].focus();
    else if (e.key === 'ArrowUp' && rows[i - 1]) rows[i - 1].focus();
    else if (e.key === 'ArrowRight' && n.dir) toggleDir(n.path, true);
    else if (e.key === 'ArrowLeft' && n.dir) toggleDir(n.path, false);
    else if (e.key === 'Enter' || e.key === ' ') row.click();
    else if (e.key === 'F2' && S.canManage) renameInline(n);
    else return;
    e.preventDefault();
    if (e.key.startsWith('Arrow') && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { const r = rowFor(n.path); if (r) r.focus(); }
  });
  if (!S.canManage) return;
  const destFor = e => {
    const row = e.target.closest('.row[data-path]');
    if (!row) return '';
    const n = S.nodes.get(row.dataset.path);
    return n && n.dir ? n.path : parentOf(row.dataset.path);
  };
  const canDrop = (from, dest) => from && !inside(dest, from) && parentOf(from) !== dest;
  const mark = dest => {
    t.querySelectorAll('.drop').forEach(x => x.classList.remove('drop'));
    t.classList.remove('drop-root');
    if (dest == null) return;
    if (dest === '') t.classList.add('drop-root'); else { const r = rowFor(dest); if (r) r.classList.add('drop'); }
  };
  t.addEventListener('dragstart', e => {
    const row = e.target.closest('.row[data-path]'); if (!row || S.renaming) return e.preventDefault();
    S.drag = row.dataset.path;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', S.drag);
    row.classList.add('dragging');
  });
  t.addEventListener('dragover', e => {
    if (!S.drag) return;
    const dest = destFor(e);
    if (!canDrop(S.drag, dest)) return mark(null);
    e.preventDefault(); e.dataTransfer.dropEffect = 'move'; mark(dest);
  });
  t.addEventListener('dragleave', e => { if (!t.contains(e.relatedTarget)) mark(null); });
  t.addEventListener('drop', e => {
    const from = S.drag, dest = destFor(e);
    e.preventDefault(); mark(null);
    if (!canDrop(from, dest)) return;
    S.drag = null;
    move(from, join(dest, base(from))).then(ok => ok && dest && toggleDir(dest, true));
  });
  t.addEventListener('dragend', () => { S.drag = null; mark(null); t.querySelectorAll('.dragging').forEach(x => x.classList.remove('dragging')); });
}

// ---------- item actions ----------
async function createNote(dir) {
  try {
    const r = await api('POST', '/api/note', { path: join(dir, 'Untitled.md'), unique: true });
    if (dir) toggleDir(dir, true);
    await loadTree();
    await openNote(r.path);
    if (cur && cur.path === r.path) { U.title.focus(); U.title.select(); }
  } catch (e) { toastErr(e); }
}

async function createFolder(dir) {
  try {
    const r = await api('POST', '/api/folder', { path: join(dir, 'New folder'), unique: true });
    if (dir) toggleDir(dir, true);
    await loadTree();
    const n = S.nodes.get(r.path);
    if (n) renameInline(n);
  } catch (e) { toastErr(e); }
}

function renameInline(n) {
  const row = rowFor(n.path); if (!row) return;
  const name = row.querySelector('.name');
  const old = label(n.path, n.dir);
  const inp = el('input.rename', { type: 'text', value: old, 'aria-label': 'New name', spellcheck: 'false' });
  S.renaming = true; row.draggable = false;
  name.replaceWith(inp); inp.focus(); inp.select();
  let done = false;
  const finish = async ok => {
    if (done) return; done = true; S.renaming = false;
    const v = cleanName(inp.value);
    if (ok && v && v !== old) { if (!(await move(n.path, join(parentOf(n.path), n.dir ? v : v + '.md')))) renderTree(); }
    else renderTree();
  };
  inp.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  inp.addEventListener('blur', () => finish(true));
  inp.addEventListener('click', e => e.stopPropagation());
}

async function move(from, to) {
  if (from === to) return true;
  await flush();
  S.moving = true;
  let r;
  try { r = await api('POST', '/api/move', { from, to }); }
  catch (e) { toastErr(e, e.status === 409 ? 'Something with that name already exists there.' : null); return false; }
  finally { S.moving = false; }
  if (cur && inside(cur.path, from)) {
    cur.path = remap(cur.path, from, to);
    setHash(cur.path, true); lsSet('last', cur.path); updateHeader();
  }
  // The server rewrote links to the moved item across the vault.
  const n = (r && r.updated_count) || 0;
  if (n) toast(`Updated links in ${n} page${n === 1 ? '' : 's'}`);
  if (cur && r && Array.isArray(r.updated) && r.updated.includes(cur.path)) {
    if (cur.dirty || saveP) { clearTimeout(saveTimer); cur.conflict = true; setStatus('Not saved', 'err'); banner('conflict'); }
    else await reloadNote();
  }
  const s = openSet(), ns = new Set([...s].map(p => remap(p, from, to)));
  saveOpen(ns);
  try { await loadTree(); } catch (e) { toastErr(e); }
  return true;
}

async function del(n) {
  const what = label(n.path, n.dir);
  if (!confirm(`Move “${what}” to the trash?${n.dir ? ' Everything inside it goes too.' : ''}`)) return;
  const affected = cur && inside(cur.path, n.path);
  if (affected) { clearTimeout(saveTimer); if (saveP) await saveP.catch(() => {}); }
  try { await api('POST', '/api/delete', { path: n.path }); }
  catch (e) { return toastErr(e); }
  if (affected && cur && inside(cur.path, n.path)) closeNote();
  toast(`Moved “${what}” to the trash`);
  try { await loadTree(); } catch {}
  if (!cur) showEmpty();
}

function closeNote() {
  clearTimeout(saveTimer);
  cur = null;
  hideBanner();
  history.replaceState(null, '', location.pathname + location.search);
  showEmpty(); markActive();
}

// ---------- popovers / menus ----------
let pop = null;
function closePop() { if (pop) { pop.el.remove(); pop.anchor && pop.anchor.classList.remove('pressed'); pop = null; } }
function placePop(node, anchor) {
  node.style.visibility = 'hidden';
  document.body.append(node);
  const r = anchor.getBoundingClientRect(), w = node.offsetWidth, h = node.offsetHeight;
  let x = Math.min(r.left, innerWidth - w - 8), y = r.bottom + 4;
  if (y + h > innerHeight - 8) y = Math.max(8, r.top - h - 4);
  node.style.left = Math.max(8, x) + 'px'; node.style.top = y + 'px';
  node.style.visibility = '';
  anchor.classList.add('pressed');
  pop = { el: node, anchor };
}
document.addEventListener('mousedown', e => { if (pop && !pop.el.contains(e.target) && !pop.anchor.contains(e.target)) closePop(); });
window.addEventListener('resize', closePop);

function itemMenu(n, anchor) {
  if (pop && pop.anchor === anchor) return closePop();
  closePop();
  const items = [];
  if (n.dir && S.canManage) items.push(['New page inside', () => createNote(n.path)], ['New folder inside', () => createFolder(n.path)], null);
  if (S.canManage) items.push(['Rename', () => renameInline(n)]);
  if (S.canShare) items.push(['Share…', () => shareDialog(n.path, n.dir)]);
  if (S.canManage) items.push(null, ['Move to trash', () => del(n), 'danger']);
  const m = el('div.menu', { role: 'menu' }, items.map(it => it ? el('button.menu-item' + (it[2] ? '.' + it[2] : ''), {
    type: 'button', role: 'menuitem', text: it[0], onclick: () => { closePop(); it[1](); },
  }) : el('hr')));
  m.addEventListener('keydown', e => {
    const b = [...m.querySelectorAll('button')], i = b.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') b[(i + 1) % b.length].focus();
    else if (e.key === 'ArrowUp') b[(i - 1 + b.length) % b.length].focus();
    else if (e.key === 'Escape') { closePop(); anchor.focus(); }
    else return;
    e.preventDefault();
  });
  placePop(m, anchor);
  m.querySelector('button').focus();
}

const MD_SHORTCUTS = [
  ['#', 'Heading 1'], ['##', 'Heading 2'], ['###', 'Heading 3'], ['- or *', 'Bulleted list'], ['1.', 'Numbered list'],
  ['[]', 'To-do'], ['[x]', 'Done to-do'], ['>', 'Toggle'], ['"', 'Quote'], ['---', 'Divider'], ['```', 'Code block'],
  ['```mermaid ↵', 'Diagram'], ['| a | b | ↵', 'Table'],
];
const KEYS = [
  [MOD + 'B', 'Bold'], [MOD + 'I', 'Italic'], [MOD + 'E', 'Inline code'], [MOD + 'K', 'Link'], ['[[', 'Link to a page'], [MOD + (isMac ? '⇧S' : 'Shift+S'), 'Strikethrough'],
  [MOD + (isMac ? '↵' : 'Enter'), 'Toggle to-do'], ['Tab / ' + (isMac ? '⇧Tab' : 'Shift+Tab'), 'Indent / outdent'],
  ['Esc', 'Leave code block'], [MOD + 'S', 'Save now'],
];
function helpPop(anchor) {
  if (pop && pop.anchor === anchor) return closePop();
  closePop();
  const tbl = rows => el('dl.keys', {}, rows.map(([k, d]) => [el('dt', {}, el('kbd', { text: k })), el('dd', { text: d })]));
  const p = el('div.menu.help-pop', { role: 'dialog', 'aria-label': 'Keyboard shortcuts' },
    el('h3', { text: 'Type at the start of a line, then space' }), tbl(MD_SHORTCUTS),
    el('h3', { text: 'Keys' }), tbl(KEYS));
  p.addEventListener('keydown', e => { if (e.key === 'Escape') { closePop(); anchor.focus(); } });
  placePop(p, anchor);
  // right-align to the button
  const r = anchor.getBoundingClientRect();
  p.style.left = Math.max(8, Math.min(r.right - p.offsetWidth, innerWidth - p.offsetWidth - 8)) + 'px';
}

// ---------- dialogs ----------
function modal(title, ...body) {
  closePop();
  const d = el('dialog.dlg', { 'aria-label': title, tabindex: '-1' },
    el('header', {}, el('h2', { text: title }), el('button.icon-btn', { type: 'button', title: 'Close', 'aria-label': 'Close', html: I.close, onclick: () => d.close() })),
    el('div.dlg-body', {}, ...body));
  d.addEventListener('close', () => d.remove());
  d.addEventListener('mousedown', e => { if (e.target === d) d.close(); });
  document.body.append(d);
  d.showModal(); d.focus();
  return d;
}

function expiryText(s) {
  if (!s.expires_at) return 'No expiry';
  const ms = s.expires_at * 1000;
  if (ms < Date.now()) return 'Expired';
  return 'Expires ' + new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

async function copyLink(inp, btn) {
  const done = t => { btn.textContent = t; setTimeout(() => { btn.textContent = 'Copy'; }, 1600); };
  try {
    if (!navigator.clipboard || !window.isSecureContext) throw 0;
    await navigator.clipboard.writeText(inp.value); done('Copied');
  } catch {
    inp.focus(); inp.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch {}
    done(ok ? 'Copied' : 'Press ' + MOD + 'C');
  }
}

function linkRow(s, refresh, withPath) {
  const url = location.origin + '/s/' + s.token;
  const inp = el('input.link-url', { type: 'text', readOnly: true, value: url, 'aria-label': 'Share link', onfocus: e => e.target.select() });
  const copy = el('button.btn.small', { type: 'button', text: 'Copy', onclick: () => copyLink(inp, copy) });
  const revoke = el('button.btn.small.ghost.danger', {
    type: 'button', text: 'Revoke', onclick: async () => {
      if (!confirm('Revoke this link? Anyone using it loses access.')) return;
      try { await api('POST', '/api/shares/delete', { token: s.token }); refresh(); } catch (e) { toastErr(e); }
    },
  });
  const expired = s.expires_at && s.expires_at * 1000 < Date.now();
  return el('div.link' + (expired ? '.expired' : ''), {},
    withPath && el('div.link-path', {}, el('span.ico', { html: s.is_dir ? I.folder : I.page }), el('span', { text: s.path === '' ? 'All notes' : s.is_dir ? s.path : stem(s.path) })),
    el('div.link-meta', {},
      el('span.badge' + (s.perm === 'edit' ? '.edit' : ''), { text: s.perm === 'edit' ? 'Can edit' : 'Can view' }),
      el('span', { text: expiryText(s) }),
      s.has_password && el('span.locked', { title: 'Password protected' }, el('span', { html: I.lock }), 'Password')),
    el('div.link-actions', {}, inp, copy, revoke));
}

function shareDialog(path, isDir) {
  const list = el('div.links', {}, el('p.muted', { text: 'Loading…' }));
  const perm = el('select', { 'aria-label': 'Permission' }, el('option', { value: 'read', text: 'Can view' }), el('option', { value: 'edit', text: 'Can edit' }));
  const exp = el('select', { 'aria-label': 'Expiry' }, [['0', 'Never expires'], ['1', 'Expires in 1 day'], ['7', 'Expires in 7 days'], ['30', 'Expires in 30 days']].map(([v, t]) => el('option', { value: v, text: t })));
  const pw = el('input', { type: 'password', placeholder: 'Password (optional)', autocomplete: 'new-password', 'aria-label': 'Link password (optional)' });
  const btn = el('button.btn.primary', { type: 'submit', text: 'Create link' });
  const refresh = async () => {
    try {
      const all = (await api('GET', '/api/shares')).filter(s => s.path === path).sort((a, b) => b.created_at - a.created_at);
      list.replaceChildren(...(all.length ? all.map(s => linkRow(s, refresh)) : [el('p.muted', { text: 'No links yet. Anyone with a link can open this ' + (isDir ? 'folder' : 'page') + ' without an account.' })]));
      return all;
    } catch (e) { list.replaceChildren(el('p.err', { text: e.message })); return []; }
  };
  const form = el('form.share-form', {
    onsubmit: async e => {
      e.preventDefault(); btn.disabled = true;
      const days = +exp.value;
      try {
        const s = await api('POST', '/api/shares', { path, perm: perm.value, expires_at: days ? Math.floor(Date.now() / 1000) + days * 86400 : null, password: pw.value || null });
        pw.value = '';
        await refresh();
        const row = [...list.querySelectorAll('.link-url')].find(i => i.value.endsWith('/s/' + s.token));
        if (row) copyLink(row, row.nextSibling);
      } catch (x) { toastErr(x); }
      btn.disabled = false;
    },
  }, perm, exp, pw, btn);
  modal('Share “' + label(path, isDir) + '”', list, el('h3', { text: 'New link' }), form);
  refresh();
}

function sharedLinks() {
  const list = el('div.links', {}, el('p.muted', { text: 'Loading…' }));
  const refresh = async () => {
    try {
      const all = (await api('GET', '/api/shares')).sort((a, b) => b.created_at - a.created_at);
      list.replaceChildren(...(all.length ? all.map(s => linkRow(s, refresh, true)) : [el('p.muted', { text: 'You haven’t shared anything. Use a page’s ⋯ menu or the Share button to create a link.' })]));
    } catch (e) { list.replaceChildren(el('p.err', { text: e.message })); }
  };
  const d = modal('Shared links', list,
    el('div.dlg-foot', {}, el('button.btn.small', { type: 'button', text: 'Share all notes…', onclick: () => { d.close(); shareDialog('', true); } })));
  refresh();
}

async function logout() {
  await flush();
  try { await api('POST', '/api/logout'); } catch {}
  showLogin('You’re logged out.');
}

// ---------- notes ----------
// Pages for the link picker, best match first, hrefs relative to the open page.
function linkSearch(q) {
  q = q.trim().toLowerCase();
  const from = cur ? cur.path : '', out = [];
  for (const n of S.nodes.values()) {
    if (n.dir || n.path === from || !/\.md$/i.test(n.path)) continue;
    const title = stem(base(n.path)), sc = linkScore(title, n.path, q);
    if (sc >= 0) out.push({ sc, title, path: n.path });
  }
  out.sort((a, b) => a.sc - b.sc || a.title.localeCompare(b.title));
  return out.slice(0, 8).map(({ title, path }) => ({ title, path, href: relHref(from, path) }));
}
// Page links are written as Obsidian-style [[wikilinks]]: the bare page name
// when it's unique among notes, otherwise its path (both without .md).
function makePageLink(page, selected) {
  const name = stem(base(page.path)), lower = name.toLowerCase();
  let dupes = 0;
  for (const n of S.nodes.values()) if (!n.dir && /\.md$/i.test(n.path) && stem(base(n.path)).toLowerCase() === lower) dupes++;
  const wikilink = dupes > 1 ? page.path.replace(/\.md$/i, '') : name;
  return { wikilink, alias: selected && selected !== name ? selected : undefined };
}
// Open a relative link to another page; false lets the caller open it as a URL.
function followLink(href) {
  if (!href || /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return false;
  if (href.startsWith('#')) return true;
  const p = resolveHref(cur ? cur.path : '', href), n = p && (S.nodes.get(p) || S.nodes.get(p + '.md'));
  if (n && !n.dir && /\.md$/i.test(n.path)) setHash(n.path);
  else toast('That page doesn’t exist anymore.', 'err');
  return true;
}
function followWiki(target) {
  const p = resolveWikilink(target, [...S.nodes.values()].filter(n => !n.dir && /\.md$/i.test(n.path)).map(n => n.path));
  if (p) setHash(p); else toast('That page doesn’t exist anymore.', 'err');
  return true;
}
function parseHash() {
  if (!location.hash.startsWith('#/')) return null;
  try { return decodeURIComponent(location.hash.slice(2)) || null; } catch { return null; }
}
function setHash(path, replace) {
  const h = '#/' + encPath(path);
  if (location.hash === h) return;
  if (replace) history.replaceState(null, '', h); else location.hash = h;
}

async function openNote(path, opt = {}) {
  if (!S.started) return;
  if (cur && cur.path === path && !opt.force) { closeSide(); return; }
  const seq = ++openSeq;
  await flush();
  if (seq !== openSeq) return;
  if (cur && cur.dirty && !confirm('Your latest changes couldn’t be saved. Discard them and open another page?')) { setHash(cur.path, true); return; }
  let r;
  try { r = await api('GET', '/api/note?path=' + encodeURIComponent(path)); }
  catch (e) {
    if (seq !== openSeq) return;
    if (e.status === 404 || e.status === 400) { toast('That page doesn’t exist anymore.', 'err'); cur ? setHash(cur.path, true) : closeNote(); }
    else toastErr(e);
    return;
  }
  if (seq !== openSeq || !editor) return;
  clearTimeout(saveTimer);
  cur = { path, version: r.version, dirty: false, seq: 0, conflict: false, force: false, saved: '' };
  U.page.hidden = false; U.empty.hidden = true;
  loading = true;
  try { editor.load(r.content); cur.saved = editor.markdown(); } finally { loading = false; }
  updateHeader(); hideBanner(); setStatus('');
  setHash(path, opt.replace); lsSet('last', path);
  expandTo(path); markActive(); closeSide();
  U.scroll.scrollTop = 0;
}

function updateHeader() {
  if (!cur) return;
  const t = stem(base(cur.path));
  if (document.activeElement !== U.title) U.title.value = t;
  document.title = t + ' · ' + (S.token ? S.info.name : 'Burrow');
  if (U.shareBtn) U.shareBtn.disabled = false;
  const parts = cur.path.split('/');
  const crumbs = [];
  if (S.token && !S.fileShare) crumbs.push(S.info.name);
  parts.slice(0, -1).forEach(p => crumbs.push(p));
  crumbs.push(t);
  U.crumbs.replaceChildren(...crumbs.flatMap((c, i) => [...(i ? [el('span.sep', { text: '/' })] : []), el('span.crumb' + (i === crumbs.length - 1 ? '.last' : ''), { text: c })]));
  markActive();
}

function setStatus(text, kind) {
  if (!U.status) return;
  U.status.textContent = text;
  U.status.className = 'status' + (kind ? ' ' + kind : '');
}

function onChange() {
  if (loading || !cur || !S.canEdit) return;
  cur.dirty = true; cur.seq++;
  setStatus('Unsaved');
  if (cur.conflict) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 700);
}

function save() {
  if (saveP) return saveP;
  saveP = doSave().finally(() => { saveP = null; });
  return saveP;
}

async function doSave() {
  const c = cur;
  if (!c || !c.dirty || c.conflict || !S.canEdit || !editor) return;
  if (S.moving) { clearTimeout(saveTimer); saveTimer = setTimeout(save, 300); return; }
  const seq = c.seq, content = editor.markdown();
  if (content === c.saved && !c.force) { c.dirty = false; setStatus(''); return; }
  setStatus('Saving…');
  try {
    const r = await api('PUT', '/api/note', { path: c.path, content, version: c.force ? null : c.version });
    c.version = r.version; c.force = false; c.saved = content;
    if (c.seq === seq) { c.dirty = false; if (c === cur) setStatus('Saved'); }
    else { clearTimeout(saveTimer); saveTimer = setTimeout(save, 700); }
  } catch (e) {
    if (c !== cur) return;
    if (e.status === 409) { c.conflict = true; setStatus('Not saved', 'err'); banner(e.message === 'deleted' ? 'deleted' : 'conflict'); }
    else if (e.status === 401) setStatus('Not saved', 'err');
    else if (e.status === 403) { setStatus('Read only', 'err'); toastErr(e, 'You don’t have permission to edit this page.'); }
    else { setStatus('Save failed · retrying', 'err'); clearTimeout(saveTimer); saveTimer = setTimeout(save, 5000); }
  }
}

async function flush() {
  clearTimeout(saveTimer);
  if (saveP) await saveP.catch(() => {});
  if (cur && cur.dirty && !cur.conflict) await save();
}

async function reloadNote() {
  const c = cur; if (!c) return;
  let r;
  try { r = await api('GET', '/api/note?path=' + encodeURIComponent(c.path)); }
  catch (e) { if (e.status === 404) { toast('This page was deleted elsewhere.', 'err'); closeNote(); loadTree().catch(() => {}); } else toastErr(e); return; }
  if (c !== cur) return;
  const top = U.scroll.scrollTop;
  loading = true;
  try { editor.load(r.content); c.saved = editor.markdown(); } finally { loading = false; }
  Object.assign(c, { version: r.version, dirty: false, conflict: false, force: false });
  hideBanner(); setStatus('');
  U.scroll.scrollTop = top;
}

function banner(kind) {
  const msg = {
    conflict: 'This page changed somewhere else while you were editing.',
    deleted: 'This page was deleted or moved somewhere else.',
    update: 'This page was updated somewhere else.',
  }[kind];
  const keep = el('button.btn.small', { type: 'button', text: kind === 'deleted' ? 'Keep mine (save again)' : 'Keep mine (overwrite)', onclick: () => { cur.conflict = false; cur.force = true; cur.dirty = true; hideBanner(); save(); } });
  const reload = el('button.btn.small.primary', { type: 'button', text: kind === 'deleted' ? 'Close page' : 'Reload', onclick: () => { if (kind === 'deleted') { closeNote(); loadTree().catch(() => {}); } else reloadNote(); } });
  U.banner.className = 'banner ' + (kind === 'update' ? 'info' : 'warn');
  fill(U.banner, el('span.banner-msg', { text: msg }), el('span.grow'), kind !== 'update' && keep, reload);
  U.banner.hidden = false;
}
function hideBanner() { if (U.banner) U.banner.hidden = true; }

const editorFocused = () => U.page && U.page.contains(document.activeElement);

async function poll() {
  if (document.visibilityState !== 'visible' || !cur || cur.dirty || cur.conflict || saveP || S.moving) return;
  const c = cur;
  try {
    const r = await api('GET', '/api/note/version?path=' + encodeURIComponent(c.path));
    if (c !== cur || c.dirty || r.version === c.version) return;
    editorFocused() ? banner('update') : reloadNote();
  } catch (e) { if (e.status === 404 && c === cur && !c.dirty) banner('deleted'); }
}

// ---------- title ----------
let titleP = null;
function bindTitle() {
  U.title.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); commitTitle().then(() => editor && editor.focusStart()); }
    else if (e.key === 'Escape') { U.title.value = cur ? stem(base(cur.path)) : ''; U.title.blur(); }
    else if (e.key === 'ArrowDown' && editor) { e.preventDefault(); editor.focusStart(); }
  });
  U.title.addEventListener('blur', () => commitTitle());
}
function commitTitle() {
  if (titleP) return titleP;
  titleP = (async () => {
    if (!cur || U.title.readOnly) return;
    const old = stem(base(cur.path)), v = cleanName(U.title.value);
    if (!v) { U.title.value = old; return; }
    if (v === old) { U.title.value = old; return; }
    if (!(await move(cur.path, join(parentOf(cur.path), v + '.md')))) U.title.value = old;
    else U.title.value = v;
  })().finally(() => { titleP = null; });
  return titleP;
}

// ---------- search ----------
async function runSearch() {
  const q = U.search.value.trim(), seq = ++searchSeq;
  if (!q) { U.results.hidden = true; U.tree.hidden = false; return; }
  let r;
  try { r = await api('GET', '/api/search?q=' + encodeURIComponent(q)); } catch (e) { return toastErr(e); }
  if (seq !== searchSeq || !U.results) return;
  U.tree.hidden = true; U.results.hidden = false;
  U.results.replaceChildren(
    el('p.results-head', { text: r.length ? `${r.length}${r.length >= 50 ? '+' : ''} result${r.length === 1 ? '' : 's'}` : 'No pages match “' + q + '”' }),
    ...r.map(x => el('button.result' + (cur && cur.path === x.path ? '.active' : ''), { type: 'button', onclick: () => openNote(x.path) },
      el('span.r-title', { text: x.title || stem(base(x.path)) }),
      parentOf(x.path) && el('span.r-path', { text: parentOf(x.path) }),
      x.snippet && el('span.r-snip', { text: x.snippet }))));
}

// ---------- global ----------
window.addEventListener('keydown', e => {
  if (!S.started) return;
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (cur && cur.dirty && !cur.conflict) flush(); else if (cur && !cur.conflict && S.canEdit) setStatus('Saved');
  } else if (e.key === 'Escape' && pop) closePop();
});
window.addEventListener('beforeunload', e => {
  if (S.started && cur && cur.dirty) { flush(); e.preventDefault(); e.returnValue = ''; }
});
window.addEventListener('hashchange', () => {
  const p = parseHash();
  if (S.started && p && (!cur || p !== cur.path)) openNote(p, { replace: true });
});
document.addEventListener('visibilitychange', () => {
  if (!S.started) return;
  if (document.visibilityState === 'hidden') flush(); else poll();
});

boot();
