// Sharing: the Share dialog of a page, folder or all notes, and the list of everything shared.
// Loaded the first time either opens; app.js passes its helpers as `ctx`.
import { coarse } from './touch.js'
import { parentOf } from './util.js'

let acctOf, api, askConfirm, avatar, canShareAt, copyText, dropdown, el, fill, grantFor, I, iconBtn, isAccount, isNotePath, isPerson, label, MOD, modal, nodeIcon, NOT_YOURS, openMenu, revealFolder, S, setHash, setShared, shareKind, sharesItems, stem, suggestPeople, toast, toastErr, usernameClean
const use = ctx => ({ acctOf, api, askConfirm, avatar, canShareAt, copyText, dropdown, el, fill, grantFor, I, iconBtn, isAccount, isNotePath, isPerson, label, MOD, modal, nodeIcon, NOT_YOURS, openMenu, revealFolder, S, setHash, setShared, shareKind, sharesItems, stem, suggestPeople, toast, toastErr, usernameClean } = ctx)

export function openShare(ctx, path, isDir) { use(ctx); return shareDialog(path, isDir) }
export function openSharedLinks(ctx) { use(ctx); return sharedLinks() }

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

// A link someone added to their own Burrow (fed.rs) opens only there now.
function addedText(s) {
  const a = s.added_to;
  if (!a) return '';
  if (!a.connected) return 'Added to a Burrow that’s no longer connected';
  return 'Added to ' + (a.name && a.name !== 'Burrow' ? a.name + '’s Burrow' : 'another Burrow');
}
const addedTip = s => (s.added_to ? (s.added_to.connected ? 'It opens only there now, not in a browser or anywhere else.' : 'It was added to a Burrow that’s no longer connected, so it doesn’t open anywhere.') : '');
// A link added to a Burrow that's since been disconnected opens nowhere: make it work again
async function freeLink(s, refresh) {
  if (!await askConfirm({ title: 'Make this link work again?', body: 'It was added to a Burrow that’s no longer connected, so right now it doesn’t open anywhere. After this it opens in a browser again, and whoever has it can add it to their Burrow.', ok: 'Make it work again' })) return;
  try { await api('POST', '/api/shares/update', { token: s.token, release: true }); } catch (e) { return toastErr(e); }
  toast('The link works again');
  refresh && refresh();
}
// under a link someone added to their Burrow: where it is. Stuck (that Burrow is gone): a way out
const addedRow = (s, refresh) => s.added_to && el('div.link-added' + (s.added_to.connected ? '' : '.stuck'), {},
  el('span.added', { title: addedTip(s) }, s.added_to.connected ? addedText(s) : 'Added to a Burrow that’s no longer connected, so it doesn’t open anywhere'),
  !s.added_to.connected && el('button.btn.small', { type: 'button', text: 'Make it work again', onclick: () => freeLink(s, refresh) }));

