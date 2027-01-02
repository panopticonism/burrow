// What the whole app shares: the session and tree (S), the shell's elements (U), the open page, and this
// browser's storage.

const tokenMatch = location.pathname.match(/^\/s\/([^/]+)\/?$/);
// a share from a connected Burrow (/r/<id>): the app runs as on a share link, its API calls going
// through this Burrow to the other one (remote.rs)
const remoteMatch = location.pathname.match(/^\/r\/([0-9a-f]{4,32})\/?$/);
export const S = {
  token: tokenMatch ? decodeURIComponent(tokenMatch[1]) : remoteMatch ? 'r-' + remoteMatch[1] : null,
  remote: remoteMatch ? remoteMatch[1] : null, from: null, remotes: [],
  info: null, started: false, tree: [], nodes: new Map(),
  canEdit: true, canManage: true, canShare: true, fileShare: false, rootFile: false, person: false, items: [],
  // the signed-in account (GET /api/me): owner or user; a user's tree is "My notes" (home) plus what's shared
  me: null, user: false, home: '',
  refs: { path: null, list: [], byRaw: new Map() }, refsApi: null,
  moving: false, renaming: false, drag: null, pending: null, timers: [],
};
export const U = {}; // the shell's elements
// The open page, its editor and the save in progress. Everyone reads them; setPage changes them.
export let cur = null, editor = null, saveP = null;
export function setPage(p) {
  if ('cur' in p) cur = p.cur;
  if ('editor' in p) editor = p.editor;
  if ('saveP' in p) saveP = p.saveP;
}
export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const MOD = isMac ? '⌘' : 'Ctrl+';
export const lsKey = k => 'burrow:' + (S.token ? S.token.slice(0, 12) + ':' : S.user && S.me ? 'u:' + S.me.username + ':' : '') + k;
// the same for another space: '' is the account's own notes, else a share from a connected Burrow
const spaceKey = (id, k) => 'burrow:' + (id ? 'r-' + id.slice(0, 10) + ':' : S.me?.kind === 'user' ? 'u:' + S.me.username + ':' : '') + k;
export function lsGetIn(id, k, d) { try { const v = localStorage.getItem(spaceKey(id, k)); return v == null ? d : JSON.parse(v); } catch { return d; } }
export function lsSetIn(id, k, v) { try { localStorage.setItem(spaceKey(id, k), JSON.stringify(v)); } catch {} }
export function lsGet(k, d) { try { const v = localStorage.getItem(lsKey(k)); return v == null ? d : JSON.parse(v); } catch { return d; } }
export function lsSet(k, v) { try { localStorage.setItem(lsKey(k), JSON.stringify(v)); } catch {} }
