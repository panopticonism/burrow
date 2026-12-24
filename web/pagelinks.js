// Links between pages: relative hrefs and [[wikilinks]]. Pure (no DOM), like accounts.js.

// Relative href from the page at `from` to the page at `to` (both tree paths).
export function relHref(from, to) {
  const a = from.split('/').slice(0, -1), b = to.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i).map(encodeURIComponent)].join('/');
}
// Tree path an href written in the page at `from` points to; null if it isn't a
// relative link or climbs above the root.
export function resolveHref(from, href) {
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
export function linkScore(title, path, q) {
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
export function resolveWikilink(target, paths, from) {
  let t = target.split('|')[0].split('#')[0].trim().replace(/^\/+/, '');
  if (!t) return null;
  if (!/\.md$/i.test(t)) t += '.md';
  return matchPath(t, paths, from);
}
// Embed target ![[x]] among all files and notes: the name as written first
// (pic.png, Books.base), then as a note (x → x.md). Same match order as above.
export function resolveAnyWikilink(target, paths, from) {
  const t = target.split('|')[0].split('#')[0].trim().replace(/^\/+/, '');
  if (!t) return null;
  return matchPath(t, paths, from) || (/\.md$/i.test(t) ? null : resolveWikilink(t, paths.filter(p => /\.md$/i.test(p)), from));
}