// An account on a connected Burrow (share.to.peer): "@bo · Bo’s Burrow"; keyed apart from ours.
const atOf = s => { const t = (s && s.to) || {}; return '@' + (t.username || '') + (t.peer ? ' · ' + (t.burrow || 'a Burrow that’s no longer connected') : ''); };
const keyOf = p => (p.remote ? p.username + '@' + p.remote.peer : p.username);
const pAt = p => '@' + p.username + (p.remote ? ' · ' + p.remote.burrow : '');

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
      s.has_password && el('span.locked', { title: 'Password protected' }, el('span', { html: I.lock }), 'Password'),
    ),
    el('div.link-actions', {}, inp, copy, revokeBtn(s, refresh)),
    addedRow(s, refresh));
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
    busy = true; addBtn.disabled = true; err.textContent = '';
    try {
      // here, and on the connected Burrows
      const r = await api('POST', '/api/users/lookup', { username: u });
      const found = [];
      if (r && r.exists && (r.username || u) !== self) found.push({ username: r.username || u, name: r.name || r.username || u });
      for (const x of (r && r.remote) || []) found.push({ username: x.username, name: x.name || x.username, remote: { peer: x.peer, burrow: x.burrow } });
      if (!found.length) {
        err.textContent = r && r.exists ? 'That’s you. Type someone else’s username.' : 'No account with that username. Check the spelling with them.';
        inp.focus(); inp.select(); return;
      }
      if (found.length === 1) return confirm(found[0]);
      choose(found);
    } catch (x) {
      err.textContent = x.status === 429 ? 'Too many lookups. Wait a minute, then try again.' : x.message;
    } finally { busy = false; addBtn.disabled = false; }
  }
  // The same username here and on a connected Burrow: which one
  function choose(found) {
    fill(confirmHost, el('div.ap-choose', { role: 'group', 'aria-label': 'Which ' + found[0].username + '?' },
      el('p.ap-choose-q', {}, el('span', { text: `More than one @${found[0].username}. Who do you mean?` }), iconBtn('close', 'Cancel', () => reset(true), '.person-x')),
      ...found.map(p => el('button.person.ap-pick', { type: 'button', onclick: () => confirm(p) },
        avatar(p.name), el('div.person-main', {}, el('span.person-name', { text: p.name }), el('span.person-sub', { text: p.remote ? pAt(p) : pAt(p) + ' · on this Burrow' }))))));
    form.hidden = true;
    setTimeout(() => confirmHost.querySelector('.ap-pick')?.focus());
  }
  // Who it is, the access to give, Share.
  function confirm(p) {
    err.textContent = '';
    if (has().includes(keyOf(p))) { err.textContent = `${p.name || '@' + p.username} can already open this. Change their access above.`; form.hidden = false; fill(confirmHost); return inp.focus(); }
    const perm = dropdown(file ? [['read', 'Can view']] : PERMS, { label: 'Access for ' + (p.name || p.username), disabled: file, cls: 'dd-sm' });
    if (file) perm.title = 'Files are view-only';
    const ok = el('button.btn.primary.small', { type: 'button', text: 'Share' });
    const cancel = iconBtn('close', 'Cancel', () => reset(true), '.person-x');
    ok.addEventListener('click', async () => {
      ok.disabled = true;
      try {
        const s = await api('POST', '/api/shares', p.remote
          ? { to_remote: { peer: p.remote.peer, username: p.username }, name: p.name, perm: perm.value, items: [{ path, perm: perm.value }] }
          : { to_username: p.username, perm: perm.value, items: [{ path, perm: perm.value }] });
        recentP = null;
        reset(false);
        toast(`Shared with ${p.name || '@' + p.username}` + (p.remote ? ' on ' + p.remote.burrow : ''));
        onDone && onDone(s);
      } catch (x) {
        ok.disabled = false;
        err.textContent = x.status === 404 ? 'No account with that username. Check the spelling with them.' : x.message;
      }
    });
    fill(confirmHost, el('div.person.ap-confirm', { role: 'group', 'aria-label': 'Share with ' + (p.name || p.username) },
      avatar(p.name || p.username),
      el('div.person-main', {}, el('span.person-name', { text: p.name || p.username }), el('span.person-sub', { text: pAt(p) })),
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
      : acct ? atOf(s)
      : [n + ' item' + (n === 1 ? '' : 's') + ' on their link', s.has_password && 'Password', s.expires_at && expiryText(s), addedText(s)].filter(Boolean).join(' · ');
    return el('div.person' + (s.expires_at && s.expires_at * 1000 < Date.now() ? '.expired' : ''), {},
      avatar(name),
      el('div.person-main', {}, el('span.person-name', {}, el('span', { text: name }), !acct && el('span.person-kind', { text: 'Link' })), el('span.person-sub', { text: sub })),
      copy,
      direct ? itemPerm(s, it, refresh) : el('span.person-perm', { text: permText(it.perm), title: 'Change it on “' + itemName(it.path, true) + '”' }),
      direct ? iconBtn('close', 'Stop sharing with ' + name, () => removeItem(s, it, refresh), '.person-x') : el('span.person-x'));
  }
  // usernames with access to this item itself (a folder above can still be shared on top)
  const direct = () => rows.filter(s => isAccount(s) && grantFor(s, path).path === path).map(s => (s.to && s.to.peer ? acctOf(s).username + '@' + s.to.peer : acctOf(s).username));
  const ap = addPeople({ path, isDir, has: direct, onDone: () => refresh() });
  function renderAdd() {
    if (addHost.querySelector('.np')) return; // the new-person form is open
    const has = new Set(rows.filter(s => isPerson(s) && grantFor(s, path).path === path).map(s => s.token));
    const others = all.filter(s => isPerson(s) && !has.has(s.token)).sort((a, b) => a.name.localeCompare(b.name));
    const n = s => sharesItems(s).length;
    const add = dropdown([...others.map(s => [s.token, s.name, n(s) ? n(s) + ' item' + (n(s) === 1 ? '' : 's') : 'Nothing yet']), ...(others.length ? [null] : []), ['new', 'New person link']],
      { placeholder: others.length ? 'Add to someone’s link' : 'Share with a personal link', label: 'Add to a person’s link', cls: 'dd-add' });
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
    S.canShare && el('div.dlg-foot', {}, el('button.btn.small', { type: 'button', text: 'Share all notes', onclick: () => { d.close(); shareDialog('', true); } })));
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
      if (!await askConfirm({ title: `Stop sharing with ${name}?`, body: `${name} loses access to all ${n === 1 ? 'of it' : n + ' items'} straight away${s.to && s.to.peer ? ', and it leaves their Burrow’s sidebar' : ''}. To share with them again, use Share and type @${username}.`, ok: 'Stop sharing', danger: true })) return;
      try { await api('POST', '/api/shares/delete', { token: s.token }); toast(`Stopped sharing with ${name}`); refresh(); } catch (e) { toastErr(e); }
    },
  });
  return el('section.pcard', { 'aria-label': name },
    el('div.pc-head', {}, avatar(name),
      el('div.person-main', {}, el('span.person-name', { text: name }),
        el('span.person-sub', { text: atOf(s) + ' · ' + n + ' item' + (n === 1 ? '' : 's') })),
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
    ['Rename', rename],
    { label: 'Default access', sub: PERMS.map(([v, t]) => [t, () => v !== s.perm && update({ perm: v })]) },
    { label: 'Expiry', sub: EXPIRY.map(([v, t]) => [t, () => update({ expires_at: expiresIn(v) })]) },
    [s.has_password ? 'Change password' : 'Set password', () => askPassword(s, update)],
    s.has_password && ['Remove password', () => update({ password: '' })],
  ].filter(Boolean), menuBtn);
  return el('section.pcard' + (expired ? '.expired' : ''), { 'aria-label': s.name },
    el('div.pc-head', {}, avatar(s.name),
      el('div.person-main', {}, nameEl,
        el('span.person-sub', {}, el('span', { text: permText(s.perm) + ' by default' }), el('span', { text: ' · ' + expiryText(s) }),
          s.has_password && el('span.locked', { title: 'Password protected' }, ' · ', el('span', { html: I.lock }), 'Password'),
          )),
      menuBtn),
    el('div.link-actions', {}, inp, copy, revokeBtn(s, refresh)),
    addedRow(s, refresh),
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
