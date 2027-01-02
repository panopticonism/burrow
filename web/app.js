import { Editor } from './editor.js';
import { partMarkdown, setPeople } from './md.js';
import { splitFrontmatter, fmParse, fmSet, fmAdd, fmRemove } from './fm.js';
import { safeFileName } from './print.js';
import { swipeDrawer, coarse } from './touch.js';
import { attachSidebar, isToggleKey } from './sidebar.js';
import { position, restore } from './scrollpos.js';
import { parentOf, say } from './util.js';
import { dayGroups, DAY_RE, journalText, ymd, dayTemplate, fillTemplate, dayLabel, dayTitle, dayFromTitle } from './journal.js';
import { S, setPage, cur, editor, U, isMac, MOD, lsGet, lsSet, lsGetIn, lsSetIn, saveP, lsKey } from './state.js';
import { el, LOGO, I, fill, edges } from './dom.js';
import { shareTitle, stem, isNotePath, label, isNote, base, isLead, leadOf, nodeIcon, isFile, encPath, inside, join, cleanName, leadExt, remap, lockOf, apiPath, fmtSize, pageName, shown, fileUrl, fileKind, typeLabel, KIND_ICON } from './paths.js';
import { linkScore, relHref, resolveHref, resolveWikilink, resolveAnyWikilink } from './pagelinks.js';
import { sharedMap, bySharer, acctOf, grantFor, itemIn, isAccount, isPerson, shareKind, sharesItems, suggestPeople, usernameClean, displayName, usernameError, usernameFrom, passwordError } from './accounts.js';
import { canShareAt, manageIn, othersAt, inRel, editAt, fromAt, owner, hasTrash, alterAt, itemEdit, itemOf, moveOk, handOver, histAt } from './access.js';
import { api, useInApi, denied } from './api.js';
import { closePop, ensureToasts, modal, field, askConfirm, toastErr, toast, openMenu, pop, tidyItems, placePop, avatar, copyText, dropdown } from './menus.js';
import { offQueue, OFF_ME, offline, offFlush, offPrefetch, setOffline, offSet, offGet, offForget, offDone, offWaiting, offFlushing, offNote, offOn, useInOffline } from './offline.js';
import { syncRef, headingsAfterSave, flushSynced, sendHeadRen, mountSynced, SYNCED, useInSynced } from './synced.js';
import { baseText, templatesIn, propsChanged, refreshFields, fmHead, PROPS, computedForOpen, mountBase, basesMod, previewBase, showBase, useInDatabases } from './databases.js';
import { showInvite, askClaim, useInSignup } from './signup.js';
import { useInTreesel, together, clearSel, selectRow, paintSel, selClick, selKey, dragImage, moveDialog, things } from './treesel.js';
import * as CM from './comments.js';
import * as IB from './inbox.js';

let loading = false, saveTimer = 0, openSeq = 0;

// ---------- screens ----------
const app = document.getElementById('app');

function teardown() {
  S.started = false;
  S.timers.forEach(clearInterval); S.timers = [];
  clearTimeout(saveTimer);
  setPage({ cur: null, editor: null, saveP: null });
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
  forgetSide(); forgetAct();
  // the next to log in may be someone else
  Object.assign(S, { login: {}, remotes: [], pages: new Map(), own: null, asked: false, shared: new Map(), favsAll: [], favs: [], treeHtml: null }); rpCache = null;
  // the login screen tells nobody anything about the accounts here (an empty username still logs in the owner)
  card('Burrow', msg || 'Log in to open your notes.', pwForm('Log in', async (pw, username) => {
    await mine('POST', '/api/login', username ? { username, password: pw } : { password: pw }); // never to another Burrow
    await boot();
  }, { user: true }));
}

function showUnlock(msg) {
  card(shareTitle(), msg || 'This shared link is protected. Enter its password to continue.', pwForm('Unlock', async pw => {
    try { await api('POST', '/api/share-unlock', { password: pw }); }
    catch (e) { if (S.remote && e.status === 401) return showLogin('Your session ended. Log in again to keep working.'); throw e; }
    S.info = await shareInfo();
    if (S.info.kind === 'invite') return showInvite();
    start();
  }));
}

function showInvalid() {
  card('Link unavailable', 'This shared link is invalid or has expired. Ask the person who shared it for a new one.');
}

// `unlock`: a share from another Burrow wants its password again, and your own login is fine
function authLost(unlock) {
  if (!S.started) return;
  if (cur && cur.dirty && editor) {
    S.pending = { path: cur.path, content: editor.markdown(), version: cur.version };
    if (!cur.conflict) offQueue(cur.path, S.pending.content, cur.version); // also if this tab is closed now
  }
  if (unlock) { teardown(); showUnlock('Your access expired. Enter the password again to keep working.'); }
  else if (S.token && !S.remote) { teardown(); shareInfo().then(i => { S.info = i; showUnlock('Your access expired. Enter the password again to keep working.'); }, showInvalid); }
  else showLogin('Your session ended. Log in again to keep working.' + (S.pending ? ' Unsaved changes will be restored.' : ''));
}

