// burrow print and export: small pure helpers shared by the editor (print preparation), the app
// (download names) and export.js (the HTML export). No DOM at import time; tested in
// tests/print.test.mjs.

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/

/** Property rows of a parsed front matter (`fmParse(fm).props`) as [key, text] pairs for print. */
export function propPairs(props) {
  const out = []
  for (const p of props || []) {
    if (!p || p.key == null) continue
    let v = p.value
    if (p.type === 'list') v = (Array.isArray(v) ? v : []).map(linkText).filter(Boolean).join(', ')
    else if (p.type === 'bool') v = v ? 'Yes' : 'No'
    else if (p.type === 'link') v = linkText(v)
    else if (p.type === 'date' && DAY.test(String(v))) {
      const [, y, m, d] = DAY.exec(String(v))
      v = new Date(Date.UTC(+y, +m - 1, +d)).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
    } else v = v == null ? '' : String(v)
    out.push([String(p.key), v || '—'])
  }
  return out
}

// "[[Page|Alias]]" → "Alias", "[[Folder/Page]]" → "Page"; anything else as it is
export function linkText(v) {
  const s = String(v ?? '').trim()
  const m = /^\[\[([^\]]*)\]\]$/.exec(s)
  if (!m) return s
  const [target, alias] = m[1].split('|')
  if (alias && alias.trim()) return alias.trim()
  return target.split('#')[0].split('/').pop().trim()
}

/** An external URL worth printing after a link's text: http(s) links whose text doesn't already say it. */
export function printUrl(text, href) {
  if (!/^https?:\/\//i.test(href || '')) return null
  const bare = u => String(u).trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '').toLowerCase()
  const t = bare(text || '')
  if (!t || t === bare(href) || bare(href).startsWith(t) && t.includes('.')) return null
  // print it without the scheme, shortened in the middle if very long
  const u = String(href).replace(/^https?:\/\//i, '').replace(/\/$/, '')
  return u.length > 80 ? u.slice(0, 52) + '…' + u.slice(-24) : u
}

/** A file name for a download: the title without characters file systems refuse, never empty. */
export function safeFileName(title, ext) {
  let s = String(title ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim()
  s = s.replace(/^\.+/, '').replace(/[. ]+$/, '')
  if (!s) s = 'Untitled'
  if (s.length > 120) s = s.slice(0, 120).trim()
  return ext ? s + '.' + ext.replace(/^\./, '') : s
}

/** How a link survives in a standalone file: 'keep' (external, mail, in-page anchors) or 'text'. */
export function exportHref(href) {
  const h = String(href ?? '').trim()
  if (!h) return 'text'
  if (/^(https?:|mailto:|tel:)/i.test(h)) return 'keep'
  if (/^#[^/]/.test(h)) return 'keep'
  return 'text'
}

/** Which images to inline: in page order, while the total stays within `cap` bytes. Returns
 * { keep: Set of srcs to inline, over: [{src, size}] left as links, bytes }. */
export function planImages(items, cap) {
  const keep = new Set(), over = []
  let bytes = 0
  const seen = new Set()
  for (const it of items) {
    if (!it || seen.has(it.src)) continue
    seen.add(it.src)
    const size = Number(it.size)
    if (!Number.isFinite(size) || size < 0) { over.push(it); continue }
    if (bytes + size <= cap) { keep.add(it.src); bytes += size } else over.push(it)
  }
  return { keep, over, bytes }
}

/** The vault path (or page-share reference) of an /api/file URL, for a relative link. */
export function fileRef(src) {
  const m = /^\/api\/file\?(.*)$/.exec(String(src || ''))
  if (!m) return null
  const q = new URLSearchParams(m[1])
  if (q.get('path') != null) return { path: q.get('path') }
  if (q.get('ref') != null) return { raw: q.get('ref') }
  return null
}

/** Relative href from the note at `from` to the file at `to` (both vault paths). */
export function relPath(from, to) {
  const a = String(from).split('/').slice(0, -1), b = String(to).split('/')
  let i = 0
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++
  return [...a.slice(i).map(() => '..'), ...b.slice(i).map(s => encodeURIComponent(s))].join('/')
}

/** The first `:root { … }` rule of a stylesheet and its `prefers-color-scheme: dark` twin. */
export function rootTokens(css) {
  const src = String(css || '')
  const light = /:root\s*\{[^}]*\}/.exec(src) // the first one is the light theme (dark comes later, in @media)
  const dark = /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{[^}]*\}\s*\}/.exec(src)
  return { light: light ? light[0] : '', dark: dark ? dark[0] : '' }
}

/** Comments out, white space collapsed (strings and url() are left alone). */
export function minifyCss(css) {
  let out = '', i = 0
  const s = String(css || '')
  while (i < s.length) {
    const c = s[i]
    if (c === '/' && s[i + 1] === '*') { const j = s.indexOf('*/', i + 2); i = j < 0 ? s.length : j + 2; continue }
    if (c === '"' || c === "'") {
      let j = i + 1
      while (j < s.length && s[j] !== c) j += s[j] === '\\' ? 2 : 1
      out += s.slice(i, j + 1); i = j + 1; continue
    }
    if (/\s/.test(c)) {
      while (i < s.length && /\s/.test(s[i])) i++
      const prev = out.at(-1), next = s[i]
      if (prev && next && !/[{};:,>]/.test(prev) && !/[{};,>]/.test(next)) out += ' '
      continue
    }
    out += c; i++
  }
  return out.replace(/;}/g, '}')
}

/** url(…) references in a stylesheet, unique, in order. */
export function cssUrls(css) {
  const out = []
  for (const m of String(css || '').matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) if (!m[2].startsWith('data:') && !out.includes(m[2])) out.push(m[2])
  return out
}
export function replaceCssUrls(css, map) {
  return String(css || '').replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => (map.has(u) ? `url(${map.get(u)})` : m))
}

export const escHtml = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

/** The exported file: a full document with its styles inline and no scripts. */
export function htmlDoc({ title, css, body, lang = 'en' }) {
  const clean = String(body ?? '').replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
  return `<!doctype html>\n<html lang="${escHtml(lang)}">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n`
    + `<meta name="color-scheme" content="light dark">\n<meta name="generator" content="Burrow">\n<title>${escHtml(title || 'Untitled')}</title>\n`
    + `<style>${String(css ?? '').replace(/<\/style/gi, '<\\/style')}</style>\n</head>\n<body>\n${clean}\n</body>\n</html>\n`
}
