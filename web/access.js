// What the signed-in account or link may do with a path.
import { S } from './state.js';
import { inside } from './paths.js';
import { itemIn, itemEditable, itemManage, itemAlter, itemPage, itemMove, ownsPath } from './accounts.js';

// The owner's incoming items: `p` relative to S.inRoot ('' for the section itself), else null.
export const inRel = p => (S.inRoot && p != null && (p === S.inRoot || String(p).startsWith(S.inRoot + '/')) ? String(p).slice(S.inRoot.length + 1) : null);
// per-item rules: a person link or user (S.items), the owner's incoming items (S.inItems), else all
const ruled = (p, f, all) => { if (S.person) return f(S.items, p); const r = inRel(p); return r != null ? f(S.inItems, r) : all; };
export const itemOf = p => ruled(p, itemIn, null);
export const itemEdit = itemEditable;
// edit the text of the note (or .base) at p
export const editAt = p => ruled(p, (its, q) => itemEditable(itemIn(its, q)), S.canEdit);
export const manageIn = dir => ruled(dir, itemManage, S.canManage);
export const alterAt = p => ruled(p, itemAlter, S.canManage);
// version history for p: the owner and edit folder items (like edit folder shares)
export const histAt = p => ruled(p, itemManage, S.canManage);
export const pageItem = p => ruled(p, itemPage, false);
// a move: inside one edit folder item when per-item rules apply; never into or out of "Shared with you"
export function moveOk(from, dest) {
  if (S.person) return itemMove(S.items, from, dest);
  const a = inRel(from), b = inRel(dest);
  if (a != null || b != null) return a != null && b != null && itemMove(S.inItems, a, b);
  return manageIn(dest);
}
// from your own notes into a folder someone shares with you: theirs from then on (the server leaves its history out)
export const handOver = (from, dest) => canShareAt(from) && othersAt(dest) && manageIn(dest);
// someone else's item, shared with you (a user's or the owner's "Shared with you")
export const othersAt = p => (S.user ? !inside(p, S.home) : inRel(p) != null);
// share `p`: only what you own (the owner's vault, a user's My notes); never on a share link
export const canShareAt = p => !S.token && ownsPath(p, { user: S.user, home: S.home, inRoot: S.inRoot });
// who shared the item at `p` with you ('' when unknown)
export const fromAt = p => { const it = itemOf(p); return it && it.from && it.from !== 'you' ? it.from : ''; };
// a trash to open: every account, and a link that may delete something
export const hasTrash = () => !S.token || S.canManage;
// the owner's own app (not a share link, not a user account)
export const owner = () => !S.token && !S.user;