// ---------- boot ----------
async function shareInfo() {
  const i = await api('GET', '/api/share-info');
  if (S.remote) Object.assign(i, okInfo(i));
  i.file = i.name;
  if (i.kind === 'file') i.name = stem(i.name);
  return i;
}
async function boot() {
  ensureToasts();
  try {
    if (S.token) {
      if (S.remote) { prepaint(); S.from = null; }
      try {
        const [from, info] = await Promise.all([S.remote ? remoteFrom() : null, shareInfo()]);
        S.from = from; S.info = info;
        // a used link or invite, opened by the account that claimed it: on to its notes
        if (S.info.used) return location.replace('/');
        // signed in, on someone's link: add it to your space (it's yours then), or just look
        if (S.info.kind !== 'invite' && S.info.claim && await askClaim(S.info.name)) return;
      }
      catch (e) {
        if (S.remote) return remoteGone(e);
        if (e.status === 410 && /account/i.test(e.message)) return card('This link has already been claimed', 'Contact the owner for more information.');
        if (e.status === 410) return card('Link added to another Burrow', 'Someone added this link to their own Burrow, so it opens only there now. Ask the person who shared it for a new link.');
        if (e.status === 404 || e.status === 400 || e.status === 403) return showInvalid();
        throw e;
      }
      if (S.info.locked) return showUnlock();
      if (S.info.kind === 'invite') return showInvite();
      start();
    } else {
      prepaint();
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
// ---------- shares from connected Burrows (remote.rs) ----------
// Which Burrow a remote share is from ({name, url}), from the account's own list.
async function remoteFrom() {
  try { const l = await api('GET', '/api/remote'); return (l.find(r => r.id === S.remote) || {}).from || null; } catch { return null; }
}
const fromName = f => (f && f.name && f.name !== 'Burrow' ? f.name + '’s Burrow' : 'another Burrow');
function remoteGone(e) {
  const back = el('a.btn.wide', { href: '/', text: 'Back to my notes' });
  if (e.status === 401 && e.unlock) { S.info ||= { name: 'Shared page' }; return showUnlock(); }
  if (e.status === 401) return showLogin();
  if (e.status === 410 || e.status === 404) return card('No longer shared', e.status === 404 ? 'This share isn’t in your Burrow anymore.' : 'It may have been removed, or the link expired. ' + e.message, back);
  card('Can’t open this right now', e.message || 'The other Burrow can’t be reached right now.', back);
}
// ---------- one sidebar for your notes and what other Burrows share with you ----------
// Each space is a page of its own (/ or /r/<id>). The open one's rows do everything; the others' ([data-space])
// fold, and open their page with a page load.
const guest = () => !!S.token && !S.remote; // on someone's link, without an account
const mine = (method, url, body) => api(method, url, body, { noShare: true });
S.own = null; // on a share: your own notes, as ownSpace makes them
S.pages = new Map(); // share id -> {info, tree}, for the Burrows that answered
S.asked = false; // whether S.pages is known
// What a share of S.remotes shows: {info, tree, nodes}, or null
const spaceOf = id => (id === S.remote ? { info: S.info, tree: S.tree, nodes: S.nodes } : S.pages.get(id) || null);
const indexed = t => { const nodes = new Map(); sortTree(t, n => nodes.set(n.path, n)); return nodes; };
function ownSpace(me, raw) {
  const nodes = indexed(raw), inRoot = me.kind === 'owner' ? me.shared_root || '.shared' : null;
  const items = me.kind === 'user' ? userItems(me) : (me.items || []).filter(i => i && i.label && !i.own);
  const into = inRoot && raw.find(n => n.path === inRoot);
  return { me, raw, nodes, items, inRoot, user: me.kind === 'user', home: me.kind === 'user' ? (items.find(i => i.own) || items[0]).label : '', tree: raw.filter(n => n !== into), inTree: into ? into.children || [] : [] };
}
const keepPages = l => { S.asked = true; S.pages = new Map(l.map(p => { const tree = rootsOf(p.tree); return [p.id, { info: okInfo(p.info || { kind: p.kind }), tree, nodes: indexed(tree) }]; })); };
// what another Burrow answers may have any shape
const okInfo = i => ({ ...i, name: typeof i.name === 'string' ? i.name : '', ...(i.items != null && { items: Array.isArray(i.items) ? i.items.filter(x => x && typeof x.label === 'string') : [] }) });
const okNode = n => (['title', 'name', 'kind'].every(k => n[k] == null || typeof n[k] === 'string') ? n : { path: n.path, dir: !!n.dir, children: n.children });
const okNodes = ns => (Array.isArray(ns) ? ns.filter(n => n && typeof n.path === 'string').map(okNode).map(n => (n.children == null ? n : { ...n, children: okNodes(n.children) })) : []);
let sideAt = 0;
async function loadSide() {
  if (guest() || !S.started) return;
  sideAt = Date.now();
  // (an answer that comes after logging out is for someone else)
  const at = S.login, here = fn => v => { if (at === S.login) return fn(v); };
  const own = S.remote && Promise.all([mine('GET', '/api/me'), mine('GET', '/api/tree?all=1')]).then(here(([m, t]) => {
    m = meOf(m); if (!m) return;
    S.me = m; S.own = ownSpace(m, rootsOf(t)); setAcct(); renderTree(); trashCount();
  })).catch(() => {});
  const shares = S.remote && mine('GET', '/api/shares').then(here(all => { S.shared = sharedMap(all); renderTree(); })).catch(() => {});
  const others = api('GET', '/api/remote').then(here(async l => {
    S.remotes = l || []; renderTree();
    const pages = S.remotes.length ? await api('GET', '/api/remote-pages') : [];
    here(() => { keepPages(pages); renderTree(); trashM?.places(); })();
  })).catch(() => {});
  await Promise.all([own, shares, others]);
}
const refreshSide = () => { if (S.started && document.visibilityState === 'visible' && Date.now() - sideAt > 30_000) loadSide(); };
document.addEventListener('visibilitychange', refreshSide);
window.addEventListener('pageshow', e => { if (e.persisted) loadSide(); });
// The sidebar as it is, for the next space's page to draw before anything has loaded.
const SIDE = 'burrow:side';
function saveSide() {
  if (guest() || !S.started) return;
  const own = S.remote ? S.own && { me: S.own.me, tree: S.own.raw } : { me: S.me, tree: S.raw };
  const pages = [...S.pages].map(([id, p]) => ({ id, info: p.info, tree: p.tree })).filter(p => p.id !== S.remote);
  if (S.remote) pages.push({ id: S.remote, info: S.info, tree: S.tree });
  try { sessionStorage.setItem(SIDE, JSON.stringify({ own, pages, remotes: S.remotes, favs: S.favsAll || [], top: U.tree?.parentElement.scrollTop || 0 })); } catch { forgetSide(); }
}
function forgetSide() { try { sessionStorage.removeItem(SIDE); } catch {} }
function forgetAct() { try { sessionStorage.removeItem('burrow:act'); } catch {} }
function prepaint() {
  let d; try { d = JSON.parse(sessionStorage.getItem(SIDE)); } catch {}
  forgetSide();
  const here = d && (S.remote ? d.pages.find(p => p.id === S.remote) : d.own);
  if (!here || !here.tree || !d.own?.me) return;
  S.me = d.own.me; S.remotes = d.remotes; S.favsAll = d.favs; keepPages(d.pages);
  if (S.remote) { S.info = here.info; S.own = ownSpace(d.own.me, d.own.tree); }
  setPerms(); setTree(here.tree); S.favs = viewFavs(S.favsAll);
  buildShell(true);
  U.page.hidden = true; U.empty.hidden = true;
  S.painted = d.top;
  renderTree(); U.tree.parentElement.scrollTop = d.top;
}
// Go to another space: '' (your notes) or a share's id, at a page; `act` runs there (ACTS).
async function go(id, path = '', act = null) {
  if (id && offline) return toast('You’re offline. Pages from other Burrows need the server.');
  if (document.activeElement === U.title) await commitTitle();
  await flush();
  if (!await mayLeave()) return;
  if (cur) cur.dirty = false; // saved, or given up above
  saveSide();
  try { act ? sessionStorage.setItem('burrow:act', JSON.stringify([id, ...act])) : sessionStorage.removeItem('burrow:act'); } catch {}
  location.href = (id ? '/r/' + id : '/') + (path ? '#/' + encPath(path) : '');
}
const ACTS = {
  page: (d = S.home) => createNote(d), folder: (d = S.home) => createFolder(d), database: (d = S.home) => createDatabase(d), journal: (d = S.home) => createJournal(d), today: () => openToday(),
  // an item of a row's menu, chosen from another space
  item: (p, text) => {
    const n = S.nodes.get(p); if (!n) return;
    if (text === 'Rename' && matchMedia('(max-width: 759px)').matches) U.shell.classList.add('side-open');
    itemItems(n).find(i => i && i[0] === text)?.[1]();
  },
  export: () => exportZip(''), sharing: () => sharedLinks(), reveal: p => revealFolder(p),
  unlock: p => { expandTo(p); askUnlock(p).then(ok => ok && toggleDir(p, true)); },
};
function runAct() {
  let a; try { a = JSON.parse(sessionStorage.getItem('burrow:act')); sessionStorage.removeItem('burrow:act'); } catch {}
  // only in the space it was meant for (Back can end up in another)
  if (a && !guest() && a[0] === (S.remote || '') && Object.hasOwn(ACTS, a[1])) ACTS[a[1]](...a.slice(2));
}
// where New and Upload put things: on a share, beside the open page, or null when that can't be added to
function newDir() {
  if (!S.remote) return S.home;
  const d = parentOf(cur ? cur.path : parseHash() || '');
  return manageIn(d) ? d : null;
}
const makeHere = what => { if (!S.started) return; const d = newDir(); d == null ? go('', '', [what]) : ACTS[what](d); };
// calls to any space's server
const urlAt = (id, url) => (id ? '/api/remote/' + id + url.slice(4) : url);
const apiAt = id => (method, url, body) => mine(method, urlAt(id, url), body);
// What `fn` (nothing async) works out, as if space `id` were open
const SPACE = ['token', 'remote', 'from', 'info', 'tree', 'nodes', 'user', 'home', 'person', 'items', 'canEdit', 'canManage', 'canShare', 'fileShare', 'rootFile', 'inRoot', 'inItems', 'favs'];
function withSpace(id, fn) {
  const sp = id ? spaceOf(id) : S.own, was = Object.fromEntries(SPACE.map(k => [k, S[k]]));
  try {
    Object.assign(S, { token: id ? 'r-' + id : null, remote: id || null, from: S.remotes.find(r => r.id === id)?.from, info: sp.info, tree: sp.tree, nodes: sp.nodes, user: false, home: '', favs: viewFavs(S.favsAll || [], id) });
    setPerms();
    return fn();
  } finally { Object.assign(S, was); }
}
// something of your own notes, from wherever you are
const atHome = (name, arg) => (S.remote ? go('', '', [name, arg]) : ACTS[name](arg));
// Open a page (or show a folder) of any space.
function openIn(id, path) {
  const n = (id === (S.remote || '') ? S.nodes : id ? spaceOf(id)?.nodes : S.own?.nodes)?.get(path), lead = leadOf(n);
  if (id === (S.remote || '')) return n && n.dir && !lead ? revealFolder(path) : openPath(lead ? lead.path : path);
  return n && n.dir && !lead ? go(id, '', ['reveal', path]) : go(id, lead ? lead.path : path);
}
// "/r/<id>#/<path>", as a notice has it
function openUrl(url) {
  const m = /^\/r\/([0-9a-f]+)(?:#\/(.*))?$/.exec(url);
  if (!m) { location.href = url; return; }
  let p = ''; try { p = decodeURIComponent(m[2] || ''); } catch {}
  if (m[1] === S.remote) { if (p) openPath(p); } else go(m[1], p);
}
function addRemote() {
  const inp = el('input', { type: 'url', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://…/s/…' });
  const err = el('p.err.fld-err', { role: 'alert' });
  const ok = el('button.btn.primary', { type: 'submit', text: 'Add' });
  const d = modal('Add a link from another Burrow', el('form.fields', {
    onsubmit: async e => {
      e.preventDefault(); err.textContent = '';
      if (!inp.value.trim()) return inp.focus();
      ok.disabled = true; ok.textContent = 'Adding…';
      let r;
      try { r = await api('POST', '/api/remote', { op: 'add', url: inp.value.trim() }); }
      catch (x) { ok.disabled = false; ok.textContent = 'Add'; err.textContent = x.message; return; }
      d.close();
      if (r.id === S.remote) loadTree().then(refreshInfo); else go(r.id);
    },
  }, el('p.confirm-text', { text: 'Paste a share link someone sent you from their Burrow. It opens here, and from then on it works only in your Burrow. Your Burrow and theirs need to be connected first (their owner and yours do that once, in Settings).' }),
  field('Share link', inp), err,
  el('div.confirm-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: () => d.close() }), ok)));
  d.classList.add('dlg-form');
  setTimeout(() => inp.focus());
}
async function removeRemote(r) {
  const name = r.name || 'this share';
  if (!await askConfirm({ title: `Remove ${name}?`, body: `It leaves your sidebar. Nothing changes on ${fromName(r.from)}, and the link doesn’t start working anywhere else again.`, ok: 'Remove', danger: true })) return;
  try { await api('POST', '/api/remote', { op: 'remove', id: r.id }); } catch (e) { return toastErr(e); }
  if (r.id === S.remote) return go('');
  toast(`Removed ${name}`);
  loadSide();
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
    // a user: "My notes" (edit, manage) first, then what's shared.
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
const NOT_YOURS = 'Only the owner can share this';


// ---------- shell ----------
function iconBtn(icon, title, onclick, extra = '') {
  return el('button.icon-btn' + extra, { type: 'button', title, 'aria-label': title, html: I[icon], onclick });
}

function buildShell(preview = false) {
  const share = guest(), solo = S.fileShare && !S.remote;
  // Opens the full search overlay (search.js); the field look says where to type.
  U.search = el('button.search-btn', { type: 'button', 'aria-label': 'Search notes', 'aria-keyshortcuts': isMac ? 'Meta+Shift+F' : 'Control+Shift+F', onclick: () => { closeSide(); openSearch(); } },
    el('span.search-icon', { html: I.search }), el('span.search-ph', { text: 'Search' }), el('kbd.search-kbd', { 'aria-hidden': 'true', text: isMac ? '⌘⇧F' : 'Ctrl+⇧F' }));
  U.tree = el('nav.tree', { 'aria-label': 'Pages' });
  U.title = el('textarea.title', { rows: 1, placeholder: 'Untitled', 'aria-label': 'Page title', spellcheck: 'false' });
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
  // everything for the whole tree but a new page; beside New page, or by the name for who can't make one
  const makes = S.remote ? true : manageIn(S.home);
  U.rootBtn = rootItems().length ? el('button' + (makes ? '.side-more' : '.icon-btn.brand-more'), { type: 'button', title: 'More', 'aria-label': 'More for ' + (share ? shareTitle() : 'all notes'), 'aria-haspopup': 'menu', html: I.more, onclick: e => openMenu(rootItems(), e.currentTarget) }) : null;

  const side = el('aside.side', {},
    el('div.brand', {}, el('span.logo.sm', { html: LOGO }), el('span.brand-name', { text: share && !S.person ? S.info.name : 'Burrow' }), !makes && U.rootBtn,
      iconBtn('sidebar', `Hide sidebar (${MOD}.)`, () => U.side.toggle(), '.more.side-hide')),
    el('div.search-wrap', {}, U.search,
      makes && el('button.search-side', { type: 'button', title: 'Upload files (or drop them on a folder)', 'aria-label': 'Upload files', html: I.upload, onclick: () => { const d = newDir(); d != null ? pickUpload(d) : S.own && pickUpload(S.own.home, ''); } })),
    // a user's New page / folder / Upload go into My notes (S.home); the owner's into the top level ('')
    makes && el('div.side-actions', {},
      el('div.side-split', {},
        el('button.side-new', { type: 'button', onclick: () => makeHere('page') }, el('span', { html: I.plus }), 'New page'),
        U.rootBtn)),
    el('div.side-scroll', {}, share && S.person && el('h2.side-head', { text: 'Shared with you' }), U.tree),
    !share && el('div.side-foot', {},
      U.inboxBtn = el('button.side-btn', { type: 'button', 'aria-haspopup': 'dialog', onclick: e => IB.toggle(e.currentTarget) }, el('span', { html: I.inbox }), 'Inbox',
        U.inboxCount = el('span.side-count.ib-count', { hidden: true })),
      el('button.side-btn', { type: 'button', onclick: () => atHome('sharing') }, el('span', { html: I.people }), 'Sharing'),
      trashButton(),
      U.acctBtn = el('button.side-btn.acct-btn', { type: 'button', title: 'Settings', onclick: () => (S.remote ? go('', SETTINGS) : openSettings()) })),
    share && hasTrash() && el('div.side-foot', {}, trashButton()));
  if (U.acctBtn) setAcct();
  if (!share && !preview) IB.start(IBC);

  U.helpBtn = iconBtn('help', 'Keyboard shortcuts', e => helpPop(e.currentTarget), '.help');
  U.helpBtn.textContent = '?';
  const top = el('header.top', {},
    !solo && iconBtn('menu', 'Show sidebar', () => U.side.toggle(), '.menu-btn'),
    U.crumbs, el('span.grow'), U.status, U.cmtBtn, U.histBtn, U.shareBtn, U.pageBtn, U.helpBtn);

  U.shareBar = el('div.sharebar');
  setShareBar(null);

  U.main = el('main.main', {}, top, U.shareBar, U.banner, el('div.scroll', {}, U.page, U.viewer, U.trash, U.settings, U.empty));
  U.shell = el('div.shell' + (solo ? '.no-side' : '') + (S.canEdit ? '' : '.readonly'), {},
    !solo && side, el('div.scrim', { onclick: closeSide }), U.main);
  U.scroll = U.main.querySelector('.scroll');
  U.scroll.addEventListener('scroll', savePosSoon, { passive: true });
  app.replaceChildren(U.shell);
  ensureToasts();

  bindTree();
  bindTitle();
  U.side = solo ? null : attachSidebar(U.shell, side, S.remote ? { get: (k, d) => lsGetIn('', k, d), set: (k, v) => lsSetIn('', k, v) } : { get: lsGet, set: lsSet });
  if (!solo) swipeDrawer(U.shell, side, { open: () => U.shell.classList.add('side-open'), close: closeSide, isOpen: () => U.shell.classList.contains('side-open') });
}

// "Shared · Can edit": a person share says it for the open page's item. Never the name the owner gave them.
function setShareBar(path) {
  if (!U.shareBar) return;
  // an account's own notes aren't shared with it: the bar shows only on what others shared with you
  // (nor on Settings or with nothing open)
  if (!guest()) { U.shareBar.hidden = !path || !(S.remote || othersAt(path)) || lsGetIn('', 'nosharebar', false); if (U.shareBar.hidden) return; }
  const ed = S.person || inRel(path) != null ? (path ? editAt(path) : null) : S.canEdit;
  // between accounts the sharer is named ("Shared by Maja"); a link never names anyone
  const from = account() ? fromAt(path) : '';
  fill(U.shareBar, el('span', { html: ed ? I.link : I.lock }), el('span', { text: from ? 'Shared by ' : 'Shared' }), from && el('strong.sb-from', { text: from }),
    ed != null && el('span', { text: ' · ' }), ed != null && el('strong', { text: ed ? 'Can edit' : 'View only' }),
    !guest() && iconBtn('close', 'Hide', () => { lsSetIn('', 'nosharebar', true); setShareBar(path); toast('Hidden on all pages. You can show it again in Settings.'); }, '.sb-close'));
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
  setPage({ editor: new Editor(U.host, { readOnly: !S.canEdit || S.person, onChange, confirm: askConfirm, links: { search: linkSearch, navigate: followLink, navigateWiki: followWiki, makePageLink, newPage: newSubpage, newDatabase: newInlineDatabase, warm: () => basesMod().catch(() => {}), syncRef, comment: () => CM.startFromSelection(), canComment: () => CM.available(), people: () => PEOPLE.list, mentioned: offerShare }, files: FILES }) });
  U.host.addEventListener('click', e => CM.clicked(e));
  U.title.readOnly = !S.canManage || S.person;
  // Stay blank while the tree and the page load; showing the empty state
  // now would flash "Start your first page" on every reload.
  U.page.hidden = true; U.empty.hidden = true;
  // drawn from the space this came from: keep showing it until the real one is here
  const painted = S.painted; S.painted = null;
  if (painted != null) { renderTree(); U.tree.parentElement.scrollTop = painted; } else S.favs = [];
  try { await Promise.all([loadTree(), loadFavs()]); } catch (e) { toastErr(e); }
  loadSide();
  if (!offline) setTimeout(() => offFlush().then(() => offPrefetch()), 1500);
  else { setOffline(false); setOffline(true); } // started without the server: say so
  const pend = S.pending; S.pending = null;
  const wantSet = settingsRoute(), wantTrash = hasTrash() ? trashRoute() : null, hash = wantTrash || wantSet ? null : parseHash();
  const first = hash || (pend && pend.path) || (S.fileShare ? (S.tree[0] || {}).path : null) || lsGet('last', null);
  // a user starts in My notes (its empty state when there's nothing yet), not on someone's shared page
  const target = first && (S.nodes.has(first) || first === hash || (pend && first === pend.path)) ? first : firstFile(S.user ? (S.nodes.get(S.home) || {}).children || [] : S.tree);
  if (wantSet) await openSettings(wantSet.tab, true);
  else if (wantTrash) await openTrash(wantTrash);
  else {
    if (target) { await openPath(target, { replace: true }); restorePos(target); }
    if (!cur) showEmpty();
  }
  trashCount(); runAct();
  if (pend && cur && cur.path === pend.path && editAt(cur.path)) {
    loading = true; try { editor.load(pend.content); } finally { loading = false; }
    cur.version = pend.version; onChange();
    toast('Restored your unsaved changes');
  }
  // Fetched when idle: the switcher and search open instantly the first time, and Settings (with Log out) offline too.
  (window.requestIdleCallback || (f => setTimeout(f, 1500)))(() => { if (S.started) { switcherMod().catch(() => {}); searchMod().catch(() => {}); if (!S.token) settingsMod().catch(() => {}); } });
  S.timers.push(setInterval(poll, 10000), setInterval(() => {
    offFlush();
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
  setTree(rootsOf(t));
  renderTree();
  refreshShared(); // shares follow moves and deletes on the server
}
const rootsOf = t => { t = okNodes(t); return t.length === 1 && t[0].path === '' && t[0].children ? t[0].children : t; };
function sortTree(tree, each) {
  // folders come first, but a page with pages inside (a folder too, on disk) keeps its place among the pages
  const page = n => (n.dir ? /\.md$/i.test(leadOf(n)?.path || '') : true), key = n => (base(n.path) + (n.dir ? '.md' : '')).toLowerCase();
  const order = ns => { const ps = ns.filter(page); if (ps.some(n => n.dir)) ns.splice(0, ns.length, ...ns.filter(n => !page(n)), ...ps.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))); };
  const walk = ns => { order(ns); ns.forEach(n => { each(n); if (n.children) walk(n.children); }); };
  walk(tree);
}
function setTree(t) {
  S.tree = S.raw = t;
  S.nodes = indexed(t);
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
}

let posTimer = null;
function savePosSoon() { if (!posTimer) posTimer = setTimeout(() => { posTimer = null; savePos(); }, 250); }
function savePos() {
  const p = cur && U.scroll && position(U.scroll, cur.file ? null : editor);
  if (p) lsSet('pos', { path: cur.path, ...p });
}
function restorePos(path, p = lsGet('pos', null)) {
  if (p && p.path === path && cur && cur.path === path) restore(U.scroll, cur.file ? null : editor, p, [U.page, U.viewer], () => cur && cur.path === path);
}
// Where each page was left in this tab, so Back (or a swipe back) returns to the same spot, the
// journal's table included, rather than to the top.
const LEFT = new Map();
function leavePos(to) {
  // the next page opens to be read: the keyboard doesn't stay up over it
  if (coarse() && cur?.path !== to && document.activeElement?.closest('.bw-editor')) document.activeElement.blur();
  const p = cur && U.scroll && position(U.scroll, cur.file ? null : editor);
  if (!p) return;
  LEFT.delete(cur.path); LEFT.set(cur.path, { path: cur.path, ...p });
  if (LEFT.size > 100) LEFT.delete(LEFT.keys().next().value);
}

// a share nothing was folded in yet shows its folders open
const openIn0 = id => (id ? (spaceOf(id)?.tree || []).filter(n => n.dir).map(n => n.path) : []);
const openSetIn = id => new Set(lsGetIn(id, 'open', null) || openIn0(id));
function openSet() { return S.remote ? openSetIn(S.remote) : new Set(lsGet('open', [])); }
function saveOpen(s) { lsSet('open', [...s]); }

// ---------- favorites: pages and folders pinned at the top of the sidebar, kept per account ----------
// The account's favorites (S.favsAll) hold pages from connected Burrows as "r:<share id>/<path>".
// S.favs is what this view shows: our own, or (on a share from another Burrow) that share's.
const favPre = (id = S.remote) => (id ? 'r:' + id + '/' : null);
function viewFavs(all, id = S.remote) {
  const pre = favPre(id);
  return pre ? all.filter(p => p.startsWith(pre)).map(p => p.slice(pre.length)) : all.filter(p => !p.startsWith('r:'));
}
async function loadFavs() {
  if (!account() && !S.remote) return;
  try { const f = await api('GET', '/api/favorites'); S.favsAll = Array.isArray(f) ? f : []; if (!S.remote) offSet('favs', S.favsAll); }
  catch (e) { S.favsAll = e.status === 0 && !S.remote ? offGet('favs', []) : []; }
  S.favs = viewFavs(S.favsAll);
  renderTree();
}
function saveFavs() {
  const pre = favPre(), all = S.favsAll || [];
  S.favsAll = pre ? [...all.filter(p => !p.startsWith(pre)), ...S.favs.map(p => pre + p)] : [...S.favs, ...all.filter(p => p.startsWith('r:'))];
  api('PUT', '/api/favorites', { paths: S.favsAll }).catch(e => toastErr(e));
}
// favorites from shares that are still in the sidebar
function remoteFavs() {
  if (guest()) return [];
  return (S.favsAll || []).map(p => /^r:([0-9a-f]+)\/(.+)$/.exec(p)).filter(Boolean)
    .map(([key, id, path]) => ({ key, id, path, r: (S.remotes || []).find(r => r.id === id) })).filter(f => f.r);
}
const favKey = p => (isLead(p) ? parentOf(p) : p);
const isFav = p => !!S.favs?.includes(favKey(p));
function toggleFav(p) {
  const k = favKey(p);
  S.favs = isFav(p) ? S.favs.filter(x => x !== k) : [...S.favs, k];
  saveFavs(); renderTree();
}
const favItem = p => (account() || S.remote) && S.nodes.has(favKey(p)) ? [isFav(p) ? 'Remove from Favorites' : 'Add to Favorites', () => toggleFav(p)] : null;
// Several changes in a row that end as one (a page becoming a folder with pages inside): the sidebar and the
// header wait for the last, so nothing shows halfway. Unless another page was opened meanwhile.
let held = null, holds = 0;
const waiting = () => holds > 0 && held === cur;
async function atOnce(run) {
  if (!holds++) held = cur;
  try { return await run(); } finally {
    if (!--holds) { held = null; updateHeader(); renderTree(); }
  }
}
function renderTree() {
  if (waiting()) return;
  // a name being typed in the tree stays put; finishing the rename redraws it
  if (!U.tree || S.renaming) return;
  const open = openSet();
  const out = [];
  // fav: rows in the Favorites section (copies of tree rows, folded and unfolded on their own)
  const hint = (text, depth, extra = {}) => { const e = el('div.row.hint', { text, ...extra }); e.style.setProperty('--depth', depth); out.push(e); };
  const add = (row, depth) => { row.style.setProperty('--depth', depth); row.setAttribute('aria-level', depth + 1); out.push(row); };
  // sp: another space's rows ({id, open, ro(n)}); without it, the open one's
  const walk = (ns, depth, fav = false, dir = '', sp = null) => ns.forEach(n => {
    const lead = leadOf(n), kids = lead ? n.children.filter(c => c !== lead) : n.children, fold = n.dir && (!lead || kids.length > 0);
    // a locked folder always shows folded: its contents aren't there until it's unlocked
    const isOpen = fold && n.lock !== 'locked' && (sp ? sp.open : open).has(openKey(n.path, fav));
    if (sp) {
      const name = n.dir ? base(n.path) : shown(isNotePath(n.path) ? n.title || stem(base(n.path)) : base(n.path)), sh = !sp.id && S.shared.get(n.path);
      add(el('div.row' + (n.dir ? '.dir' : isNote(n) ? '' : '.file') + (lead ? '.lead' : '') + (fav ? '.in-fav' : '') + (isOpen ? '.open' : ''), {
        'data-space': sp.id, 'data-far': n.path, 'data-key': openKey(n.path, fav), role: 'treeitem', tabindex: '0', 'aria-expanded': fold ? String(isOpen) : null, 'aria-label': name, title: lead ? lead.path : n.path,
      }, el('span.twisty', { html: fold ? I.chev : '' }), el('span.ico', { html: nodeIcon(lead || n) }), el('span.name', { text: name }),
      n.lock && el('span.lock-ico' + (n.lock === 'open' ? '.open' : ''), { title: 'Locked with a password', html: I.lock }),
      depth === 0 && sp.ro(n) && el('span.ro-ico', { title: 'View only', html: I.noEdit }),
      sh && el('span.sh-ico', { title: sharedText(sh), html: sh.people.length ? I.people : I.link }),
      el('button.more', { type: 'button', title: 'More actions', 'aria-label': 'More actions for ' + name, html: I.more })), depth);
      if (isOpen) {
        if (!kids?.length) hint('Empty folder', depth + 1);
        // a folder of days with a base: a journal, as far as can be told from here
        else if (lead && /\.base$/i.test(lead.path) && kids.some(k => !k.dir && DAY_RE.test(base(k.path)))) walkDays(kids, depth + 1, fav, n.path, sp);
        else walk(kids, depth + 1, fav, n.path, sp);
      }
      return;
    }
    const row = el('div.row' + (n.dir ? '.dir' : isNote(n) ? '' : '.file') + (lead ? '.lead' : '') + (fav ? '.in-fav' : '') + (isOpen ? '.open' : ''), {
      'data-path': n.path, 'data-lead': lead ? lead.path : null, draggable: !fav && alterAt(n.path) ? 'true' : null, role: 'treeitem', tabindex: '0',
      'aria-expanded': fold ? String(isOpen) : null, title: lead ? lead.path : n.path,
    },
    el('span.twisty', { html: fold ? I.chev : '' }),
    el('span.ico', { html: nodeIcon(lead || n) }),
    el('span.name', { text: label(n.path, n.dir) }),
    n.lock && el('span.lock-ico' + (n.lock === 'open' ? '.open' : ''), { title: n.lock === 'open' ? 'Locked with a password · open for now' : 'Locked with a password', 'aria-label': n.lock === 'open' ? 'Locked, open for now' : 'Locked', html: I.lock }),
    // mixed access: the read items say so
    ((S.person && (S.canEdit || S.remote)) || inRel(n.path) != null) && depth === 0 && !itemEdit(itemOf(n.path)) && el('span.ro-ico', { title: 'View only', 'aria-label': 'View only', html: I.noEdit }),
    account() && S.shared && S.shared.get(n.path) && el('span.sh-ico', { title: sharedText(S.shared.get(n.path)), 'aria-label': sharedText(S.shared.get(n.path)), html: S.shared.get(n.path).people.length ? I.people : I.link }),
    (alterAt(n.path) || (n.dir && manageIn(n.path)) || canShareAt(n.path) || (n.dir && canZip()) || isFile(n)) && el('button.more'
, { type: 'button', title: 'More actions', 'aria-label': 'More actions for ' + label(n.path, n.dir), html: I.more }));
    row.setAttribute('aria-label', [label(n.path, n.dir), ...[...row.querySelectorAll('.lock-ico, .ro-ico, .sh-ico')].map(x => x.getAttribute('aria-label'))].join(', '));
    add(row, depth);
    if (isOpen) {
      if (kids && kids.length) (journalNow(n.path) ? walkDays : walk)(kids, depth + 1, fav, n.path);
      else hint('Empty folder', depth + 1);
    }
  });
  // a journal's pages: its other pages, the newest month's days, then the older months and years folded
  // (rows of their own, opened and closed as folders are; the files stay where they are)
  const walkDays = (kids, depth, fav, dir, sp = null) => {
    const g = dayGroups(kids, k => (k.dir ? '' : base(k.path)));
    walk(g.other, depth, fav, dir, sp); walk(g.days, depth, fav, dir, sp);
    const group = (key, text, n, d, inner) => {
      const k = openKey(dir, fav) + '#' + key, isOpen = (sp ? sp.open : open).has(k);
      const row = el('div.row.dir.days' + (fav ? '.in-fav' : '') + (isOpen ? '.open' : ''), { ...(sp ? { 'data-space': sp.id, 'data-key': k } : { 'data-group': k, 'data-dir': dir }), role: 'treeitem', tabindex: '0', 'aria-expanded': String(isOpen), 'aria-label': text + ', ' + (n === 1 ? '1 page' : n + ' pages') },
        el('span.twisty', { html: I.chev }), el('span.ico', { html: I.cal }), el('span.name', { text }), el('span.row-n', { text: String(n), 'aria-label': n === 1 ? '1 page' : n + ' pages' }));
      add(row, d);
      if (isOpen) inner();
    };
    const month = d => m => group(m.key, m.label, m.items.length, d, () => walk(m.items, d + 1, fav, dir, sp));
    g.months.forEach(month(depth));
    g.years.forEach(y => group(y.key, y.label, y.months.reduce((a, m) => a + m.items.length, 0), depth, () => y.months.forEach(month(depth + 1))));
  };
  // "Shared with you", grouped by who shared it: "From Maja", "From Robin"
  const sharedSection = (nodes, from = n => fromAt(n.path), sp = null) => {
    if (!nodes.length) return;
    out.push(el('h2.side-head.side-head-2', { text: 'Shared with you' }));
    for (const g of bySharer(nodes, from)) {
      if (g.from) out.push(el('h3.side-sub', { text: 'From ' + g.from }));
      walk(g.nodes, 0, false, '', sp);
    }
  };
  // your notes: this space's, or (on a share) the rows of another
  const own = S.remote ? S.own : S, home = S.remote ? own && { id: '', open: openSetIn(''), ro: n => { const it = itemIn(own.items, own.inRoot && inside(n.path, own.inRoot) ? n.path.slice(own.inRoot.length + 1) : n.path); return !!it && !itemEdit(it); } } : null;
  const favs = (S.remote ? (S.favsAll || []).filter(p => !p.startsWith('r:')) : S.favs || []).map(p => own?.nodes.get(p)).filter(Boolean); // gone or not visible: left out, kept in the list
  const rfavs = remoteFavs();
  if (favs.length || rfavs.length) {
    out.push(el('h2.side-head', { text: 'Favorites' }));
    walk(favs, 0, true, '', home);
    for (const f of rfavs) {
      const name = isNotePath(f.path) ? stem(base(f.path)) : base(f.path), from = fromName(f.r.from);
      const row = el('div.row.remote.remote-fav', { 'data-remote': f.id, 'data-rpath': f.path, role: 'treeitem', tabindex: '0', 'aria-label': name, title: name + ' · from ' + from },
        el('span.twisty'), el('span.ico', { html: nodeIcon(spaceOf(f.id)?.nodes.get(f.path) || { path: f.path, dir: false }) }), el('span.name', {}, name, el('span.row-from', { text: from })),
        el('button.more', { type: 'button', title: 'More actions', 'aria-label': 'More actions for ' + name, html: I.more }));
      add(row, 0);
    }
    if (!own?.user) out.push(el('h2.side-head.side-head-2', { text: S.person && !S.remote ? 'Shared with you' : 'Pages' }));
  }
  // what connected Burrows share with you, by Burrow
  const remoteSection = () => {
    const rs = guest() ? [] : S.remotes || [];
    if (rs.length) out.push(el('h2.side-head.side-head-2', { text: 'From other Burrows' }));
    for (const r of rs) {
      const here = r.id === S.remote, x = spaceOf(r.id), name = fromName(r.from) + (r.kind === 'dir' && r.name ? ' · ' + r.name : '');
      out.push(el('h3.side-sub', {}, el('span.side-sub-name', { text: name }), el('button.more', { type: 'button', 'data-share': r.id, title: 'More actions', 'aria-label': 'More actions for ' + name, html: I.more })));
      const its = x?.info?.items, ro = n => (its ? !itemEdit(itemIn(its, n.path)) : x.info?.perm === 'read');
      if (x?.tree.length) walk(x.tree, 0, false, '', here ? null : { id: r.id, open: openSetIn(r.id), ro });
      else if (r.locked && !x) hint('Needs its password', 0, { 'data-remote': r.id, role: 'treeitem', tabindex: '0', class: 'row hint is-link' });
      else if (x) hint('Nothing is shared with you right now', 0);
      else if (S.asked) hint('Can’t be reached right now', 0);
    }
  };
  if (S.remote && !own) ; // not here yet
  else if (own.user) {
    // My notes is a section (its pages at the top level), then the shared items as on a person link
    const notes = own.tree.find(n => n.path === own.home), rest = own.tree.filter(n => n !== notes);
    out.push(el('h2.side-head', { text: 'My notes' }));
    if (notes?.children?.length) walk(notes.children, 0, false, '', home);
    else out.push(el('p.tree-empty', { text: 'No pages yet.' }));
    home ? sharedSection(rest, n => { const f = itemIn(own.items, n.path)?.from; return f && f !== 'you' ? f : ''; }, home) : sharedSection(rest);
  } else {
    walk(own.tree, 0, false, '', home);
    if (!own.tree.length) out.push(el('p.tree-empty', { text: S.person && !S.remote ? 'Nothing is shared with you right now.' : S.remote || S.canManage ? 'No pages yet.' : 'No pages shared.' }));
    if (own.inTree && own.inTree.length) home ? sharedSection(own.inTree, n => itemIn(own.items, base(n.path))?.from || '', home) : sharedSection(own.inTree);
  }
  remoteSection();

  // the same tree as shown (the 30-second refresh, a re-render that changed nothing): left as it is, with
  // its focus, hover and open menu
  const html = out.map(n => n ? n.outerHTML : '').join('\n');
  if (html === S.treeHtml && U.tree.childElementCount) { markActive(); return; }
  S.treeHtml = html;
  // the row with the keyboard focus keeps it
  const f = document.activeElement?.closest?.('.row');
  const rowId = r => [r.dataset.space, r.dataset.key, r.dataset.path, r.classList.contains('in-fav')].join('\n');
  const fk = f && U.tree.contains(f) ? rowId(f) : null;
  // each run of rows is a tree named by the heading above it, as a tree can't hold headings
  const parts = [];
  let rows = null, head = 'Pages';
  for (const n of out.filter(Boolean)) {
    if (!n.classList.contains('row')) { rows = null; head = n.textContent; parts.push(n); continue; }
    if (!rows) parts.push(rows = el('div.tree-rows', { role: 'tree', 'aria-label': head }));
    rows.append(n);
  }
  U.tree.replaceChildren(...parts);
  markActive();
  if (fk) [...U.tree.querySelectorAll('.row')].find(r => rowId(r) === fk)?.focus({ preventScroll: true });
}

function markActive() {
  if (!U.tree || waiting()) return;
  U.tree.querySelectorAll('.row.active, .row[aria-current]').forEach(r => { r.classList.remove('active'); r.removeAttribute('aria-current'); });
  if (cur) { const r = rowFor(cur.path); if (r) { r.classList.add('active'); r.setAttribute('aria-current', 'page'); } }
  U.tree.querySelectorAll('.row.in-fav').forEach(r => r.classList.toggle('active', !!cur && (r.dataset.path === cur.path || r.dataset.lead === cur.path)));
  U.tree.querySelectorAll('.row.remote-fav').forEach(r => r.classList.toggle('active', !!cur && r.dataset.remote === S.remote && r.dataset.rpath === cur.path));
  paintSel();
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
  for (const k of dayGroupsOf(path)) if (!s.has(k)) { s.add(k); changed = true; }
  if (changed) { saveOpen(s); renderTree(); }
}

// Rows of the other spaces: a folder folds, a page opens there.
function toggleFar(id, key, force) {
  const s = openSetIn(id), want = force ?? !s.has(key);
  want ? s.add(key) : s.delete(key);
  lsSetIn(id, 'open', [...s]); renderTree();
}
function farClick(row, twisty) {
  const { space: id, key, far: path } = row.dataset;
  const n = path == null ? null : (id ? spaceOf(id) : S.own)?.nodes.get(path);
  if (n && n.lock === 'locked') return go(id, '', ['unlock', path]);
  if (!n || (n.dir && (!leadOf(n) || (twisty && row.hasAttribute('aria-expanded'))))) return toggleFar(id, key);
  openIn(id, path);
}
// The same menu as on the open space's rows; what needs its page goes there and does it.
function farMenu(row, anchor, at) {
  const { space: id, far: path } = row.dataset, sp = path == null ? null : id ? spaceOf(id) : S.own, n = sp?.nodes.get(path);
  if (!n || (id && !sp.info)) return;
  const run = {
    'Upload files': () => pickUpload(path, id),
    'Download': () => saveUrl(urlAt(id, '/api/file?path=' + encodeURIComponent(path) + '&download=1'), base(path)),
    'Export folder (.zip)': () => exportZip(path, apiAt(id)),
    'Move to trash': () => farDel(id, path),
  };
  openMenu(withSpace(id, () => itemItems(n)).map(i => i && [i[0], / Favorites$/.test(i[0]) ? () => farFav(id, path) : run[i[0]] || (() => go(id, '', ['item', path, i[0]])), ...i.slice(2)]), anchor, at);
}
function farFav(id, path) {
  const k = (favPre(id) || '') + path, all = S.favsAll || [];
  S.favsAll = all.includes(k) ? all.filter(p => p !== k) : [...all, k]; S.favs = viewFavs(S.favsAll);
  api('PUT', '/api/favorites', { paths: S.favsAll }).catch(x => toastErr(x)); renderTree();
}
async function farDel(id, path) {
  const { what, bare, ask } = withSpace(id, () => delAsk([path]));
  if (!await askConfirm(ask)) return;
  try { await apiAt(id)('POST', '/api/delete', { path }); } catch (e) { return toastErr(e); }
  toast(bare ? `Deleted ${what}` : `Moved ${what} to the trash`);
  loadSide();
}
// The trashes there are: yours, and one for each Burrow that lets you delete something
function trashPlaces() {
  const can = i => i && (i.items ? i.items.some(x => x.perm === 'edit' && x.is_dir) : i.perm === 'edit' && i.kind !== 'file');
  const there = guest() ? [] : (S.remotes || []).filter(r => r.id === S.remote || can(spaceOf(r.id)?.info));
  return there.length ? [{ text: 'Your notes', on: !S.remote, go: () => go('', TRASH) }, ...there.map(r => ({ text: fromName(r.from), on: r.id === S.remote, go: () => go(r.id, TRASH) }))] : [];
}
// what a whole share can do, by its Burrow's name
function shareItems(id) {
  const r = S.remotes.find(x => x.id === id); if (!r) return [];
  const here = id === S.remote;
  return tidyItems([...(here && manageIn('') ? [['New page', () => createNote('')], ['New folder', () => createFolder('')], null] : []),
    ['Remove', () => removeRemote(r), 'danger']]);
}

function bindTree() {
  const t = U.tree;
  t.addEventListener('mousedown', e => { if (e.shiftKey && e.target.closest('.row')) e.preventDefault(); }); // no text selected
  t.addEventListener('click', e => {
    const g = e.target.closest('.row[data-group]');
    if (g) return toggleDir(g.dataset.group);
    const far = e.target.closest('.row[data-space]');
    if (far) {
      const more = e.target.closest('.more');
      return more ? farMenu(far, more) : farClick(far, !!e.target.closest('.twisty'));
    }
    const head = e.target.closest('.side-sub .more');
    if (head) return openMenu(shareItems(head.dataset.share), head);
    const rm = e.target.closest('.row[data-remote]');
    if (rm) {
      const r = (S.remotes || []).find(x => x.id === rm.dataset.remote); if (!r) return;
      const rp = rm.dataset.rpath, open = () => (rp ? openIn(r.id, rp) : r.id !== S.remote && go(r.id));
      const more = e.target.closest('.more');
      if (more && rp) return openMenu([['Open', open], ['Remove from Favorites', () => {
        const k = 'r:' + r.id + '/' + rp;
        S.favsAll = (S.favsAll || []).filter(p => p !== k); S.favs = viewFavs(S.favsAll);
        api('PUT', '/api/favorites', { paths: S.favsAll }).catch(x => toastErr(x)); renderTree();
      }]], more);
      return open();
    }
    const row = e.target.closest('.row[data-path]');
    if (!row || e.target.closest('input')) return;
    const n = S.nodes.get(row.dataset.path); if (!n) return;
    if (e.target.closest('.more')) { e.stopPropagation(); return itemMenu(n, e.target.closest('.more')); }
    if (selClick(e, row)) return;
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
    const row = e.target.closest('.row[data-path], .row[data-far]');
    if (!row || e.target.closest('input, .more')) return;
    const x = e.clientX, y = e.clientY;
    clearTimeout(hold?.t);
    hold = { x, y, fired: false, t: setTimeout(() => {
      const n = S.nodes.get(row.dataset.path), far = row.dataset.far != null; if ((!n && !far) || !row.isConnected) return;
      hold.fired = true;
      navigator.vibrate?.(10);
      if (far) return farMenu(row, row.querySelector('.more'));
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
    const row = e.target.closest('.row[data-path]'), far = e.target.closest('.row[data-far]');
    if (e.target.closest('input')) return;
    if (far) { e.preventDefault(); return farMenu(far, far.querySelector('.more'), e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : null); }
    // the empty space below the pages: the root's menu
    if (!row) { if (U.rootBtn && !e.target.closest('.row')) { e.preventDefault(); openMenu(rootItems(), U.rootBtn, e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : null); } return; }
    const n = S.nodes.get(row.dataset.path); if (!n) return;
    e.preventDefault();
    const byKey = !e.clientX && !e.clientY;
    itemMenu(n, row.querySelector('.more') || row, byKey ? null : { x: e.clientX, y: e.clientY });
  });
  t.addEventListener('keydown', e => {
    if (e.target.matches?.('.row[data-remote]') && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); return e.target.click(); }
    const row = e.target.closest('.row[data-path], .row[data-group], .row[data-space]');
    if (!row || e.target !== row) return;
    const far = row.dataset.space != null, fold = v => (far ? toggleFar(row.dataset.space, row.dataset.key, v) : toggleDir(key, v));
    const rows = [...t.querySelectorAll('.row[data-path], .row[data-group], .row[data-space]')], i = rows.indexOf(row), n = S.nodes.get(row.dataset.path);
    const key = row.dataset.group || (n && openKey(n.path, row.classList.contains('in-fav')));
    if (!far && selKey(e, row, e.key === 'ArrowDown' ? rows[i + 1] : e.key === 'ArrowUp' ? rows[i - 1] : null)) ;
    else if (e.key === 'ArrowDown' && rows[i + 1]) rows[i + 1].focus();
    else if (e.key === 'ArrowUp' && rows[i - 1]) rows[i - 1].focus();
    else if (e.key === 'ArrowRight' && row.hasAttribute('aria-expanded')) fold(true);
    else if (e.key === 'ArrowLeft' && row.hasAttribute('aria-expanded')) fold(false);
    else if (e.key === 'Enter' || e.key === ' ') row.click();
    else if (e.key === 'F2' && n && alterAt(n.path)) renameInline(n);
    else return;
    e.preventDefault();
    if (!far && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { const r = row.dataset.group ? t.querySelector('.row[data-group="' + CSS.escape(row.dataset.group) + '"]') : rowFor(n.path); if (r) r.focus(); }
  });
  if (!S.canManage) return;
  // null: on another space's row, or (on a share) not on one of its own: nothing is dropped across Burrows
  const destFor = e => {
    if (e.target.closest('.row[data-space], .row[data-remote]')) return null;
    const g = e.target.closest('.row[data-group]');
    if (g) return g.dataset.dir;
    const row = e.target.closest('.row[data-path]');
    if (!row) return S.remote ? null : S.home;
    const n = S.nodes.get(row.dataset.path);
    return n && n.dir ? n.path : parentOf(row.dataset.path);
  };
  const mark = dest => {
    t.querySelectorAll('.drop').forEach(x => x.classList.remove('drop'));
    t.classList.remove('drop-root');
    if (dest == null) return;
    if (dest === S.home) t.classList.add('drop-root'); else { const r = rowFor(dest); if (r) r.classList.add('drop'); }
  };
  t.addEventListener('dragstart', e => {
    const row = e.target.closest('.row[data-path]'); if (!row || S.renaming) return e.preventDefault();
    S.drag = together(row.dataset.path);
    if (S.drag.length === 1) clearSel();
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', S.drag.join('\n'));
    dragImage(e, S.drag.length);
    for (const p of S.drag) rowFor(p)?.classList.add('dragging');
  });
  const osFiles = e => !S.drag && e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  t.addEventListener('dragover', e => {
    if (osFiles(e)) { const d = destFor(e); if (d == null || !manageIn(d)) return mark(null); e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; return mark(d); }
    if (!S.drag) return;
    const dest = destFor(e);
    if (dest == null || !canDrop(S.drag, dest)) return mark(null);
    e.preventDefault(); e.dataTransfer.dropEffect = 'move'; mark(dest);
  });
  t.addEventListener('dragleave', e => { if (!t.contains(e.relatedTarget)) mark(null); });
  t.addEventListener('drop', e => {
    const from = S.drag, dest = destFor(e);
    e.preventDefault(); mark(null);
    if (!from && e.dataTransfer.files.length) return dest != null && manageIn(dest) && uploadFiles([...e.dataTransfer.files], dest);
    S.drag = null;
    if (from && dest != null) moveInto(from, dest);
  });
  t.addEventListener('dragend', () => { S.drag = null; mark(null); t.querySelectorAll('.dragging').forEach(x => x.classList.remove('dragging')); });
}

// ---------- journals ----------
// A journal is a database whose pages are days: a folder with a base of its own name that says
// `journal: true` (Diary/Diary.base, Diary/2026-12-08.md). New › Journal makes one anywhere. Its New
// makes a page named for today from the journal's template (rename it for another day); a day's page
// shows its date and steps to the days around it.
const journalBase = dir => { const n = S.nodes.get(dir), l = leadOf(n); return l && /\.base$/i.test(l.path) ? l.path : null; };
const JOURNALS = new Map(); // base path -> Promise<boolean>, refreshed when bases change
const JOURNAL_IS = new Map(); // base path -> boolean, once known: what the sidebar draws from
function isJournal(dir) {
  const bp = journalBase(dir);
  if (!bp) return Promise.resolve(false);
  if (!JOURNALS.has(bp)) JOURNALS.set(bp, Promise.all([import('./bases.js'), baseText(bp)]).then(([B, t]) => B.parseBase(t || '').config?.journal === true, () => false).then(v => {
    if (JOURNAL_IS.get(bp) !== v) { JOURNAL_IS.set(bp, v); const here = cur && inside(cur.path, dir); if (here) expandTo(cur.path); renderTree(); if (here) revealActive(); }
    return v;
  }));
  return JOURNALS.get(bp);
}
// the sidebar: is it a journal (as far as known yet; finding out redraws it)
function journalNow(dir) { const bp = journalBase(dir); if (!bp) return false; isJournal(dir); return JOURNAL_IS.get(bp) === true; }
// the sidebar's month and year rows a journal's day page is in (none for the newest month's days)
function dayGroupsOf(path) {
  const dir = parentOf(path), n = S.nodes.get(dir);
  if (!n || !journalNow(dir)) return [];
  const g = dayGroups(n.children, k => (k.dir ? '' : base(k.path))), p = S.nodes.get(path);
  if (g.months.some(m => m.items.includes(p))) return [dir + '#' + base(path).slice(0, 7)];
  const y = g.years.find(y => y.months.some(m => m.items.includes(p)));
  return y ? [dir + '#' + y.key, dir + '#' + base(path).slice(0, 7)] : [];
}
const journalDays = dir => (S.nodes.get(dir)?.children || []).map(n => !n.dir && DAY_RE.exec(base(n.path))?.[1]).filter(Boolean).sort();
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
// New in a journal: a page named for today ("2026-12-08 2" when today's exists), opened; rename it for
// another day
async function newDay(dir, tpl = null) {
  try {
    const day = ymd(new Date()), t = tpl || dayTemplate(templatesIn(dir));
    const r = await api('POST', '/api/note', { path: join(dir, day + '.md'), unique: true });
    if (t) {
      const src = await api('GET', '/api/note?path=' + encodeURIComponent(t));
      await api('PUT', '/api/note', { path: r.path, content: fillTemplate(src.content, stem(base(r.path))), version: null });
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
    const t = dayTemplate(templatesIn(dir));
    try { await api('POST', '/api/note', { path }); }
    catch (e) { if (e.status !== 409) throw e; await loadTree(); return openPath(path); } // made elsewhere meanwhile
    if (t) {
      const r = await api('GET', '/api/note?path=' + encodeURIComponent(t));
      await api('PUT', '/api/note', { path, content: fillTemplate(r.content, day), version: null });
    }
    toggleDir(dir, true);
    await loadTree();
    propsChanged();
    await openNote(path);
  } catch (e) { toastErr(e); }
}
// Today from the keyboard: in the open page's journal, else the last one used, else the first there is
async function openToday() {
  const today = ymd(new Date()), dirs = [cur && parentOf(cur.path), lsGet('journal', null), ...[...S.nodes.values()].filter(n => n.dir).map(n => n.path)];
  for (const d of dirs) if (d && (manageIn(d) || S.nodes.get(join(d, today + '.md'))) && await isJournal(d)) return openDay(d);
  if (S.remote) return go('', '', ['today']); // none here: your own
  toast('There’s no journal yet. Make one with New journal in the sidebar’s ⋯ menu.');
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
  const short = d => dayLabel(d, { weekday: 'short', month: 'short', year: false });
  const step = (d, icon, label) => el('button.day-step', { type: 'button', html: icon, disabled: !d, title: d ? label + ': ' + short(d) : 'No ' + label.toLowerCase() + ' page',
    'aria-label': d ? label + ' page, ' + dayLabel(d) : 'No ' + label.toLowerCase() + ' page', onclick: () => d && openDay(dir, d) });
  const toToday = day !== today && (manageIn(dir) || S.nodes.get(join(dir, today + '.md')));
  U.daybar.replaceChildren(step(prev, I.prev, 'Earlier'), el('span.day-date', { text: dayLabel(day) }), step(next, I.next, 'Later'),
    ...(toToday ? [el('button.day-today', { type: 'button', text: 'Today', onclick: () => openDay(dir) })] : []));
}

// ---------- create, duplicate, move, delete ----------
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
const DROPPED = new Map(); // what went with its line (by file name), for when the line comes back: undo, or cut and paste
const BACK = new Map(); // those on their way back
const stemBase = p => base(p).replace(/\.base$/i, '');
const showsDb = g => !!editor && baseEmbeds(editor.markdown()).has(g);
async function dropInlineDbs(path, gone) {
  const dir = parentOf(path);
  let changed = false;
  for (const g of gone) {
    const name = g.replace(/\.base$/i, ''), n = (S.nodes.get(dir)?.children || []).find(c => c.dir && base(c.path).toLowerCase() === name);
    const lead = leadOf(n);
    if (!n || !lead || !/\.base$/i.test(lead.path)) continue; // not a database inside this page
    const back = () => cur?.path === path && showsDb(g);
    if (back()) continue;
    const inside = (n.children || []).filter(c => c !== lead).length;
    if (inside && (!await askConfirm({
      title: `Delete “${base(n.path)}” too?`,
      body: `It’s no longer shown on this page, but it still holds ${inside} item${inside === 1 ? '' : 's'}. Move the database and everything in it to the trash, or keep it in the sidebar.`,
      ok: 'Move to trash', cancel: 'Keep it', danger: true,
    }) || back())) continue;
    const was = { name: base(n.path), folder: n.path, text: (await api('GET', '/api/text?path=' + encodeURIComponent(lead.path))).content };
    await api('POST', '/api/delete', { path: n.path });
    if (inside) was.trash = trashItems(await api('GET', '/api/trash')).filter(t => t.path === n.path).sort((a, b) => b.deleted_at - a.deleted_at)[0]?.id;
    DROPPED.set(g, was);
    changed = true;
  }
  if (!changed) return;
  await atOnce(async () => {
    await loadTree(); propsChanged(); trashCount();
    const d = S.nodes.get(dir);
    if (cur && cur.path === path && d && (d.children || []).length === 1 && !cur.dirty) {
      if (await move(path, join(parentOf(dir), base(path)))) { await api('POST', '/api/delete', { path: dir }); await loadTree(); }
    }
  });
}

// a line showing a deleted database is back on the open page: so is the database
function dbLinesBack() {
  if (!DROPPED.size) return;
  const saved = baseEmbeds(cur.saved);
  for (const g of baseEmbeds(editor.markdown())) {
    if (!DROPPED.has(g) || saved.has(g) || COMING.has(g)) continue;
    const was = DROPPED.get(g), c = cur;
    DROPPED.delete(g); COMING.add(g); BACK.set(g, was);
    dbChain = dbChain.then(() => atOnce(() => bringBack(c, g, was))).catch(e => { DROPPED.set(g, was); toastErr(e); })
      .finally(() => { COMING.delete(g); BACK.delete(g); return embedsArrived(); }).catch(() => {});
  }
}
async function bringBack(c, g, was) {
  if (c === cur) await flush();
  if (c !== cur || !showsDb(g)) { DROPPED.set(g, was); return; }
  const dir = await pageFolder(), folder = dir && join(dir, was.name);
  if (!dir) throw new Error('Couldn’t bring the database back.');
  if (was.trash) {
    const from = parentOf(was.folder), had = S.nodes.has(from);
    const r = await api('POST', '/api/trash/restore', { id: was.trash });
    await loadTree();
    // pasted on another page: it moves there, and the folder the restore made for it goes
    if (r.path !== folder && await move(r.path, folder) && !had && S.nodes.get(from)?.children?.length === 0) await api('POST', '/api/delete', { path: from });
  } else await writeDb(folder, was.text.split(JSON.stringify(was.folder)).join(JSON.stringify(folder)));
  await loadTree(); propsChanged(); trashCount();
}
// a database being made is there now: show it
async function embedsArrived() {
  await refsChanged();
  if (U.host.querySelector('.bw-emb-coming')) editor?.refreshEmbeds();
}
async function writeDb(folder, text) {
  await api('POST', '/api/folder', { path: folder });
  await api('PUT', '/api/text', { path: join(folder, base(folder) + '.base'), content: text, version: null });
}
// The folder of what's inside the open page, which becomes a page with pages inside if it isn't one yet
async function pageFolder() {
  const was = cur.path;
  if (isLead(was)) return parentOf(was);
  const dir = join(parentOf(was), stem(base(was)));
  if (!S.nodes.get(dir)?.dir) await api('POST', '/api/folder', { path: dir });
  return await move(was, join(dir, base(was))) ? dir : null;
}

// "/Database": a new database inside the open page, shown where the slash was (as Notion's inline
// databases). The page becomes a page with pages inside if it isn't one yet; the database is a folder
// in it holding a base of the same name, with a name no other file has so the embed finds it.
const COMING = new Set(); // databases being made, by file name
async function newInlineDatabase(insert) {
  if (!cur || cur.file || !editAt(cur.path) || !manageIn(parentOf(cur.path))) return toast('You can’t add a database here.', 'err');
  const names = new Set([...S.nodes.keys()].map(p => base(p).toLowerCase()));
  let name = 'Untitled database';
  for (let i = 2; names.has(name.toLowerCase()) || names.has(name.toLowerCase() + '.base'); i++) name = 'Untitled database ' + i;
  const file = name.toLowerCase() + '.base';
  COMING.add(file);
  DROPPED.delete(file); // one deleted before had this name too: this is a new one
  if (!insert(name + '.base')) return COMING.delete(file);
  // after a deletion that's still going on: that one may move the page
  return dbChain = dbChain.then(() => makeInlineDb(cur, name, file));
}
async function makeInlineDb(page, name, file) {
  try {
    if (page !== cur) return toast('The database wasn’t added: another page was opened.', 'err');
    DROPPED.delete(file);
    await flush();
    if (!await atOnce(async () => {
      const dir = await pageFolder();
      if (!dir) return false;
      await writeDb(join(dir, name), dbText(join(dir, name)));
      await loadTree(); propsChanged();
      return true;
    })) return;
    COMING.delete(file);
    await embedsArrived();
    toast('Database added');
  } catch (e) { toastErr(e); } finally {
    if (COMING.delete(file)) editor?.refreshEmbeds();
  }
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
      // a page: its name may be taken in the folder (renamePage gives it an id then)
      if (!n.dir && !isFile(n)) { const p = await renamePage(n.path, v); if (p) at = p; else renderTree(); }
      else if (!(await move(n.path, to))) renderTree();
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
  return from === to || (await moveAll([[from, to]])).length === 1;
}
// Move each [from, to]; returns the ones that moved, and says why another didn't.
const moveAll = pairs => atOnce(() => moveItems(pairs));
async function moveItems(pairs) {
  await flush();
  const done = [], failed = [], updated = new Set();
  let n = 0, handed = false;
  S.moving = true;
  try {
    for (const [from, to] of pairs) {
      try {
        const r = await api('POST', '/api/move', { from, to });
        done.push([from, to]);
        n += (r && r.updated_count) || 0;
        for (const p of (r && r.updated) || []) updated.add(p);
        handed ||= !!(r && r.handed_over);
      } catch (e) { failed.push([from, e]); }
    }
  } finally { S.moving = false; }
  if (failed.length) {
    const [p, e] = failed[0], why = e.status === 409 ? 'Something with that name already exists there.' : null;
    pairs.length === 1 ? toastErr(e, why) : toast(failed.length === 1 ? `${things([p])} wasn’t moved. ${why || e.message}` : `${failed.length} items weren’t moved. ${why || e.message}`, 'err');
  }
  if (!done.length) return done;
  const to2 = p => done.reduce((q, [from, to]) => (q === p ? remap(p, from, to) : q), p);
  const here = cur && done.some(([from]) => inside(cur.path, from));
  if (here) {
    cur.path = to2(cur.path);
    setHash(cur.path, true); lsSet('last', cur.path); updateHeader();
  }
  // The server rewrote links to the moved item across the vault.
  if (n) toast(`Updated links in ${n} page${n === 1 ? '' : 's'}`);
  propsChanged();
  saveOpen(new Set([...openSet()].map(to2)));
  lsSet('recent', lsGet('recent', []).map(to2));
  if (S.favs?.some(p => to2(p) !== p)) { S.favs = S.favs.map(to2); saveFavs(); }
  try { await loadTree(); } catch (e) { toastErr(e); }
  updateHeader(); // a page and its folder are one item: the path reads right once the tree is in
  if (here && handed) { await openPath(cur.path, { force: true, replace: true }); return done; } // someone else's page now
  if (cur && !cur.file && updated.has(cur.path)) {
    if (cur.dirty || saveP) { clearTimeout(saveTimer); cur.conflict = true; setStatus('Not saved', 'err'); banner('conflict'); }
    else await reloadNote();
  } else await refsChanged();
  if (here && cur && cur.file) renderViewer();
  return done;
}
const canDrop = (list, dest) => {
  const go = list.filter(p => parentOf(p) !== dest);
  return go.length > 0 && list.every(p => !inside(dest, p)) && go.every(p => alterAt(p) && (moveOk(p, dest) || handOver(p, dest)));
};
// Move sidebar items into folder `dest`, asking first when others will see them there.
async function moveInto(list, dest) {
  if (!canDrop(list, dest)) return;
  const go = list.filter(p => parentOf(p) !== dest), given = go.some(p => handOver(p, dest)), into = label(dest, true);
  if (given && !await askConfirm({
    title: `Move ${things(go)} to “${into}”?`,
    body: `Everyone who can open “${into}” will see ${go.length === 1 ? 'it' : 'them'} there. Earlier versions and comments stay private, in your trash.` +
      (go.some(isNotePath) ? ' Images and files on a page stay where they are unless you move them too.' : '') +
      ([...S.shared?.keys() || []].some(k => go.some(p => inside(k, p))) ? ' Links you shared stop working.' : ''),
    ok: 'Move',
  })) return;
  const done = await moveAll(go.map(p => [p, join(dest, base(p))]));
  if (!done.length) return;
  clearSel();
  if (dest) toggleDir(dest, true);
  if (given) trashCount();
  toast(`Moved ${done.length === 1 ? `“${label(done[0][1], !!S.nodes.get(done[0][1])?.dir)}”` : done.length + ' items'} to “${into}”`);
}

// Everyone who can delete can restore; in a shared folder the item is kept by whoever shared it.
function trashText(p) {
  if (!S.token && !othersAt(p)) return 'You can restore it from Trash in the sidebar.';
  const from = fromAt(p);
  return `You can restore it from Trash in the sidebar${S.remote ? `, under ${fromName(S.from)}` : ''}, until ${from || 'the owner'} deletes it for good.`;
}
const emptyDb = n => n?.dir && n.children?.length === 1 && /\.base$/i.test(leadOf(n)?.path || '');
function delAsk(paths) {
  const what = things(paths), n = S.nodes.get(paths[0]), inIt = paths.length > 1 ? (paths.some(p => S.nodes.get(p)?.dir) ? 'Everything inside them goes too. ' : '')
    : leadOf(n) ? 'The page and everything inside it go to the trash. ' : n.dir ? 'The folder and everything inside it go to the trash. ' : '';
  const where = [...new Set(paths.map(trashText))], bare = paths.every(p => emptyDb(S.nodes.get(p))); // these don't go to the trash
  return { what, bare, ask: bare ? { title: `Delete ${what}?`, body: paths.length === 1 ? 'There are no pages in it.' : 'There are no pages in them.', ok: 'Delete', danger: true } : { title: `Move ${what} to the trash?`, body: inIt + (where.length === 1 ? where[0] : 'You can restore them from Trash in the sidebar.'), ok: 'Move to trash', danger: true } };
}
async function del(paths) {
  const { what, bare, ask } = delAsk(paths);
  if (!await askConfirm(ask)) return;
  let gone = 0;
  for (const p of paths) {
    const affected = cur && inside(cur.path, p);
    if (affected) { clearTimeout(saveTimer); if (saveP) await saveP.catch(() => {}); }
    try { await api('POST', '/api/delete', { path: p }); } catch (e) { toastErr(e); break; }
    gone++;
    if (affected && cur && inside(cur.path, p)) closeNote();
  }
  if (!gone) return;
  clearSel();
  const did = gone === paths.length ? what : gone + ' of ' + paths.length + ' items';
  toast(bare ? `Deleted ${did}` : `Moved ${did} to the trash`);
  trashCount();
  propsChanged();
  try { await loadTree(); } catch {}
  if (S.inTrash) { if (trashM) trashM.refresh(); }
  else if (!cur) showEmpty(); else await refsChanged();
}

// ---------- password-locked folders (locks.rs): the tree marks them `lock: "locked" | "open"` ----------
const lockedAt = e => (e && e.status === 423 && /^locked:/.test(e.message) ? e.message.slice(7) : null);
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
  if (n.lock === 'locked') out.push(['Unlock', () => askUnlock(n.path)]);
  if (n.lock === 'open') out.push(['Lock now', async () => { await api('POST', '/api/relock', { path: n.path }).catch(toastErr); offDropUnder(n.path); if (cur && inside(cur.path, n.path)) closeNote(); loadTree().catch(() => {}); }]);
  if (!own) return out;
  if (!n.lock) out.push(['Lock with password', () => pwDialog(`Lock “${base(n.path)}”`, 'Anyone opening this folder in Burrow, you included, will need this password. The files themselves stay as they are.', ['New password', 'Repeat it'], 'Lock',
    async (a, b) => { if (a !== b) throw new Error('The two passwords don’t match.'); await api('POST', '/api/lock', { path: n.path, password: a }); }).then(ok => { if (ok) { offDropUnder(n.path); if (cur && inside(cur.path, n.path)) closeNote(); toast(`“${base(n.path)}” is locked`); loadTree().catch(() => {}); } })]);
  if (n.lock === 'open') {
    out.push(['Change password', () => pwDialog(`New password for “${base(n.path)}”`, null, ['Current password', 'New password', 'Repeat it'], 'Change',
      async (o, a, b) => { if (a !== b) throw new Error('The two new passwords don’t match.'); await api('POST', '/api/lock', { path: n.path, old: o, password: a }); }).then(ok => { if (ok) { toast('Password changed'); loadTree().catch(() => {}); } })]);
    out.push(['Remove password', () => pwDialog(`Remove the password from “${base(n.path)}”`, 'Anyone who can open the folder will see it without one.', ['Current password'], 'Remove',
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
  setPage({ cur: null }); openSeq++;
  if (U.histBtn) U.histBtn.hidden = true;
  histCall('close');
  CM.pageOpened(CMT, null);
  hideBanner();
  history.replaceState(null, '', location.pathname + location.search);
  showEmpty(); markActive();
}

// ---------- print and export (export.js, loaded on first use) ----------
const canZip = () => !S.fileShare && !S.remote; // the owner, or a folder share (read or edit)
const tokQ = () => (S.token && !S.remote ? '&s=' + encodeURIComponent(S.token) : '');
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
  saveUrl(apiPath('/api/file?path=' + encodeURIComponent(c.path) + '&download=1' + tokQ()), safeFileName(stem(base(c.path)), 'md'));
}
async function exportZip(path, call = api) {
  const q = 'path=' + encodeURIComponent(path) + tokQ();
  let info;
  try { info = await call('GET', '/api/export/zip?check=1&' + q); } catch (e) { return toastErr(e); }
  saveUrl('/api/export/zip?' + q, safeFileName(info.name, 'zip'));
  toast(`Downloading “${info.name}.zip” · ${info.files} file${info.files === 1 ? '' : 's'} · ${fmtSize(info.bytes)}`);
}
function pageMenu(anchor) {
  if (!cur) return;
  const items = cur.file ? [
    ...(U.baseSrc ? [[U.baseSrc.on ? 'Show the table' : 'Show source (YAML)', () => U.baseSrc.toggle()]] : []),
    ['Download', () => download(cur.path)],
  ] : [
    ['Print', () => printPage(false)],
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
  if (S.remote || manageIn(S.home)) items.push(['New folder', () => makeHere('folder')], ['New database', () => makeHere('database')], ['New journal', () => makeHere('journal')], null);
  if (!guest()) items.push(['Link from another Burrow', addRemote], null);
  if (S.remote) items.push(['Export all notes (.zip)', () => atHome('export')]);
  else if (canZip() && !(S.person && !S.items.length)) items.push([S.person ? 'Export everything (.zip)' : S.token ? 'Export folder (.zip)' : 'Export all notes (.zip)', () => exportZip('')]);
  return tidyItems(items);
}

function itemMenu(n, anchor, at) {
  const many = together(n.path);
  if (many.length > 1) return openMenu([['Move to', () => moveDialog(many)], ['Move to trash', () => del(many), 'danger'], null, ['Clear selection', clearSel]], anchor, at);
  openMenu(itemItems(n), anchor, at);
}
function itemItems(n) {
  const items = [];
  if (n.dir && manageIn(n.path)) items.push(['New page inside', () => createNote(n.path)], ['New folder inside', () => createFolder(n.path)], ['New database inside', () => createDatabase(n.path)], ['New journal inside', () => createJournal(n.path)], ['Upload files', () => pickUpload(n.path)], null);
  else if (!n.dir && isNote(n) && alterAt(n.path) && manageIn(parentOf(n.path))) items.push(['New page inside', () => pageInside(n.path)], null);
  if (isFile(n)) items.push(['Download', () => download(n.path)]);
  if (n.dir && canZip()) items.push(['Export folder (.zip)', () => exportZip(n.path)], null);
  if (alterAt(n.path)) items.push(['Rename', () => renameInline(n)], ['Move to', () => moveDialog([n.path])]);
  if (alterAt(n.path) && coarse()) items.push(['Select', () => selectRow(n.path)]);
  if (!n.dir && canDup(n.path)) items.push(['Duplicate', () => duplicateNote(n.path)]);
  const fav = favItem(n.path); if (fav) items.push(fav);
  if (n.dir) items.push(...lockItems(n));
  if (canShareAt(n.path)) items.push(['Share', () => shareDialog(n.path, n.dir)]);
  if (alterAt(n.path)) items.push(null, ['Move to trash', () => del([n.path]), 'danger']);
  return items;
}

const MD_SHORTCUTS = [
  ['#', 'Heading 1'], ['##', 'Heading 2'], ['###', 'Heading 3'], ['- or *', 'Bulleted list'], ['1.', 'Numbered list'],
  ['[]', 'To-do'], ['[x]', 'Done to-do'], ['>', 'Toggle'], ['"', 'Quote'], ['---', 'Divider'], ['```', 'Code block'],
  ['```mermaid ↵', 'Diagram'], ['| a | b | ↵', 'Table'],
];
const KEYS = [
  [MOD + 'B', 'Bold'], [MOD + 'I', 'Italic'], [MOD + 'E', 'Inline code'], [MOD + 'K', 'Link'], ['[[', 'Link to a page'], ['@', 'Mention a person, a date or a reminder'], [MOD + (isMac ? '⇧M' : 'Shift+M'), 'Comment on the selection'], [MOD + (isMac ? '⇧S' : 'Shift+S'), 'Strikethrough'], [MOD + (isMac ? '⇧H' : 'Shift+H'), 'Highlight'],
  [MOD + 'U', 'Underline'],
  [MOD + (isMac ? '↵' : 'Enter'), 'Toggle to-do'], ['Tab / ' + (isMac ? '⇧Tab' : 'Shift+Tab'), 'Indent / outdent'],
  [isMac ? '⌥↑ / ⌥↓' : 'Alt+↑ / ↓', 'Move the block up / down'], [MOD + 'D', 'Duplicate the block'],
  [isMac ? '⌘⌥1 / 2 / 3' : 'Ctrl+Shift+1 / 2 / 3', 'Turn into heading 1 / 2 / 3'], [isMac ? '⌘⌥0' : 'Ctrl+Shift+0', 'Turn into text'],
  [MOD + (isMac ? '⇧↑ / ⌘⇧↓' : 'Shift+↑ / ↓'), 'Table: insert a row above / below'], [MOD + 'D / ' + MOD + 'R', 'Table: fill down / right'], [isMac ? '⇧F10' : 'Shift+F10', 'Table menu (or right-click a cell)'],
  [MOD + 'S', 'Save now'],
];
const NAV_KEYS = [
  [MOD + 'P', 'Jump to a note'], [MOD + (isMac ? '⇧F' : 'Shift+F'), 'Search all notes'], [MOD + '.', 'Hide or show the sidebar'],
  [isMac ? '⌘⌥N' : 'Alt+N', 'New page'], [isMac ? '⌘⌥T' : 'Alt+T', 'Today’s journal page'], [isMac ? '⌥← / ⌥→' : 'Alt+Shift+← / →', 'Journal: earlier / later day'],
  [isMac ? '⌥F' : 'Alt+F', 'Add to Favorites, or remove'], ['?', 'This list'],
];
function helpPop(anchor) {
  if (pop && pop.anchor === anchor) return closePop();
  closePop();
  const tbl = rows => el('dl.keys', {}, rows.map(([k, d]) => [el('dt', {}, el('kbd', { text: k })), el('dd', { text: d })]));
  const p = el('div.menu.help-pop', { role: 'dialog', 'aria-label': 'Keyboard shortcuts' },
    el('h3', { text: 'Type at the start of a line, then space' }), tbl(MD_SHORTCUTS),
    el('div.keys-hw', {}, el('h3', { text: 'Keys' }), tbl(KEYS),
      el('h3', { text: 'Get around' }), tbl(NAV_KEYS)));
  p.addEventListener('keydown', e => { if (e.key === 'Escape') { closePop(); anchor.focus(); } });
  p.tabIndex = 0; // the keys can scroll it
  placePop(p, anchor);
  // right-align to the button
  const r = anchor.getBoundingClientRect();
  p.style.left = Math.max(edges().l, Math.min(r.right - p.offsetWidth, innerWidth - p.offsetWidth - edges().r)) + 'px';
}

// ---------- sharing (share.js, loaded on first open) ----------
let shareP = null;
const shareMod = () => (shareP ??= import('./share.js').catch(e => { shareP = null; throw e; }));
const SHARE_CTX = { acctOf, api, askConfirm, avatar, canShareAt, copyText, dropdown, el, fill, grantFor, I, iconBtn, isAccount, isNotePath, isPerson, label, MOD, modal, nodeIcon, NOT_YOURS, openMenu, revealFolder, S, setHash, setShared, shareKind, sharesItems, stem, suggestPeople, toast, toastErr, usernameClean };
function shareDialog(path, isDir) { shareMod().then(m => m.openShare(SHARE_CTX, path, isDir), e => toastErr(e, 'Couldn’t open sharing.')); }
function sharedLinks() { shareMod().then(m => m.openSharedLinks(SHARE_CTX), e => toastErr(e, 'Couldn’t open sharing.')); }

async function logout() {
  await flush();
  await offFlush();
  const n = Object.keys(offGet('q', {})).length;
  if (n && !await askConfirm({ title: 'Log out and lose changes?', body: `Changes to ${n === 1 ? 'a page' : n + ' pages'} are only on this device and haven’t reached the server. Logging out deletes them.`, ok: 'Log out anyway', danger: true })) return;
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
    const title = pageName(n.path), sc = linkScore(title, n.path, q);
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

// Another page is about to open. If this one has changes that couldn't be saved, ask first.
async function mayLeave() {
  if (!cur || !cur.dirty) return true;
  const c = cur;
  if (!await askConfirm({ title: 'Discard unsaved changes?', body: 'Your latest changes to this page couldn’t be saved. If you open another page now, they’re lost.', ok: 'Discard changes', danger: true })) { setHash(c.path, true); return false; }
  offDone(c.path);
  return true;
}

async function openNote(path, opt = {}) {
  if (!S.started) return;
  if (cur && cur.path === path && !opt.force) { closeSide(); return; }
  leavePos(path);
  const seq = ++openSeq;
  if (document.activeElement === U.title) await commitTitle(); // a rename typed here is this page's
  await flush();
  if (seq !== openSeq) return;
  if (!await mayLeave()) return;
  if (offWaiting(path)) await offFlushing; // being sent just now: open what it leaves
  let r, onDevice = false;
  // Embeds resolve from /api/refs, so fetch them alongside the note and fill
  // the cache before editor.load().
  const refsP = fetchRefs(path);
  // who can be mentioned, so "@sam" shows by name from the first drawing (not waited for long)
  const peopleP = loadPeople(path);
  try { r = await api('GET', '/api/note?path=' + encodeURIComponent(path)); await refsP; await Promise.race([peopleP, new Promise(ok => setTimeout(ok, 600))]); offNote(path, r.content, r.version); }
  catch (e) {
    if (seq !== openSeq) return;
    const copy = e.status === 0 && offGet('n:' + path, null);
    if (copy) { r = { content: copy.content, version: copy.version }; onDevice = true; } // offline: this device's copy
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
  // an edit made offline that isn't on the server yet: the page goes on from it, and saves it
  let mine = onDevice ? null : offWaiting(path);
  if (mine && mine.content === r.content) { offDone(path); mine = null; }
  setPage({ cur: { path, version: r.version, dirty: false, seq: 0, conflict: false, force: false, saved: '' } });
  leaveTrash();
  U.page.hidden = false; U.empty.hidden = true; U.viewer.hidden = true; U.viewer.replaceChildren();
  if (S.person || S.inRoot) applyPerms(path); // before load: the editor draws once, in the right mode
  loading = true;
  editor.propFields = new Map(); editor.propDb = null; // this page's database and its columns come with refreshFields()
  const mineHere = mine && editAt(path);
  try { editor.load(mineHere ? mine.content : r.content); cur.saved = mineHere ? r.content : editor.markdown(); } finally { loading = false; }
  refreshFields();
  updateHeader(); hideBanner(); setStatus('');
  if (mineHere) { cur.version = mine.base; onChange(); } else if (mine) viewOnlyBanner(path, mine);
  setHash(path, opt.replace); lsSet('last', path); addRecent(path);
  expandTo(path); markActive(); revealActive(); closeSide();
  U.scroll.scrollTop = 0;
  histCall('noteChanged');
  CM.pageOpened(CMT, path);
}

let saidPath = null; // the page last announced
function updateHeader() {
  if (!cur || waiting()) return;
  // a database (a base in its own folder) is called by its name, like its sidebar row
  const t = cur.file && !isLead(cur.path) ? base(cur.path) : shown(isNotePath(cur.path) ? pageName(cur.path) : base(cur.path).replace(/\.(md|base)$/i, ''));
  // the title field belongs to one page: a new page replaces its text even while it has the cursor
  if (!cur.file && (document.activeElement !== U.title || U.title.dataset.path !== cur.path)) { setTitle(t); U.title.dataset.path = cur.path; }
  paintDaybar();
  if (saidPath !== cur.path) { if (saidPath) say(t); saidPath = cur.path; }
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
  const name = n => n.dir || !isNotePath(n.path) ? base(n.path) : shown(pageName(n.path));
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
  if (!cur.file) dbLinesBack();
  if (cur.conflict) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 700);
}

function save() {
  if (saveP) return saveP;
  setPage({ saveP: doSave().finally(() => setPage({ saveP: null })) });
  return saveP;
}

async function doSave() {
  const c = cur;
  if (!c || !c.dirty || c.conflict || !editAt(c.path) || !editor) return;
  if (S.moving) { clearTimeout(saveTimer); saveTimer = setTimeout(save, 300); return; }
  if (offFlushing && offWaiting(c.path)) {
    // its offline edit is on the way: this save goes on from the version that gives
    await offFlushing;
    if (c !== cur || c.conflict || !editor) return;
  }
  const seq = c.seq, content = editor.markdown(), waiting = offWaiting(c.path);
  if (content === c.saved && !c.force) { c.dirty = false; setStatus(''); return; }
  setStatus('Saving…');
  try {
    const r = await api('PUT', '/api/note', { path: c.path, content, version: c.force ? null : c.version });
    const fmChanged = fmHead(c.saved) !== fmHead(content), before = c.saved;
    c.version = r.version; c.force = false; c.saved = content;
    offNote(c.path, content, r.version); offDone(c.path);
    if (c === cur) dbLinesGone(c.path, before, content);
    fmChanged ? propsChanged() : (PROPS.at = 0);
    if (fmChanged && c === cur) computedForOpen(c).catch(() => {});
    if (c === cur) { refsAfterSave(c); histCall('saved'); }
    headingsAfterSave(c.path, before, content);
    if (c.seq === seq) { c.dirty = false; if (c === cur) setStatus('Saved'); }
    else { clearTimeout(saveTimer); saveTimer = setTimeout(save, 700); }
  } catch (e) {
    if (c !== cur) return;
    if (e.status === 409 && waiting && e.message !== 'deleted') {
      // the server may have this device's own last save, its answer lost: not a conflict
      const n = await api('GET', '/api/note?path=' + encodeURIComponent(c.path)).catch(() => null);
      if (c !== cur) return;
      if (n && n.version !== c.version && n.content === waiting.content) { c.version = n.version; c.saved = n.content; offDone(c.path); return doSave(); }
    }
    if (e.status === 409) { c.conflict = true; setStatus('Not saved', 'err'); banner(e.message === 'deleted' ? 'deleted' : 'conflict'); }
    else if (e.status === 401) setStatus('Not saved', 'err');
    else if (e.status === 403) { setStatus('Read only', 'err'); toastErr(e, 'You don’t have permission to edit this page.'); }
    else if (e.status === 423) {
      // its folder locked itself again (15 minutes idle) or was locked elsewhere: the password, then the save
      setStatus('Locked · not saved', 'err');
      if (!S.unlocking) { S.unlocking = true; const ok = await askUnlock(lockedAt(e)); S.unlocking = false; if (ok && c === cur) { clearTimeout(saveTimer); saveTimer = setTimeout(save, 0); } }
    }
    else if (e.status === 0 && offQueue(c.path, content, c.version)) {
      // offline: kept on this device (surviving a closed app) and sent when the server is back
      c.saved = content;
      if (c.seq === seq) { c.dirty = false; setStatus('Saved offline'); }
      else { clearTimeout(saveTimer); saveTimer = setTimeout(save, 700); }
    }
    else { offQueue(c.path, content, c.version); setStatus('Save failed · retrying', 'err'); clearTimeout(saveTimer); saveTimer = setTimeout(save, 5000); }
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
  const seq = c.seq;
  let r;
  try { [r] = await Promise.all([api('GET', '/api/note?path=' + encodeURIComponent(c.path)), fetchRefs(c.path)]); }
  catch (e) { if (e.status === 404) { toast('This page was deleted elsewhere.', 'err'); closeNote(); loadTree().catch(() => {}); } else toastErr(e); return; }
  if (c !== cur || c.seq !== seq) return; // typed meanwhile: that text stays, and its save asks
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
  const reload = el('button.btn.small.primary', { type: 'button', text: kind === 'deleted' ? 'Close page' : 'Reload', onclick: () => { offDone(cur.path); if (kind === 'deleted') { closeNote(); loadTree().catch(() => {}); } else reloadNote(); } });
  U.banner.className = 'banner ' + (kind === 'update' ? 'info' : 'warn');
  fill(U.banner, el('span.banner-msg', { text: msg }), el('span.grow'), kind !== 'update' && keep, reload);
  U.banner.hidden = false;
}
function viewOnlyBanner(path, mine) {
  U.banner.className = 'banner warn';
  fill(U.banner, el('span.banner-msg', { text: 'You changed this page offline, but now you can only view it.' }), el('span.grow'),
    el('button.btn.small', { type: 'button', text: 'Discard mine', onclick: () => { offDone(path); hideBanner(); } }),
    el('button.btn.small.primary', { type: 'button', text: 'Download mine', onclick: () => saveBlob(new Blob([mine.content], { type: 'text/markdown' }), base(path)) }));
  U.banner.hidden = false;
}
function hideBanner() { if (U.banner) U.banner.hidden = true; }

const editorFocused = () => U.page && U.page.contains(document.activeElement);

async function poll() {
  if (document.visibilityState !== 'visible' || !cur || cur.file || cur.dirty || cur.conflict || saveP || S.moving) return;
  const c = cur;
  try {
    const r = await api('GET', '/api/note/version?path=' + encodeURIComponent(c.path));
    CM.retry();
    if (c !== cur || c.dirty) return;
    if (offWaiting(c.path) && editAt(c.path)) return offFlush(); // sent first: a reload would drop it
    if (r.version === c.version) return;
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
    if (e.url) e.url = apiPath(S.remote ? e.url.replace(/&s=\w+/, '') : e.url);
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
  // the database at `t` as it will look, while it's being made (one coming back from the trash has pages: just its place)
  renderComing(host, t) {
    const file = base(String(t)), was = DROPPED.get(file.toLowerCase()) || BACK.get(file.toLowerCase());
    if (!cur || was?.trash) return;
    const name = stemBase(file), folder = join(isLead(cur.path) ? parentOf(cur.path) : join(parentOf(cur.path), stem(base(cur.path))), name);
    host.before(el('a.bv-dbtitle', { text: name, contenteditable: 'false' }));
    previewBase(host, join(folder, file), was?.text || dbText(folder));
  },
  coming: t => { const g = base(String(t)).toLowerCase(); return COMING.has(g) || (DROPPED.has(g) && !!cur && !baseEmbeds(cur.saved).has(g)); },
  page: () => cur?.path,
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
  leavePos(path);
  const seq = ++openSeq;
  if (document.activeElement === U.title) await commitTitle(); // a rename typed here is this page's
  await flush();
  if (seq !== openSeq) return;
  if (!await mayLeave()) return;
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
  setPage({ cur: { path, file: true, dirty: false, conflict: false } });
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
  if (kind === 'image' || kind === 'drawing') {
    const img = el('img', { src: kind === 'image' && f.url, alt: f.name, decoding: 'async', draggable: 'false' });
    body = el('div.fv-img', { title: 'Click to zoom' }, img);
    const fit = () => body.classList.toggle('can-zoom', img.naturalWidth > img.clientWidth + 1 || img.naturalHeight > img.clientHeight + 1 || body.classList.contains('zoomed'));
    img.addEventListener('load', fit);
    img.addEventListener('error', () => body.replaceWith(fileCard(f, `This ${kind} couldn’t be loaded.`)));
    if (kind === 'drawing') import('./excalidraw.js').then(m => m.showDrawing(img, f.url)).then(ok => ok || body.replaceWith(fileCard(f, 'This drawing is empty.')), e => body.replaceWith(fileCard(f, e.message)));
    // enlarged, it's dragged around with the mouse; a touch scrolls it by itself
    let from = null, dragged = false;
    img.addEventListener('pointerdown', e => {
      dragged = false;
      if (e.pointerType === 'touch' || e.button || !body.classList.contains('zoomed')) return;
      from = { x: e.clientX, y: e.clientY, left: body.scrollLeft, top: body.scrollTop };
      img.setPointerCapture(e.pointerId);
    });
    img.addEventListener('pointermove', e => {
      if (!from) return;
      const dx = e.clientX - from.x, dy = e.clientY - from.y;
      if (!dragged && Math.hypot(dx, dy) < 4) return;
      dragged = true;
      body.classList.add('dragging');
      body.scrollTo(from.left - dx, from.top - dy);
    });
    for (const end of ['pointerup', 'pointercancel']) img.addEventListener(end, () => { from = null; body.classList.remove('dragging'); });
    img.addEventListener('click', e => {
      if (dragged || !body.classList.contains('can-zoom')) return;
      const r = img.getBoundingClientRect(), fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
      const on = body.classList.toggle('zoomed');
      body.title = on ? 'Drag to move, click to fit' : 'Click to zoom';
      if (on) body.scrollTo(fx * img.offsetWidth - body.clientWidth / 2, fy * img.offsetHeight - body.clientHeight / 2);
    });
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

// ---------- uploads ----------
// at: the space it goes to, when that isn't the open one
function uploadRaw(file, dir, onProgress, at = null) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    const to = '/api/upload?dir=' + encodeURIComponent(dir) + '&name=' + encodeURIComponent(file.name || 'file');
    const url = at != null ? urlAt(at, to) : apiPath(to);
    x.open('POST', url);
    x.setRequestHeader('X-Requested-With', 'burrow');
    if (S.token && !S.remote) x.setRequestHeader('X-Burrow-Share', S.token);
    const t = file.type && !/^(multipart\/|application\/x-www-form-urlencoded)/i.test(file.type) ? file.type : 'application/octet-stream';
    x.setRequestHeader('Content-Type', t);
    if (onProgress) x.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    const fail = (status, msg) => { const e = new Error(msg); e.status = status; reject(e); };
    x.onload = () => {
      let d = null; try { d = JSON.parse(x.responseText); } catch {}
      if (x.status >= 200 && x.status < 300 && d && d.path) return resolve(d);
      if (x.status === 401) denied(url, d?.unlock);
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
function pickUpload(dir, at = null) {
  if (at == null && !manageIn(dir)) return;
  if (picker) picker.remove();
  picker = el('input', { type: 'file', multiple: true, hidden: true, onchange: () => { const fs = [...picker.files]; picker.remove(); picker = null; if (fs.length) uploadFiles(fs, dir, at); } });
  document.body.append(picker);
  picker.click();
}

async function uploadFiles(files, dir, at = null) {
  if ((at == null && !manageIn(dir)) || !files.length) return;
  const p = progressToast(), done = [], total = files.reduce((a, f) => a + (f.size || 0), 0) || 1;
  let sent = 0;
  for (const [i, f] of files.entries()) {
    const label = files.length > 1 ? `Uploading ${i + 1} of ${files.length} · ${f.name}` : `Uploading “${f.name}”`;
    p.set(label, sent / total);
    try {
      done.push(await uploadRaw(f, dir, frac => p.set(label + ' · ' + Math.round(frac * 100) + '%', (sent + frac * f.size) / total), at));
    } catch (e) {
      if (e.status !== 401) toast(e.message, 'err');
      if (e.status === 401 || e.status === 403) break;
    }
    sent += f.size || 0;
  }
  p.done();
  if (!done.length) return;
  if (at != null) { loadSide(); return toast(`Uploaded ${done.length === 1 ? `“${done[0].name}”` : done.length + ' files'} to ${dir && dir !== S.own?.home ? `“${base(dir)}”` : 'your notes'}`); }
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
// a long title wraps: the field is as tall as its text
function fitTitle() { const t = U.title; t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; }
function setTitle(v) { U.title.value = v; fitTitle(); }
function bindTitle() {
  U.title.addEventListener('input', () => {
    const t = U.title, at = t.selectionStart;
    if (/[\r\n]/.test(t.value)) { t.value = t.value.replace(/[\r\n]/g, ' '); t.setSelectionRange(at, at); } // pasted
    fitTitle();
  });
  let w = 0;
  new ResizeObserver(() => { if (U.title.offsetWidth !== w) { w = U.title.offsetWidth; fitTitle(); } }).observe(U.title);
  U.title.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); commitTitle().then(() => editor && editor.focusStart()); }
    else if (e.key === 'Escape') { setTitle(cur ? shown(pageName(cur.path)) : ''); U.title.blur(); }
    else if (e.key === 'ArrowDown' && editor && (U.title.selectionEnd === U.title.value.length || U.title.offsetHeight < 1.9 * parseFloat(getComputedStyle(U.title).lineHeight))) { e.preventDefault(); editor.focusStart(); }
  });
  U.title.addEventListener('blur', () => commitTitle());
}
// ---------- pages with the same name ----------
// Two pages (two rows of a database) can have the same name. A name taken in the folder: the page is
// saved as "<name> <id>.md" with <name> in its aliases, which Obsidian reads too ([[Kickoff]] still finds
// it); Burrow shows it as <name>. Renamed to a free name, it gets a plain file name again.
const takenIn = (dir, file) => { const l = join(dir, file).toLowerCase(); for (const k of S.nodes.keys()) if (k.toLowerCase() === l) return true; return false; };
const ownId = file => (/ ([0-9a-f]{4})\.md$/.exec(file) || [])[1];
async function renamePage(path, name) {
  const dir = parentOf(path), had = S.nodes.get(path)?.title || null, plain = join(dir, name + '.md');
  let to = plain;
  if (plain.toLowerCase() !== path.toLowerCase() && takenIn(dir, name + '.md')) {
    // keeps its own id when it has one and that's free
    let id = ownId(base(path));
    while (!id || takenIn(dir, `${name} ${id}.md`)) id = auth4();
    to = join(dir, `${name} ${id}.md`);
  }
  if (to !== path && !(await move(path, to))) return null;
  const drop = had && had !== name ? had : null, add = to !== plain ? name : null;
  if (drop || add) {
    try { await editAliases(to, add, drop); } catch (e) { toastErr(e); }
    try { await loadTree(); } catch {}
    if (cur && cur.path === to) updateHeader();
  }
  return to;
}
const auth4 = () => Array.from(crypto.getRandomValues(new Uint8Array(2)), b => b.toString(16).padStart(2, '0')).join('');
// add one alias and drop another, leaving the rest of the front matter as it is
async function editAliases(path, add, drop) {
  if (cur && !cur.file && cur.path === path) await flush();
  for (let i = 0; ; i++) {
    const r = await api('GET', '/api/note?path=' + encodeURIComponent(path));
    const fm = splitFrontmatter(r.content) || '', P = fm ? fmParse(fm) : { ok: true, props: [] };
    if (!P.ok) return;
    const a = P.props.find(p => p.key === 'aliases');
    let list = a ? [a.value].flat().filter(x => x !== '' && x != null).map(String) : [];
    list = list.filter(x => x !== drop);
    if (add && !list.includes(add)) list.push(add);
    const next = list.length ? (fm ? fmSet(fm, 'aliases', list) : fmAdd('', 'aliases', list)) : fm ? fmRemove(fm, 'aliases') : fm;
    if (next === fm) return;
    try { await api('PUT', '/api/note', { path, content: next + r.content.slice(fm.length), version: r.version }); break; }
    catch (e) { if (e.status === 409 && e.message !== 'deleted' && i < 2) continue; throw e; }
  }
  if (cur && !cur.file && cur.path === path && !cur.dirty) await reloadNote();
  propsChanged();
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
    const old = pageName(cur.path), was = shown(old);
    // a day's page renamed to another day typed as it's shown ("21 Dec 2026") stays a day (2026-12-21)
    let v = cleanName(U.title.value);
    if (dayTitle(old)) v = dayFromTitle(v) || v;
    // a day's readable title left as it is keeps the file's name (2026-12-13)
    if (!v || v === old || v === was) { setTitle(was); return; }
    // a page with subpages: its folder and the page are renamed together
    const ok = isLead(cur.path) ? await renameLead(cur.path, v) : !!(await renamePage(cur.path, v));
    setTitle(ok ? shown(v) : was);
    if (ok && cur) U.title.dataset.path = cur.path;
  })().finally(() => { titleP = null; });
  return titleP;
}

// ---------- inbox (inbox.js): mentions and reminders; @mentions in pages ----------
const IBC = {
  el, I, api, toastErr, placePop, closePop, popEl: () => pop && pop.el,
  openPage: p => openIn('', p), openUrl,
  badge(n) {
    if (n > (IBC.last ?? n)) loadSide(); // perhaps something new shared with you
    IBC.last = n;
    if (!U.inboxCount) return;
    U.inboxCount.hidden = !n; U.inboxCount.textContent = n > 99 ? '99+' : String(n);
    U.inboxBtn.setAttribute('aria-label', n ? `Inbox, ${n} unread` : 'Inbox');
  },
};
// Who can be mentioned on the open page (GET /api/people), and the names "@sam" is shown with. Names stay
// known from page to page (they rarely change), so a mention shows by name at once on the next page.
const PEOPLE = { list: [], names: new Map(), path: null };
function me() {
  if (!S.me || S.remote) return null;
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
const trashButton = () => (U.trashBtn = el('button.side-btn', { type: 'button', onclick: () => (S.remote ? go('', TRASH) : openTrash()) }, el('span', { html: I.trash }), 'Trash',
  U.trashCount = el('span.side-count', { hidden: true, 'aria-hidden': 'true' })));
async function trashCount(list) {
  if (!U.trashCount) return;
  let n;
  // always your own, also on a share
  try { n = trashItems((!S.remote && list) || await (S.remote ? mine : api)('GET', '/api/trash')).length; } catch { return; }
  if (!U.trashCount) return;
  U.trashCount.textContent = n ? String(n) : '';
  U.trashCount.hidden = !n;
  U.trashBtn.setAttribute('aria-label', n ? `Trash, ${n} item${n === 1 ? '' : 's'}` : 'Trash');
}
async function openTrash(route) {
  if (!S.started || !hasTrash() || !U.trashBtn) return;
  const seq = ++openSeq;
  if (document.activeElement === U.title) await commitTitle(); // a rename typed here is this page's
  await flush();
  if (seq !== openSeq) return;
  if (!await mayLeave()) return;
  let m;
  try { m = await trashMod(); }
  catch (e) { toastErr(e, 'Couldn’t open the trash.'); if (cur) setHash(cur.path, true); return; }
  if (seq !== openSeq || !S.started) return;
  clearTimeout(saveTimer);
  setPage({ cur: null });
  leaveSettings(); // Trash replaces Settings (Settings already closes Trash when it opens)
  histCall('close'); CM.pageOpened(CMT, null); hideBanner(); setStatus('');
  U.page.hidden = true; U.viewer.hidden = true; U.viewer.replaceChildren(); U.empty.hidden = true;
  if (U.shareBtn) U.shareBtn.hidden = true; // nothing to share on the Trash page
  if (U.histBtn) U.histBtn.hidden = true;
  if (U.pageBtn) U.pageBtn.hidden = true; // nor to print or export
  if (!S.token) setShareBar(null);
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
  if (S.remote) U.crumbs.prepend(el('span.crumb', { text: fromName(S.from) }), el('span.sep', { text: '/' }));
  document.title = cs[cs.length - 1].text + (cs.length > 1 ? ' · Trash' : '') + ' · Burrow';
}
// Show a restored folder in the sidebar.
function revealFolder(path) {
  U.side?.show();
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
  get guest() { return !!S.token; },
  // where an item was, as the sidebar shows it
  folder: p => (inRel(parentOf(p)) ?? parentOf(p)),
  count: list => trashCount(list), places: trashPlaces,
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
  if (!await mayLeave()) return;
  let m;
  try { m = await settingsMod(); }
  catch (e) { toastErr(e, 'Couldn’t open Settings.'); if (cur) setHash(cur.path, true); return; }
  if (seq !== openSeq || !S.started) return;
  clearTimeout(saveTimer);
  leaveTrash();
  setPage({ cur: null });
  histCall('close'); CM.pageOpened(CMT, null); hideBanner(); setStatus('');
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
  shareBar: { on: () => !lsGet('nosharebar', false), set: v => lsSet('nosharebar', !v) },
  el, I, api, toast, toastErr, askConfirm, modal, dropdown, menu: openMenu, avatar, field, copyText, fmtSize,
  usernameError, usernameClean, usernameFrom, passwordError, displayName,
  me: () => S.me, isOwner: owner,
  // the profile changed: the sidebar follows
  updated(me) { S.me = { ...S.me, ...me }; setAcct(); },
  logout,
  scroller: () => U.scroll,
  hashFor: tab => '#/' + SETTINGS + (tab && tab !== 'profile' ? '/' + tab : ''),
};

// ---------- quick switcher and search (switcher.js / search.js + .css, preloaded on idle) ----------
let swP = null, swM = null, sxP = null, sxM = null;
const switcherMod = () => (swP ??= Promise.all([import('./switcher.js'), cssOnce(new URL('./switcher.css', import.meta.url).href)]).then(([m]) => (swM = m), e => { swP = null; throw e; }));
const searchMod = () => (sxP ??= Promise.all([import('./search.js'), cssOnce(new URL('./search.css', import.meta.url).href)]).then(([m]) => (sxM = m), e => { sxP = null; throw e; }));
function addRecent(path) {
  const dir = parentOf(path); if (dir) isJournal(dir).then(v => v && lsSet('journal', dir));
  lsSet('recent', [path, ...lsGet('recent', []).filter(p => p !== path)].slice(0, 20));
}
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
  // the same everywhere: your own notes, then what other Burrows share
  el, I, api: (...a) => (S.remote ? mine : api)(...a), toastErr, isMac, nodeIcon,
  lsGet: (k, d) => (S.remote ? lsGetIn('', k, d) : lsGet(k, d)), lsSet: (k, v) => (S.remote ? lsSetIn('', k, v) : lsSet(k, v)),
  nodes: () => (S.remote ? S.own?.nodes || new Map() : S.nodes), cur: () => (S.remote ? null : cur), dir: curDir, recent: () => NAV.lsGet('recent', []),
  canCreate: () => manageIn(curDir()),
  go: n => (S.remote ? openIn('', n.path) : n.dir ? revealFolder(n.path) : openPath(n.path)),
  create: createNamed, openAt: (p, at) => (S.remote ? openIn('', p) : openAt(p, at)),
  search: q => openSearch(q),
  // the shares from connected Burrows, searched; and their pages, for the switcher
  remoteSearch: q => (!guest() && (S.remotes || []).length ? api('GET', '/api/remote-search?q=' + encodeURIComponent(q)).catch(() => []) : Promise.resolve([])),
  remotePages: () => (!guest() && (S.remotes || []).length ? remotePages() : Promise.resolve([])),
  openRemote: (id, path) => (path ? openIn(id, path) : go(id)),
};
let rpCache = null;
function remotePages() {
  if (rpCache && Date.now() - rpCache.at < 60_000) return rpCache.p;
  const p = api('GET', '/api/remote-pages').then(l => {
    const out = [];
    for (const s of l || []) {
      const walk = (ns, parent) => { for (const n of ns || []) { out.push({ id: s.id, path: n.path, dir: !!n.dir, parent, from: s.from || 'another Burrow' }); if (n.children) walk(n.children, n.path); } };
      walk(rootsOf(s.tree), '');
    }
    return out;
  }, () => []);
  rpCache = { at: Date.now(), p };
  return p;
}
function openSwitcher() { switcherMod().then(m => S.started && m.open(NAV), e => toastErr(e, 'Couldn’t open the switcher.')); }
function openSearch(q) { searchMod().then(m => S.started && m.open(NAV, q), e => toastErr(e, 'Couldn’t open search.')); }

// ---------- global ----------
// Safari sends the key that ends an input method (Enter on a Japanese word) after it has ended, told only by its
// key code: not ours to act on. Android has that code on every key, as 'Unidentified'.
window.addEventListener('keydown', e => { if (e.keyCode === 229 && !e.isComposing && e.key !== 'Unidentified') e.stopImmediatePropagation(); }, true);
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
const typingIn = t => !!t.closest?.('input, textarea, select, [contenteditable=true]');
window.addEventListener('keydown', e => {
  if (!S.started) return;
  if (U.side && isToggleKey(e, isMac)) { e.preventDefault(); return U.side.toggle(); }
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (cur && cur.dirty && !cur.conflict) flush(); else if (cur && !cur.file && !cur.conflict && editAt(cur.path)) setStatus('Saved');
  } else if ((isMac ? e.metaKey : e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm') {
    if (CM.startFromSelection()) e.preventDefault();
  } else if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.keyCode === 70) { // the key is 'ƒ' on a Mac
    e.preventDefault();
    const fav = cur && !e.repeat && !S.inSettings && !S.inTrash && !document.querySelector('dialog[open]') && favItem(cur.path);
    if (fav) { fav[1](); toast(isFav(cur.path) ? 'Added to Favorites' : 'Removed from Favorites'); }
  } else if (e.altKey && !e.ctrlKey && !e.shiftKey && e.metaKey === isMac && (e.keyCode === 78 || e.keyCode === 84)) { // N, T
    e.preventDefault();
    if (e.repeat || document.querySelector('dialog[open]')) return;
    if (e.keyCode === 84) openToday(); else if (S.remote || manageIn(S.home)) makeHere('page');
  } else if (e.altKey && !e.metaKey && !e.ctrlKey && e.shiftKey === !isMac && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.defaultPrevented && !typingIn(e.target) && !document.querySelector('dialog[open]') && U.daybar?.offsetParent) {
    e.preventDefault();
    if (!e.repeat) U.daybar.querySelectorAll('.day-step')[e.key === 'ArrowLeft' ? 0 : 1]?.click();
  } else if (e.key === '?' && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !typingIn(e.target) && !document.querySelector('dialog[open]') && U.helpBtn?.offsetParent) {
    e.preventDefault(); helpPop(U.helpBtn);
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
  if (tr) { if (hasTrash()) S.inTrash && trashM ? trashM.show(tr) : openTrash(tr); return; }
  // Back and Forward come here: the page goes back to where it was left
  if (p && (!cur || p !== cur.path)) openPath(p, { replace: true }).then(() => restorePos(p, LEFT.get(p)));
  else if (!p && (S.inSettings || S.inTrash)) showEmpty();
});
// ---------- offline: keep working on this device while the server can't be reached ----------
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

useInApi({ authLost, teardown, showInvalid });
useInOffline({ setStatus, loadTree });
useInTreesel({ tree: () => U.tree, moveInto, canDrop, trash: del });
useInSynced({ makePageLink, FILES, linkSearch, followLink, followWiki });
useInDatabases({ JOURNALS, flush, reloadNote, loadTree, openNote, setHash, newDay, deleteRow, duplicateNote, move, renamePage, fileCard });
useInSignup({ card, pwForm, boot, closeSide });
boot();
