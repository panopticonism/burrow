import { Editor } from './editor.js';
import { splitFrontmatter, fmSet, fmAdd, renameFm, retypeFm, removeFm, orderFm, parse, inlineToText, HEADINGS, partMarkdown, replacePart, headingRef, sameHeading, setPeople } from './md.js';
import { safeFileName } from './print.js';
import * as CM from './comments.js';
import * as IB from './inbox.js';
import { asSheet, swipeDrawer, coarse } from './touch.js';

// ---------- state ----------
const tokenMatch = location.pathname.match(/^\/s\/([^/]+)\/?$/);
const S = {
  token: tokenMatch ? decodeURIComponent(tokenMatch[1]) : null,
  info: null, started: false, tree: [], nodes: new Map(),
  canEdit: true, canManage: true, canShare: true, fileShare: false, rootFile: false, person: false, items: [],
  // the signed-in account (GET /api/me): owner or user; a user's tree is "My notes" (home) plus what's shared
  me: null, user: false, home: '',
  refs: { path: null, list: [], byRaw: new Map() }, refsApi: null,
  moving: false, renaming: false, drag: null, pending: null, timers: [],
};
let U = {}, editor = null, cur = null, loading = false, saveTimer = 0, saveP = null, openSeq = 0;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = isMac ? '⌘' : 'Ctrl+';

// ---------- small helpers ----------
const lsKey = k => 'burrow:' + (S.token ? S.token.slice(0, 12) + ':' : S.user && S.me ? 'u:' + S.me.username + ':' : '') + k;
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
  chevDown: svg('<path d="M4 6l4 4 4-4"/>'),
  more: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>',
  plus: svg('<path d="M8 3v10M3 8h10"/>'),
  newFolder: svg('<path d="M1.75 4.25a1 1 0 0 1 1-1h3.5l1.5 1.5h5.5a1 1 0 0 1 1 1v6.75a1 1 0 0 1-1 1h-10.5a1 1 0 0 1-1-1z"/><path d="M8 7.5v3.5M6.25 9.25h3.5"/>'),
  menu: svg('<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/>'),
  search: svg('<circle cx="7" cy="7" r="4.25"/><path d="M10.25 10.25L13.5 13.5"/>'),
  lock: svg('<rect x="3.25" y="7" width="9.5" height="6.75" rx="1.25"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>'),
  // view only: a pencil, crossed out (the padlock is for password-locked folders)
  noEdit: svg('<g transform="scale(.6667)" stroke-width="1.95"><path d="m10 10-6.157 6.162a2 2 0 0 0-.5.833l-1.322 4.36a.5.5 0 0 0 .622.624l4.358-1.323a2 2 0 0 0 .83-.5L14 13.982"/><path d="m12.829 7.172 4.359-4.346a1 1 0 1 1 3.986 3.986l-4.353 4.353"/><path d="m15 5 4 4"/><path d="m2 2 20 20"/></g>'),
  close: svg('<path d="M4 4l8 8M12 4l-8 8"/>'),
  clock: svg('<circle cx="8" cy="8" r="6"/><path d="M8 4.75V8l2.25 1.5"/>'),
  comment: svg('<path d="M2.75 3.75a1 1 0 0 1 1-1h8.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5h-.25a1 1 0 0 1-1-1z"/>'),
  check: svg('<path d="M3.5 8.5l3 3 6-7"/>'),
  undo: svg('<path d="M5.5 4.5L3 7l2.5 2.5"/><path d="M3 7h6.5a3 3 0 0 1 0 6H7"/>'),
  prev: svg('<path d="M10 3.5L5.5 8l4.5 4.5"/>'),
  next: svg('<path d="M6 3.5l4.5 4.5L6 12.5"/>'),
  back: svg('<path d="M10 4L6 8l4 4"/>'),
  link: svg('<path d="M6.75 9.25a2.75 2.75 0 0 0 3.9 0l2-2a2.75 2.75 0 0 0-3.9-3.9l-.6.6"/><path d="M9.25 6.75a2.75 2.75 0 0 0-3.9 0l-2 2a2.75 2.75 0 0 0 3.9 3.9l.6-.6"/>'),
  upload: svg('<path d="M8 10.5V2.75M4.75 6L8 2.75 11.25 6"/><path d="M2.75 10.5v1.75a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1V10.5"/>'),
  inbox: svg('<path d="M2.25 9.25h3.25l1 1.75h3l1-1.75h3.25"/><path d="M2.25 9.25l1.6-5a1 1 0 0 1 .95-.75h6.4a1 1 0 0 1 .95.75l1.6 5v3.5a1 1 0 0 1-1 1H3.25a1 1 0 0 1-1-1z"/>'),
  alarm: svg('<circle cx="8" cy="8.75" r="4.75"/><path d="M8 6.5v2.25l1.5 1M2.75 3.75l1.75-1.25M13.25 3.75L11.5 2.5"/>'),
  trash: svg('<path d="M2.75 4.25h10.5"/><path d="M6.25 4.25v-1.5h3.5v1.5"/><path d="M4 4.25l.6 8.6a1 1 0 0 0 1 .9h4.8a1 1 0 0 0 1-.9l.6-8.6"/><path d="M6.75 7v4M9.25 7v4"/>'),
  download: svg('<path d="M8 2.75v7.75M4.75 7.25L8 10.5l3.25-3.25"/><path d="M2.75 10.5v1.75a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1V10.5"/>'),
  // attachment types
  image: svg('<rect x="2" y="2.75" width="12" height="10.5" rx="1.25"/><circle cx="5.75" cy="6.25" r="1.1"/><path d="M2.5 12l3.75-3.5 2.5 2.25 1.75-1.5 3 2.5"/>'),
  pdf: svg('<path d="M4 1.75h5.25L12.25 4.75v9.5h-8.25z"/><path d="M9 1.75v3.25h3.25"/><path d="M6 8.5h4M6 11h2.5"/>'),
  book: svg('<path d="M3.25 12.5V3.5a1.25 1.25 0 0 1 1.25-1.25h8.25v9H4.5a1.25 1.25 0 0 0-1.25 1.25 1.25 1.25 0 0 0 1.25 1.25h8.25"/><path d="M6.25 5h3.5"/>'),
  base: svg('<rect x="2" y="2.75" width="12" height="10.5" rx="1.25"/><path d="M2 6.25h12M2 9.75h12M6.25 6.25v7"/>'),
  audio: svg('<path d="M6 12.25V3.5l7-1.25v8.5"/><circle cx="4.5" cy="12.25" r="1.75"/><circle cx="11.5" cy="10.75" r="1.75"/>'),
  video: svg('<rect x="1.75" y="3.5" width="9" height="9" rx="1.25"/><path d="M10.75 7l3.5-2v6l-3.5-2"/>'),
  text: svg('<path d="M4 1.75h5.25L12.25 4.75v9.5h-8.25z"/><path d="M9 1.75v3.25h3.25"/><path d="M6 8h4M6 10.25h4"/>'),
  offline: svg('<path d="M2.5 2.5l11 11"/><path d="M8 12.75h.01"/><path d="M6 10.4a3 3 0 0 1 3.6-.3"/><path d="M3.6 8a6.4 6.4 0 0 1 2.3-1.45M8.6 6.4a6.4 6.4 0 0 1 3.8 1.6"/><path d="M1.5 5.6a9.5 9.5 0 0 1 2.6-1.7M7 3.55a9.5 9.5 0 0 1 7.5 2.05"/>'),
  sliders: svg('<path d="M2.5 5h6M11.5 5h2M2.5 11h2M7.5 11h6"/><circle cx="10" cy="5" r="1.5"/><circle cx="6" cy="11" r="1.5"/>'),
  user: svg('<circle cx="8" cy="5.75" r="2.75"/><path d="M2.75 13.75a5.25 5.25 0 0 1 10.5 0"/>'),
  people: svg('<circle cx="6" cy="5.5" r="2.25"/><path d="M1.75 13a4.25 4.25 0 0 1 8.5 0"/><path d="M10.25 3.4a2.25 2.25 0 0 1 0 4.2M11.5 9.1a4.25 4.25 0 0 1 2.75 3.9"/>'),
  file: svg('<path d="M10.5 5.5l-4.25 4.25a1.25 1.25 0 0 0 1.75 1.75l4.5-4.5a2.5 2.5 0 0 0-3.5-3.5l-4.5 4.5a3.75 3.75 0 0 0 5.3 5.3l3.7-3.7"/>'),
};
// The app icon's mark (web/icons/icon.svg, on a 32 grid), in the text colour.
const LOGO = '<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7.2" fill="currentColor"/><path d="M9 23.375v-6a7 7 0 0 1 14 0v6" fill="none" stroke="var(--bg)" stroke-width="3" stroke-linecap="round"/></svg>';

// Room to keep popovers from the screen edges: 8px plus the safe-area inset (notch, home indicator).
// env() can't be read from script, so a hidden probe carries it as padding.
let edgesC = null;
function edges() {
  if (edgesC) return edgesC;
  const p = document.createElement('div');
  p.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:var(--sat) var(--sar) var(--sab) var(--sal)';
  document.body.append(p);
  const cs = getComputedStyle(p), v = k => 8 + (parseFloat(cs['padding' + k]) || 0);
  edgesC = { t: v('Top'), r: v('Right'), b: v('Bottom'), l: v('Left') };
  p.remove();
  return edgesC;
}
addEventListener('resize', () => { edgesC = null; });

const base = p => p.slice(p.lastIndexOf('/') + 1);
const parentOf = p => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (d, n) => (d ? d + '/' + n : n);
const stem = n => n.replace(/\.md$/i, '');
const label = (path, dir) => (path === '' ? (S.info ? shareTitle() : 'All notes') : dir ? base(path) : stem(base(path)));
const inside = (p, root) => p === root || p.startsWith(root + '/');
const remap = (p, from, to) => (p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : p);
const cleanName = v => v.trim().replace(/[/\\]/g, '-').replace(/^\.+/, '').replace(/\.md$/i, '').slice(0, 200).trim();
const encPath = p => p.split('/').map(encodeURIComponent).join('/');
const isNotePath = p => /\.md$/i.test(p);
const isNote = n => !!n && !n.dir && isNotePath(n.path);
const isFile = n => !!n && !n.dir && !isNotePath(n.path);
const extOf = p => { const b = base(p), i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1).toLowerCase() : ''; };

