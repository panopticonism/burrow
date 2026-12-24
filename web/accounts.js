// The rules of shares and accounts. Pure: tested by tests/people.test.mjs and tests/users.test.mjs.

// A person share: one link, many items, each with its own permission. A visitor's tree has the
// items at top level, named by `label` (client paths start with it); the root itself is read-only.
// `items` is share-info's [{label, is_dir, perm}].
export function itemIn(items, p) {
  if (p == null || p === '') return null;
  const top = String(p).split('/')[0];
  return items.find(i => i.label === top) || null;
}
// the text of a note may be edited: an edit folder item, or an edit page item (not a file)
export const itemEditable = it => !!it && it.perm === 'edit' && (!!it.is_dir || /\.md$/i.test(it.label));
// create or upload inside `dir`: only inside an edit folder item (the item itself counts)
export const itemManage = (items, dir) => { const it = itemIn(items, dir); return !!it && !!it.is_dir && it.perm === 'edit'; };
// rename, move or delete `p`: inside an edit folder item, never the item itself
export const itemAlter = (items, p) => itemManage(items, p) && p !== itemIn(items, p).label;
// a move stays inside one edit folder item
export const itemMove = (items, from, toDir) => itemAlter(items, from) && itemManage(items, toDir) && itemIn(items, from) === itemIn(items, toDir);
// a page item: today's page-share rules apply to it (embeds and bases through the page)
export const itemPage = (items, p) => { const it = itemIn(items, p); return !!it && !it.is_dir && it.label === p; };
// Owner side. A share's items: person shares list them; a legacy share is its one path.
export const sharesItems = s => (Array.isArray(s.items) ? s.items : s.path != null ? [{ path: s.path, is_dir: !!s.is_dir, perm: s.perm }] : []);
const underPath = (p, root) => root === '' || p === root || p.startsWith(root + '/');
// the item of share `s` giving access to `path`: the path itself, else its deepest shared folder
export function grantFor(s, path) {
  let best = null;
  for (const it of sharesItems(s)) if ((it.path === path || (it.is_dir && underPath(path, it.path))) && (!best || it.path.length > best.path.length)) best = it;
  return best;
}
// Three kinds of share: "account" (to another account, by username; never a link), "person" (one
// link per person) and "link" (a one-off link). Servers from before accounts send no `kind`.
export const shareKind = s => (!s ? null : s.kind || (s.to ? 'account' : s.name ? 'person' : 'link'));
export const isAccount = s => shareKind(s) === 'account';
export const isPerson = s => shareKind(s) === 'person';
// who an account share is to: { username, name } (the name falls back to the username)
export const acctOf = s => {
  const to = (s && s.to) || {};
  const username = to.username || '';
  return { username, name: (s && s.name) || to.name || username };
};
// path -> { people: [{ name, perm }], links: [perm] }: who reaches each item you share
export function sharedMap(all) {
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
export function bySharer(nodes, fromOf) {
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
export function suggestPeople(recent, q, skip = [], self = '') {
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
export function ownsPath(p, { user, home, inRoot }) {
  if (p == null) return false;
  if (user) return !!home && p.startsWith(home + '/');
  return !(inRoot && (p === inRoot || p.startsWith(inRoot + '/')));
}
// Usernames: 2–32 of a–z, 0–9, dot, dash and underscore, lowercase; a few are reserved.
const RESERVED_NAMES = ['owner', 'admin', 'burrow'];
export function usernameError(u) {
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
export const usernameClean = v => String(v ?? '').toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 32);
// A suggestion from a display name: "Maja Novak" → "maja.novak".
export const usernameFrom = name => String(name ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
  .replace(/\s+/g, '.').replace(/[^a-z0-9._-]/g, '').replace(/\.{2,}/g, '.').replace(/^[._-]+|[._-]+$/g, '').slice(0, 32);
export function passwordError(pw, again) {
  if (!pw || pw.length < 8) return 'A password needs at least 8 characters.';
  if (again != null && pw !== again) return 'The two passwords don’t match.';
  return null;
}
// What the account button and avatar call someone.
export const displayName = me => (me && (me.name || (me.username ? '@' + me.username : ''))) || 'Your account';
