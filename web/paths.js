// Tree paths: names, titles, kinds, locks and addresses.
import { parentOf } from './util.js';
import { dayTitle } from './journal.js';
import { S } from './state.js';
import { I } from './dom.js';

export const base = p => p.slice(p.lastIndexOf('/') + 1);
export const join = (d, n) => (d ? d + '/' + n : n);
export const stem = n => n.replace(/\.md$/i, '');
// a page's title as shown: its name, or a readable date for a page named for a day (2026-12-13 -> 13 Dec 2026)
export const shown = name => dayTitle(name) || name;
// A page's name: its file's, or for "Kickoff 7f3a.md" (a name taken in its folder, kept in its aliases) "Kickoff"
export const pageName = p => (S.nodes && S.nodes.get(p)?.title) || stem(base(p));
export const label = (path, dir) => (path === '' ? (S.info ? shareTitle() : 'All notes') : dir ? base(path) : shown(isNotePath(path) ? pageName(path) : stem(base(path))));
export const inside = (p, root) => p === root || p.startsWith(root + '/');
export const remap = (p, from, to) => (p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : p);
export const cleanName = v => v.trim().replace(/[/\\]/g, '-').replace(/^\.+/, '').replace(/\.md$/i, '').slice(0, 200).trim();
export const encPath = p => p.split('/').map(encodeURIComponent).join('/');
export const isNotePath = p => /\.md$/i.test(p);
export const isNote = n => !!n && !n.dir && isNotePath(n.path);
export const isFile = n => !!n && !n.dir && !isNotePath(n.path);
const extOf = p => { const b = base(p), i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1).toLowerCase() : ''; };
const TEXT_EXT = new Set(['txt', 'csv', 'tsv', 'json', 'base', 'yaml', 'yml', 'log', 'xml', 'ini', 'toml', 'canvas']);
const EXT_KIND = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', avif: 'image', bmp: 'image',
  pdf: 'pdf', epub: 'epub', base: 'base',
  mp3: 'audio', m4a: 'audio', ogg: 'audio', wav: 'audio', flac: 'audio',
  excalidraw: 'drawing',
  mp4: 'video', webm: 'video', mov: 'video', m4v: 'video',
};
// image | drawing | pdf | epub | base | audio | video | text | file
export function fileKind(name, mime) {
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
export const KIND_ICON = { image: 'image', drawing: 'image', pdf: 'pdf', epub: 'book', base: 'base', audio: 'audio', video: 'video', text: 'text', file: 'file' };
const KIND_LABEL = { image: 'image', drawing: 'drawing', pdf: 'document', epub: 'book', base: 'base', audio: 'audio', video: 'video', text: 'text file', file: 'file' };
export const typeLabel = name => { const k = fileKind(name), e = extOf(name).toUpperCase(); return k === 'base' ? 'Base' : k === 'drawing' ? 'Excalidraw drawing' : e ? e + ' ' + KIND_LABEL[k] : 'File'; };
export const nodeIcon = n => n.dir ? I.folder : isNotePath(n.path) ? I.page : I[KIND_ICON[fileKind(n.path, n.mime)]];
// A folder holding a page or base with its own name (Ideas/Ideas.md, Projects/Projects.base) is one
// item, like a Notion page with subpages or a database: its row opens that page, the arrow shows the rest.
export function leadOf(n) {
  if (!n || !n.dir || !n.children) return null;
  const b = base(n.path), md = join(n.path, b + '.md'), bs = join(n.path, b + '.base');
  return n.children.find(c => !c.dir && c.path === md) || n.children.find(c => !c.dir && c.path === bs) || null;
}
export const isLead = p => { const d = parentOf(p); return !!d && leadOf(S.nodes.get(d))?.path === p; };
export const leadExt = p => /\.base$/i.test(p) ? '.base' : '.md';
export function fmtSize(b) {
  if (b == null || !isFinite(b)) return '';
  if (b < 1024) return b + ' B';
  const u = ['KB', 'MB', 'GB']; let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
  return (b < 10 ? b.toFixed(1) : Math.round(b)) + ' ' + u[i];
}
// URL for <img>/<iframe>/<a> (share token in the query: those can't send headers).
// on a share from another Burrow, the share's API is under /api/remote/<id>/ (the account's own
// /api/remote list isn't, nor the account and its inbox)
const OURS = /^\/api\/(remote|favorites|inbox|me)([/?-]|$)/;
export const apiPath = u => (S.remote && u.startsWith('/api/') && !OURS.test(u) ? '/api/remote/' + S.remote + u.slice(4) : u);
export const fileUrl = p => apiPath('/api/file?path=' + encodeURIComponent(p) + (S.token && !S.remote ? '&s=' + encodeURIComponent(S.token) : ''));
export const shareTitle = () => (S.info && S.info.kind === 'person' ? 'Shared with you' : S.info && S.info.kind === 'invite' ? 'An invite' : S.info.name);
export const lockOf = p => { for (let q = p; q; q = parentOf(q)) { const n = S.nodes?.get(q); if (n && n.lock) return n; } return null; };
export const underLock = p => !!lockOf(p);