// ---------- attachments: types ----------
const TEXT_EXT = new Set(['txt', 'csv', 'tsv', 'json', 'base', 'yaml', 'yml', 'log', 'xml', 'ini', 'toml', 'canvas']);
const EXT_KIND = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', avif: 'image', bmp: 'image',
  pdf: 'pdf', epub: 'epub', base: 'base',
  mp3: 'audio', m4a: 'audio', ogg: 'audio', wav: 'audio', flac: 'audio',
  mp4: 'video', webm: 'video', mov: 'video', m4v: 'video',
};
// image | pdf | epub | base | audio | video | text | file
function fileKind(name, mime) {
  const e = extOf(name);
  if (EXT_KIND[e]) return EXT_KIND[e];
  if (TEXT_EXT.has(e)) return 'text';
  if (mime) {
    if (/^image\//.test(mime)) return 'image';
    if (/^audio\//.test(mime)) return 'audio';
    if (/^video\//.test(mime)) return 'video';
    if (mime === 'application/pdf') return 'pdf';
    if (/^text\/|json$/.test(mime)) return 'text';
  }
  return 'file';
}
const KIND_ICON = { image: 'image', pdf: 'pdf', epub: 'book', base: 'base', audio: 'audio', video: 'video', text: 'text', file: 'file' };
const KIND_LABEL = { image: 'image', pdf: 'document', epub: 'book', base: 'base', audio: 'audio', video: 'video', text: 'text file', file: 'file' };
const typeLabel = name => { const k = fileKind(name), e = extOf(name).toUpperCase(); return k === 'base' ? 'Base' : e ? e + ' ' + KIND_LABEL[k] : 'File'; };
const nodeIcon = n => n.dir ? I.folder : isNotePath(n.path) ? I.page : I[KIND_ICON[fileKind(n.path, n.mime)]];
// A folder holding a page or base with its own name (Ideas/Ideas.md, Projects/Projects.base) is one
// item, like a Notion page with subpages or a database: its row opens that page, the arrow shows the rest.
function leadOf(n) {
  if (!n || !n.dir || !n.children) return null;
  const b = base(n.path), md = join(n.path, b + '.md'), bs = join(n.path, b + '.base');
  return n.children.find(c => !c.dir && c.path === md) || n.children.find(c => !c.dir && c.path === bs) || null;
}
const isLead = p => { const d = parentOf(p); return !!d && leadOf(S.nodes.get(d))?.path === p; };
const leadExt = p => /\.base$/i.test(p) ? '.base' : '.md';
function fmtSize(b) {
  if (b == null || !isFinite(b)) return '';
  if (b < 1024) return b + ' B';
  const u = ['KB', 'MB', 'GB']; let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
  return (b < 10 ? b.toFixed(1) : Math.round(b)) + ' ' + u[i];
}
// URL for <img>/<iframe>/<a> (share token in the query: those can't send headers).
const fileUrl = p => '/api/file?path=' + encodeURIComponent(p) + (S.token ? '&s=' + encodeURIComponent(S.token) : '');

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
// Exact vault path first, then basename (or Folder/Name suffix) matches ranked by the
// most folders shared with `from` (the linking file), then the shortest path.
// Case-insensitive like Obsidian; "#heading" and "|alias" are ignored.
function rankHits(hits, from) {
  const fd = from ? String(from).split('/').slice(0, -1) : [];
  const shared = p => { const d = p.split('/').slice(0, -1); let i = 0; while (i < d.length && i < fd.length && d[i] === fd[i]) i++; return i; };
  return hits.sort((a, b) => shared(b) - shared(a) || a.split('/').length - b.split('/').length || a.length - b.length || a.localeCompare(b));
}
function matchPath(t, paths, from) {
  const lt = t.toLowerCase(), low = paths.map(p => p.toLowerCase());
  const exact = paths.indexOf(t) >= 0 ? t : paths[low.indexOf(lt)];
  if (exact) return exact;
  return rankHits(paths.filter((p, i) => low[i].endsWith('/' + lt)), from)[0] || null;
}
function resolveWikilink(target, paths, from) {
  let t = target.split('|')[0].split('#')[0].trim().replace(/^\/+/, '');
  if (!t) return null;
  if (!/\.md$/i.test(t)) t += '.md';
  return matchPath(t, paths, from);
}
// Embed target ![[x]] among all files and notes: the name as written first
// (pic.png, Books.base), then as a note (x → x.md). Same match order as above.
function resolveAnyWikilink(target, paths, from) {
  const t = target.split('|')[0].split('#')[0].trim().replace(/^\/+/, '');
  if (!t) return null;
  return matchPath(t, paths, from) || (/\.md$/i.test(t) ? null : resolveWikilink(t, paths.filter(p => /\.md$/i.test(p)), from));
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
    setOffline(true);
    const e = new Error(navigator.onLine === false ? 'You’re offline' : 'Can’t reach the server'); e.status = 0; throw e;
  }
  setOffline(false);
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
// `action` ({label, run}) adds a button, e.g. "Open" after a restore.
function toast(msg, kind, action) {
  const t = el('div.toast' + (kind ? '.' + kind : '') + (action ? '.has-action' : ''), { role: 'status' },
    action ? el('span.toast-msg', { text: msg }) : msg,
    action && el('button.toast-act', { type: 'button', text: action.label, onclick: () => { t.remove(); action.run(); } }));
  toastHost().append(t);
  setTimeout(() => t.remove(), action ? 8000 : 4000);
}
// Everything outside an open modal dialog is inert, so a toast with a button (Undo) shown from a
// dialog goes in that dialog's own stack.
function toastHost() {
  const d = [...document.querySelectorAll('dialog[open]')].pop();
  if (!d) return U.toasts;
  return d.querySelector(':scope > .toasts') || d.appendChild(el('div.toasts', { 'aria-live': 'polite' }));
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
  histCall('close');
  CM.pageOpened(CMT, null);
  closePop();
  // the next shell starts on neither page (a new login lands on a fresh one)
  if (S.inSettings) { S.inSettings = false; if (setM) setM.close(); }
  if (S.inTrash) { S.inTrash = false; if (trashM) trashM.close(); }
  if (swM) swM.close(false);
  if (sxM) sxM.close(false);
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

// `user`: a visible username field (the login screen); a share's unlock has a hidden one for password managers.
function pwForm(btnText, submit, { user = false, hint = null } = {}) {
  const un = user
    ? el('input', { type: 'text', name: 'username', placeholder: 'Username', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', 'aria-label': 'Username', 'aria-describedby': hint ? 'login-hint' : null })
    : el('input', { type: 'text', name: 'username', autocomplete: 'username', value: S.token ? 'share' : 'owner', hidden: true, tabindex: '-1' });
  const pw = el('input', { type: 'password', name: 'password', placeholder: 'Password', autocomplete: 'current-password', required: true, 'aria-label': 'Password' });
  const err = el('p.err', { role: 'alert' });
  const btn = el('button.btn.primary.wide', { type: 'submit', text: btnText });
  if (hint) hint.id = 'login-hint';
  const f = el('form.stack', {
    onsubmit: async e => {
      e.preventDefault();
      btn.disabled = true; err.textContent = '';
      try { await submit(pw.value, user ? un.value.trim().toLowerCase() : ''); }
      catch (x) {
        err.textContent = x.status === 401 ? (user && un.value.trim() ? 'That username and password don’t match. Try again.' : 'That password isn’t right. Try again.')
          : x.status === 429 ? 'Too many tries. Wait a minute, then try again.' : x.message;
        btn.disabled = false; pw.select();
      }
    },
  }, un, user && hint, pw, btn, err);
  setTimeout(() => (user && !un.value ? un : pw).focus());
  return f;
}

function showLogin(msg) {
  // the login screen tells nobody anything about the accounts here (an empty username still logs in the owner)
  card('Burrow', msg || 'Log in to open your notes.', pwForm('Log in', async (pw, username) => {
    await api('POST', '/api/login', username ? { username, password: pw } : { password: pw });
    await boot();
  }, { user: true }));
}

function showUnlock(msg) {
  card(shareTitle(), msg || 'This shared link is protected. Enter its password to continue.', pwForm('Unlock', async pw => {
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
  i.file = i.name;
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
      let me;
      try {
        me = meOf(await api('GET', '/api/me'));
        try { me ? localStorage.setItem(OFF_ME, JSON.stringify(me)) : localStorage.removeItem(OFF_ME); } catch {}
      } catch (e) {
        // no server: open with the account this device used last, from its own copies
        if (e.status !== 0) throw e;
        try { me = JSON.parse(localStorage.getItem(OFF_ME) || 'null'); } catch {}
        if (!me) throw e;
      }
      if (!me) return showLogin();
      S.me = me;
      start();
      welcome();
    }
  } catch (e) {
    if (e.status === 0) showOffline();
    else card('Burrow', 'Couldn’t load: ' + e.message, el('button.btn.wide', { text: 'Try again', onclick: boot }));
  }
}
// GET /api/me: {kind: owner|user|share|null, name, username, items?}; older servers answer {owner}.
function meOf(r) {
  const kind = r && (r.kind || (r.owner ? 'owner' : null));
  if (kind !== 'owner' && kind !== 'user') return null;
  return { kind, name: r.name || '', username: r.username || '', space: r.space || null, items: Array.isArray(r.items) ? r.items : null,
    // the owner: what users shared with them, under a reserved top-level segment (".shared")
    shared_root: kind === 'owner' && typeof r.shared_root === 'string' && r.shared_root ? r.shared_root : null };
}
// After signing up from a link the page reloads into the new account: say hello once.
function welcome() {
  let w = null;
  try { w = sessionStorage.getItem('burrow:welcome'); sessionStorage.removeItem('burrow:welcome'); } catch {}
  if (w && S.user) toast(`Welcome, ${S.me.name || S.me.username}. My notes is your own space.`);
}
// The app opened (from the worker's cached shell, say) but the server can't be reached.
// Coming back online retries on its own.
function showOffline() {
  const off = navigator.onLine === false;
  card(off ? 'You’re offline' : 'Can’t reach Burrow',
    off ? 'Your notes live on your server. Burrow opens them as soon as you’re back online.' : 'The server isn’t answering. Check that it’s running, then try again.',
    el('button.btn.wide', { type: 'button', text: 'Try again', onclick: boot }));
}

function setPerms() {
  if (S.token) {
    S.fileShare = S.info.kind === 'file';
    // A single shared attachment (not a note): read-only file view.
    S.rootFile = S.fileShare && (!isNotePath(S.info.file || '') || (!!S.info.mime && !/markdown/.test(S.info.mime)));
    S.canEdit = S.info.perm === 'edit' && !S.rootFile;
    S.canManage = S.canEdit && !S.fileShare;
    S.canShare = false;
    S.person = S.info.kind === 'person';
    S.items = S.person && Array.isArray(S.info.items) ? S.info.items : [];
    if (S.person) {
      // per item from here on (editAt, manageIn, alterAt); these say whether anything is editable
      S.fileShare = S.rootFile = false;
      S.canEdit = S.items.some(i => i.perm === 'edit');
      S.canManage = S.items.some(i => i.perm === 'edit' && i.is_dir);
    }
  } else if (S.me && S.me.kind === 'user') {
    // a user: like a person link signed in with a password. "My notes" (edit, manage) first, then what's shared.
    const items = userItems(S.me);
    Object.assign(S, { user: true, person: true, canShare: false, fileShare: false, rootFile: false, items, canEdit: true, canManage: true,
      home: (items.find(i => i.own) || items[0]).label });
  } else Object.assign(S, { canEdit: true, canManage: true, canShare: true, fileShare: false, rootFile: false, person: false, items: [], user: false, home: '' });
  // the owner's "Shared with you": items (by label) under S.inRoot, with a user's per-item rules
  S.inRoot = !S.token && S.me && S.me.kind === 'owner' ? S.me.shared_root || '.shared' : null;
  S.inItems = S.inRoot && S.me.items ? S.me.items.filter(i => i && i.label && !i.own) : [];
}
// A user's roots. Without `items` from /api/me, "My notes" is theirs and anything else in the tree is
// treated as view-only (loadTree adds those) until the server says otherwise.
function userItems(me) {
  const it = (me.items || []).filter(i => i && i.label);
  if (!it.some(i => i.own)) it.unshift({ label: 'My notes', is_dir: true, perm: 'edit', own: true });
  return it;
}
// ---------- share items (pure; tested in isolation by tests/people.test.mjs) ----------
// A person share: one link, many items, each with its own permission. A visitor's tree has the
// items at top level, named by `label` (client paths start with it); the root itself is read-only.
// `items` is share-info's [{label, is_dir, perm}].
function itemIn(items, p) {
  if (p == null || p === '') return null;
  const top = String(p).split('/')[0];
  return items.find(i => i.label === top) || null;
}
// the text of a note may be edited: an edit folder item, or an edit page item (not a file)
const itemEditable = it => !!it && it.perm === 'edit' && (!!it.is_dir || /\.md$/i.test(it.label));
// create or upload inside `dir`: only inside an edit folder item (the item itself counts)
const itemManage = (items, dir) => { const it = itemIn(items, dir); return !!it && !!it.is_dir && it.perm === 'edit'; };
// rename, move or delete `p`: inside an edit folder item, never the item itself
const itemAlter = (items, p) => itemManage(items, p) && p !== itemIn(items, p).label;
// a move stays inside one edit folder item
const itemMove = (items, from, toDir) => itemAlter(items, from) && itemManage(items, toDir) && itemIn(items, from) === itemIn(items, toDir);
// a page item: today's page-share rules apply to it (embeds and bases through the page)
const itemPage = (items, p) => { const it = itemIn(items, p); return !!it && !it.is_dir && it.label === p; };
// Owner side. A share's items: person shares list them; a legacy share is its one path.
const sharesItems = s => (Array.isArray(s.items) ? s.items : s.path != null ? [{ path: s.path, is_dir: !!s.is_dir, perm: s.perm }] : []);
const underPath = (p, root) => root === '' || p === root || p.startsWith(root + '/');
// the item of share `s` giving access to `path`: the path itself, else its deepest shared folder
function grantFor(s, path) {
  let best = null;
  for (const it of sharesItems(s)) if ((it.path === path || (it.is_dir && underPath(path, it.path))) && (!best || it.path.length > best.path.length)) best = it;
  return best;
}
// Three kinds of share: "account" (to another account, by username; never a link), "person" (one
// link per person) and "link" (a one-off link). Servers from before accounts send no `kind`.
const shareKind = s => (!s ? null : s.kind || (s.to ? 'account' : s.name ? 'person' : 'link'));
const isAccount = s => shareKind(s) === 'account';
const isPerson = s => shareKind(s) === 'person';
// who an account share is to: { username, name } (the name falls back to the username)
const acctOf = s => {
  const to = (s && s.to) || {};
  const username = to.username || '';
  return { username, name: (s && s.name) || to.name || username };
};
// path -> { people: [{ name, perm }], links: [perm] }: who reaches each item you share
function sharedMap(all) {
  const m = new Map();
  for (const s of all || []) for (const it of sharesItems(s)) {
    if (it.path == null) continue;
    const e = m.get(it.path) || { people: [], links: [] };
    m.set(it.path, e);
    if (isAccount(s)) e.people.push({ name: acctOf(s).name, perm: it.perm, account: true });
    else if (isPerson(s)) e.people.push({ name: s.name, perm: it.perm });
    else e.links.push(it.perm);
  }
  return m;
}
// Shared-with-you items grouped by who shared them ("From Maja"), in first-seen order of `nodes`.
// `fromOf(node)` gives the sharer's name (or '' when unknown).
function bySharer(nodes, fromOf) {
  const groups = [];
  for (const n of nodes) {
    const f = fromOf(n) || '';
    let g = groups.find(x => x.from === f);
    if (!g) groups.push(g = { from: f, nodes: [] });
    g.nodes.push(n);
  }
  // named sharers alphabetically, an unknown sharer last
  return groups.sort((a, b) => (!a.from) - (!b.from) || a.from.localeCompare(b.from));
}
// Username suggestions: people shared with before, matching what's typed (start of username or
// name), minus those in `skip` (usernames that already have access) and yourself.
function suggestPeople(recent, q, skip = [], self = '') {
  q = String(q || '').trim().toLowerCase().replace(/^@/, '');
  const out = [];
  for (const p of recent || []) {
    if (!p || !p.username || p.username === self || skip.includes(p.username) || out.some(o => o.username === p.username)) continue;
    const name = String(p.name || '').toLowerCase();
    if (!q || p.username.startsWith(q) || name.startsWith(q) || name.split(/\s+/).some(w => w.startsWith(q))) out.push(p);
  }
  return out.slice(0, 6);
}
// Can the signed-in account share `p`? Only what it owns: the owner's vault (never what others
// shared into `inRoot`), a user's My notes (`home`; its pages and folders, not the space itself).
function ownsPath(p, { user, home, inRoot }) {
  if (p == null) return false;
  if (user) return !!home && p.startsWith(home + '/');
  return !(inRoot && (p === inRoot || p.startsWith(inRoot + '/')));
}
// ---------- end share items ----------
// ---------- accounts (pure; tested in isolation by tests/users.test.mjs) ----------
// Usernames: 2–32 of a–z, 0–9, dot, dash and underscore, lowercase; a few are reserved.
const RESERVED_NAMES = ['owner', 'admin', 'burrow'];
function usernameError(u) {
  u = String(u ?? '');
  if (!u) return 'Pick a username.';
  if (u.length < 2) return 'A username needs at least 2 characters.';
  if (u.length > 32) return 'A username can have up to 32 characters.';
  if (/[A-Z]/.test(u)) return 'Use lowercase letters.';
  if (!/^[a-z0-9._-]+$/.test(u)) return 'Use only letters, numbers, dots, dashes and underscores.';
  if (RESERVED_NAMES.includes(u)) return `“${u}” is reserved. Pick another username.`;
  return null;
}
// Lowercase and drop what a username can't hold (as it's typed: spaces, accents, symbols).
const usernameClean = v => String(v ?? '').toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 32);
// A suggestion from a display name: "Maja Novak" → "maja.novak".
const usernameFrom = name => String(name ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
  .replace(/\s+/g, '.').replace(/[^a-z0-9._-]/g, '').replace(/\.{2,}/g, '.').replace(/^[._-]+|[._-]+$/g, '').slice(0, 32);
function passwordError(pw, again) {
  if (!pw || pw.length < 8) return 'A password needs at least 8 characters.';
  if (again != null && pw !== again) return 'The two passwords don’t match.';
  return null;
}
// What the account button and avatar call someone.
const displayName = me => (me && (me.name || (me.username ? '@' + me.username : ''))) || 'Your account';
// ---------- end accounts ----------
// The owner's incoming items: `p` relative to S.inRoot ('' for the section itself), else null.
const inRel = p => (S.inRoot && p != null && (p === S.inRoot || String(p).startsWith(S.inRoot + '/')) ? String(p).slice(S.inRoot.length + 1) : null);
// per-item rules: a person link or user (S.items), the owner's incoming items (S.inItems), else all
const ruled = (p, f, all) => { if (S.person) return f(S.items, p); const r = inRel(p); return r != null ? f(S.inItems, r) : all; };
const itemOf = p => ruled(p, itemIn, null);
const itemEdit = itemEditable;
// edit the text of the note (or .base) at p
const editAt = p => ruled(p, (its, q) => itemEditable(itemIn(its, q)), S.canEdit);
const manageIn = dir => ruled(dir, itemManage, S.canManage);
const alterAt = p => ruled(p, itemAlter, S.canManage);
// version history for p: the owner and edit folder items (like edit folder shares)
const histAt = p => ruled(p, itemManage, S.canManage);
const pageItem = p => ruled(p, itemPage, false);
// a move: inside one edit folder item when per-item rules apply; never into or out of "Shared with you"
function moveOk(from, dest) {
  if (S.person) return itemMove(S.items, from, dest);
  const a = inRel(from), b = inRel(dest);
  if (a != null || b != null) return a != null && b != null && itemMove(S.inItems, a, b);
  return manageIn(dest);
}
// someone else's item, shared with you (a user's or the owner's "Shared with you")
const othersAt = p => (S.user ? !inside(p, S.home) : inRel(p) != null);
// share `p`: only what you own (the owner's vault, a user's My notes); never on a share link
const canShareAt = p => !S.token && ownsPath(p, { user: S.user, home: S.home, inRoot: S.inRoot });
// who shared the item at `p` with you ('' when unknown)
const fromAt = p => { const it = itemOf(p); return it && it.from && it.from !== 'you' ? it.from : ''; };
// the owner's own app (not a share link, not a user account)
const owner = () => !S.token && !S.user;

// ---------- what you share (owner and users): a marker on shared rows in the tree and on the Share button ----------
S.shared = new Map(); // path -> { people: [{ name, perm }], links: [perm] }
// signed in (the owner or a user), not on a share link
const account = () => !S.token;
function setShared(all) {
  if (!account()) return;
  S.shared = sharedMap(all);
  renderTree(); updateShareBtn();
}
async function refreshShared() { if (account()) try { setShared(await api('GET', '/api/shares')); } catch {} }
function sharedText(e) {
  const who = e.people.map(x => x.name + (x.perm === 'edit' ? ' (can edit)' : ' (can view)'));
  if (e.links.length) who.push(e.links.length === 1 ? 'a link' : e.links.length + ' links');
  return 'Shared with ' + who.join(', ');
}
// every share reaching `path`: its own, then those of the folders above it (nearest first)
function sharedAt(path) {
  const out = [];
  if (!S.shared) return out;
  for (let p = path; ; p = parentOf(p)) {
    const e = S.shared.get(p);
    if (e) out.push({ path: p, e });
    if (!p) return out;
  }
}
// "Share" turns into "Shared" (with who in its tooltip) when the open page is shared, itself or through a folder
function updateShareBtn() {
  const b = U.shareBtn;
  if (!b) return;
  // someone else's page: only its owner can share it (the button stays, says why, does nothing)
  const theirs = !!cur && !canShareAt(cur.path);
  b.classList.toggle('is-locked', theirs);
  b.setAttribute('aria-disabled', String(theirs));
  if (theirs) {
    b.classList.remove('is-shared');
    b.replaceChildren('Share');
    b.title = NOT_YOURS;
    return;
  }
  const all = cur ? sharedAt(cur.path) : [];
  b.classList.toggle('is-shared', all.length > 0);
  b.replaceChildren(...(all.length ? [el('span.sh-btn-ico', { html: all.some(x => x.e.people.length) ? I.people : I.link }), 'Shared'] : ['Share']));
  b.title = all.map(x => sharedText(x.e) + (x.path === cur.path ? '' : ' (through “' + label(x.path, true) + '”)')).join('\n');
}
const shareTitle = () => (S.info && S.info.kind === 'person' ? 'Shared with you' : S.info.name);
const NOT_YOURS = 'Only the owner can share this';


// ---------- shell ----------
function iconBtn(icon, title, onclick, extra = '') {
  return el('button.icon-btn' + extra, { type: 'button', title, 'aria-label': title, html: I[icon], onclick });
}

function buildShell() {
  const share = !!S.token;
  // Opens the full search overlay (search.js); the field look says where to type.
  U.search = el('button.search-btn', { type: 'button', 'aria-label': 'Search notes', 'aria-keyshortcuts': isMac ? 'Meta+Shift+F' : 'Control+Shift+F', onclick: () => { closeSide(); openSearch(); } },
    el('span.search-icon', { html: I.search }), el('span.search-ph', { text: 'Search' }), el('kbd.search-kbd', { text: isMac ? '⌘⇧F' : 'Ctrl+⇧F' }));
  U.tree = el('nav.tree', { 'aria-label': 'Pages' });
  U.title = el('input.title', { type: 'text', placeholder: 'Untitled', 'aria-label': 'Page title', spellcheck: 'false' });
  U.host = el('div.editor-host');
  U.crumbs = el('nav.crumbs', { 'aria-label': 'Breadcrumb' });
  U.status = el('span.status', { 'aria-live': 'polite' });
  U.banner = el('div.banner', { hidden: true, role: 'alert' });
  U.ptitle = el('h1.print-title', { 'aria-hidden': 'true' });
  U.daybar = el('div.daybar', { hidden: true });
  U.page = el('article.page', { hidden: true }, U.ptitle, U.daybar, U.title, U.host);
  U.empty = el('div.empty', { hidden: true });
  U.viewer = el('article.viewer', { hidden: true });
  U.trash = el('div.trash-host', { hidden: true });
  U.settings = el('div.settings-host', { hidden: true });
  // Version history: the owner and edit folder shares (read and page shares get 403).
  U.histBtn = S.canManage ? iconBtn('clock', 'Version history', toggleHistory, '.hist-btn') : null;
  U.cmtBtn = iconBtn('comment', 'Comments', () => CM.toggle(CMT), '.cm-btn'); U.cmtBtn.hidden = true;
  if (U.histBtn) { U.histBtn.hidden = true; U.histBtn.setAttribute('aria-expanded', 'false'); }
  U.shareBtn = !account() ? null : el('button.btn.small.share-btn', { type: 'button', text: 'Share', disabled: true,
    onclick: () => { if (!cur) return; if (!canShareAt(cur.path)) return toast(NOT_YOURS + '.'); shareDialog(cur.path, false); } });
  // Print and export (and Download for an attachment), for share visitors too
  U.pageBtn = iconBtn('more', 'Page options', e => pageMenu(e.currentTarget), '.page-btn');
  U.pageBtn.hidden = true;
  U.pageBtn.setAttribute('aria-haspopup', 'menu');
  // the root's menu (new page, share and export all notes); a folder share's is its folder's
  U.rootBtn = rootItems().length ? el('button.more.brand-more', { type: 'button', title: 'More actions', 'aria-label': 'More actions for ' + (share ? shareTitle() : 'all notes'), 'aria-haspopup': 'menu', html: I.more, onclick: e => openMenu(rootItems(), e.currentTarget) }) : null;

  const side = el('aside.side', {},
    el('div.brand', {}, el('span.logo.sm', { html: LOGO }), el('span.brand-name', { text: share && !S.person ? S.info.name : 'Burrow' }), U.rootBtn),
    el('div.search-wrap', {}, U.search,
      manageIn(S.home) && el('button.search-side', { type: 'button', title: 'Upload files (or drop them on a folder)', 'aria-label': 'Upload files', html: I.upload, onclick: () => pickUpload(S.home) })),
    // a user's New page / folder / Upload go into My notes (S.home); the owner's into the top level ('')
    manageIn(S.home) && el('div.side-actions', {},
      // New page, and at its end ▾ for the rest (its menu drops from the ▾)
      el('div.side-split', {},
        el('button.side-new', { type: 'button', onclick: () => createNote(S.home) }, el('span', { html: I.plus }), 'New page'),
        el('button.side-more', { type: 'button', title: 'New folder, database or journal', 'aria-label': 'New folder, database or journal', 'aria-haspopup': 'menu', html: I.chevDown,
          onclick: e => {
            const b = e.currentTarget;
            if (pop && pop.anchor === b) return closePop();
            openMenu([['Folder', () => createFolder(S.home)], ['Database', () => createDatabase(S.home)], ['Journal', () => createJournal(S.home)]], b);
          } }))),
    el('div.side-scroll', {}, share && S.person && el('h2.side-head', { text: 'Shared with you' }), U.tree),
    !share && el('div.side-foot', {},
      U.inboxBtn = el('button.side-btn', { type: 'button', 'aria-haspopup': 'dialog', onclick: e => IB.toggle(e.currentTarget) }, el('span', { html: I.inbox }), 'Inbox',
        U.inboxCount = el('span.side-count.ib-count', { hidden: true })),
      el('button.side-btn', { type: 'button', onclick: sharedLinks }, el('span', { html: I.people }), 'Sharing'),
      !S.user && (U.trashBtn = el('button.side-btn', { type: 'button', onclick: () => openTrash() }, el('span', { html: I.trash }), 'Trash',
        U.trashCount = el('span.side-count', { hidden: true, 'aria-hidden': 'true' }))),
      U.acctBtn = el('button.side-btn.acct-btn', { type: 'button', title: 'Settings', onclick: () => openSettings() })),
    share && S.person && joinFoot());
  if (U.acctBtn) setAcct();
  if (!share) IB.start(IBC);

  U.helpBtn = iconBtn('help', 'Keyboard shortcuts', e => helpPop(e.currentTarget), '.help');
  U.helpBtn.textContent = '?';
  const top = el('header.top', {},
    !S.fileShare && iconBtn('menu', 'Toggle sidebar', () => U.shell.classList.toggle('side-open'), '.menu-btn'),
    U.crumbs, el('span.grow'), U.status, U.cmtBtn, U.histBtn, U.shareBtn, U.pageBtn, U.helpBtn);

  U.shareBar = el('div.sharebar');
  setShareBar(null);

  U.main = el('main.main', {}, top, U.shareBar, U.banner, el('div.scroll', {}, U.page, U.viewer, U.trash, U.settings, U.empty));
  U.shell = el('div.shell' + (S.fileShare ? '.no-side' : '') + (S.canEdit ? '' : '.readonly'), {},
    !S.fileShare && side, el('div.scrim', { onclick: closeSide }), U.main);
  U.scroll = U.main.querySelector('.scroll');
  U.scroll.addEventListener('scroll', savePosSoon, { passive: true });
  app.replaceChildren(U.shell);
  ensureToasts();

  bindTree();
  bindTitle();
  if (!S.fileShare) swipeDrawer(U.shell, side, { open: () => U.shell.classList.add('side-open'), close: closeSide, isOpen: () => U.shell.classList.contains('side-open') });
}

// "Shared · Can edit": a person share says it for the open page's item. Never the name the owner gave them.
function setShareBar(path) {
  if (!U.shareBar) return;
  // an account's own notes aren't shared with it: the bar shows only on what others shared with you
  // (nor on Settings or with nothing open)
  if (account()) { U.shareBar.hidden = !path || !othersAt(path); if (U.shareBar.hidden) return; }
  const ed = S.person || inRel(path) != null ? (path ? editAt(path) : null) : S.canEdit;
  // between accounts the sharer is named ("Shared by Maja"); a link never names anyone
  const from = account() ? fromAt(path) : '';
  fill(U.shareBar, el('span', { html: ed ? I.link : I.lock }), el('span', { text: from ? 'Shared by ' : 'Shared' }), from && el('strong.sb-from', { text: from }),
    ed != null && el('span', { text: ' · ' }), ed != null && el('strong', { text: ed ? 'Can edit' : 'View only' }));
}
// A person share's items can change while it's open (the owner adds, removes or retunes them).
async function refreshInfo() {
  if (!S.person && !owner()) return;
  if (S.user || owner()) {
    // a user's items, or what users shared with the owner
    let m; try { m = meOf(await api('GET', '/api/me')); } catch { return; }
    if (!S.started || !m || m.kind !== S.me.kind || JSON.stringify(m) === JSON.stringify(S.me)) return;
    S.me = m; setPerms(); renderTree(); setAcct();
    if (cur) applyPerms(cur.path);
    return;
  }
  let i; try { i = await shareInfo(); } catch { return; }
  if (!S.started || i.kind !== 'person' || JSON.stringify(i.items) === JSON.stringify(S.info.items)) return;
  S.info = i; setPerms(); renderTree();
  if (cur) applyPerms(cur.path);
}
// Read-only or editable for the open page (a person share mixes both).
function applyPerms(path) {
  const ro = !(path && editAt(path) && !(cur && cur.file));
  if (editor && editor.readOnly !== ro) editor.setReadOnly(ro);
  if (U.title) U.title.readOnly = !(path && alterAt(path));
  if (U.shell) U.shell.classList.toggle('readonly', ro);
  setShareBar(path);
}

function closeSide() { if (U.shell) U.shell.classList.remove('side-open'); }

async function start() {
  setPerms();
  teardown();
  S.started = true;
  buildShell();
  editor = new Editor(U.host, { readOnly: !S.canEdit || S.person, onChange, confirm: askConfirm, links: { search: linkSearch, navigate: followLink, navigateWiki: followWiki, makePageLink, newPage: newSubpage, newDatabase: newInlineDatabase, syncRef, comment: () => CM.startFromSelection(), canComment: () => CM.available(), people: () => PEOPLE.list, mentioned: offerShare }, files: FILES });
  U.host.addEventListener('click', e => CM.clicked(e));
  U.title.readOnly = !S.canManage || S.person;
  // Stay blank while the tree and the page load; showing the empty state
  // now would flash "Start your first page" on every reload.
  U.page.hidden = true; U.empty.hidden = true;
  S.favs = [];
  try { await Promise.all([loadTree(), loadFavs()]); } catch (e) { toastErr(e); }
  if (!offline) setTimeout(() => offFlush().then(() => offPrefetch()), 1500);
  else { offline = false; setOffline(true); } // started without the server: say so
  const pend = S.pending; S.pending = null;
  const wantSet = settingsRoute(), wantTrash = owner() ? trashRoute() : null, hash = wantTrash || wantSet ? null : parseHash();
  const first = hash || (pend && pend.path) || (S.fileShare ? (S.tree[0] || {}).path : null) || lsGet('last', null);
  // a user starts in My notes (its empty state when there's nothing yet), not on someone's shared page
  const target = first && (S.nodes.has(first) || first === hash || (pend && first === pend.path)) ? first : firstFile(S.user ? (S.nodes.get(S.home) || {}).children || [] : S.tree);
  if (wantSet) await openSettings(wantSet.tab, true);
  else if (wantTrash) await openTrash(wantTrash);
  else {
    if (target) { await openPath(target, { replace: true }); restorePos(target); }
    if (!cur) showEmpty();
  }
  trashCount();
  if (pend && cur && cur.path === pend.path && editAt(cur.path)) {
    loading = true; try { editor.load(pend.content); } finally { loading = false; }
    cur.version = pend.version; onChange();
    toast('Restored your unsaved changes');
  }
  // The switcher and search should open instantly the first time: fetch them when idle.
  (window.requestIdleCallback || (f => setTimeout(f, 1500)))(() => { if (S.started) { switcherMod().catch(() => {}); searchMod().catch(() => {}); } });
  S.timers.push(setInterval(poll, 10000), setInterval(() => {
    if (document.visibilityState === 'visible' && !S.renaming && !S.drag && !S.moving) { refreshInfo().then(() => loadTree()).catch(() => {}); trashCount(); }
  }, 30000));
}

// First note in the tree (a single shared attachment counts too).
function firstFile(nodes) {
  for (const n of nodes) { if (isNote(n) || (S.rootFile && !n.dir)) return n.path; const f = firstFile(n.children || []); if (f) return f; }
  return null;
}

function showEmpty() {
  leaveTrash();
  U.page.hidden = true; U.viewer.hidden = true; U.empty.hidden = false;
  if (U.viewer) U.viewer.replaceChildren();
  if (U.shareBtn) U.shareBtn.disabled = true;
  if (U.histBtn) U.histBtn.hidden = true;
  if (U.pageBtn) U.pageBtn.hidden = true;
  U.crumbs.replaceChildren(); setStatus('');
  const has = S.tree.length > 0;
  setShareBar(null);
  const home = S.user && S.nodes.get(S.home);
  if (S.user && !(home && home.children && home.children.length)) return fill(U.empty,
    el('h2', { text: 'Start your first page' }),
    el('p', { text: 'My notes is your own space: only you can see it. Pages shared with you are in the sidebar too.' }),
    el('button.btn.primary', { type: 'button', text: 'New page', onclick: () => createNote(S.home) }));
  if (S.person && !has) fill(U.empty, el('h2', { text: 'Nothing is shared with you right now' }),
    el('p', { text: 'Pages and folders shared with you show up here. This link stays the same, so you can keep it.' }));
  else fill(U.empty,
    el('h2', { text: has ? 'No page open' : manageIn('') ? 'Start your first page' : 'Nothing here yet' }),
    el('p', { text: has ? 'Pick a page from the sidebar, or search for one.' : manageIn('') ? 'Pages are plain Markdown files saved on your server. Type # for a heading, - for a list, [] for a to-do.' : 'This shared folder is empty.' }),
    manageIn('') && el('button.btn.primary', { type: 'button', text: 'New page', onclick: () => createNote('') }));
  document.title = (S.token ? shareTitle() : 'Burrow');
}

// ---------- tree ----------
async function loadTree() {
  let t;
  try { t = await api('GET', '/api/tree?all=1'); offSet('tree', t); }
  catch (e) { if (e.status !== 0 || !(t = offGet('tree', null))) throw e; }
  // a person share's virtual root may come as one node holding the items
  S.tree = Array.isArray(t) ? (t.length === 1 && t[0] && t[0].path === '' && Array.isArray(t[0].children) ? t[0].children : t) : [];
  S.nodes = new Map();
  const walk = ns => ns.forEach(n => { S.nodes.set(n.path, n); if (n.children) walk(n.children); });
  walk(S.tree);
  S.paths = null;
  if (S.user) for (const n of S.tree) if (!S.items.some(i => i.label === n.path)) S.items.push({ label: n.path, is_dir: !!n.dir, perm: 'read' });
  // the owner: what users shared with you comes as one node (S.inRoot), shown as its own section
  S.inTree = [];
  if (S.inRoot) {
    const i = S.tree.findIndex(n => n.path === S.inRoot);
    if (i >= 0) {
      S.inTree = S.tree[i].children || [];
      S.tree = S.tree.filter((_, j) => j !== i);
      for (const n of S.inTree) { const l = base(n.path); if (!S.inItems.some(x => x.label === l)) S.inItems.push({ label: l, is_dir: !!n.dir, perm: 'read' }); }
    }
  }
  renderTree();
  refreshShared(); // shares follow moves and deletes on the server
}

// ---------- where you were on the page: the app opens the last page at the same spot. Kept on this device
// as the first block in sight (its index, and how far it sits from the top of the view), which holds while
// images and embedded tables above it load; a viewer (an image, a PDF) keeps its scroll offset.
let posTimer = null;
function savePosSoon() { if (!posTimer) posTimer = setTimeout(() => { posTimer = null; savePos(); }, 250); }
function savePos() {
  if (!cur || !U.scroll || restoringPos) return;
  const st = U.scroll.getBoundingClientRect().top, y = U.scroll.scrollTop, p = { path: cur.path, y };
  if (!cur.file && editor) {
    const i = editor.blocks.findIndex(b => { const e = editor.els.get(b.id); return e && e.isConnected && e.getBoundingClientRect().bottom > st + 1; });
    const e = i >= 0 && editor.els.get(editor.blocks[i].id);
    if (e) { p.i = i; p.off = Math.round(e.getBoundingClientRect().top - st); }
  }
  lsSet('pos', p);
}
let restoringPos = false;
function restorePos(path) {
  const p = lsGet('pos', null);
  if (!p || p.path !== path || !cur || cur.path !== path || !U.scroll) return;
  const apply = () => {
    if (!cur || cur.path !== path) return;
    const b = !cur.file && editor && p.i != null ? editor.blocks[p.i] : null, e = b && editor.els.get(b.id);
    restoringPos = true;
    if (e && e.isConnected) U.scroll.scrollTop += e.getBoundingClientRect().top - U.scroll.getBoundingClientRect().top - p.off;
    else U.scroll.scrollTop = p.y || 0;
    requestAnimationFrame(() => { restoringPos = false; });
  };
  apply();
  // what loads after the page (images, tables, embeds) moves it: keep it there for a few seconds, until
  // you scroll or touch anything yourself
  const ro = new ResizeObserver(apply), stop = () => {
    ro.disconnect(); clearTimeout(t);
    for (const k of ['wheel', 'touchstart', 'pointerdown', 'keydown']) removeEventListener(k, stop, true);
  };
  ro.observe(U.page); ro.observe(U.viewer);
  const t = setTimeout(stop, 4000);
  for (const k of ['wheel', 'touchstart', 'pointerdown', 'keydown']) addEventListener(k, stop, { capture: true, passive: true });
}

function openSet() { return new Set(lsGet('open', [])); }
function saveOpen(s) { lsSet('open', [...s]); }

// ---------- favorites: pages and folders pinned at the top of the sidebar, kept per account ----------
async function loadFavs() {
  if (!account()) return;
  try { const f = await api('GET', '/api/favorites'); S.favs = Array.isArray(f) ? f : []; offSet('favs', S.favs); renderTree(); }
  catch (e) { S.favs = e.status === 0 ? offGet('favs', []) : []; renderTree(); }
}
function saveFavs() { api('PUT', '/api/favorites', { paths: S.favs }).catch(e => toastErr(e)); }
const favKey = p => (isLead(p) ? parentOf(p) : p);
const isFav = p => !!S.favs?.includes(favKey(p));
function toggleFav(p) {
  const k = favKey(p);
  S.favs = isFav(p) ? S.favs.filter(x => x !== k) : [...S.favs, k];
  saveFavs(); renderTree();
}
const favItem = p => account() && S.nodes.has(favKey(p)) ? [isFav(p) ? 'Remove from Favorites' : 'Add to Favorites', () => toggleFav(p)] : null;
function renderTree() {
  // a name being typed in the tree stays put; finishing the rename redraws it
  if (!U.tree || S.renaming) return;
  const open = openSet();
  const out = [];
  // fav: rows in the Favorites section (copies of tree rows, folded and unfolded on their own)
  const walk = (ns, depth, fav = false) => ns.forEach(n => {
    const lead = leadOf(n), kids = lead ? n.children.filter(c => c !== lead) : n.children, fold = n.dir && (!lead || kids.length > 0);
    // a locked folder always shows folded: its contents aren't there until it's unlocked
    const isOpen = fold && n.lock !== 'locked' && open.has(openKey(n.path, fav));
    const row = el('div.row' + (n.dir ? '.dir' : isNote(n) ? '' : '.file') + (lead ? '.lead' : '') + (fav ? '.in-fav' : '') + (isOpen ? '.open' : ''), {
      'data-path': n.path, 'data-lead': lead ? lead.path : null, draggable: !fav && alterAt(n.path) ? 'true' : null, role: 'treeitem', tabindex: '0',
      'aria-expanded': fold ? String(isOpen) : null, title: lead ? lead.path : n.path,
    },
    el('span.twisty', { html: fold ? I.chev : '' }),
    el('span.ico', { html: nodeIcon(lead || n) }),
    el('span.name', { text: label(n.path, n.dir) }),
    n.lock && el('span.lock-ico' + (n.lock === 'open' ? '.open' : ''), { title: n.lock === 'open' ? 'Locked with a password · open for now' : 'Locked with a password', 'aria-label': n.lock === 'open' ? 'Locked, open for now' : 'Locked', html: I.lock }),
    // mixed access: the read items say so
    ((S.person && S.canEdit) || inRel(n.path) != null) && depth === 0 && !itemEdit(itemOf(n.path)) && el('span.ro-ico', { title: 'View only', 'aria-label': 'View only', html: I.noEdit }),
    account() && S.shared && S.shared.get(n.path) && el('span.sh-ico', { title: sharedText(S.shared.get(n.path)), 'aria-label': sharedText(S.shared.get(n.path)), html: S.shared.get(n.path).people.length ? I.people : I.link }),
    (alterAt(n.path) || (n.dir && manageIn(n.path)) || canShareAt(n.path) || (n.dir && canZip()) || isFile(n)) && el('button.more'
, { type: 'button', title: 'More actions', 'aria-label': 'More actions for ' + label(n.path, n.dir), html: I.more }));
    row.style.setProperty('--depth', depth);
    out.push(row);
    if (isOpen) {
      if (kids && kids.length) walk(kids, depth + 1, fav);
      else { const e = el('div.row.hint', { text: 'Empty folder' }); e.style.setProperty('--depth', depth + 1); out.push(e); }
    }
  });
  // "Shared with you", grouped by who shared it: "From Maja", "From Robin"
  const sharedSection = nodes => {
    if (!nodes.length) return;
    out.push(el('h2.side-head.side-head-2', { text: 'Shared with you' }));
    for (const g of bySharer(nodes, n => fromAt(n.path))) {
      if (g.from) out.push(el('h3.side-sub', { text: 'From ' + g.from }));
      walk(g.nodes, 0);
    }
  };
  const favs = (S.favs || []).map(p => S.nodes.get(p)).filter(Boolean); // gone or not visible: left out, kept in the list
  if (favs.length) { out.push(el('h2.side-head', { text: 'Favorites' })); walk(favs, 0, true); if (!S.user) out.push(el('h2.side-head.side-head-2', { text: 'Pages' })); }
  if (S.user) {
    // My notes is a section (its pages at the top level), then the shared items as on a person link
    const home = S.tree.find(n => n.path === S.home), rest = S.tree.filter(n => n !== home);
    out.push(el('h2.side-head', { text: 'My notes' }));
    if (home && home.children && home.children.length) walk(home.children, 0);
    else out.push(el('p.tree-empty', { text: 'No pages yet.' }));
    sharedSection(rest);
  } else {
    walk(S.tree, 0);
    if (!S.tree.length) out.push(el('p.tree-empty', { text: S.person ? 'Nothing is shared with you right now.' : S.canManage ? 'No pages yet.' : 'No pages shared.' }));
    if (S.inTree && S.inTree.length) sharedSection(S.inTree);
  }

  // the same tree as shown (the 30-second refresh, a re-render that changed nothing): left as it is, with
  // its focus, hover and open menu
  const html = out.map(n => n ? n.outerHTML : '').join('\n');
  if (html === S.treeHtml && U.tree.childElementCount) { markActive(); return; }
  S.treeHtml = html;
  // the row with the keyboard focus keeps it
  const f = document.activeElement?.closest?.('.row');
  const fk = f && U.tree.contains(f) ? [f.dataset.path, f.classList.contains('in-fav')] : null;
  U.tree.replaceChildren(...out);
  markActive();
  if (fk) [...U.tree.querySelectorAll('.row')].find(r => r.dataset.path === fk[0] && r.classList.contains('in-fav') === fk[1])?.focus({ preventScroll: true });
}

function markActive() {
  if (!U.tree) return;
  U.tree.querySelectorAll('.row.active').forEach(r => r.classList.remove('active'));
  if (cur) { const r = rowFor(cur.path); if (r) { r.classList.add('active'); r.setAttribute('aria-current', 'page'); } }
  U.tree.querySelectorAll('.row.in-fav').forEach(r => r.classList.toggle('active', !!cur && (r.dataset.path === cur.path || r.dataset.lead === cur.path)));
}
// Scroll the open page's row into view in the sidebar (only if it's out of sight).
function revealActive() {
  // nothing moves while the page shows anywhere in sight, in the tree or in Favorites; otherwise the
  // tree's row is centred (not the Favorites copy, which would pull the sidebar up to them)
  const all = U.tree ? [...U.tree.querySelectorAll('.row.active')] : [], r = all.find(x => !x.classList.contains('in-fav')) || all[0];
  if (!r) return;
  let sc = r.parentElement; while (sc && sc !== document.body && !/(auto|scroll)/.test(getComputedStyle(sc).overflowY)) sc = sc.parentElement;
  if (!sc || sc === document.body) return;
  const b = sc.getBoundingClientRect(), seen = x => { const a = x.getBoundingClientRect(); return a.height && a.top >= b.top && a.bottom <= b.bottom; };
  if (all.some(seen)) return;
  const a = r.getBoundingClientRect();
  sc.scrollTop += a.top - b.top - (b.height - a.height) / 2; // off-screen: centre it
}
const rowFor = p => [...U.tree.querySelectorAll('.row[data-path]:not(.in-fav)')].find(r => r.dataset.path === p) || [...U.tree.querySelectorAll('.row[data-lead]:not(.in-fav)')].find(r => r.dataset.lead === p);
// a row's open state; the Favorites copies keep their own
const openKey = (p, fav) => (fav ? 'fav:' + p : p);

function toggleDir(path, force) {
  const s = openSet();
  const want = force ?? !s.has(path);
  if (want === s.has(path)) return;
  want ? s.add(path) : s.delete(path);
  saveOpen(s); renderTree();
}
function expandTo(path) {
  const s = openSet(); let changed = false;
  for (let p = parentOf(isLead(path) ? parentOf(path) : path); p; p = parentOf(p)) if (!s.has(p)) { s.add(p); changed = true; }
  if (changed) { saveOpen(s); renderTree(); }
}

function bindTree() {
  const t = U.tree;
  t.addEventListener('click', e => {
    const row = e.target.closest('.row[data-path]');
    if (!row || e.target.closest('input')) return;
    const n = S.nodes.get(row.dataset.path); if (!n) return;
    if (e.target.closest('.more')) { e.stopPropagation(); return itemMenu(n, e.target.closest('.more')); }
    // the second click of a double-click renames it (a folder's first click folded it: undo that)
    const key = openKey(n.path, row.classList.contains('in-fav'));
    if (e.detail === 2 && alterAt(n.path) && !e.target.closest('.twisty') && !S.renaming && !row.classList.contains('in-fav')) {
      if (n.dir && !leadOf(n)) toggleDir(n.path);
      getSelection()?.removeAllRanges();
      return renameInline(n);
    }
    if (n.lock === 'locked') return askUnlock(n.path).then(ok => ok && toggleDir(openKey(n.path, row.classList.contains('in-fav')), true));
    const lead = leadOf(n);
    if (lead && !(e.target.closest('.twisty') && row.hasAttribute('aria-expanded'))) return openPath(lead.path);
    if (lead) return toggleDir(key);
    n.dir ? toggleDir(key) : openPath(n.path);
  });
  // Touch: holding a row (about half a second, without moving) opens its menu, as right-click does;
  // the tap that ends the hold doesn't also open the row. (iOS fires no contextmenu event.)
  let hold = null;
  t.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch') return;
    const row = e.target.closest('.row[data-path]');
    if (!row || e.target.closest('input, .more')) return;
    const x = e.clientX, y = e.clientY;
    clearTimeout(hold?.t);
    hold = { x, y, fired: false, t: setTimeout(() => {
      const n = S.nodes.get(row.dataset.path); if (!n || !row.isConnected) return;
      hold.fired = true;
      navigator.vibrate?.(10);
      itemMenu(n, row.querySelector('.more') || row);
    }, 480) };
  });
  const unhold = e => { if (hold && !hold.fired && (e.type !== 'pointermove' || Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > 10)) clearTimeout(hold.t); };
  for (const ev of ['pointermove', 'pointerup', 'pointercancel']) t.addEventListener(ev, unhold);
  t.addEventListener('click', e => { if (hold?.fired) { hold = null; e.stopPropagation(); e.preventDefault(); } }, true);
  // Android fires contextmenu for a long press too: whichever comes first opens the menu, once
  t.addEventListener('contextmenu', e => {
    if (!hold) return;
    if (hold.fired) { e.preventDefault(); e.stopPropagation(); } else { clearTimeout(hold.t); hold.fired = true; }
  }, true);
  // Right-click (or the context-menu key) on a row opens the same menu as its ⋯ button.
  t.addEventListener('contextmenu', e => {
    const row = e.target.closest('.row[data-path]');
    if (e.target.closest('input')) return;
    // the empty space below the pages: the root's menu
    if (!row) { if (U.rootBtn && !e.target.closest('.row')) { e.preventDefault(); openMenu(rootItems(), U.rootBtn, e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : null); } return; }
    const n = S.nodes.get(row.dataset.path); if (!n) return;
    e.preventDefault();
    const byKey = !e.clientX && !e.clientY;
    itemMenu(n, row.querySelector('.more') || row, byKey ? null : { x: e.clientX, y: e.clientY });
  });
  t.addEventListener('keydown', e => {
    const row = e.target.closest('.row[data-path]');
    if (!row || e.target !== row) return;
    const rows = [...t.querySelectorAll('.row[data-path]')], i = rows.indexOf(row), n = S.nodes.get(row.dataset.path);
    if (e.key === 'ArrowDown' && rows[i + 1]) rows[i + 1].focus();
    else if (e.key === 'ArrowUp' && rows[i - 1]) rows[i - 1].focus();
    else if (e.key === 'ArrowRight' && row.hasAttribute('aria-expanded')) toggleDir(openKey(n.path, row.classList.contains('in-fav')), true);
    else if (e.key === 'ArrowLeft' && row.hasAttribute('aria-expanded')) toggleDir(openKey(n.path, row.classList.contains('in-fav')), false);
    else if (e.key === 'Enter' || e.key === ' ') row.click();
    else if (e.key === 'F2' && alterAt(n.path)) renameInline(n);
    else return;
    e.preventDefault();
    if (e.key.startsWith('Arrow') && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { const r = rowFor(n.path); if (r) r.focus(); }
  });
  if (!S.canManage) return;
  const destFor = e => {
    const row = e.target.closest('.row[data-path]');
    if (!row) return S.home;
    const n = S.nodes.get(row.dataset.path);
    return n && n.dir ? n.path : parentOf(row.dataset.path);
  };
  // a person share: only within the same edit folder item
  const canDrop = (from, dest) => from && !inside(dest, from) && parentOf(from) !== dest && moveOk(from, dest);

  const mark = dest => {
    t.querySelectorAll('.drop').forEach(x => x.classList.remove('drop'));
    t.classList.remove('drop-root');
    if (dest == null) return;
    if (dest === S.home) t.classList.add('drop-root'); else { const r = rowFor(dest); if (r) r.classList.add('drop'); }
  };
  t.addEventListener('dragstart', e => {
    const row = e.target.closest('.row[data-path]'); if (!row || S.renaming) return e.preventDefault();
    S.drag = row.dataset.path;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', S.drag);
    row.classList.add('dragging');
  });
  const osFiles = e => !S.drag && e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  t.addEventListener('dragover', e => {
    if (osFiles(e)) { const d = destFor(e); if (!manageIn(d)) return mark(null); e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; return mark(d); }
    if (!S.drag) return;
    const dest = destFor(e);
    if (!canDrop(S.drag, dest)) return mark(null);
    e.preventDefault(); e.dataTransfer.dropEffect = 'move'; mark(dest);
  });
  t.addEventListener('dragleave', e => { if (!t.contains(e.relatedTarget)) mark(null); });
  t.addEventListener('drop', e => {
    const from = S.drag, dest = destFor(e);
    e.preventDefault(); mark(null);
    if (!from && e.dataTransfer.files.length) return manageIn(dest) && uploadFiles([...e.dataTransfer.files], dest);
    if (!canDrop(from, dest)) return;
    S.drag = null;
    move(from, join(dest, base(from))).then(ok => ok && dest && toggleDir(dest, true));
  });
  t.addEventListener('dragend', () => { S.drag = null; mark(null); t.querySelectorAll('.dragging').forEach(x => x.classList.remove('dragging')); });
}

// ---------- item actions ----------
// ---------- journals ----------
// A journal is a database whose pages are days: a folder with a base of its own name that says
// `journal: true` (Diary/Diary.base, Diary/2026-12-08.md). New › Journal makes one anywhere. Its New
// makes a page named for today from the journal's template (rename it for another day); a day's page
// shows its date and steps to the days around it.
const p2 = n => String(n).padStart(2, '0');
const ymd = d => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
const DAY_RE = /^(\d{4}-\d{2}-\d{2})\.md$/;
const dateOf = day => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d); };
const dayLabel = (day, o = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) => dateOf(day).toLocaleDateString(undefined, o);
const journalBase = dir => { const n = S.nodes.get(dir), l = leadOf(n); return l && /\.base$/i.test(l.path) ? l.path : null; };
const JOURNALS = new Map(); // base path -> Promise<boolean>, refreshed when bases change
function isJournal(dir) {
  const bp = journalBase(dir);
  if (!bp) return Promise.resolve(false);
  if (!JOURNALS.has(bp)) JOURNALS.set(bp, Promise.all([import('./bases.js'), baseText(bp)]).then(([B, t]) => B.parseBase(t || '').config?.journal === true, () => false));
  return JOURNALS.get(bp);
}
const journalDays = dir => (S.nodes.get(dir)?.children || []).map(n => !n.dir && DAY_RE.exec(base(n.path))?.[1]).filter(Boolean).sort();
function journalText(folder) {
  const q = s => /:\s|\s#|^[\s'"]|[\s]$/.test(s) ? "'" + s.replace(/'/g, "''") + "'" : s;
  return 'journal: true\nfilters:\n  and:\n    - ' + q('file.inFolder(' + JSON.stringify(folder) + ')') + '\n    - file.ext == "md"\n'
    + 'views:\n  - type: table\n    name: Days\n    order:\n      - file.name\n    sort:\n      - property: file.name\n        direction: DESC\n';
}
async function createJournal(dir) {
  try {
    const f = await api('POST', '/api/folder', { path: join(dir, 'Journal'), unique: true });
    const path = join(f.path, base(f.path) + '.base');
    await api('PUT', '/api/text', { path, content: journalText(f.path), version: null });
    if (dir) toggleDir(dir, true);
    await loadTree();
    const n = S.nodes.get(f.path), open = at => { const l = leadOf(S.nodes.get(at)); openPath(l ? l.path : path); };
    n ? renameInline(n, open) : open(f.path);
  } catch (e) { toastErr(e); }
}
// a journal's usual template: one named Daily (or Day, Journal, Entry), else the only one
const dayTemplate = dir => { const ts = templatesIn(dir); return (ts.find(x => /^(daily|day|journal|entry)/i.test(x.name)) || (ts.length === 1 ? ts[0] : null))?.path || null; };
// New in a journal: a page named for today ("2026-12-08 2" when today's exists), opened; rename it for
// another day
async function newDay(dir, tpl = null) {
  try {
    const day = ymd(new Date()), t = tpl || dayTemplate(dir);
    const r = await api('POST', '/api/note', { path: join(dir, day + '.md'), unique: true });
    if (t) {
      const src = await api('GET', '/api/note?path=' + encodeURIComponent(t));
      await api('PUT', '/api/note', { path: r.path, content: fromTemplate(src.content, stem(base(r.path))), version: null });
    }
    toggleDir(dir, true);
    await loadTree();
    propsChanged();
    await openNote(r.path);
  } catch (e) { toastErr(e); }
}
// a journal's day: open its page, making it first (Today on a day's page)
async function openDay(dir, day = ymd(new Date())) {
  closeSide();
  const path = join(dir, day + '.md');
  if (S.nodes.get(path)) return openPath(path);
  if (!manageIn(dir)) return toast('There’s no page for ' + dayLabel(day) + '.', 'err');
  try {
    const t = dayTemplate(dir);
    try { await api('POST', '/api/note', { path }); }
    catch (e) { if (e.status !== 409) throw e; await loadTree(); return openPath(path); } // made elsewhere meanwhile
    if (t) {
      const r = await api('GET', '/api/note?path=' + encodeURIComponent(t));
      await api('PUT', '/api/note', { path, content: fromTemplate(r.content, day), version: null });
    }
    toggleDir(dir, true);
    await loadTree();
    propsChanged();
    await openNote(path);
  } catch (e) { toastErr(e); }
}
let daySeq = 0;
async function paintDaybar() {
  const seq = ++daySeq, path = cur && !cur.file ? cur.path : null;
  const day = path && DAY_RE.exec(base(path))?.[1], dir = path && parentOf(path);
  const ok = day && await isJournal(dir);
  if (seq !== daySeq) return;
  U.daybar.hidden = !ok;
  if (!ok) return U.daybar.replaceChildren();
  const all = journalDays(dir), today = ymd(new Date());
  const prev = all.filter(d => d < day).pop(), next = all.find(d => d > day);
  const short = d => dayLabel(d, { weekday: 'short', day: 'numeric', month: 'short' });
  const step = (d, icon, label) => el('button.day-step', { type: 'button', html: icon, disabled: !d, title: d ? label + ': ' + short(d) : 'No ' + label.toLowerCase() + ' page',
    'aria-label': d ? label + ' page, ' + dayLabel(d) : 'No ' + label.toLowerCase() + ' page', onclick: () => d && openDay(dir, d) });
  const toToday = day !== today && (manageIn(dir) || S.nodes.get(join(dir, today + '.md')));
  U.daybar.replaceChildren(step(prev, I.prev, 'Earlier'), el('span.day-date', { text: dayLabel(day) }), step(next, I.next, 'Later'),
    ...(toToday ? [el('button.day-today', { type: 'button', text: 'Today', onclick: () => openDay(dir) })] : []));
}

async function createNote(dir) {
  try {
    const r = await api('POST', '/api/note', { path: join(dir, 'Untitled.md'), unique: true });
    if (dir) toggleDir(dir, true);
    await loadTree();
    propsChanged();
    await openNote(r.path);
    if (cur && cur.path === r.path) { U.title.focus(); U.title.select(); }
  } catch (e) { toastErr(e); }
}

// New page inside an ordinary page: it becomes a page with subpages (Idea.md -> Idea/Idea.md),
// then the new page goes in that folder
async function pageInside(path) {
  const dir = join(parentOf(path), stem(base(path)));
  try { if (!S.nodes.get(dir)?.dir) await api('POST', '/api/folder', { path: dir }); }
  catch (e) { return toastErr(e, e.status === 409 ? 'Something named “' + base(dir) + '” is already there.' : null); }
  if (!(await move(path, join(dir, base(path))))) return;
  await createNote(dir);
}

// a new database's base: the pages in its folder, as a table to start with
function dbText(folder) {
  const q = s => /:\s|\s#|^[\s'"]|[\s]$/.test(s) ? "'" + s.replace(/'/g, "''") + "'" : s;
  return 'filters:\n  and:\n    - ' + q('file.inFolder(' + JSON.stringify(folder) + ')') + '\n    - file.ext == "md"\n'
    + 'views:\n  - type: table\n    name: Table\n    order:\n      - file.name\n';
}
// A database inside a page (Page/Name/Name.base, shown with ![[Name.base]]) goes with its line: when
// a save drops the page's last line showing it, an empty one is deleted and one holding pages asks
// first. A page left with nothing else inside becomes a plain page again (Page/Page.md -> Page.md).
const baseEmbeds = t => new Set([...String(t || '').matchAll(/!\[\[([^\]|#]+?\.base)\s*(?:[|#][^\]]*)?\]\]/gi)].map(m => base(m[1].trim()).toLowerCase()));
let dbChain = Promise.resolve();
function dbLinesGone(path, before, after) {
  const now = baseEmbeds(after), gone = [...baseEmbeds(before)].filter(x => !now.has(x));
  if (gone.length && isLead(path)) dbChain = dbChain.then(() => dropInlineDbs(path, gone)).catch(e => toastErr(e));
}
async function dropInlineDbs(path, gone) {
  const dir = parentOf(path);
  let changed = false;
  for (const g of gone) {
    const name = g.replace(/\.base$/i, ''), n = (S.nodes.get(dir)?.children || []).find(c => c.dir && base(c.path).toLowerCase() === name);
    const lead = leadOf(n);
    if (!n || !lead || !/\.base$/i.test(lead.path)) continue; // not a database inside this page
    const inside = (n.children || []).filter(c => c !== lead).length;
    if (inside && !await askConfirm({
      title: `Delete “${base(n.path)}” too?`,
      body: `It’s no longer shown on this page, but it still holds ${inside} item${inside === 1 ? '' : 's'}. Move the database and everything in it to the trash, or keep it in the sidebar.`,
      ok: 'Move to trash', cancel: 'Keep it', danger: true,
    })) continue;
    await api('POST', '/api/delete', { path: n.path });
    changed = true;
  }
  if (!changed) return;
  await loadTree(); propsChanged(); trashCount();
  const d = S.nodes.get(dir);
  if (cur && cur.path === path && d && (d.children || []).length === 1 && !cur.dirty) {
    if (await move(path, join(parentOf(dir), base(path)))) { await api('POST', '/api/delete', { path: dir }); await loadTree(); }
  }
}

// "/Database": a new database inside the open page, shown where the slash was (as Notion's inline
// databases). The page becomes a page with pages inside if it isn't one yet; the database is a folder
// in it holding a base of the same name, with a name no other file has so the embed finds it.
async function newInlineDatabase(insert) {
  if (!cur || cur.file || !editAt(cur.path) || !manageIn(parentOf(cur.path))) return toast('You can’t add a database here.', 'err');
  const was = cur.path, lead = isLead(was), dir = lead ? parentOf(was) : join(parentOf(was), stem(base(was)));
  const names = new Set([...S.nodes.keys()].map(p => base(p).toLowerCase()));
  let name = 'Untitled database';
  for (let i = 2; names.has(name.toLowerCase()) || names.has(name.toLowerCase() + '.base'); i++) name = 'Untitled database ' + i;
  if (!insert(name + '.base')) return;
  try {
    await flush();
    if (!lead) {
      if (!S.nodes.get(dir)?.dir) await api('POST', '/api/folder', { path: dir });
      if (!(await move(was, join(dir, base(was))))) return;
    }
    const folder = join(dir, name);
    await api('POST', '/api/folder', { path: folder });
    await api('PUT', '/api/text', { path: join(folder, name + '.base'), content: dbText(folder), version: null });
    await loadTree(); propsChanged();
    await refsChanged();
    toast('Database added');
  } catch (e) { toastErr(e); }
}

// New database: a folder holding a base of its own name (Projects/Projects.base) that shows the pages
// in that folder, as a table to start with. Moving or renaming the folder moves its filter along.
async function createDatabase(dir) {
  try {
    const f = await api('POST', '/api/folder', { path: join(dir, 'Untitled database'), unique: true });
    const path = join(f.path, base(f.path) + '.base');
    await api('PUT', '/api/text', { path, content: dbText(f.path), version: null });
    if (dir) toggleDir(dir, true);
    await loadTree();
    // name it in the sidebar first, then open it
    const n = S.nodes.get(f.path), open = at => { const l = leadOf(S.nodes.get(at)); openPath(l ? l.path : path); };
    n ? renameInline(n, open) : open(f.path);
  } catch (e) { toastErr(e); }
}

// Duplicate: a copy of a page beside it ("Name (copy)"), with its text and properties, then opened
const canDup = p => isNotePath(p) && !isLead(p) && alterAt(p) && manageIn(parentOf(p));
async function duplicateNote(path, open = true) {
  try {
    await flush();
    const src = await api('GET', '/api/note?path=' + encodeURIComponent(path));
    const r = await api('POST', '/api/note', { path: join(parentOf(path), stem(base(path)) + ' (copy).md'), unique: true });
    await api('PUT', '/api/note', { path: r.path, content: src.content, version: null });
    await loadTree(); propsChanged();
    if (open) await openNote(r.path);
    return r.path;
  } catch (e) { toastErr(e); }
}
// a table's row deleted: its page goes to the trash, after asking
async function deleteRow(path) {
  const n = S.nodes.get(path), what = stem(base(path));
  if (!n || !alterAt(path)) throw new Error('You can’t delete this page.');
  if (!await askConfirm({ title: `Move “${what}” to the trash?`, body: trashText(path), ok: 'Move to trash', danger: true })) return false;
  if (cur && cur.path === path) { clearTimeout(saveTimer); closeNote(); }
  await api('POST', '/api/delete', { path });
  toast(`Moved “${what}” to the trash`);
  trashCount(); propsChanged();
  try { await loadTree(); } catch {}
  return true;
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

function renameInline(n, after) {
  // in the tree, or (folded away there) in Favorites
  const row = rowFor(n.path) || [...U.tree.querySelectorAll('.row.in-fav')].find(r => r.dataset.path === n.path); if (!row) return after?.(n.path);
  const name = row.querySelector('.name');
  const old = label(n.path, n.dir);
  const inp = el('input.rename', { type: 'text', value: old, 'aria-label': 'New name', spellcheck: 'false' });
  S.renaming = true; row.draggable = false;
  S.treeHtml = null; // the row is changed in place: the next render redraws it whatever it is
  name.replaceWith(inp); inp.focus();
  // Files: select the name, not the extension.
  const dot = isFile(n) ? old.lastIndexOf('.') : -1;
  dot > 0 ? inp.setSelectionRange(0, dot) : inp.select();
  let done = false;
  const finish = async ok => {
    if (done) return; done = true; S.renaming = false;
    const v = cleanName(inp.value);
    let at = n.path;
    if (ok && v && v !== old) {
      const lead = leadOf(n), to = join(parentOf(n.path), n.dir || isFile(n) ? v : v + '.md');
      if (!(await move(n.path, to))) renderTree();
      else { at = to; if (lead) await move(join(to, base(lead.path)), join(to, v + leadExt(lead.path))); }
    } else renderTree();
    after?.(at);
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
  propsChanged();
  const s = openSet(), ns = new Set([...s].map(p => remap(p, from, to)));
  saveOpen(ns);
  lsSet('recent', lsGet('recent', []).map(p => remap(p, from, to)));
  if (S.favs?.some(p => inside(p, from))) { S.favs = S.favs.map(p => remap(p, from, to)); saveFavs(); }
  try { await loadTree(); } catch (e) { toastErr(e); }
  updateHeader(); // a page and its folder are one item: the path reads right once the tree is in
  if (cur && !cur.file && r && Array.isArray(r.updated) && r.updated.includes(cur.path)) {
    if (cur.dirty || saveP) { clearTimeout(saveTimer); cur.conflict = true; setStatus('Not saved', 'err'); banner('conflict'); }
    else await reloadNote();
  } else await refsChanged();
  if (cur && cur.file && inside(cur.path, to)) renderViewer();
  return true;
}

// Where a deleted item goes: your own trash, or the trash of whoever shared its folder with you.
function trashText(p) {
  if (owner() && inRel(p) == null) return 'You can restore it from Trash in the sidebar.';
  if (S.user && S.home && inside(p, S.home)) return 'It goes to a trash of your own, which the owner can’t see. It can’t be restored from Burrow yet.';
  const from = fromAt(p);
  return from ? `It goes to ${from}’s trash.` : 'The owner can restore it from their trash.';
}
async function del(n) {
  const what = label(n.path, n.dir);
  if (!await askConfirm({ title: `Move “${what}” to the trash?`, body: (leadOf(n) ? 'The page and everything inside it go to the trash. ' : n.dir ? 'The folder and everything inside it go to the trash. ' : '') + trashText(n.path), ok: 'Move to trash', danger: true })) return;
  const affected = cur && inside(cur.path, n.path);
  if (affected) { clearTimeout(saveTimer); if (saveP) await saveP.catch(() => {}); }
  try { await api('POST', '/api/delete', { path: n.path }); }
  catch (e) { return toastErr(e); }
  if (affected && cur && inside(cur.path, n.path)) closeNote();
  toast(`Moved “${what}” to the trash`);
  trashCount();
  propsChanged();
  try { await loadTree(); } catch {}
  if (S.inTrash) { if (trashM) trashM.refresh(); }
  else if (!cur) showEmpty(); else await refsChanged();
}

// ---------- password-locked folders (locks.rs): the tree marks them `lock: "locked" | "open"` ----------
const lockedAt = e => (e && e.status === 423 && /^locked:/.test(e.message) ? e.message.slice(7) : null);
const lockOf = p => { for (let q = p; q; q = parentOf(q)) { const n = S.nodes?.get(q); if (n && n.lock) return n; } return null; };
const underLock = p => !!lockOf(p);
function pwDialog(title, intro, fields, ok, run) {
  return new Promise(res => {
    const ins = fields.map(f => el('input', { type: 'password', placeholder: f, 'aria-label': f, autocomplete: 'off', required: true }));
    const err = el('p.err', { hidden: true, role: 'alert' });
    const btn = el('button.btn.primary', { type: 'submit', text: ok });
    let done = false;
    const d = modal(title, el('form.stack', { onsubmit: async e => {
      e.preventDefault(); err.hidden = true; btn.disabled = true;
      try { await run(...ins.map(i => i.value)); done = true; d.close(); }
      catch (x) { err.textContent = x.status === 403 ? 'That’s not the password.' : x.message; err.hidden = false; ins[0].select(); }
      finally { btn.disabled = false; }
    } }, intro && el('p.confirm-text', { text: intro }), ...ins, err,
      el('div.confirm-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: () => d.close() }), btn)));
    d.classList.add('dlg-confirm');
    d.addEventListener('close', () => res(done));
    setTimeout(() => ins[0].focus());
  });
}
// a locked folder's password, then the tree again (its contents come with it)
async function askUnlock(path) {
  if (path == null) return false;
  const ok = await pwDialog(`“${base(path) || 'Folder'}” is locked`, 'Enter its password to open it. It locks again after 15 minutes without use.', ['Password'], 'Unlock',
    pw => api('POST', '/api/unlock', { path, password: pw }));
  if (ok) { try { await loadTree(); } catch {} }
  return ok;
}
function lockItems(n) {
  const out = [];
  const own = account() && manageIn(n.path) && (!S.user || inside(n.path, S.home));
  if (n.lock === 'locked') out.push(['Unlock…', () => askUnlock(n.path)]);
  if (n.lock === 'open') out.push(['Lock now', async () => { await api('POST', '/api/relock', { path: n.path }).catch(toastErr); offDropUnder(n.path); if (cur && inside(cur.path, n.path)) closeNote(); loadTree().catch(() => {}); }]);
  if (!own) return out;
  if (!n.lock) out.push(['Lock with password…', () => pwDialog(`Lock “${base(n.path)}”`, 'Anyone opening this folder in Burrow, you included, will need this password. The files themselves stay as they are.', ['New password', 'Repeat it'], 'Lock',
    async (a, b) => { if (a !== b) throw new Error('The two passwords don’t match.'); await api('POST', '/api/lock', { path: n.path, password: a }); }).then(ok => { if (ok) { offDropUnder(n.path); if (cur && inside(cur.path, n.path)) closeNote(); toast(`“${base(n.path)}” is locked`); loadTree().catch(() => {}); } })]);
  if (n.lock === 'open') {
    out.push(['Change password…', () => pwDialog(`New password for “${base(n.path)}”`, null, ['Current password', 'New password', 'Repeat it'], 'Change',
      async (o, a, b) => { if (a !== b) throw new Error('The two new passwords don’t match.'); await api('POST', '/api/lock', { path: n.path, old: o, password: a }); }).then(ok => { if (ok) { toast('Password changed'); loadTree().catch(() => {}); } })]);
    out.push(['Remove password…', () => pwDialog(`Remove the password from “${base(n.path)}”`, 'Anyone who can open the folder will see it without one.', ['Current password'], 'Remove',
      o => api('POST', '/api/lock', { path: n.path, old: o })).then(ok => { if (ok) { toast('Password removed'); loadTree().catch(() => {}); } })]);
  }
  return out.length ? [null, ...out] : out;
}
// A page inside an open locked folder that's on screen (tab visible) counts as use: the folder stays
// open. Every 10 minutes the server hears so (inside its 15, so they never race); the 15 minutes start
// once you leave or hide the page.
setInterval(() => {
  if (!S.started || !cur || offline || document.visibilityState !== 'visible') return;
  const L = lockOf(cur.path);
  if (L && L.lock === 'open') api('POST', '/api/lock/touch', { path: cur.path }).catch(() => {});
}, 10 * 60 * 1000);

// this device's offline copies of what's inside a folder that (re)locks
function offDropUnder(dir) {
  try { for (const k of Object.keys(localStorage)) { const pre = lsKey('off:n:'); if (k.startsWith(pre) && inside(k.slice(pre.length), dir)) localStorage.removeItem(k); } } catch {}
}

function closeNote() {
  clearTimeout(saveTimer);
  cur = null; openSeq++;
  if (U.histBtn) U.histBtn.hidden = true;
  histCall('close');
  CM.pageOpened(CMT, null);
  hideBanner();
  history.replaceState(null, '', location.pathname + location.search);
  showEmpty(); markActive();
}

// ---------- popovers / menus ----------
// Dropdown in our menu style, replacing <select>: on macOS the native list is a system menu laid
// over the field, which CSS can't align or style. Exposes .value and fires 'change' like a select.
// The list lives inside the nearest <dialog> (a modal makes everything else inert) and is shown
// with the popover API so it renders above the dialog.
const CHECK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';
let ddSeq = 0;
// Options are [value, text, hint?] (the hint in muted type after the text) or null (a separator).
// With `placeholder`, nothing is picked at first and the button shows it (a combobox: "Add to…").
function dropdown(options, { value, label, disabled, placeholder, cls } = {}) {
  const opts = options.filter(Boolean);
  if (value === undefined && !placeholder) value = opts[0][0];
  let val = value ?? null, list = null;
  const id = 'dd' + (++ddSeq), txt = el('span.dd-text');
  const btn = el('button.dd' + (cls ? '.' + cls : ''), { type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-label': label, disabled: !!disabled }, txt);
  const set = v => {
    val = v;
    const o = opts.find(x => x[0] === v);
    txt.textContent = o ? o[1] : placeholder || opts[0][1];
    btn.classList.toggle('dd-ph', !o && !!placeholder);
  };
  Object.defineProperty(btn, 'value', { get: () => val, set });
  set(val);
  const items = () => [...list.querySelectorAll('.dd-item')];
  const outside = e => { if (list && !list.contains(e.target) && !btn.contains(e.target)) close(false); };
  function close(focus) {
    if (!list) return;
    try { list.hidePopover?.(); } catch {}
    list.remove(); list = null;
    btn.setAttribute('aria-expanded', 'false'); btn.removeAttribute('aria-controls');
    document.removeEventListener('pointerdown', outside, true);
    if (focus) btn.focus();
  }
  function pick(v) {
    const changed = v !== val;
    set(v); close(true);
    if (changed) btn.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function open() {
    if (list) return close(true);
    list = el('div.menu.dd-menu', { id, role: 'listbox', 'aria-label': label, popover: 'manual' },
      ...options.map(o => !o ? el('hr') : el('button.menu-item.dd-item', { type: 'button', role: 'option', 'aria-selected': String(o[0] === val), tabindex: '-1', onclick: () => pick(o[0]) },
        el('span.dd-l', {}, el('span', { text: o[1] }), o[2] && el('span.dd-hint', { text: o[2] })), el('span.dd-check', { html: o[0] === val ? CHECK : '' }))));
    list.addEventListener('keydown', e => {
      const all = items(), i = all.indexOf(document.activeElement);
      const go = k => { e.preventDefault(); all[(k + all.length) % all.length].focus(); };
      if (e.key === 'ArrowDown') go(i + 1);
      else if (e.key === 'ArrowUp') go(i - 1);
      else if (e.key === 'Home') go(0);
      else if (e.key === 'End') go(all.length - 1);
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
      else if (e.key === 'Tab') close(false);
    });
    (btn.closest('dialog') || document.body).append(list);
    try { list.showPopover(); } catch {}
    const r = btn.getBoundingClientRect(), h = list.offsetHeight;
    list.style.minWidth = r.width + 'px';
    const E = edges();
    list.style.left = Math.max(E.l, Math.min(r.left, innerWidth - list.offsetWidth - E.r)) + 'px';
    list.style.top = (r.bottom + 4 + h > innerHeight - E.b ? Math.max(E.t, r.top - h - 4) : r.bottom + 4) + 'px';
    btn.setAttribute('aria-expanded', 'true'); btn.setAttribute('aria-controls', id);
    document.addEventListener('pointerdown', outside, true);
    (items().find(b => b.getAttribute('aria-selected') === 'true') || items()[0]).focus();
  }
  btn.addEventListener('click', open);
  btn.addEventListener('keydown', e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!list) open(); } });
  return btn;
}

let pop = null;
// A popover's place: the body, or inside the open modal dialog it came from (everything outside a
// modal is inert), shown in the top layer so it draws above the dialog.
function inLayer(node, anchor) {
  const d = anchor && anchor.closest && anchor.closest('dialog[open]');
  if (!d) return document.body.append(node);
  node.setAttribute('popover', 'manual'); node.classList.add('in-layer');
  d.append(node);
  try { node.showPopover(); } catch {}
}
function closePop() { if (pop) { closeSub(); pop.el.remove(); pop.anchor && pop.anchor.classList.remove('pressed'); pop = null; } }
function placePop(node, anchor, at) {
  node.style.visibility = 'hidden';
  inLayer(node, anchor);
  // `at` ({x, y}) opens the menu at a point, e.g. where the user right-clicked
  const r = at ? { left: at.x, right: at.x, top: at.y, bottom: at.y - 4 } : anchor.getBoundingClientRect(), w = node.offsetWidth, h = node.offsetHeight;
  const E = edges();
  let x = Math.min(r.left, innerWidth - w - E.r), y = r.bottom + 4;
  if (y + h > innerHeight - E.b) y = Math.max(E.t, r.top - h - 4);
  node.style.left = Math.max(E.l, x) + 'px'; node.style.top = y + 'px';
  asSheet(node); // a phone: along the bottom edge instead
  node.style.visibility = '';
  anchor.classList.add('pressed');
  pop = { el: node, anchor, sub: null, subItem: null };
}
document.addEventListener('mousedown', e => { if (pop && !pop.el.contains(e.target) && !pop.anchor.contains(e.target) && !(pop.sub && pop.sub.contains(e.target))) closePop(); });
window.addEventListener('resize', closePop);

// A menu at `anchor`, or at point `at`. Items: [label, run, 'danger'?], null (a separator), or
// {label, sub: [items]}, which opens a submenu beside it (like the table menu's Format): on hover,
// click, → or Enter; ← or Esc goes back. Separators at the ends or next to each other are dropped.
function tidyItems(items) {
  const out = [];
  for (const it of items) if (it || (out.length && out[out.length - 1])) out.push(it);
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}
function openMenu(items, anchor, at, cls) {
  if (pop && pop.anchor === anchor && !at) return closePop();
  closePop();
  items = tidyItems(items);
  if (!items.length) return;
  const m = buildMenu(items, anchor, null);
  if (cls) m.classList.add(cls);
  placePop(m, anchor, at);
  m.querySelector('button').focus();
}
function buildMenu(items, anchor, parent) {
  const m = el('div.menu' + (parent ? '.submenu' : ''), { role: 'menu' });
  let hoverT = 0;
  for (const it of items) {
    if (!it) { m.append(el('hr')); continue; }
    const o = Array.isArray(it) ? { label: it[0], run: it[1], cls: it[2] } : it;
    const b = el('button.menu-item' + (o.cls ? '.' + o.cls : '') + (o.sub ? '.has-sub' : ''), {
      type: 'button', role: 'menuitem', 'aria-haspopup': o.sub ? 'menu' : null, 'aria-expanded': o.sub ? 'false' : null,
    }, o.sub ? [el('span.menu-l', { text: o.label }), el('span.menu-sub', { html: I.chev })] : o.label);
    if (o.sub) {
      b.addEventListener('click', () => { clearTimeout(hoverT); openSub(m, b, tidyItems(o.sub), true); });
      b.addEventListener('pointerenter', () => { clearTimeout(hoverT); hoverT = setTimeout(() => openSub(m, b, tidyItems(o.sub), false), 120); });
      b.addEventListener('pointerleave', () => clearTimeout(hoverT));
    } else {
      b.addEventListener('click', () => { closePop(); o.run(); });
      // moving to another item closes an open submenu (after a pause, so a diagonal move to it survives)
      if (!parent) b.addEventListener('pointerenter', () => { clearTimeout(hoverT); if (pop && pop.sub) hoverT = setTimeout(() => { if (pop && pop.sub && !pop.sub.matches(':hover')) closeSub(); }, 200); });
    }
    m.append(b);
  }
  m.addEventListener('keydown', e => {
    const b = [...m.querySelectorAll(':scope > button')], i = b.indexOf(document.activeElement), a = document.activeElement;
    if (e.key === 'ArrowDown') b[(i + 1) % b.length].focus();
    else if (e.key === 'ArrowUp') b[(i - 1 + b.length) % b.length].focus();
    else if (e.key === 'Home') b[0].focus();
    else if (e.key === 'End') b[b.length - 1].focus();
    else if (e.key === 'ArrowRight' && a && a.classList.contains('has-sub')) a.click();
    else if (parent && (e.key === 'ArrowLeft' || e.key === 'Escape')) closeSub(true);
    else if (e.key === 'Escape') { closePop(); anchor.focus(); }
    else if (e.key === 'Tab') { closePop(); return; }
    else return;
    e.preventDefault(); e.stopPropagation();
  });
  return m;
}
function openSub(parentMenu, item, items, focus) {
  if (!pop || !items.length) return;
  if (pop.sub && pop.subItem === item) { if (focus) pop.sub.querySelector('button').focus(); return; }
  closeSub();
  const s = buildMenu(items, item, parentMenu);
  s.style.visibility = 'hidden';
  inLayer(s, item);
  // beside the menu, level with the item: right if there's room, else left, else over it
  const pr = parentMenu.getBoundingClientRect(), ir = item.getBoundingClientRect(), w = s.offsetWidth, h = s.offsetHeight;
  const right = pr.right + 2, left = pr.left - 2 - w;
  const E = edges();
  s.style.left = (right + w <= innerWidth - E.r ? right : left >= E.l ? left : Math.max(E.l, innerWidth - w - E.r)) + 'px';
  s.style.top = Math.max(E.t, Math.min(ir.top - 5, innerHeight - h - E.b)) + 'px';
  // a phone: a sheet over its parent's, headed by the item it came from (a tap goes back to the parent)
  if (asSheet(s)) s.prepend(el('button.menu-item.sheet-back', { type: 'button', role: 'menuitem', onclick: () => closeSub(true) },
    el('span', { html: I.back }), el('span.menu-l', { text: item.textContent })));
  s.style.visibility = '';
  item.setAttribute('aria-expanded', 'true'); item.classList.add('open');
  pop.sub = s; pop.subItem = item;
  if (focus) s.querySelector('button').focus();
}
function closeSub(refocus) {
  if (!pop || !pop.sub) return;
  const item = pop.subItem;
  pop.sub.remove(); pop.sub = pop.subItem = null;
  item.setAttribute('aria-expanded', 'false'); item.classList.remove('open');
  if (refocus) item.focus();
}

// ---------- print and export (export.js, loaded on first use) ----------
const canZip = () => !S.fileShare; // the owner, or a folder share (read or edit)
const tokQ = () => (S.token ? '&s=' + encodeURIComponent(S.token) : '');
let exportP = null;
const exportMod = () => (exportP ??= import('./export.js').catch(e => { exportP = null; throw e; }));
function saveUrl(url, name) {
  const a = el('a', { href: url, download: name, hidden: true });
  document.body.append(a); a.click(); a.remove();
}
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  saveUrl(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
// a toast with a spinner while something takes a moment; done() removes it
function busyToast(msg) {
  const t = el('div.toast.busy', { role: 'status' }, el('span.toast-spin', { 'aria-hidden': 'true' }), el('span', { text: msg }));
  U.toasts.append(t);
  return { done() { t.remove(); } };
}
// The page laid out for paper (see print.css): the title as an h1, and the editor's printMode
// (toggles and callouts open, properties as a list, light diagrams). On for "Print…" and for a
// print from the browser menu (beforeprint); off again on afterprint.
let printing = false;
function printPrep(on) {
  if (on === printing) return;
  printing = on;
  if (on) {
    closePop();
    if (U.ptitle && cur) U.ptitle.textContent = cur.file ? base(cur.path) : (U.title.value.trim() || stem(base(cur.path)));
    if (editor && cur && !cur.file) editor.printMode(true);
  } else if (editor) editor.printMode(false);
}
window.addEventListener('beforeprint', () => { if (S.started && cur) printPrep(true); });
window.addEventListener('afterprint', () => printPrep(false));
const EXPORT = {
  toast, toastErr, busyToast, prepare: printPrep, prepared: () => printing,
  editor: () => (cur && !cur.file ? editor : null),
  title: () => (cur ? (U.title.value.trim() && !cur.file ? U.title.value.trim() : stem(base(cur.path))) : 'Untitled'),
  notePath: () => (cur ? cur.path : ''),
  text: () => (editor ? editor.markdown() : ''),
  makeViewer: host => HIST.makeViewer(host),
  resolve: (raw, kind) => FILES.resolve(raw, kind),
  isPath: p => S.nodes.has(p),
  save: saveBlob,
};
async function printPage(pdf) {
  if (!cur || cur.file || !editor) return;
  try { (await exportMod()).print(EXPORT, { pdf }); } catch (e) { toastErr(e, 'Couldn’t open printing.'); }
}
async function exportHtml() {
  if (!cur || cur.file || !editor) return;
  try { await (await exportMod()).exportHtml(EXPORT); } catch (e) { toastErr(e, 'Couldn’t export this page.'); }
}
// The note's file exactly as it is on the server (not re-serialized), named by the server.
async function exportMarkdown() {
  if (!cur || cur.file) return;
  const c = cur;
  await flush();
  if (c !== cur) return;
  if (c.dirty || c.conflict) return toast('This page has changes that aren’t saved yet. Save them first, then export.', 'err');
  try { await api('GET', '/api/note/version?path=' + encodeURIComponent(c.path)); } catch (e) { return toastErr(e); }
  saveUrl('/api/file?path=' + encodeURIComponent(c.path) + '&download=1' + tokQ(), safeFileName(stem(base(c.path)), 'md'));
}
async function exportZip(path) {
  const q = 'path=' + encodeURIComponent(path) + tokQ();
  let info;
  try { info = await api('GET', '/api/export/zip?check=1&' + q); } catch (e) { return toastErr(e); }
  saveUrl('/api/export/zip?' + q, safeFileName(info.name, 'zip'));
  toast(`Downloading “${info.name}.zip” · ${info.files} file${info.files === 1 ? '' : 's'} · ${fmtSize(info.bytes)}`);
}
function pageMenu(anchor) {
  if (!cur) return;
  const items = cur.file ? [
    ...(U.baseSrc ? [[U.baseSrc.on ? 'Show the table' : 'Show source (YAML)', () => U.baseSrc.toggle()]] : []),
    ['Download', () => download(cur.path)],
  ] : [
    ['Print…', () => printPage(false)],
    { label: 'Export', sub: [['Markdown (.md)', exportMarkdown], ['HTML (.html)', exportHtml], ['PDF', () => printPage(true)]] },
  ];
  if (!cur.file && alterAt(cur.path) && manageIn(parentOf(cur.path))) {
    const p = cur.path, lead = isLead(p);
    items.unshift(['New page inside', () => lead ? createNote(parentOf(p)) : pageInside(p)], null);
  }
  if (!cur.file && canDup(cur.path)) { const p = cur.path; items.unshift(['Duplicate', () => duplicateNote(p)]); }
  if (!cur.file && editAt(cur.path) && editor && !editor.ro && editor.doc?.frontmatter == null) items.unshift(['Add property', () => editor.addProperty()]);
  const fav = favItem(cur.path);
  if (fav) items.unshift(fav, null);
  openMenu(items, anchor, null, 'page-menu');
  // a right-aligned menu under the button, like the help popover
  if (pop && pop.anchor === anchor) {
    const r = anchor.getBoundingClientRect(), m = pop.el;
    m.style.left = Math.max(edges().l, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - edges().r)) + 'px';
  }
}
function rootItems() {
  const items = [];
  if (manageIn(S.home)) items.push(['New page', () => createNote(S.home)], ['New folder', () => createFolder(S.home)], ['New database', () => createDatabase(S.home)], ['New journal', () => createJournal(S.home)], ['Upload files…', () => pickUpload(S.home)], null);
  if (canZip() && !(S.person && !S.items.length)) items.push([S.person ? 'Export everything (.zip)' : S.token ? 'Export folder (.zip)' : 'Export all notes (.zip)', () => exportZip('')]);
  if (S.canShare) items.push(['Share all notes…', () => shareDialog('', true)]);
  return tidyItems(items);
}

function itemMenu(n, anchor, at) {
  const items = [];
  if (n.dir && manageIn(n.path)) items.push(['New page inside', () => createNote(n.path)], ['New folder inside', () => createFolder(n.path)], ['New database inside', () => createDatabase(n.path)], ['New journal inside', () => createJournal(n.path)], ['Upload files…', () => pickUpload(n.path)], null);
  else if (!n.dir && isNote(n) && alterAt(n.path) && manageIn(parentOf(n.path))) items.push(['New page inside', () => pageInside(n.path)], null);
  if (isFile(n)) items.push(['Download', () => download(n.path)]);
  if (n.dir && canZip()) items.push(['Export folder (.zip)', () => exportZip(n.path)], null);
  if (alterAt(n.path)) items.push(['Rename', () => renameInline(n)]);
  if (!n.dir && canDup(n.path)) items.push(['Duplicate', () => duplicateNote(n.path)]);
  const fav = favItem(n.path); if (fav) items.push(fav);
  if (n.dir) items.push(...lockItems(n));
  if (canShareAt(n.path)) items.push(['Share…', () => shareDialog(n.path, n.dir)]);
  if (alterAt(n.path)) items.push(null, ['Move to trash', () => del(n), 'danger']);
  openMenu(items, anchor, at);
}

const MD_SHORTCUTS = [
  ['#', 'Heading 1'], ['##', 'Heading 2'], ['###', 'Heading 3'], ['- or *', 'Bulleted list'], ['1.', 'Numbered list'],
  ['[]', 'To-do'], ['[x]', 'Done to-do'], ['>', 'Toggle'], ['"', 'Quote'], ['---', 'Divider'], ['```', 'Code block'],
  ['```mermaid ↵', 'Diagram'], ['| a | b | ↵', 'Table'],
];
const KEYS = [
  [MOD + 'B', 'Bold'], [MOD + 'I', 'Italic'], [MOD + 'E', 'Inline code'], [MOD + 'K', 'Link'], ['[[', 'Link to a page'], ['@', 'Mention a person, a date or a reminder'], [MOD + (isMac ? '⇧M' : 'Shift+M'), 'Comment on the selection'], [MOD + (isMac ? '⇧S' : 'Shift+S'), 'Strikethrough'], [MOD + (isMac ? '⇧H' : 'Shift+H'), 'Highlight'],
  [MOD + (isMac ? '↵' : 'Enter'), 'Toggle to-do'], ['Tab / ' + (isMac ? '⇧Tab' : 'Shift+Tab'), 'Indent / outdent'],
  [MOD + (isMac ? '⇧↑ / ⌘⇧↓' : 'Shift+↑ / ↓'), 'Table: insert a row above / below'], [isMac ? '⇧F10' : 'Shift+F10', 'Table menu (or right-click a cell)'],
  ['Esc', 'Leave code block'], [MOD + 'S', 'Save now'],
];
const NAV_KEYS = [
  [MOD + 'P', 'Jump to a note'], [MOD + (isMac ? '⇧F' : 'Shift+F'), 'Search all notes'],
];
function helpPop(anchor) {
  if (pop && pop.anchor === anchor) return closePop();
  closePop();
  const tbl = rows => el('dl.keys', {}, rows.map(([k, d]) => [el('dt', {}, el('kbd', { text: k })), el('dd', { text: d })]));
  const p = el('div.menu.help-pop', { role: 'dialog', 'aria-label': 'Keyboard shortcuts' },
    el('h3', { text: 'Type at the start of a line, then space' }), tbl(MD_SHORTCUTS),
    el('div.keys-hw', {}, el('h3', { text: 'Keys' }), tbl(KEYS),
      el('h3', { text: 'Find' }), tbl(NAV_KEYS)));
  p.addEventListener('keydown', e => { if (e.key === 'Escape') { closePop(); anchor.focus(); } });
  placePop(p, anchor);
  // right-align to the button
  const r = anchor.getBoundingClientRect();
  p.style.left = Math.max(edges().l, Math.min(r.right - p.offsetWidth, innerWidth - p.offsetWidth - edges().r)) + 'px';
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

// In-app confirm (instead of the browser's confirm()): says what the button does,
// Enter confirms, Esc or Cancel declines. Resolves true/false.
function askConfirm({ title, body, ok, cancel = 'Cancel', danger = false }) {
  return new Promise(res => {
    let yes = false;
    const okBtn = el('button.btn' + (danger ? '.danger-solid' : '.primary'), { type: 'button', text: ok, onclick: () => { yes = true; d.close(); } });
    const d = modal(title, el('p.confirm-text', { text: body }),
      el('div.confirm-actions', {}, el('button.btn', { type: 'button', text: cancel, onclick: () => d.close() }), okBtn));
    d.classList.add('dlg-confirm');
    d.addEventListener('close', () => res(yes));
    okBtn.focus();
  });
}

// Two kinds of share:
//  - a person ("recipient"): one link per person, holding any number of items (pages, folders,
//    files), each with its own permission. The link never changes; revoking it ends everything.
//  - "anyone with the link": a one-off link to a single item (the original kind; `name` is null).
const shareUrl = s => location.origin + '/s/' + s.token;
const permText = p => (p === 'edit' ? 'Can edit' : 'Can view');
const PERMS = [['read', 'Can view'], ['edit', 'Can edit']];
const EXPIRY = [['0', 'Never expires'], ['1', 'Expires in 1 day'], ['7', 'Expires in 7 days'], ['30', 'Expires in 30 days']];
const expiresIn = days => (+days ? Math.floor(Date.now() / 1000) + +days * 86400 : null);
// what an item of `path` may be given: attachments are view-only (there's nothing to edit in one)
const kindOf = (path, isDir) => (isDir ? 'folder' : isNotePath(path) ? 'page' : 'file');
// a user's paths start with "My notes/": what they share is always theirs, so names leave it out
const ownPath = p => (S.user && S.home && String(p).startsWith(S.home + '/') ? String(p).slice(S.home.length + 1) : p);
const itemName = (path, isDir) => (path === '' ? 'All notes' : isDir ? ownPath(path) : isNotePath(path) ? stem(ownPath(path)) : ownPath(path));

function expiryText(s) {
  if (!s.expires_at) return 'No expiry';
  const ms = s.expires_at * 1000;
  if (ms < Date.now()) return 'Expired';
  return 'Expires ' + new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

async function copyText(text) {
  try {
    if (!navigator.clipboard || !window.isSecureContext) throw 0;
    await navigator.clipboard.writeText(text); return true;
  } catch {
    const t = el('textarea', { 'aria-hidden': 'true' }); t.value = text;
    t.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    (document.querySelector('dialog[open]') || document.body).append(t); t.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch {}
    t.remove(); return ok;
  }
}
async function copyLink(inp, btn) {
  const done = t => { btn.textContent = t; setTimeout(() => { btn.textContent = 'Copy'; }, 1600); };
  if (await copyText(inp.value)) return done('Copied');
  inp.focus(); inp.select();
  done('Press ' + MOD + 'C');
}
const linkField = s => {
  const inp = el('input.link-url', { type: 'text', readOnly: true, value: shareUrl(s), 'aria-label': isPerson(s) ? s.name + '’s link' : 'Share link', onfocus: e => e.target.select() });
  const copy = el('button.btn.small', { type: 'button', text: 'Copy', onclick: () => copyLink(inp, copy) });
  return { inp, copy };
};
const avatar = name => (String(name || '').trim()
  ? el('span.avatar', { 'aria-hidden': 'true', text: [...String(name).trim()][0].toUpperCase() })
  : el('span.avatar.anon', { 'aria-hidden': 'true', html: I.user }));
// A labelled form field: the label above, an optional hint below (tied to the input for screen readers).
let fldSeq = 0;
// `wrap` (optional) holds the input with something beside it (a Generate button, say).
function field(text, input, hint, wrap) {
  const id = 'fld' + (++fldSeq);
  input.id = input.id || id;
  if (hint) input.setAttribute('aria-describedby', id + '-h');
  return el('div.fld', {}, el('label.fld-l', { for: input.id, text }), wrap || input, hint && el('span.fld-h', { id: id + '-h', text: hint }));
}

function revokeBtn(s, refresh) {
  return el('button.btn.small.ghost.danger', {
    type: 'button', text: 'Revoke', onclick: async () => {
      const ok = isPerson(s)
        ? await askConfirm({ title: `Revoke ${s.name}’s link?`, body: `${s.name} loses access to everything on it straight away. This can’t be undone; to share with ${s.name} again you’d send a new link.`, ok: 'Revoke link', danger: true })
        : await askConfirm({ title: 'Revoke this link?', body: 'Anyone using it loses access straight away. This can’t be undone, but you can create a new link.', ok: 'Revoke link', danger: true });
      if (!ok) return;
      try { await api('POST', '/api/shares/delete', { token: s.token }); refresh(); } catch (e) { toastErr(e); }
    },
  });
}

// An "anyone with the link" link (and today's links, from before people).
function linkRow(s, refresh, withPath) {
  const { inp, copy } = linkField(s);
  const expired = s.expires_at && s.expires_at * 1000 < Date.now();
  const it = sharesItems(s)[0] || { path: s.path, is_dir: s.is_dir };
  return el('div.link' + (expired ? '.expired' : ''), {},
    withPath && el('div.link-path', {}, el('span.ico', { html: nodeIcon({ path: it.path, dir: it.is_dir }) }), el('span', { text: itemName(it.path, it.is_dir) })),
    el('div.link-meta', {},
      el('span.badge' + (s.perm === 'edit' ? '.edit' : ''), { text: permText(s.perm) }),
      el('span', { text: expiryText(s) }),
      s.has_password && el('span.locked', { title: 'Password protected' }, el('span', { html: I.lock }), 'Password')),
    el('div.link-actions', {}, inp, copy, revokeBtn(s, refresh)));
}

async function editItems(s, body) { return api('POST', '/api/shares/items', { token: s.token, ...body }); }
// Remove one item from a person's link; the toast can put it back.
async function removeItem(s, it, refresh) {
  try { await editItems(s, { remove: [it.path] }); } catch (e) { return toastErr(e); }
  await refresh();
  toast(`Stopped sharing “${itemName(it.path, it.is_dir)}” with ${s.name}`, null, {
    label: 'Undo', run: async () => { try { await editItems(s, { add: [{ path: it.path, perm: it.perm }] }); await refresh(); } catch (e) { toastErr(e); } },
  });
}
function itemPerm(s, it, refresh) {
  const file = kindOf(it.path, it.is_dir) === 'file';
  const dd = dropdown(file ? [['read', 'Can view']] : PERMS, { value: file ? 'read' : it.perm, label: 'Access for ' + s.name, disabled: file, cls: 'dd-sm' });
  if (file) dd.title = 'Files are view-only';
  dd.addEventListener('change', async () => {
    try { await editItems(s, { set: [{ path: it.path, perm: dd.value }] }); it.perm = dd.value; }
    catch (e) { dd.value = it.perm; toastErr(e); }
  });
  return dd;
}

// "New person…": name, default access, expiry and password, then the link to send.
// `path` (optional) is added as the first item. done(share) after creating.
function newPersonForm({ path = null, isDir = false, onCancel, onDone }) {
  const file = path != null && kindOf(path, isDir) === 'file';
  const name = el('input', { type: 'text', placeholder: 'Their name, e.g. Maja', maxlength: '60', required: true, autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Name' });
  const perm = dropdown(file ? [['read', 'Can view']] : PERMS, { label: path == null ? 'Default access' : 'Access', disabled: file });
  const exp = dropdown(EXPIRY, { label: 'Expiry' });
  const pw = el('input', { type: 'password', placeholder: 'Password (optional)', autocomplete: 'new-password', 'aria-label': 'Link password (optional)' });
  const err = el('p.err.np-err', { role: 'alert' });
  const ok = el('button.btn.primary', { type: 'submit', text: 'Create link' });
  const f = el('form.np', {
    onsubmit: async e => {
      e.preventDefault();
      const n = name.value.trim();
      if (!n) { err.textContent = 'Give the person a name.'; return name.focus(); }
      ok.disabled = true; err.textContent = '';
      try {
        const s = await api('POST', '/api/shares', { name: n, perm: perm.value, expires_at: expiresIn(exp.value), password: pw.value || null, items: path == null ? [] : [{ path, perm: perm.value }] });
        f.replaceWith(personCreated(s, onDone));
      } catch (x) { err.textContent = x.message; ok.disabled = false; }
    },
  },
  el('div.np-title', {}, el('strong', { text: 'New person' }), el('span.muted', { text: 'They get their own link. Anything you share with them later shows up there.' })),
  name, el('div.np-row', {}, perm, exp), pw, err,
  el('div.np-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: () => onCancel && onCancel() }), ok));
  setTimeout(() => name.focus());
  return f;
}
function personCreated(s, onDone) {
  const { inp, copy } = linkField(s);
  const box = el('div.np.np-done', {},
    el('div.np-title', {}, el('strong', { text: s.name + '’s link' }), el('span.muted', { text: `Send this to ${s.name}. It stays the same as you share more with them.` })),
    el('div.link-actions', {}, inp, copy),
    el('div.np-actions', {}, el('button.btn.primary', { type: 'button', text: 'Done', onclick: () => onDone && onDone(s) })));
  setTimeout(() => copyLink(inp, copy));
  return box;
}

// People with an account here, picked by their exact username (never from a list of accounts):
// type it, press Enter or Add, confirm the name it belongs to, pick the access, Share.
// People you've shared with before are suggested as you type. done(share) after sharing.
let recentP = null;
const recentPeople = () => (recentP ??= api('GET', '/api/people/recent').then(r => (Array.isArray(r) ? r : []), () => { recentP = null; return []; }));
let sugSeq = 0;
function addPeople({ path, isDir, has, onDone }) {
  const file = kindOf(path, isDir) === 'file';
  const lid = 'sug' + (++sugSeq);
  const inp = el('input.ap-input', {
    type: 'text', placeholder: 'Add people by username', maxlength: '40', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false',
    role: 'combobox', 'aria-label': 'Username', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': lid,
  });
  const addBtn = el('button.btn', { type: 'submit', text: 'Add' });
  const sug = el('div.menu.ap-sug', { id: lid, role: 'listbox', 'aria-label': 'People you’ve shared with', hidden: true });
  const err = el('p.err.ap-err', { role: 'alert' });
  const confirmHost = el('div.add-host');
  let recent = [], active = -1, busy = false;
  recentPeople().then(r => { recent = r; });
  const self = (S.me && S.me.username) || '';
  const opts = () => [...sug.querySelectorAll('.ap-opt')];
  function setActive(i) {
    const o = opts();
    active = o.length ? (i + o.length) % o.length : -1;
    o.forEach((b, j) => b.setAttribute('aria-selected', String(j === active)));
    if (active >= 0) { inp.setAttribute('aria-activedescendant', o[active].id); o[active].scrollIntoView({ block: 'nearest' }); }
    else inp.removeAttribute('aria-activedescendant');
  }
  function hideSug() { sug.hidden = true; inp.setAttribute('aria-expanded', 'false'); inp.removeAttribute('aria-activedescendant'); active = -1; }
  function showSug() {
    const list = suggestPeople(recent, inp.value, has(), self);
    if (!list.length || confirmHost.firstChild) return hideSug();
    fill(sug, el('div.ap-sug-h', { text: 'People you’ve shared with', 'aria-hidden': 'true' }),
      list.map((p, i) => el('button.menu-item.ap-opt', {
        type: 'button', role: 'option', id: lid + '-' + i, tabindex: '-1', 'aria-selected': 'false',
        onmousedown: e => e.preventDefault(), onclick: () => { hideSug(); confirm(p); },
      }, avatar(p.name || p.username), el('span.ap-opt-m', {}, el('span.ap-opt-n', { text: p.name || p.username }), el('span.ap-opt-u', { text: '@' + p.username })))));
    sug.hidden = false; inp.setAttribute('aria-expanded', 'true'); active = -1;
  }
  inp.addEventListener('input', () => {
    const c = usernameClean(inp.value);
    if (c !== inp.value) inp.value = c;
    err.textContent = '';
    showSug();
  });
  // suggestions on a click or tap (not when the dialog focuses the field for you)
  inp.addEventListener('click', () => sug.hidden && showSug());
  inp.addEventListener('blur', () => setTimeout(hideSug, 120));
  inp.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (sug.hidden) showSug();
      if (!sug.hidden) { e.preventDefault(); setActive(active + (e.key === 'ArrowDown' ? 1 : -1)); }
    } else if (e.key === 'Escape' && !sug.hidden) { e.preventDefault(); e.stopPropagation(); hideSug(); }
    else if (e.key === 'Enter' && !sug.hidden && active >= 0) { e.preventDefault(); opts()[active].click(); }
  });
  // Enter or Add: look the username up, then confirm who it is
  async function lookup() {
    const u = usernameClean(inp.value);
    hideSug();
    if (!u) { err.textContent = 'Type their username.'; return inp.focus(); }
    if (u === self) { err.textContent = 'That’s you. Type someone else’s username.'; return inp.focus(); }
    const known = (recent || []).find(p => p.username === u);
    if (known) return confirm(known);
    busy = true; addBtn.disabled = true; err.textContent = '';
    try {
      const r = await api('POST', '/api/users/lookup', { username: u });
      if (!r || !r.exists) { err.textContent = 'No account with that username. Check the spelling with them.'; inp.focus(); inp.select(); return; }
      if (r.username && r.username === self) { err.textContent = 'That’s you. Type someone else’s username.'; return inp.focus(); }
      confirm({ username: r.username || u, name: r.name || r.username || u });
    } catch (x) {
      err.textContent = x.status === 429 ? 'Too many lookups. Wait a minute, then try again.' : x.message;
    } finally { busy = false; addBtn.disabled = false; }
  }
  // Who it is, the access to give, Share.
  function confirm(p) {
    err.textContent = '';
    if (has().includes(p.username)) { err.textContent = `${p.name || '@' + p.username} can already open this. Change their access above.`; return inp.focus(); }
    const perm = dropdown(file ? [['read', 'Can view']] : PERMS, { label: 'Access for ' + (p.name || p.username), disabled: file, cls: 'dd-sm' });
    if (file) perm.title = 'Files are view-only';
    const ok = el('button.btn.primary.small', { type: 'button', text: 'Share' });
    const cancel = iconBtn('close', 'Cancel', () => reset(true), '.person-x');
    ok.addEventListener('click', async () => {
      ok.disabled = true;
      try {
        const s = await api('POST', '/api/shares', { to_username: p.username, perm: perm.value, items: [{ path, perm: perm.value }] });
        recentP = null;
        reset(false);
        toast(`Shared with ${p.name || '@' + p.username}`);
        onDone && onDone(s);
      } catch (x) {
        ok.disabled = false;
        err.textContent = x.status === 404 ? 'No account with that username. Check the spelling with them.' : x.message;
      }
    });
    fill(confirmHost, el('div.person.ap-confirm', { role: 'group', 'aria-label': 'Share with ' + (p.name || p.username) },
      avatar(p.name || p.username),
      el('div.person-main', {}, el('span.person-name', { text: p.name || p.username }), el('span.person-sub', { text: '@' + p.username })),
      perm, ok, cancel));
    form.hidden = true;
    setTimeout(() => ok.focus());
  }
  function reset(focus) {
    fill(confirmHost); form.hidden = false; inp.value = ''; err.textContent = '';
    if (focus) inp.focus();
  }
  const form = el('form.ap-form', { onsubmit: e => { e.preventDefault(); if (!busy) lookup(); } },
    el('div.ap-field', {}, el('span.ap-at', { html: I.user }), inp, sug), addBtn);
  return el('div.ap', {}, form, confirmHost, err);
}

function shareDialog(path, isDir) {
  if (!canShareAt(path)) return toast(NOT_YOURS + '.');
  const what = kindOf(path, isDir), file = what === 'file';
  const people = el('div.people', {}, el('p.muted', { text: 'Loading…' }));
  const addHost = el('div.add-host');
  const list = el('div.links');
  let all = [], rows = [];
  const refresh = async () => {
    try {
      // GET /api/shares/for: the caller's shares that include this item or a folder above it
      let found;
      try { found = await api('GET', '/api/shares/for?path=' + encodeURIComponent(path)); }
      catch (e) { if (e.status !== 404 && e.status !== 405) throw e; found = null; }
      all = await api('GET', '/api/shares');
      setShared(all);
      rows = (found || all).filter(s => (isPerson(s) || isAccount(s)) && grantFor(s, path));
      // accounts first, then person links; by name
      rows.sort((a, b) => isPerson(a) - isPerson(b) || (isAccount(a) ? acctOf(a).name : a.name).localeCompare(isAccount(b) ? acctOf(b).name : b.name));
      fill(people, rows.length ? rows.map(s => personRow(s)) : el('p.muted.people-empty', { text: 'Only you can see this ' + what + '.' }));
      renderAdd();
      const links = all.filter(s => shareKind(s) === 'link' && (sharesItems(s)[0] || {}).path === path).sort((a, b) => b.created_at - a.created_at);
      fill(list, links.length ? links.map(s => linkRow(s, refresh)) : el('p.muted', { text: 'Anyone with a link can open this ' + what + ' without an account.' }));
      return links;
    } catch (e) { fill(people, el('p.err', { text: e.message })); return []; }
  };
  function personRow(s) {
    const it = grantFor(s, path), direct = it.path === path, acct = isAccount(s);
    const name = acct ? acctOf(s).name : s.name;
    const copy = acct ? el('span.person-gap', { 'aria-hidden': 'true' })
      : iconBtn('link', 'Copy ' + s.name + '’s link', async () => { toast(await copyText(shareUrl(s)) ? `Copied ${s.name}’s link` : 'Couldn’t copy the link', null); });
    const n = sharesItems(s).length;
    const sub = !direct ? 'Through “' + itemName(it.path, true) + '”'
      : acct ? '@' + acctOf(s).username
      : [n + ' item' + (n === 1 ? '' : 's') + ' on their link', s.has_password && 'Password', s.expires_at && expiryText(s)].filter(Boolean).join(' · ');
    return el('div.person' + (s.expires_at && s.expires_at * 1000 < Date.now() ? '.expired' : ''), {},
      avatar(name),
      el('div.person-main', {}, el('span.person-name', {}, el('span', { text: name }), !acct && el('span.person-kind', { text: 'Link' })), el('span.person-sub', { text: sub })),
      copy,
      direct ? itemPerm(s, it, refresh) : el('span.person-perm', { text: permText(it.perm), title: 'Change it on “' + itemName(it.path, true) + '”' }),
      direct ? iconBtn('close', 'Stop sharing with ' + name, () => removeItem(s, it, refresh), '.person-x') : el('span.person-x'));
  }
  // usernames with access to this item itself (a folder above can still be shared on top)
  const direct = () => rows.filter(s => isAccount(s) && grantFor(s, path).path === path).map(s => acctOf(s).username);
  const ap = addPeople({ path, isDir, has: direct, onDone: () => refresh() });
  function renderAdd() {
    if (addHost.querySelector('.np')) return; // the new-person form is open
    const has = new Set(rows.filter(s => isPerson(s) && grantFor(s, path).path === path).map(s => s.token));
    const others = all.filter(s => isPerson(s) && !has.has(s.token)).sort((a, b) => a.name.localeCompare(b.name));
    const n = s => sharesItems(s).length;
    const add = dropdown([...others.map(s => [s.token, s.name, n(s) ? n(s) + ' item' + (n(s) === 1 ? '' : 's') : 'Nothing yet']), ...(others.length ? [null] : []), ['new', 'New person link…']],
      { placeholder: others.length ? 'Add to someone’s link…' : 'Share with a personal link…', label: 'Add to a person’s link', cls: 'dd-add' });
    add.addEventListener('change', async () => {
      const v = add.value; add.value = null;
      if (v === 'new') return openNew();
      const s = all.find(x => x.token === v); if (!s) return;
      try {
        await editItems(s, { add: [{ path, ...(file ? { perm: 'read' } : {}) }] });
        await refresh();
        toast(`Shared with ${s.name}`, null, { label: 'Copy link', run: async () => toast(await copyText(shareUrl(s)) ? `Copied ${s.name}’s link` : 'Couldn’t copy the link') });
      } catch (e) { toastErr(e); }
    });
    fill(addHost, el('div.pl-add', {}, el('span.pl-or', { text: 'No account? Send a personal link' }), add));
  }
  function openNew() {
    fill(addHost, newPersonForm({ path, isDir, onCancel: () => { fill(addHost); refresh(); }, onDone: () => { fill(addHost); refresh(); } }));
  }
  // anyone with the link: today's one-off links
  const perm = dropdown(file ? [['read', 'Can view']] : PERMS, { label: 'Permission', disabled: file });
  const exp = dropdown(EXPIRY, { label: 'Expiry' });
  const pw = el('input', { type: 'password', placeholder: 'Password (optional)', autocomplete: 'new-password', 'aria-label': 'Link password (optional)' });
  const btn = el('button.btn.primary', { type: 'submit', text: 'Create link' });
  const form = el('form.share-form', {
    hidden: true,
    onsubmit: async e => {
      e.preventDefault(); btn.disabled = true;
      try {
        const s = await api('POST', '/api/shares', { path, perm: perm.value, expires_at: expiresIn(exp.value), password: pw.value || null });
        pw.value = ''; form.hidden = true; more.hidden = false;
        await refresh();
        const row = [...list.querySelectorAll('.link-url')].find(i => i.value.endsWith('/s/' + s.token));
        if (row) copyLink(row, row.nextSibling);
      } catch (x) { toastErr(x); }
      btn.disabled = false;
    },
  }, perm, exp, pw, el('button.btn', { type: 'button', text: 'Cancel', onclick: () => { form.hidden = true; more.hidden = false; } }), btn);
  const more = el('button.btn.small.new-link', { type: 'button', onclick: () => { form.hidden = false; more.hidden = true; perm.focus(); } }, el('span', { html: I.plus }), 'New link');
  const d = modal('Share “' + label(path, isDir) + '”',
    el('h3.first', { text: 'People with access' }), people, ap, addHost,
    el('h3', {}, el('span', { text: 'Anyone with the link' }), more), list, form);
  d.classList.add('dlg-share');
  refresh();
  setTimeout(() => { const i = d.querySelector('.ap-input'); if (i && !coarse()) i.focus(); });
}

// The Sharing page: everything you share, nothing anyone else does. People with an account first,
// then personal links, then one-off links.
function sharedLinks() {
  const accts = el('div.pcards', {}, el('p.muted', { text: 'Loading…' }));
  const people = el('div.pcards');
  const list = el('div.links');
  const newHost = el('div.add-host');
  const refresh = async () => {
    try {
      const all = await api('GET', '/api/shares');
      setShared(all);
      const as = all.filter(isAccount).sort((a, b) => acctOf(a).name.localeCompare(acctOf(b).name));
      const ps = all.filter(isPerson).sort((a, b) => a.name.localeCompare(b.name));
      const ls = all.filter(s => shareKind(s) === 'link').sort((a, b) => b.created_at - a.created_at);
      fill(accts, as.length ? as.map(s => accountCard(s, refresh, d)) : el('p.muted', { text: 'Share a page or folder with someone who has an account here: open Share and type their username.' }));
      fill(people, ps.length ? ps.map(s => personCard(s, refresh, d)) : el('p.muted', { text: 'For someone without an account: give them their own link, then add pages and folders to it from Share.' }));
      fill(list, ls.length ? ls.map(s => linkRow(s, refresh, true)) : el('p.muted', { text: 'No links. Use Share on a page or folder to create one anyone can open.' }));
    } catch (e) { fill(accts, el('p.err', { text: e.message })); }
  };
  const newBtn = el('button.btn.small.new-link', {
    type: 'button',
    onclick: () => { newBtn.hidden = true; fill(newHost, newPersonForm({ onCancel: () => { fill(newHost); newBtn.hidden = false; }, onDone: () => { fill(newHost); newBtn.hidden = false; refresh(); } })); },
  }, el('span', { html: I.plus }), 'New person');
  const d = modal('Sharing',
    el('h3.first', { text: 'People' }), accts,
    el('h3', {}, el('span', { text: 'Personal links' }), newBtn), newHost, people,
    el('h3', { text: 'Links' }), list,
    S.canShare && el('div.dlg-foot', {}, el('button.btn.small', { type: 'button', text: 'Share all notes…', onclick: () => { d.close(); shareDialog('', true); } })));
  d.classList.add('dlg-share', 'dlg-wide');
  refresh();
}

// The items of one share on the Sharing page, each with its access and ×.
function shareItems(s, refresh, dlg, name) {
  const items = sharesItems(s);
  const open = it => { dlg.close(); it.is_dir ? (it.path ? revealFolder(it.path) : null) : setHash(it.path); };
  return items.length
    ? el('div.pc-items', { role: 'list' }, items.map(it => el('div.pc-item', { role: 'listitem' },
      el('span.ico', { html: nodeIcon({ path: it.path, dir: it.is_dir }) }),
      el('button.pc-path', { type: 'button', title: 'Open ' + itemName(it.path, it.is_dir), onclick: () => open(it) },
        // the folder it's in shrinks first, so the name stays readable
        parentOf(ownPath(it.path)) && el('span.pc-dir', { text: parentOf(ownPath(it.path)) + '/' }), el('span.pc-name', { text: it.path === '' ? 'All notes' : label(it.path, it.is_dir) })),
      itemPerm(s, it, refresh),
      iconBtn('close', 'Stop sharing “' + itemName(it.path, it.is_dir) + '” with ' + name, () => removeItem(s, it, refresh), '.person-x'))))
    : el('p.muted.pc-empty', { text: `Nothing shared with ${name} right now.` });
}
// One account you share with: who, their items, and Remove (stop sharing everything with them).
function accountCard(s, refresh, dlg) {
  const { name, username } = acctOf(s);
  const n = sharesItems(s).length;
  const remove = el('button.btn.small.ghost.danger', {
    type: 'button', text: 'Remove', onclick: async () => {
      if (!await askConfirm({ title: `Stop sharing with ${name}?`, body: `${name} loses access to all ${n === 1 ? 'of it' : n + ' items'} straight away. To share with them again, use Share and type @${username}.`, ok: 'Stop sharing', danger: true })) return;
      try { await api('POST', '/api/shares/delete', { token: s.token }); toast(`Stopped sharing with ${name}`); refresh(); } catch (e) { toastErr(e); }
    },
  });
  return el('section.pcard', { 'aria-label': name },
    el('div.pc-head', {}, avatar(name),
      el('div.person-main', {}, el('span.person-name', { text: name }),
        el('span.person-sub', { text: '@' + username + ' · ' + n + ' item' + (n === 1 ? '' : 's') })),
      remove),
    shareItems(s, refresh, dlg, name));
}

// One person on the Shared links page: their link, settings (⋯) and items.
function personCard(s, refresh, dlg) {
  const { inp, copy } = linkField(s);
  const expired = s.expires_at && s.expires_at * 1000 < Date.now();
  const nameEl = el('span.person-name', { text: s.name });
  const update = async body => { try { await api('POST', '/api/shares/update', { token: s.token, ...body }); await refresh(); } catch (e) { toastErr(e); } };
  const rename = () => {
    const i = el('input.rename.pc-rename', { type: 'text', value: s.name, maxlength: '60', 'aria-label': 'Name', spellcheck: 'false' });
    let done = false;
    const fin = ok => { if (done) return; done = true; const v = i.value.trim(); if (ok && v && v !== s.name) update({ name: v }); else i.replaceWith(nameEl); };
    i.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); fin(true); } else if (e.key === 'Escape') { e.preventDefault(); fin(false); } });
    i.addEventListener('blur', () => fin(true));
    nameEl.replaceWith(i); i.focus(); i.select();
  };
  const menuBtn = el('button.more.pc-more', { type: 'button', title: 'Settings', 'aria-label': 'Settings for ' + s.name + '’s link', 'aria-haspopup': 'menu', html: I.more });
  menuBtn.onclick = () => openMenu([
    ['Rename…', rename],
    { label: 'Default access', sub: PERMS.map(([v, t]) => [t, () => v !== s.perm && update({ perm: v })]) },
    { label: 'Expiry', sub: EXPIRY.map(([v, t]) => [t, () => update({ expires_at: expiresIn(v) })]) },
    [s.has_password ? 'Change password…' : 'Set password…', () => askPassword(s, update)],
    s.has_password && ['Remove password', () => update({ password: '' })],
  ].filter(Boolean), menuBtn);
  return el('section.pcard' + (expired ? '.expired' : ''), { 'aria-label': s.name },
    el('div.pc-head', {}, avatar(s.name),
      el('div.person-main', {}, nameEl,
        el('span.person-sub', {}, el('span', { text: permText(s.perm) + ' by default' }), el('span', { text: ' · ' + expiryText(s) }),
          s.has_password && el('span.locked', { title: 'Password protected' }, ' · ', el('span', { html: I.lock }), 'Password'))),
      menuBtn),
    el('div.link-actions', {}, inp, copy, revokeBtn(s, refresh)),
    shareItems(s, refresh, dlg, s.name));
}
function askPassword(s, update) {
  const pw = el('input', { type: 'password', placeholder: 'New password', autocomplete: 'new-password', required: true, 'aria-label': 'New password' });
  const ok = el('button.btn.primary', { type: 'submit', text: 'Save' });
  const d = modal('Password for ' + s.name + '’s link',
    el('form.stack', { onsubmit: async e => { e.preventDefault(); if (!pw.value) return; ok.disabled = true; await update({ password: pw.value }); d.close(); } },
      el('p.confirm-text', { text: `${s.name} needs it to open the link.` }), pw,
      el('div.confirm-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: () => d.close() }), ok)));
  d.classList.add('dlg-confirm');
  setTimeout(() => pw.focus());
}

async function logout() {
  await flush();
  try { await api('POST', '/api/logout'); } catch {}
  offForget();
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
// "/Page": a new page inside the open one, linked where the slash was, then opened to be named. The
// link goes in first (with the new page's final path), then the open page becomes a page with
// subpages if it isn't one yet (Idea.md -> Idea/Idea.md), then the new page is created.
async function newSubpage(insert) {
  if (!cur || cur.file || !editAt(cur.path) || !manageIn(parentOf(cur.path))) return toast('You can’t add pages here.', 'err');
  const was = cur.path, lead = isLead(was), dir = lead ? parentOf(was) : join(parentOf(was), stem(base(was)));
  // a name no other page has, so the link is just [[Untitled 3]] and follows a rename as is
  const names = new Set([...S.nodes.values()].filter(n => !n.dir).map(n => base(n.path).toLowerCase()));
  let name = 'Untitled';
  for (let i = 2; names.has(name.toLowerCase() + '.md'); i++) name = 'Untitled ' + i;
  const path = join(dir, name + '.md');
  if (!insert(name)) return;
  try {
    await flush();
    if (!lead) {
      if (!S.nodes.get(dir)?.dir) await api('POST', '/api/folder', { path: dir });
      if (!(await move(was, join(dir, base(was))))) return;
    }
    await api('POST', '/api/note', { path });
    toggleDir(dir, true);
    await loadTree(); propsChanged();
    await openNote(path);
    if (cur && cur.path === path) { U.title.focus(); U.title.select(); }
  } catch (e) { toastErr(e); }
}
// Open a relative link to another page; false lets the caller open it as a URL.
function followLink(href) {
  if (!href || /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return false;
  if (href.startsWith('#')) return true;
  const p = resolveHref(cur ? cur.path : '', href), n = p && (S.nodes.get(p) || S.nodes.get(p + '.md'));
  if (n && !n.dir) setHash(n.path); // a note, or an attachment for the viewer
  else { const e = S.refs.byRaw.get(href.replace(/[?#].*$/s, '')); e && e.path ? openAttachment(e.path) : toast(missingMsg(), 'err'); }
  return true;
}
// A link to a note this visitor can't see looks the same as a missing one (no leaks either way).
const missingMsg = () => (S.person ? 'That page isn’t available here.' : 'That page doesn’t exist anymore.');
function followWiki(target) {
  const all = [...S.nodes.values()].filter(n => !n.dir).map(n => n.path);
  const from = cur ? cur.path : '';
  const p = resolveWikilink(target, all.filter(isNotePath), from) || resolveAnyWikilink(target, all, from);
  const e = !p && S.refs.byRaw.get(cleanRaw(target, 'wiki'));
  if (p) setHash(p); else if (e && e.path) openAttachment(e.path); else toast(missingMsg(), 'err');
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
  if (document.activeElement === U.title) await commitTitle(); // a rename typed here is this page's
  await flush();
  if (seq !== openSeq) return;
  if (cur && cur.dirty && !await askConfirm({ title: 'Discard unsaved changes?', body: 'Your latest changes to this page couldn’t be saved. If you open another page now, they’re lost.', ok: 'Discard changes', danger: true })) { setHash(cur.path, true); return; }
  let r;
  // Embeds resolve from /api/refs, so fetch them alongside the note and fill
  // the cache before editor.load().
  const refsP = fetchRefs(path);
  // who can be mentioned, so "@sam" shows by name from the first drawing (not waited for long)
  const peopleP = loadPeople(path);
  try { r = await api('GET', '/api/note?path=' + encodeURIComponent(path)); await refsP; await Promise.race([peopleP, new Promise(ok => setTimeout(ok, 600))]); offNote(path, r.content, r.version); }
  catch (e) {
    if (seq !== openSeq) return;
    const copy = e.status === 0 && offGet('n:' + path, null);
    if (copy) r = { content: copy.content, version: copy.version }; // offline: this device's copy
    else {
      if (e.status === 404 || e.status === 400) { toast('That page doesn’t exist anymore.', 'err'); cur ? setHash(cur.path, true) : closeNote(); }
      else if (e.status === 0 && offOn()) { toast('This page isn’t on this device yet. Open it once while online.', 'err'); if (cur) setHash(cur.path, true); }
      else if (e.status === 423) { if (cur) setHash(cur.path, true); if (await askUnlock(lockedAt(e))) openNote(path, opt); }
      else toastErr(e);
      return;
    }
  }
  if (seq !== openSeq || !editor) return;
  clearTimeout(saveTimer);
  cur = { path, version: r.version, dirty: false, seq: 0, conflict: false, force: false, saved: '' };
  leaveTrash();
  U.page.hidden = false; U.empty.hidden = true; U.viewer.hidden = true; U.viewer.replaceChildren();
  if (S.person || S.inRoot) applyPerms(path); // before load: the editor draws once, in the right mode
  loading = true;
  editor.propFields = new Map(); editor.propDb = null; // this page's database and its columns come with refreshFields()
  try { editor.load(r.content); cur.saved = editor.markdown(); } finally { loading = false; }
  refreshFields();
  updateHeader(); hideBanner(); setStatus('');
  setHash(path, opt.replace); lsSet('last', path); addRecent(path);
  expandTo(path); markActive(); revealActive(); closeSide();
  U.scroll.scrollTop = 0;
  histCall('noteChanged');
  CM.pageOpened(CMT, path);
}

function updateHeader() {
  if (!cur) return;
  // a database (a base in its own folder) is called by its name, like its sidebar row
  const t = cur.file && !isLead(cur.path) ? base(cur.path) : base(cur.path).replace(/\.(md|base)$/i, '');
  // the title field belongs to one page: a new page replaces its text even while it has the cursor
  if (!cur.file && (document.activeElement !== U.title || U.title.dataset.path !== cur.path)) { U.title.value = t; U.title.dataset.path = cur.path; }
  paintDaybar();
  document.title = S.fileShare && (S.rootFile || !cur.file) ? t : t + ' · ' + (S.token ? shareTitle() : 'Burrow');
  if (U.shareBtn) U.shareBtn.disabled = false;
  if (U.histBtn) U.histBtn.hidden = !!cur.file || !histAt(cur.path);
  if (U.pageBtn) U.pageBtn.hidden = false;
  updateShareBtn();
  const parts = cur.path.split('/');
  const crumbs = [];
  // a folder share starts at its folder; a person share's paths already start at the item
  if (S.token && !S.fileShare && !S.person) crumbs.push({ text: S.info.name, dir: '' });
  // A page share reaches its files only through the page: lead back to it.
  if (S.fileShare && cur.file && !S.rootFile && S.tree[0]) crumbs.push({ text: stem(base(S.tree[0].path)), go: S.tree[0].path });
  else parts.slice(0, isLead(cur.path) ? -2 : -1).forEach((p, i) => {
    const dir = parts.slice(0, i + 1).join('/'), lead = leadOf(S.nodes.get(dir));
    crumbs.push(lead ? { text: p, go: lead.path } : { text: !i && p === S.inRoot && !S.token ? 'Shared with you' : p, dir });
  });
  crumbs.push(t);
  U.crumbs.replaceChildren(...crumbs.flatMap((c, i) => [...(i ? [el('span.sep', { text: '/' })] : []),
    typeof c !== 'object' ? el('span.crumb' + (i === crumbs.length - 1 ? '.last' : ''), { text: c })
      : c.go ? el('a.crumb.back', { href: '#/' + encPath(c.go), text: c.text })
        : el('button.crumb.crumb-dir', { type: 'button', text: c.text, title: 'Pages in ' + c.text, 'aria-haspopup': 'menu',
          onclick: e => openMenu(crumbItems(c.dir), e.currentTarget, null, 'crumb-menu') })]));
  markActive();
}

// A folder in the header path opens a menu of what's in it: pages open, subfolders list theirs one
// level deeper, and "Show in sidebar" reveals the folder in the tree.
function crumbItems(dir, depth = 0) {
  const kids = dir === '' ? S.tree : S.nodes.get(dir)?.children || [];
  const name = n => n.dir || !isNotePath(n.path) ? base(n.path) : stem(base(n.path));
  const items = kids.map(n => n.dir
    ? depth < 1 && n.children?.length ? { label: name(n), sub: crumbItems(n.path, depth + 1) } : [name(n), () => revealFolder(n.path)]
    : [name(n), () => setHash(n.path), cur && n.path === cur.path ? 'is-current' : null]);
  return dir === '' ? items : [['Show in sidebar', () => revealFolder(dir), 'crumb-reveal'], null, ...items];
}

function setStatus(text, kind) {
  if (!U.status) return;
  U.status.textContent = text;
  U.status.className = 'status' + (kind ? ' ' + kind : '');
}

function onChange() {
  if (!loading) CM.changed();
  if (loading || !cur || !editAt(cur.path)) return;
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
  if (!c || !c.dirty || c.conflict || !editAt(c.path) || !editor) return;
  if (S.moving) { clearTimeout(saveTimer); saveTimer = setTimeout(save, 300); return; }
  const seq = c.seq, content = editor.markdown();
  if (content === c.saved && !c.force) { c.dirty = false; setStatus(''); return; }
  setStatus('Saving…');
  try {
    const r = await api('PUT', '/api/note', { path: c.path, content, version: c.force ? null : c.version });
    const fmChanged = fmHead(c.saved) !== fmHead(content), before = c.saved;
    c.version = r.version; c.force = false; c.saved = content;
    offNote(c.path, content, r.version); offDone(c.path);
    if (c === cur) dbLinesGone(c.path, before, content);
    fmChanged ? propsChanged() : (PROPS.at = 0);
    if (c === cur) { refsAfterSave(c); histCall('saved'); }
    headingsAfterSave(c.path, before, content);
    if (c.seq === seq) { c.dirty = false; if (c === cur) setStatus('Saved'); }
    else { clearTimeout(saveTimer); saveTimer = setTimeout(save, 700); }
  } catch (e) {
    if (c !== cur) return;
    if (e.status === 409) { c.conflict = true; setStatus('Not saved', 'err'); banner(e.message === 'deleted' ? 'deleted' : 'conflict'); }
    else if (e.status === 401) setStatus('Not saved', 'err');
    else if (e.status === 403) { setStatus('Read only', 'err'); toastErr(e, 'You don’t have permission to edit this page.'); }
    else if (e.status === 423) {
      // its folder locked itself again (15 minutes idle) or was locked elsewhere: the password, then the save
      setStatus('Locked · not saved', 'err');
      if (!S.unlocking) { S.unlocking = true; const ok = await askUnlock(lockedAt(e)); S.unlocking = false; if (ok && c === cur) { clearTimeout(saveTimer); saveTimer = setTimeout(save, 0); } }
    }
    else if (e.status === 0 && offOn()) {
      // offline: kept on this device (surviving a closed app) and sent when the server is back
      offQueue(c.path, content, c.version);
      c.saved = content;
      if (c.seq === seq) { c.dirty = false; setStatus('Saved on this device'); }
      else { clearTimeout(saveTimer); saveTimer = setTimeout(save, 700); }
    }
    else { setStatus('Save failed · retrying', 'err'); clearTimeout(saveTimer); saveTimer = setTimeout(save, 5000); }
  }
}

// New embeds get their URLs (a page share's only way to files) once saved.
let refsSaveSeq = 0;
async function refsAfterSave(c) {
  const seq = ++refsSaveSeq, before = refsKey();
  await fetchRefs(c.path);
  if (seq !== refsSaveSeq || c !== cur || refsKey() === before || !editor) return;
  for (const m of ['refreshEmbeds', 'renderEmbeds', 'rerenderEmbeds']) if (typeof editor[m] === 'function') { editor[m](); break; }
}

async function flush() {
  await flushSynced();
  await sendHeadRen();
  clearTimeout(saveTimer);
  if (saveP) await saveP.catch(() => {});
  if (cur && cur.dirty && !cur.conflict) await save();
}

async function reloadNote() {
  const c = cur; if (!c) return;
  let r;
  try { [r] = await Promise.all([api('GET', '/api/note?path=' + encodeURIComponent(c.path)), fetchRefs(c.path)]); }
  catch (e) { if (e.status === 404) { toast('This page was deleted elsewhere.', 'err'); closeNote(); loadTree().catch(() => {}); } else toastErr(e); return; }
  if (c !== cur) return;
  const top = U.scroll.scrollTop;
  loading = true;
  try { editor.load(r.content); c.saved = editor.markdown(); } finally { loading = false; }
  Object.assign(c, { version: r.version, dirty: false, conflict: false, force: false });
  hideBanner(); setStatus('');
  U.scroll.scrollTop = top;
  histCall('noteChanged');
  CM.changed();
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
  if (document.visibilityState !== 'visible' || !cur || cur.file || cur.dirty || cur.conflict || saveP || S.moving) return;
  const c = cur;
  try {
    const r = await api('GET', '/api/note/version?path=' + encodeURIComponent(c.path));
    if (c !== cur || c.dirty || r.version === c.version) return;
    editorFocused() ? banner('update') : reloadNote();
  } catch (e) { if (e.status === 404 && c === cur && !c.dirty) banner('deleted'); }
}

// ---------- attachments: refs + files provider ----------
// /api/refs answers how the open page's embeds resolve (with share-aware URLs).
// Until it exists, or for links typed after load, resolve from the ?all=1 tree.
function setRefs(path, list) {
  const byRaw = new Map();
  for (const e of list) {
    if (!e || e.raw == null) continue;
    let d; try { d = decodeURIComponent(e.raw); } catch { d = e.raw; }
    // Keyed by the link form too (`target`: wiki|href): the same text can resolve differently.
    for (const k of [e.raw, d, ...(e.target ? [e.target + ':' + e.raw, e.target + ':' + d] : [])]) if (!byRaw.has(k)) byRaw.set(k, e);
  }
  S.refs = { path, list, byRaw };
}
async function fetchRefs(path) {
  if (S.refsApi === false) return setRefs(path, []);
  try {
    const list = await api('GET', '/api/refs?path=' + encodeURIComponent(path));
    S.refsApi = true;
    setRefs(path, Array.isArray(list) ? list : []);
  } catch (e) {
    // Not deployed yet (404 without a JSON error) → stop asking; anything else: keep trying.
    if (e.status === 404 && e.message !== 'not found' && S.refsApi !== true) S.refsApi = false;
    setRefs(path, []);
  }
}
const refsKey = () => JSON.stringify(S.refs.list.map(e => [e.raw, e.kind, e.path, e.url]));
// The open page's embeds may point at something that moved or went away.
async function refsChanged() {
  if (!cur || cur.file || !editor) return;
  const before = refsKey();
  await fetchRefs(cur.path);
  if (refsKey() === before || !cur || cur.dirty || saveP || cur.conflict) return;
  // only what the embeds point at changed: redraw them in place, keeping the caret and undo history
  // (a reload would start a fresh history, so an undo couldn't reach back past it)
  editor.refreshEmbeds();
}
function treeFile(path) {
  const n = S.nodes.get(path);
  if (!n || n.dir) return null;
  const note = isNotePath(path);
  return { url: note ? '#/' + encPath(path) : fileUrl(path), name: base(path), mime: n.mime || (note ? 'text/markdown' : null), path, kind: note ? 'note' : 'file', size: n.size };
}
function resolveFromTree(raw, kind) {
  if (!raw || S.fileShare) return null; // a page share sees no tree beyond its page
  if (kind === 'href') {
    let p = resolveHref(cur ? cur.path : '', raw);
    if (p && !S.nodes.has(p) && S.nodes.has(p + '.md')) p += '.md';
    return p ? treeFile(p) : null;
  }
  const paths = [];
  for (const n of S.nodes.values()) if (!n.dir) paths.push(n.path);
  const p = resolveAnyWikilink(raw, paths, cur ? cur.path : '');
  return p ? treeFile(p) : null;
}
const cleanRaw = (raw, kind) => kind === 'href' ? String(raw).replace(/[?#].*$/s, '') : String(raw).split('|')[0].split('#')[0].trim();
// Obsidian writes the bare name when it's unique, the vault path otherwise.
function wikiTarget(path) {
  const name = base(path), low = name.toLowerCase();
  let n = 0;
  for (const x of S.nodes.values()) if (!x.dir && base(x.path).toLowerCase() === low) n++;
  return n > 1 ? path : name;
}

const FILES = {
  resolve(raw, kind) {
    const r = cleanRaw(raw, kind);
    const m = S.refs.byRaw, k = kind === 'href' ? 'href:' : 'wiki:';
    const e = S.refs.path && cur && S.refs.path === cur.path ? m.get(k + r) || m.get(k + raw) || m.get(r) || m.get(String(raw)) : null;
    if (e && e.kind === 'note' && e.path != null) {
      const p = isNotePath(e.path) ? e.path : e.path + '.md';
      return { url: '#/' + encPath(p), name: e.name || stem(base(p)), mime: 'text/markdown', path: p, kind: 'note' };
    }
    if (e && e.kind === 'file') {
      // No URL: outside what this visitor may see. That's the real target, so it's missing.
      if (!e.url) return null;
      const n = e.path ? S.nodes.get(e.path) : null;
      // A page share has no paths for its files; its raw target stands in (files.open takes it).
      return { url: e.url, name: e.name || base(e.path || r), mime: e.mime || (n && n.mime) || null, path: e.path ?? e.raw, kind: 'file', size: e.size ?? (n ? n.size : undefined) };
    }
    // Typed after load, uploaded since, or not on this page's refs yet.
    return resolveFromTree(r, kind);
  },
  async upload(file) {
    if (!FILES.canUpload) { const e = new Error('You can’t add files here.'); e.status = 403; throw e; }
    const dir = parentOf(cur.path);
    const r = await uploadRaw(file, dir, null);
    try { await loadTree(); } catch {}
    return { raw: wikiTarget(r.path), name: r.name, mime: r.mime, path: r.path, size: r.size };
  },
  // Called as open(r.path ?? r.url, r) with the resolved embed.
  open(p, r) {
    if (r && r.kind === 'note' && r.path) return setHash(r.path);
    if (p && /^(\/api\/|[a-z][a-z0-9+.-]*:)/i.test(p)) {
      const e = S.refs.list.find(x => x && x.url === p);
      return e ? openAttachment(e.path ?? e.raw) : window.open(p, '_blank', 'noopener');
    }
    openAttachment(p);
  },
  get canUpload() { return !!(S.started && cur && !cur.file && manageIn(parentOf(cur.path))); },
  renderBase(host, o) {
    // a database shows its name above the table, opening it in full
    if (o.path && isLead(o.path) && !o.sub) host.before(el('a.bv-dbtitle', { href: '#/' + encPath(o.path), text: base(parentOf(o.path)), contenteditable: 'false', onclick: e => { e.preventDefault(); setHash(o.path); } }));
    mountBase(host, { path: o.path, ref: o.target, thisPath: cur && !cur.file ? cur.path : o.path, viewName: o.sub, embed: true });
  },
  refresh() { return cur && !cur.file ? fetchRefs(cur.path) : Promise.resolve(); },
  renderSynced(host, o) { mountSynced(host, o); },
  // a synced block's latest text: part `sub` of the page (a block or section), or the whole page (Unsync copies it in)
  async syncedText(path, sub = null) {
    await flushSynced();
    const live = [...SYNCED].find(m => m.path === path && m.sub === sub && m.ed && m.loaded && !m.ro);
    if (live) return live.ed.markdown();
    const page = path === cur?.path && editor ? editor.markdown() : (await api('GET', '/api/note?path=' + encodeURIComponent(path))).content;
    return sub ? partMarkdown(page, sub) : page;
  },
};

// ---------- synced blocks ----------
// A synced block is a block written on one page and shown on others: the original gets an Obsidian block
// id ("Anna Berg ^contact", or "^budget" on the line after a table), and other pages show it with
// ![[Trip#^contact]] on a line of its own. A heading's section (![[Trip#Who to call]]) and a whole page
// (![[Trip]]) work the same way. Each copy on screen is an editor of that block inside the page's
// editor; what's typed there is put back into the original page, in place of that block only. Obsidian
// shows the same embeds.
const SYNCED = new Set(); // mounted: {host, path, sub, ed, ro, version, dirty, timer, saving, loaded}
const SYNC_CACHE = new Map(); // path -> {content, version}: the page's last known text, so a re-render shows it at once
const SYNC_Q = new Map(); // path -> the save to it in progress (saves to one page go one after another)
const syncPart = (m, page) => (m.sub ? partMarkdown(page, m.sub) : page);
// ![[Page#^id]] or ![[Page#Heading]] for a part of the open page ("Copy as synced block")
const syncRef = sub => (cur && !cur.file ? '![[' + makePageLink({ path: cur.path }).wikilink + '#' + sub + ']]' : null);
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
async function sendHeadRen() {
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
function headingsAfterSave(path, before, after) {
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
async function flushSynced() {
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
function mountSynced(host, { path, sub = null, readOnly }) {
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

function openAttachment(path) {
  if (!path) return;
  if (S.nodes.has(path) || refByPath(path)) return setHash(path);
  const e = S.refs.byRaw.get(path); // a raw target, as written
  if (e && e.path) setHash(e.path);
  else if (e && e.url) window.open(e.url, '_blank', 'noopener');
}
const refByPath = p => S.refs.list.find(e => e && e.kind === 'file' && e.url && (e.path === p || (e.path == null && e.raw === p)));

// ---------- open by path: notes go to the editor, everything else to the viewer ----------
async function openPath(path, opt = {}) {
  if (!S.started) return;
  if (isNotePath(path) && !(S.rootFile && S.tree[0] && S.tree[0].path === path)) return openNote(path, opt);
  // A page share's attachments are only known through its page's refs.
  if (S.fileShare && !S.rootFile && !refByPath(path) && S.tree[0]) await fetchRefs(S.tree[0].path);
  return openFile(path, opt);
}

async function openFile(path, opt = {}) {
  if (cur && cur.path === path && !opt.force) { closeSide(); return; }
  const seq = ++openSeq;
  if (document.activeElement === U.title) await commitTitle(); // a rename typed here is this page's
  await flush();
  if (seq !== openSeq) return;
  if (cur && cur.dirty && !await askConfirm({ title: 'Discard unsaved changes?', body: 'Your latest changes to this page couldn’t be saved. If you open another page now, they’re lost.', ok: 'Discard changes', danger: true })) { setHash(cur.path, true); return; }
  const n = S.nodes.get(path), ref = refByPath(path);
  // inside a locked folder (not in the tree until it's open): ask for its password
  const L = (!n || n.dir) && !ref ? lockOf(path) : null;
  if (L && L.lock === 'locked') { if (cur) setHash(cur.path, true); if (await askUnlock(L.path)) openFile(path, opt); return; }
  if ((!n || n.dir) && !ref) {
    toast('That file doesn’t exist anymore.', 'err');
    cur ? setHash(cur.path, true) : closeNote();
    return;
  }
  clearTimeout(saveTimer);
  cur = { path, file: true, dirty: false, conflict: false };
  leaveTrash();
  if (S.person || S.inRoot) applyPerms(path);
  U.page.hidden = true; U.empty.hidden = true; U.viewer.hidden = false;
  hideBanner(); setStatus('');
  renderViewer();
  updateHeader();
  histCall('noteChanged');
  CM.pageOpened(CMT, null);
  setHash(path, opt.replace); lsSet('last', path); addRecent(path);
  expandTo(path); markActive(); revealActive(); closeSide();
  U.scroll.scrollTop = 0;
}

function fileInfo(path) {
  const n = S.nodes.get(path), ref = refByPath(path);
  const name = (ref && ref.name) || base(path);
  return { path, name, url: ref && ref.url ? ref.url : fileUrl(path), mime: (n && n.mime) || (ref && ref.mime) || null, size: n ? n.size : ref && ref.size != null ? ref.size : null };
}

function download(path) {
  const f = fileInfo(path);
  const a = el('a', { href: f.url, download: f.name, hidden: true });
  document.body.append(a); a.click(); a.remove();
}

const MAX_PREVIEW = 1024 * 1024;
function renderViewer() {
  if (!cur || !cur.file) return;
  const f = fileInfo(cur.path), kind = fileKind(f.name, f.mime);
  const meta = [typeLabel(f.name), fmtSize(f.size)].filter(Boolean).join(' · ');
  const dl = el('a.btn.small', { href: f.url, download: f.name }, el('span', { html: I.download }), 'Download');
  // a database (a base in a folder of its own name) opens like a page: its name as an editable title;
  // Source and Download are in the page's ⋯ menu
  const db = kind === 'base' && isLead(f.path);
  let head;
  if (db) {
    const dir = parentOf(f.path), name = base(dir);
    const t = el('input.title.db-title', { type: 'text', value: name, 'aria-label': 'Database name', spellcheck: 'false', readOnly: !alterAt(dir) });
    let busy = false;
    const commit = async () => {
      if (busy || !cur || cur.path !== f.path) return;
      const v = cleanName(t.value);
      if (!v || v === name) { t.value = name; return; }
      busy = true;
      if (!(await renameLead(f.path, v))) t.value = name;
      busy = false;
    };
    t.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); commit().then(() => t.blur()); } else if (e.key === 'Escape') { t.value = name; t.blur(); } });
    t.addEventListener('blur', commit);
    head = el('header.fv-head.fv-db', {}, t);
  } else head = el('header.fv-head', {},
    el('span.fv-ico', { html: I[KIND_ICON[kind]] }),
    el('div.fv-titles', {}, el('h1.fv-name', { text: f.name, title: f.name }), el('p.fv-meta', { text: meta })),
    kind !== 'file' && kind !== 'epub' && dl);
  U.baseSrc = null;
  let body;
  if (kind === 'image') {
    const img = el('img', { src: f.url, alt: f.name, decoding: 'async' });
    body = el('div.fv-img', { title: 'Click to zoom' }, img);
    const fit = () => body.classList.toggle('can-zoom', img.naturalWidth > img.clientWidth + 1 || img.naturalHeight > img.clientHeight + 1 || body.classList.contains('zoomed'));
    img.addEventListener('load', fit);
    img.addEventListener('error', () => body.replaceWith(fileCard(f, 'This image couldn’t be loaded.')));
    img.addEventListener('click', () => { if (!body.classList.contains('can-zoom')) return; body.classList.toggle('zoomed'); body.title = body.classList.contains('zoomed') ? 'Click to fit' : 'Click to zoom'; });
  } else if (kind === 'pdf') {
    body = el('iframe.fv-pdf', { src: f.url, title: f.name });
  } else if (kind === 'audio') {
    body = el('div.fv-media', {}, el('audio', { src: f.url, controls: true, preload: 'metadata' }));
  } else if (kind === 'video') {
    body = el('div.fv-media', {}, el('video', { src: f.url, controls: true, preload: 'metadata', playsinline: true }));
  } else if (kind === 'base' && !(f.size != null && f.size > MAX_PREVIEW)) {
    body = el('div.fv-base');
    const src = el('button.btn.small.fv-src', { type: 'button', text: 'Source', 'aria-pressed': 'false', title: 'Show the YAML source' });
    U.baseSrc = { on: false, toggle() { this.on = !this.on; src.setAttribute('aria-pressed', String(this.on)); showBase(body, f, this.on); } };
    src.onclick = () => U.baseSrc.toggle();
    if (!db) head.insertBefore(src, dl);
    showBase(body, f, false);
  } else if (kind === 'text' || kind === 'base') {
    if (f.size != null && f.size > MAX_PREVIEW) body = fileCard(f, 'This file is too large to preview.');
    else {
      const pre = el('pre.fv-text', { 'aria-busy': 'true' }, el('span.muted', { text: 'Loading…' }));
      body = pre;
      const want = cur;
      fetch(f.url, { credentials: 'same-origin' }).then(async r => {
        if (!r.ok) throw new Error(r.status === 404 ? 'This file doesn’t exist anymore.' : 'Couldn’t load this file.');
        const t = await r.text();
        if (cur !== want) return;
        pre.removeAttribute('aria-busy');
        pre.textContent = t.length > MAX_PREVIEW ? t.slice(0, MAX_PREVIEW) + '\n…' : t;
        if (!t) pre.replaceChildren(el('span.muted', { text: 'This file is empty.' }));
      }).catch(e => { if (cur === want) pre.replaceWith(fileCard(f, e.message)); });
    }
  } else {
    body = fileCard(f, kind === 'epub' ? 'EPUB books open in a reader app. Download it to read.' : 'This file can’t be previewed here.');
  }
  U.viewer.className = 'viewer kind-' + kind;
  fill(U.viewer, head, body);
}
function fileCard(f, msg) {
  return el('div.fv-card', {},
    el('span.fv-card-ico', { html: I[KIND_ICON[fileKind(f.name, f.mime)]] }),
    el('p.fv-card-name', { text: f.name }),
    el('p.muted', { text: msg }),
    el('a.btn.primary', { href: f.url, download: f.name }, el('span', { html: I.download }), 'Download' + (f.size != null ? ' · ' + fmtSize(f.size) : '')));
}

// ---------- bases: data provider ----------
// /api/props rows are cached (same array until something changes) and shared by every view.
const PROPS = { p: null, at: 0, json: '', rows: null, subs: new Set() };
const fmHead = t => (splitFrontmatter(t || '') || '');
let basesP = null;
const basesMod = () => (basesP ??= import('./bases-view.js'));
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
function propsChanged() {
  PROPS.at = 0;
  JOURNALS.clear(); // a base may have become (or stopped being) a journal
  for (const f of [...PROPS.subs]) f();
}
const allPaths = () => S.paths || (S.paths = [...S.nodes.values()].filter(n => !n.dir).map(n => n.path));
const textVer = new Map();
async function baseText(path) {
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
}
// Row templates: the pages in a database's Templates folder (Trips/Templates/Packing.md). A new row
// from one gets its text and properties, the view's own properties added where the template has none,
// with {{title}}, {{date}} and {{time}} filled in (as Obsidian's templates do).
const templatesIn = dir => (S.nodes.get(join(dir, 'Templates'))?.children || []).filter(n => isNote(n)).map(n => ({ path: n.path, name: stem(base(n.path)) }));
function fromTemplate(text, title) {
  const d = new Date(), p2 = n => String(n).padStart(2, '0');
  return text.replace(/\{\{\s*(title|date|time)\s*\}\}/gi, (_, k) => k.toLowerCase() === 'title' ? title
    : k.toLowerCase() === 'date' ? d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) : p2(d.getHours()) + ':' + p2(d.getMinutes()));
}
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
    await api('PUT', '/api/note', { path: r.path, content: withProps(fromTemplate(t.content, stem(base(r.path))), props), version: null });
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
    if (f.type === 'select' || f.type === 'multiselect') out.set(k, { type: f.type, options: f.options.map(o => ({ value: o.value, color: o.color })) });
  }
  return out;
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
// A change to many pages' front matter at once (a database's rows): f(frontmatter) -> new front
// matter, each page from its latest text, a few at a time. Every page gets its own history entry.
async function bulkFm(paths, f) {
  paths = [...new Set(paths)];
  const open = cur && !cur.file && paths.includes(cur.path) ? cur.path : null;
  if (open) await flush();
  let changed = 0, failed = 0;
  const one = async path => {
    for (let i = 0; i < 3; i++) {
      let r;
      try { r = await api('GET', '/api/note?path=' + encodeURIComponent(path)); } catch { failed++; return; }
      const fm = splitFrontmatter(r.content);
      const next = fm && f(fm);
      if (!fm || next === fm) return;
      try { await api('PUT', '/api/note', { path, content: next + r.content.slice(fm.length), version: r.version }); changed++; return; }
      catch (e) { if (e.status !== 409 || e.message === 'deleted') { failed++; return; } }
    }
    failed++;
  };
  const q = [...paths];
  await Promise.all(Array.from({ length: Math.min(6, q.length) }, async () => { while (q.length) await one(q.shift()); }));
  if (open && cur && cur.path === open && !cur.dirty) await reloadNote();
  propsChanged();
  return { changed, failed };
}
const rowsWord = n => n + (n === 1 ? ' row' : ' rows');
function bulkToast(r, what) {
  if (r.failed) toast(`${what} in ${rowsWord(r.changed)}; ${rowsWord(r.failed)} couldn’t be changed.`, 'err');
  else if (r.changed) toast(`${what} in ${rowsWord(r.changed)}.`);
}
// a database's rows (and its templates), for changes that apply to all of them
async function dbRowPaths(bp, dir) {
  const B = await import('./bases.js');
  const rows = (await propsRows()).filter(r => r.path?.startsWith(dir + '/') && B.dbRow(bp, r.path)).map(r => r.path);
  return rows.concat(templatesIn(dir).map(t => t.path));
}
// A property renamed or retyped in one place changes everywhere: the base (columns, sorts, filters,
// formulas) and the value in every row. `skip`: a page that makes the change itself (the open one).
async function renameRows(paths, from, to) {
  const r = await bulkFm(paths, fm => renameFm(fm, from, to));
  bulkToast(r, `Renamed “${from}” to “${to}”`);
}
async function retypeRows(paths, key, type) {
  if (!type || type === 'text' || type === 'relation') return;
  const r = await bulkFm(paths, fm => retypeFm(fm, key, type));
  bulkToast(r, `Converted “${key}”`);
}
async function removeRows(paths, key) {
  const r = await bulkFm(paths, fm => removeFm(fm, key));
  bulkToast(r, `Deleted “${key}”`);
}
// deleting a database's property is for every row: asks first (n: how many pages have it)
async function confirmRemove(key, name, n, used) {
  return askConfirm({
    title: `Delete “${key}” from every row?`,
    body: `It’s removed from ${n === 1 ? 'the 1 page' : `all ${n} pages`} of ${name} that have it, and from the table. Each page keeps it in its history.`
      + (used ? ' Filters or formulas that use it will see it as empty.' : ''),
    ok: 'Delete property', danger: true,
  });
}
// how many of `paths` have property `key`
async function countWith(paths, key) {
  const rows = await propsRows(), set = new Set(paths);
  return rows.filter(r => set.has(r.path) && typeof r.fm === 'string' && new RegExp('^' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*:', 'm').test(r.fm)).length;
}
// a property deleted inside a row's page: true when the page should drop it (asked, and the base
// and the other rows done)
async function removeColumn(bp, dir, key, skip) {
  try {
    const B = await import('./bases.js');
    const paths = await dbRowPaths(bp, dir), n = await countWith(paths, key);
    if (!await confirmRemove(key, base(dir), Math.max(n, 1), B.propUses(await baseText(bp), key))) return false;
    await editBaseFile(bp, t => B.removePropFromBase(t, key));
    await removeRows(paths.filter(p => p !== skip), key);
    return true;
  } catch (e) { toastErr(e); return false; }
  finally { propsChanged(); }
}
async function renameColumn(bp, dir, from, to, skip) {
  try {
    const { renamePropInBase } = await import('./bases.js');
    await editBaseFile(bp, t => renamePropInBase(t, from, to));
    await renameRows((await dbRowPaths(bp, dir)).filter(p => p !== skip), from, to);
  } catch (e) { toastErr(e); }
  propsChanged();
}
// properties put in a new order in one row: every row and template takes it (a row without some of them
// orders the ones it has). A few moves in a row make one change, a moment after the last.
const reorderWait = new Map();
function reorderColumns(bp, dir, keys, skip) {
  clearTimeout(reorderWait.get(bp));
  reorderWait.set(bp, setTimeout(async () => {
    reorderWait.delete(bp);
    try {
      const r = await bulkFm((await dbRowPaths(bp, dir)).filter(p => p !== skip), fm => orderFm(fm, keys));
      bulkToast(r, 'Reordered properties');
    } catch (e) { toastErr(e); }
    propsChanged();
  }, 1200));
}
async function setColumnType(bp, dir, key, type, skip) {
  try {
    const { editBase } = await import('./bases.js');
    await editBaseFile(bp, t => editBase(t, { type: 'property', id: key, key: 'type', value: type }));
    await retypeRows((await dbRowPaths(bp, dir)).filter(p => p !== skip), key, type);
  } catch (e) { toastErr(e); }
  propsChanged();
}
async function refreshFields() {
  const seq = ++fieldsSeq, path = cur && !cur.file ? cur.path : null;
  if (!path || !editor) return;
  let m = new Map();
  try { m = await dbFields(path); } catch {}
  const d = dbOf(path);
  const db = d && {
    name: base(d.dir),
    setType: editAt(d.bp) ? (k, t) => setColumnType(d.bp, d.dir, k, t, path) : null,
    rename: editAt(d.bp) ? (k, to) => renameColumn(d.bp, d.dir, k, to, path) : null,
    remove: editAt(d.bp) ? k => removeColumn(d.bp, d.dir, k, path) : null,
    reorder: keys => reorderColumns(d.bp, d.dir, keys, path),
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
function baseData(path) {
  return {
    ...BASE_DATA,
    createNote: manageIn(parentOf(path)) ? (folder, props, tpl) => { if (!manageIn(folder)) throw new Error('You can’t add pages there.'); return createBaseNote(folder, props, tpl); } : null,
    templates: () => templatesIn(parentOf(path)),
    // a column renamed or retyped from the table: every row the base sees, and its templates
    renameRows: editAt(path) ? (paths, from, to) => renameRows(paths.concat(templatesIn(parentOf(path)).map(t => t.path)), from, to) : null,
    retypeRows: editAt(path) ? (paths, key, type) => retypeRows(paths.concat(templatesIn(parentOf(path)).map(t => t.path)), key, type) : null,
    // a property column deleted from the table: asks, then out of every row (and template)
    removeRows: editAt(path) ? async (paths, key, used) => {
      const all = paths.concat(templatesIn(parentOf(path)).map(t => t.path));
      if (!await confirmRemove(key, base(path).replace(/\.base$/i, ''), Math.max(await countWith(all, key), 1), used)) return false;
      return () => removeRows(all, key);
    } : null,
    newDay: manageIn(parentOf(path)) ? tpl => newDay(parentOf(path), tpl) : null,
    deleteRow: S.canManage ? p => deleteRow(p) : null,
    duplicateRow: S.canManage ? p => duplicateNote(p, false) : null,
    newTemplate: manageIn(parentOf(path)) ? () => newTemplate(parentOf(path)) : null,
    rename: S.person ? null : S.canManage ? async (from, to) => { if (!(await move(from, to))) throw new Error('Couldn’t rename that note.'); } : null,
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
async function mountBase(host, o) {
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
function showBase(body, f, source) {
  if (!source) return mountBase(body, { path: f.path, thisPath: f.path, embed: false });
  const pre = el('pre.fv-text', {}, el('span.muted', { text: 'Loading…' }));
  body.classList.remove('bv'); body.replaceChildren(pre);
  baseText(f.path).then(t => { pre.textContent = t || ''; if (!t) pre.replaceChildren(el('span.muted', { text: 'This file is empty.' })); }, e => pre.replaceWith(fileCard(f, e.message)));
}

// ---------- uploads ----------
function uploadRaw(file, dir, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', '/api/upload?dir=' + encodeURIComponent(dir) + '&name=' + encodeURIComponent(file.name || 'file'));
    x.setRequestHeader('X-Requested-With', 'burrow');
    if (S.token) x.setRequestHeader('X-Burrow-Share', S.token);
    const t = file.type && !/^(multipart\/|application\/x-www-form-urlencoded)/i.test(file.type) ? file.type : 'application/octet-stream';
    x.setRequestHeader('Content-Type', t);
    if (onProgress) x.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    const fail = (status, msg) => { const e = new Error(msg); e.status = status; reject(e); };
    x.onload = () => {
      let d = null; try { d = JSON.parse(x.responseText); } catch {}
      if (x.status >= 200 && x.status < 300 && d && d.path) return resolve(d);
      if (x.status === 401 && S.started) authLost();
      if (x.status === 413) return fail(413, `“${file.name}” is larger than the upload limit.`);
      if (x.status === 403) return fail(403, 'You don’t have permission to add files here.');
      fail(x.status, (d && d.error) ? `Couldn’t upload “${file.name}”: ${d.error}` : `Couldn’t upload “${file.name}”.`);
    };
    x.onerror = () => fail(0, `Couldn’t upload “${file.name}”: the server didn’t respond.`);
    x.send(file);
  });
}

function progressToast() {
  const txt = el('span.toast-text'), bar = el('span.toast-bar', {}, el('span'));
  const t = el('div.toast.progress', { role: 'status' }, txt, bar);
  U.toasts.append(t);
  return {
    set(msg, frac) { txt.textContent = msg; bar.firstChild.style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + '%'; },
    done() { t.remove(); },
  };
}

let picker = null;
function pickUpload(dir) {
  if (!manageIn(dir)) return;
  if (picker) picker.remove();
  picker = el('input', { type: 'file', multiple: true, hidden: true, onchange: () => { const fs = [...picker.files]; picker.remove(); picker = null; if (fs.length) uploadFiles(fs, dir); } });
  document.body.append(picker);
  picker.click();
}

async function uploadFiles(files, dir) {
  if (!manageIn(dir) || !files.length) return;
  const p = progressToast(), done = [], total = files.reduce((a, f) => a + (f.size || 0), 0) || 1;
  let sent = 0;
  for (const [i, f] of files.entries()) {
    const label = files.length > 1 ? `Uploading ${i + 1} of ${files.length} · ${f.name}` : `Uploading “${f.name}”`;
    p.set(label, sent / total);
    try {
      done.push(await uploadRaw(f, dir, frac => p.set(label + ' · ' + Math.round(frac * 100) + '%', (sent + frac * f.size) / total)));
    } catch (e) {
      if (e.status !== 401) toast(e.message, 'err');
      if (e.status === 401 || e.status === 403) break;
    }
    sent += f.size || 0;
  }
  p.done();
  if (!done.length) return;
  if (dir) toggleDir(dir, true);
  try { await loadTree(); } catch (e) { toastErr(e); }
  const where = dir ? ` to “${base(dir)}”` : '';
  toast(done.length === 1 ? `Uploaded “${done[0].name}”${where}` : `Uploaded ${done.length} files${where}`);
  propsChanged();
  const r = done.length === 1 && rowFor(done[0].path);
  if (r) r.scrollIntoView({ block: 'nearest' });
  await refsChanged();
}
// Files dropped outside the tree or the editor would make the browser navigate away.
window.addEventListener('dragover', e => {
  if (e.defaultPrevented || !e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
  if (e.target.closest && e.target.closest('[contenteditable], .editor-host')) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'none';
});
window.addEventListener('drop', e => {
  if (e.defaultPrevented || !e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
  if (e.target.closest && e.target.closest('[contenteditable], .editor-host')) return;
  e.preventDefault();
});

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
// rename a page or database that is its folder's own (Idea/Idea.md, Trips/Trips.base) with its folder
async function renameLead(p, v) {
  const dir = parentOf(p), to = join(parentOf(dir), v);
  return await move(dir, to) && await move(join(to, base(p)), join(to, v + leadExt(p)));
}
function commitTitle() {
  if (titleP) return titleP;
  titleP = (async () => {
    // only ever the page the field was filled for: a blur after going to another page (Back, a link)
    // must not rename that one
    if (!cur || cur.file || U.title.readOnly || U.title.dataset.path !== cur.path) return;
    const old = stem(base(cur.path)), v = cleanName(U.title.value);
    if (!v) { U.title.value = old; return; }
    if (v === old) { U.title.value = old; return; }
    // a page with subpages: its folder and the page are renamed together
    const ok = isLead(cur.path) ? await renameLead(cur.path, v) : await move(cur.path, join(parentOf(cur.path), v + '.md'));
    U.title.value = ok ? v : old;
    if (ok && cur) U.title.dataset.path = cur.path;
  })().finally(() => { titleP = null; });
  return titleP;
}

// ---------- inbox (inbox.js): mentions and reminders; @mentions in pages ----------
const IBC = {
  el, I, api, toastErr, placePop, closePop, popEl: () => pop && pop.el,
  openPage: p => openPath(p),
  badge(n) {
    if (!U.inboxCount) return;
    U.inboxCount.hidden = !n; U.inboxCount.textContent = n > 99 ? '99+' : String(n);
    U.inboxBtn.setAttribute('aria-label', n ? `Inbox, ${n} unread` : 'Inbox');
  },
};
// Who can be mentioned on the open page (GET /api/people), and the names "@sam" is shown with. Names stay
// known from page to page (they rarely change), so a mention shows by name at once on the next page.
const PEOPLE = { list: [], names: new Map(), path: null };
function me() {
  if (!S.me) return null;
  const username = S.me.username || (owner() ? 'owner' : null);
  // named as others see them (an owner without a name is "Owner")
  return username ? { username, name: (S.me.name || '').trim() || (owner() ? 'Owner' : username) } : null;
}
async function loadPeople(path) {
  PEOPLE.path = path; PEOPLE.list = [];
  let r;
  try { r = await api('GET', '/api/people?path=' + encodeURIComponent(path)); } catch { return; }
  if (PEOPLE.path !== path) return;
  PEOPLE.list = r.people || [];
  const before = [...PEOPLE.names].join('|');
  const self = me();
  for (const p of [...PEOPLE.list, ...(self ? [self] : [])]) PEOPLE.names.set(p.username, p.name);
  // "@owner" always means the owner, whatever their username
  const o = PEOPLE.list.find(p => p.owner) || (owner() && self);
  if (o && o.username !== 'owner') PEOPLE.names.set('owner', o.name);
  setPeople([...PEOPLE.names].map(([username, name]) => ({ username, name })));
  // newly known names: show the page's mentions as names
  // newly known names, after the page was drawn: draw it again (the caret stays where it was)
  if ([...PEOPLE.names].join('|') !== before && editor && cur && cur.path === path && !loading && /(^|[^\w.@])@[a-z0-9]/.test(editor.markdown())) {
    const tok = editor.root.contains(document.activeElement) ? editor.saveRange() : null;
    editor.render();
    if (tok) editor.restoreRange(tok);
  }
}
// mentioned someone who can't see the page: offer to share it with them (they're notified once they can)
async function offerShare(p) {
  if (!p || p.access !== false || !cur) return;
  const path = cur.path, title = cur.title || path.replace(/^.*\//, '').replace(/\.md$/i, '');
  const ok = await askConfirm({ title: `Share with ${p.name}?`, body: `${p.name} can’t see “${title}”, so they won’t be notified. Share it with them (they can view it)?`, ok: 'Share', cancel: 'Not now' });
  if (!ok) return;
  try {
    await api('POST', '/api/shares', { to_username: p.username, perm: 'read', items: [{ path, perm: 'read' }] });
    p.access = true;
    toast(`Shared with ${p.name}`);
    // the page may have been saved before they could see it: flush, then tell them
    if (cur && cur.path === path && cur.dirty) await flush();
    api('POST', '/api/mention', { path, username: p.username }).catch(() => {});
  } catch (e) {
    toastErr(e, e && e.status === 403 ? `Only someone who can share “${title}” can give ${p.name} access.` : 'Couldn’t share it.');
  }
}

// ---------- comments (comments.js): threads on a page's text, in a panel at the right ----------
const CMT = {
  el, I, api, toastErr, confirm: o => askConfirm({ ...o, danger: true }),
  editor: () => (editor && cur && !cur.file ? editor : null), mount: () => U.shell, btn: () => U.cmtBtn,
};

// ---------- version history (history.js + .css, loaded on first open) ----------
let histP = null, histM = null;
function cssOnce(href) {
  return new Promise(res => {
    if (document.querySelector('link[href="' + href + '"]')) return res();
    const l = el('link', { rel: 'stylesheet', href });
    l.onload = l.onerror = res; document.head.append(l);
  });
}
const HIST = {
  el, I, api, toast, toastErr, flush,
  cur: () => cur, text: () => (editor && cur && !cur.file ? editor.markdown() : ''),
  reload: reloadNote, btn: () => U.histBtn, mount: () => U.shell,
  makeViewer: host => new Editor(host, { readOnly: true, files: FILES, links: { navigate: followLink, navigateWiki: followWiki } }),
};
function histCall(fn) { if (histM && histM.isOpen()) histM[fn](); }
function toggleHistory() {
  if (!cur || cur.file) return;
  histP ??= Promise.all([import('./history.js'), cssOnce(new URL('./history.css', import.meta.url).href)]).then(([m]) => (histM = m));
  histP.then(m => m.toggle(HIST), e => { histP = null; toastErr(e, 'Couldn’t open history.'); });
}

// ---------- trash (trash.js + .css, loaded on first open) ----------
// Routes (a segment starting with "." is never a valid note path, so they can't clash):
//   #/.trash                     the list
//   #/.trash/<id>                a trashed note or file
//   #/.trash/<id>/               a trashed folder's contents
//   #/.trash/<id>/<inner path>   a note inside a trashed folder
// Each segment is URI-encoded. trash.js moves between them with pushState.
const TRASH = '.trash';
function trashRoute() {
  const h = location.hash;
  if (!h.startsWith('#/' + TRASH)) return null;
  const rest = h.slice(2 + TRASH.length);
  if (rest && rest[0] !== '/') return null;
  const dec = v => { try { return decodeURIComponent(v); } catch { return v; } };
  const segs = rest.slice(1).split('/');
  if (!segs[0]) return { id: null };
  const id = dec(segs[0]);
  if (segs.length === 1) return { id };
  return { id, folder: true, inner: segs.slice(1).map(dec).join('/') || null };
}
let trashP = null, trashM = null;
const trashMod = () => (trashP ??= Promise.all([import('./trash.js'), cssOnce(new URL('./trash.css', import.meta.url).href)]).then(([m]) => (trashM = m), e => { trashP = null; throw e; }));
// GET /api/trash is {retention_days, items}; older servers answered with the bare list.
const trashItems = r => (Array.isArray(r) ? r : (r && Array.isArray(r.items) ? r.items : []));
async function trashCount(list) {
  if (!owner() || !U.trashCount) return;
  let n;
  try { n = trashItems(list || await api('GET', '/api/trash')).length; } catch { return; }
  if (!U.trashCount) return;
  U.trashCount.textContent = n ? String(n) : '';
  U.trashCount.hidden = !n;
  U.trashBtn.setAttribute('aria-label', n ? `Trash, ${n} item${n === 1 ? '' : 's'}` : 'Trash');
}
async function openTrash(route) {
  if (!S.started || !owner()) return;
  const seq = ++openSeq;
  if (document.activeElement === U.title) await commitTitle(); // a rename typed here is this page's
  await flush();
  if (seq !== openSeq) return;
  if (cur && cur.dirty && !await askConfirm({ title: 'Discard unsaved changes?', body: 'Your latest changes to this page couldn’t be saved. If you open another page now, they’re lost.', ok: 'Discard changes', danger: true })) { setHash(cur.path, true); return; }
  let m;
  try { m = await trashMod(); }
  catch (e) { toastErr(e, 'Couldn’t open the trash.'); if (cur) setHash(cur.path, true); return; }
  if (seq !== openSeq || !S.started) return;
  clearTimeout(saveTimer);
  cur = null;
  leaveSettings(); // Trash replaces Settings (Settings already closes Trash when it opens)
  histCall('close'); hideBanner(); setStatus('');
  U.page.hidden = true; U.viewer.hidden = true; U.viewer.replaceChildren(); U.empty.hidden = true;
  if (U.shareBtn) U.shareBtn.hidden = true; // nothing to share on the Trash page
  if (U.histBtn) U.histBtn.hidden = true;
  if (U.pageBtn) U.pageBtn.hidden = true; // nor to print or export
  trashCrumbs([{ text: 'Trash' }]);
  S.inTrash = true; U.trash.hidden = false;
  U.trashBtn.classList.add('active'); U.trashBtn.setAttribute('aria-current', 'page');
  // Opened from the sidebar: one new history entry for the list (no hashchange round trip).
  if (!route) { route = { id: null }; if (!trashRoute()) history.pushState(null, '', '#/' + TRASH); }
  markActive(); closeSide();
  U.scroll.scrollTop = 0;
  m.open(TRASH_CTX, U.trash, route);
}
function leaveTrash() {
  leaveSettings();
  if (!S.inTrash) return;
  S.inTrash = false;
  if (U.shareBtn) U.shareBtn.hidden = false;
  if (trashM) trashM.close();
  if (U.trash) { U.trash.hidden = true; U.trash.replaceChildren(); }
  if (U.trashBtn) { U.trashBtn.classList.remove('active'); U.trashBtn.removeAttribute('aria-current'); }
}
// Top bar while in the trash: [{text, hash?}]; all but the last are links.
function trashCrumbs(cs) {
  fill(U.crumbs, cs.flatMap((c, i) => [i ? el('span.sep', { text: '/' }) : null,
    i < cs.length - 1 && c.hash
      ? el('a.crumb.back', { href: c.hash, text: c.text, onclick: e => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return; e.preventDefault(); trashM && trashM.go(c.hash); } })
      : el('span.crumb' + (i === cs.length - 1 ? '.last' : ''), { text: c.text })]));
  document.title = cs[cs.length - 1].text + (cs.length > 1 ? ' · Trash' : '') + ' · Burrow';
}
// Show a restored folder in the sidebar.
function revealFolder(path) {
  expandTo(path); toggleDir(path, true);
  if (matchMedia('(max-width: 759px)').matches) U.shell.classList.add('side-open');
  const r = rowFor(path);
  if (r) { r.scrollIntoView({ block: 'nearest' }); r.focus(); }
}
const TRASH_CTX = {
  el, I, api, toast, toastErr, askConfirm, menu: openMenu,
  nodeIcon, fileKind, typeLabel, fmtSize, KIND_ICON,
  makeViewer: host => HIST.makeViewer(host),
  scroller: () => U.scroll,
  crumbs: trashCrumbs,
  items: trashItems,
  count: list => trashCount(list),
  // After a restore: the tree, bases and the count follow.
  async restored() { propsChanged(); try { await loadTree(); } catch {} },
  open: (path, isDir) => (isDir ? revealFolder(path) : setHash(path)),
};

// ---------- settings (settings.js + .css, loaded on first open) ----------
// Routes: #/.settings (Profile), #/.settings/users (the owner), #/.settings/about. A leading dot never
// starts a note path, so they can't clash.
const SETTINGS = '.settings';
function settingsRoute() {
  const h = location.hash;
  if (!h.startsWith('#/' + SETTINGS)) return null;
  const rest = h.slice(2 + SETTINGS.length);
  if (rest && rest[0] !== '/') return null;
  return { tab: rest.slice(1).split('/')[0] || 'profile' };
}
let setP = null, setM = null;
const settingsMod = () => (setP ??= Promise.all([import('./settings.js'), cssOnce(new URL('./settings.css', import.meta.url).href)]).then(([m]) => (setM = m), e => { setP = null; throw e; }));
async function openSettings(tab, fromRoute) {
  if (!S.started || S.token) return;
  if (S.inSettings && setM) { setM.show(tab || 'profile', !fromRoute); closeSide(); return; }
  const seq = ++openSeq;
  if (document.activeElement === U.title) await commitTitle(); // a rename typed here is this page's
  await flush();
  if (seq !== openSeq) return;
  if (cur && cur.dirty && !await askConfirm({ title: 'Discard unsaved changes?', body: 'Your latest changes to this page couldn’t be saved. If you open another page now, they’re lost.', ok: 'Discard changes', danger: true })) { setHash(cur.path, true); return; }
  let m;
  try { m = await settingsMod(); }
  catch (e) { toastErr(e, 'Couldn’t open Settings.'); if (cur) setHash(cur.path, true); return; }
  if (seq !== openSeq || !S.started) return;
  clearTimeout(saveTimer);
  leaveTrash();
  cur = null;
  histCall('close'); hideBanner(); setStatus('');
  U.page.hidden = true; U.viewer.hidden = true; U.viewer.replaceChildren(); U.empty.hidden = true;
  if (U.shareBtn) U.shareBtn.hidden = true;
  if (U.histBtn) U.histBtn.hidden = true;
  if (U.pageBtn) U.pageBtn.hidden = true;
  setShareBar(null);
  fill(U.crumbs, el('span.crumb.last', { text: 'Settings' }));
  document.title = 'Settings · Burrow';
  S.inSettings = true; U.settings.hidden = false;
  U.acctBtn.classList.add('active'); U.acctBtn.setAttribute('aria-current', 'page');
  markActive(); closeSide();
  U.scroll.scrollTop = 0;
  m.open(SET_CTX, U.settings, tab || 'profile', !fromRoute);
}
function leaveSettings() {
  if (!S.inSettings) return;
  S.inSettings = false;
  if (U.shareBtn) U.shareBtn.hidden = false;
  if (setM) setM.close();
  if (U.settings) { U.settings.hidden = true; U.settings.replaceChildren(); }
  if (U.acctBtn) { U.acctBtn.classList.remove('active'); U.acctBtn.removeAttribute('aria-current'); }
}
// The sidebar's account button: avatar, name, and the way to Settings.
function setAcct() {
  if (!U.acctBtn) return;
  const n = displayName(S.me);
  fill(U.acctBtn, avatar(S.me && (S.me.name || S.me.username)), el('span.acct-name', { text: n }), el('span.acct-ico', { html: I.sliders }));
  U.acctBtn.setAttribute('aria-label', n + ' · Settings');
}
const SET_CTX = {
  el, I, api, toast, toastErr, askConfirm, modal, dropdown, menu: openMenu, avatar, field, copyText, fmtSize,
  usernameError, usernameClean, usernameFrom, passwordError, displayName,
  me: () => S.me, isOwner: owner,
  // the profile changed: the sidebar follows
  updated(me) { S.me = { ...S.me, ...me }; setAcct(); },
  logout,
  scroller: () => U.scroll,
  hashFor: tab => '#/' + SETTINGS + (tab && tab !== 'profile' ? '/' + tab : ''),
};

// ---------- sign-up from a person link ----------
// A visitor on a person link (when the owner allows it) can turn the link into an account with a space of their own.
function joinFoot() {
  if (!S.info) return null;
  if (S.info.account) return el('div.side-foot.join', {},
    el('p.join-text', { text: 'This link belongs to an account. Log in to see your own notes.' }),
    el('a.btn.small.join-btn', { href: '/' }, 'Log in to your space'));
  if (!S.info.signup) return null;
  return el('div.side-foot.join', {},
    el('strong.join-title', { text: 'Create your own space' }),
    el('p.join-text', { text: 'Keep notes of your own here, next to what’s shared with you.' }),
    el('button.btn.small.primary.join-btn', { type: 'button', text: 'Create account', onclick: signupDialog }));
}
function signupDialog() {
  closeSide();
  const name = el('input', { type: 'text', maxlength: '60', autocomplete: 'name', spellcheck: 'false' });
  const un = el('input', { type: 'text', maxlength: '32', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' });
  const pw = el('input', { type: 'password', autocomplete: 'new-password' });
  const pw2 = el('input', { type: 'password', autocomplete: 'new-password' });
  // the username follows the name until it's typed in
  let own = false;
  name.addEventListener('input', () => { if (!own) un.value = usernameFrom(name.value); });
  un.addEventListener('input', () => { own = !!un.value; const c = usernameClean(un.value); if (c !== un.value) un.value = c; });
  const err = el('p.err.fld-err', { role: 'alert' });
  const ok = el('button.btn.primary', { type: 'submit', text: 'Create account' });
  const bad = (msg, inp) => { err.textContent = msg; inp.focus(); if (inp.select) inp.select(); };
  const f = el('form.fields', {
    onsubmit: async e => {
      e.preventDefault();
      const u = un.value.trim(), uErr = usernameError(u), pErr = passwordError(pw.value, pw2.value);
      if (uErr) return bad(uErr, un);
      if (pErr) return bad(pErr, pw.value.length < 8 ? pw : pw2);
      ok.disabled = true; err.textContent = '';
      try {
        await api('POST', '/api/signup', { username: u, password: pw.value, ...(name.value.trim() ? { name: name.value.trim() } : {}) });
      } catch (x) {
        ok.disabled = false;
        if (x.status === 409 && /taken|exists|in use/i.test(x.message)) return bad('That username is taken. Pick another one.', un);
        if (x.status === 409) return bad('This link already belongs to an account. Log in instead.', un);
        if (x.status === 403) return bad('Accounts can’t be created from this link right now.', un);
        if (x.status === 429) return bad('Too many tries. Wait a minute, then try again.', un);
        return bad(x.message, un);
      }
      try { sessionStorage.setItem('burrow:welcome', '1'); } catch {}
      toast('Account created. Opening your space…');
      setTimeout(() => location.assign('/'), 600);
    },
  },
  field('Your name', name, 'Optional. Shown next to your edits.'),
  field('Username', un, 'You log in with it: lowercase letters, numbers, dots, dashes or underscores.'),
  field('Password', pw, 'At least 8 characters.'),
  field('Repeat password', pw2),
  err,
  el('div.confirm-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: () => d.close() }), ok));
  const d = modal('Create your own space',
    el('p.confirm-text.dlg-lead', { text: 'You get My notes for pages of your own. Only you can see them. Everything shared with you stays in the sidebar, and this link keeps working.' }), f);
  d.classList.add('dlg-form');
  setTimeout(() => name.focus());
}

// ---------- quick switcher and search (switcher.js / search.js + .css, preloaded on idle) ----------
let swP = null, swM = null, sxP = null, sxM = null;
const switcherMod = () => (swP ??= Promise.all([import('./switcher.js'), cssOnce(new URL('./switcher.css', import.meta.url).href)]).then(([m]) => (swM = m), e => { swP = null; throw e; }));
const searchMod = () => (sxP ??= Promise.all([import('./search.js'), cssOnce(new URL('./search.css', import.meta.url).href)]).then(([m]) => (sxM = m), e => { sxP = null; throw e; }));
function addRecent(path) { lsSet('recent', [path, ...lsGet('recent', []).filter(p => p !== path)].slice(0, 20)); }
const curDir = () => (cur ? parentOf(cur.path) : S.home);
// Open a note, then (for a search hit) scroll to the matching block and flash it.
async function openAt(path, at) {
  if (!cur || cur.path !== path) await openPath(path);
  if (at && cur && cur.path === path && !cur.file && editor) requestAnimationFrame(() => editor && editor.revealText(at.text, at.line));
}
// Shift+Enter in the switcher: a note named after the query, next to the open one.
async function createNamed(name) {
  const v = cleanName(name);
  if (!v || !manageIn(curDir())) return;
  const want = join(curDir(), v + '.md');
  if (S.nodes.has(want)) return openPath(want);
  try {
    const r = await api('POST', '/api/note', { path: want, unique: true });
    await loadTree();
    propsChanged();
    await openNote(r.path);
    if (cur && cur.path === r.path && editor) editor.focusStart();
  } catch (e) { toastErr(e); }
}
const NAV = {
  el, I, api, toastErr, lsGet, lsSet, isMac, nodeIcon,
  nodes: () => S.nodes, cur: () => cur, dir: curDir, recent: () => lsGet('recent', []),
  canCreate: () => manageIn(curDir()),
  go: n => (n.dir ? revealFolder(n.path) : openPath(n.path)),
  create: createNamed, openAt,
  search: q => openSearch(q),
};
function openSwitcher() { switcherMod().then(m => S.started && m.open(NAV), e => toastErr(e, 'Couldn’t open the switcher.')); }
function openSearch(q) { searchMod().then(m => S.started && m.open(NAV, q), e => toastErr(e, 'Couldn’t open search.')); }

// ---------- global ----------
// ⌘P / ⌘O and ⌘⇧F, also from inside the editor (capture: before anything else sees them).
window.addEventListener('keydown', e => {
  if (!S.started || e.altKey || !(isMac ? e.metaKey : e.ctrlKey)) return;
  const k = e.key.toLowerCase();
  const sw = !e.shiftKey && (k === 'p' || k === 'o'), sx = e.shiftKey && k === 'f';
  if (!sw && !sx) return;
  // another dialog (share, confirm) keeps the keyboard
  if ([...document.querySelectorAll('dialog[open]')].some(d => !d.matches('.sw, .sx'))) return;
  e.preventDefault(); e.stopPropagation();
  if (sw) { if (swM && swM.isOpen()) swM.close(); else { if (sxM) sxM.close(false); openSwitcher(); } }
  else { if (swM && swM.isOpen()) swM.close(false); openSearch(); }
}, true);
window.addEventListener('keydown', e => {
  if (!S.started) return;
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (cur && cur.dirty && !cur.conflict) flush(); else if (cur && !cur.file && !cur.conflict && editAt(cur.path)) setStatus('Saved');
  } else if ((isMac ? e.metaKey : e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm') {
    if (CM.startFromSelection()) e.preventDefault();
  } else if (e.key === 'Escape' && pop) closePop();
});
window.addEventListener('pagehide', () => savePos());
window.addEventListener('beforeunload', e => {
  if (S.started && cur && cur.dirty) { flush(); e.preventDefault(); e.returnValue = ''; }
});
window.addEventListener('hashchange', () => {
  const p = parseHash();
  if (!S.started) return;
  const tr = trashRoute();
  const sr = settingsRoute();
  if (sr) { if (!S.token) S.inSettings && setM ? setM.show(sr.tab) : openSettings(sr.tab, true); return; }
  if (tr) { if (owner()) S.inTrash && trashM ? trashM.show(tr) : openTrash(tr); return; }
  if (p && (!cur || p !== cur.path)) openPath(p, { replace: true });
  else if (!p && (S.inSettings || S.inTrash)) showEmpty();
});
// ---------- offline ----------
// A quiet pill above the toasts while the network or the server is gone; saves keep retrying
// (doSave) and go through once a request succeeds again.
let offline = false;
// ---------- offline: keep working on this device while the server can't be reached ----------
// Accounts only (never a share link). In this browser's storage: the account (OFF_ME), the sidebar
// tree, favorites, copies of the pages opened here (the latest OFF_N, plus favorites and recent pages
// fetched in the background) and saves made offline (off:q, path -> {content, base version}). Back
// online, the saves are sent; a page changed elsewhere in the meantime keeps both versions, the offline
// one beside it as "Name (offline copy)". Logging out wipes it all.
const OFF_ME = 'burrow:off:me', OFF_N = 80;
const offOn = () => !S.token && !!S.me;
const offGet = (k, d) => (offOn() ? lsGet('off:' + k, d) : d);
function offSet(k, v) {
  if (!offOn()) return;
  try { localStorage.setItem(lsKey('off:' + k), JSON.stringify(v)); }
  catch { offTrim(); try { localStorage.setItem(lsKey('off:' + k), JSON.stringify(v)); } catch {} }
}
const offDrop = k => { try { localStorage.removeItem(lsKey('off:' + k)); } catch {} };
function offNote(path, content, version) {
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
function offQueue(path, content, base) {
  const q = offGet('q', {});
  q[path] = { content, base: q[path] ? q[path].base : base };
  offSet('q', q);
  offNote(path, content, base);
}
function offDone(path) { const q = offGet('q', {}); if (q[path]) { delete q[path]; offSet('q', q); } }
let offFlushing = null;
function offFlush() {
  if (!offOn() || offline) return Promise.resolve();
  return (offFlushing ??= (async () => {
    const q = offGet('q', {});
    let sent = 0;
    for (const [path, it] of Object.entries(q)) {
      if (cur && cur.path === path && (cur.dirty || saveP)) continue; // the open page's own save sends it
      try {
        const r = await api('PUT', '/api/note', { path, content: it.content, version: it.base });
        offDone(path); offNote(path, it.content, r.version); sent++;
        if (cur && cur.path === path) { cur.version = r.version; cur.saved = it.content; if (!cur.dirty) setStatus('Saved'); }
      } catch (e) {
        if (e.status === 0) break;
        if (e.status === 409) {
          // it may have arrived after all (a save sent as the connection dropped, its answer lost)
          try { const n = await api('GET', '/api/note?path=' + encodeURIComponent(path)); if (n.content === it.content) { offDone(path); offNote(path, n.content, n.version); if (cur && cur.path === path) cur.version = n.version; continue; } } catch {}
        }
        if (e.status === 409 || e.status === 404) {
          // changed or deleted elsewhere meanwhile: keep the offline version beside it
          const name = stem(base(path)) + ' (offline copy).md';
          try {
            const c = await api('POST', '/api/note', { path: join(parentOf(path), name), unique: true });
            await api('PUT', '/api/note', { path: c.path, content: it.content, version: null });
            offDone(path);
            toast(`“${stem(base(path))}” changed while you were offline. Your version is in “${stem(base(c.path))}”.`);
          } catch {}
        } else offDone(path); // not allowed any more: nothing to do with it
      }
    }
    if (sent) { toast(`Sent ${sent} change${sent === 1 ? '' : 's'} made offline`); propsChanged(); loadTree().catch(() => {}); }
  })().finally(() => { offFlushing = null; }));
}
// a copy of your favorites and recent pages, fetched quietly, so they open offline
async function offPrefetch() {
  if (!offOn() || offline || !S.nodes) return;
  const favs = (S.favs || []).map(p => { const n = S.nodes.get(p), l = leadOf(n); return l ? l.path : p; });
  const want = [...new Set([...favs, ...lsGet('recent', [])])].filter(p => isNotePath(p) && S.nodes.has(p) && !offGet('n:' + p, null)).slice(0, 25);
  for (const p of want) {
    try { const r = await api('GET', '/api/note?path=' + encodeURIComponent(p)); offNote(p, r.content, r.version); } catch { return; }
    await new Promise(res => setTimeout(res, 150));
  }
}
function offForget() {
  try {
    const pre = lsKey('off:');
    for (const k of Object.keys(localStorage)) if (k.startsWith(pre) || k === OFF_ME) localStorage.removeItem(k);
  } catch {}
}

function setOffline(on) {
  if (on === offline) return;
  offline = on;
  document.documentElement.classList.toggle('offline', on);
  if (on) {
    if (!S.started) return;
    ensureToasts();
    U.offline = el('div.offline-pill', { role: 'status' }, el('span', { html: I.offline }),
      el('span', { text: navigator.onLine === false ? (S.canEdit ? 'You’re offline. Changes are kept on this device.' : 'You’re offline.') : 'Can’t reach the server. Changes are kept on this device.' }));
    U.toasts.prepend(U.offline);
  } else if (U.offline) { U.offline.remove(); U.offline = null; }
}
addEventListener('offline', () => setOffline(true));
addEventListener('online', () => {
  if (!S.started) { if (app.querySelector('.card') && !app.querySelector('form')) boot(); return; }
  setOffline(false);
  if (cur && cur.dirty && !cur.conflict) { clearTimeout(saveTimer); save(); }
  offFlush().then(() => offPrefetch());
  poll(); loadTree().catch(() => {});
});
// The service worker (web/sw.js) keeps the app shell for offline launches. The owner's app only:
// a share link visitor gets no worker. It needs a secure context (HTTPS or localhost).
// a notification clicked while Burrow is open (and the browser can't navigate it): open its page
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => {
  const h = e.data && e.data.burrowOpen;
  if (typeof h === 'string' && h.startsWith('#/')) location.hash = h;
});
if ('serviceWorker' in navigator && window.isSecureContext && !S.token) {
  addEventListener('load', () => { navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {}); });
}

// iOS only applies :active (the touch styles' tap feedback) once the page listens for touches
if (coarse()) document.addEventListener('touchstart', () => {}, { passive: true });
document.addEventListener('visibilitychange', () => {
  if (!S.started) return;
  if (document.visibilityState === 'hidden') { savePos(); flush(); } else poll();
});

boot();
