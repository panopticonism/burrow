// burrow markdown <-> block model. Pure functions, no DOM required
// (htmlToInline only reads nodeType/nodeName/nodeValue/childNodes/getAttribute).
//
// Editing is lossless. parse() keeps each block's source on `b.src` (its raw
// lines, the blank lines before it, the block that preceded it and a signature
// of its fields), and the document's front matter, line endings, final newline
// and list indentation style on the returned array. serialize() writes every
// unchanged block back byte for byte and regenerates only blocks whose fields
// changed, in the style they were written in.

let seq = 0
export const uid = () => 'b' + (++seq).toString(36)
export const LIST = new Set(['ul', 'ol', 'todo'])
export const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']
export const TEXT = new Set(['p', ...HEADINGS, 'ul', 'ol', 'todo', 'quote', 'toggle', 'callout'])

// Callouts: GitHub alerts (> [!NOTE]) and Obsidian callouts (> [!tip]- Title).
// kind is one of the five visual styles; kindRaw is the kind exactly as written.
export const KINDS = ['note', 'tip', 'important', 'warning', 'caution']
const KIND_ALIAS = {
  info: 'note', todo: 'note', abstract: 'note', summary: 'note', tldr: 'note', example: 'note', quote: 'note', cite: 'note',
  success: 'tip', check: 'tip', done: 'tip', hint: 'tip', question: 'tip', help: 'tip', faq: 'tip',
  attention: 'important',
  bug: 'warning', failure: 'warning', fail: 'warning', missing: 'warning',
  danger: 'caution', error: 'caution',
}
export const calloutKind = raw => {
  const k = String(raw ?? '').toLowerCase()
  return KINDS.includes(k) ? k : KIND_ALIAS[k] || 'note'
}
// first line of a quote that makes it a callout: [!kind], optional fold marker, optional title
export const CALLOUT = /^[ \t]*\[!([A-Za-z][\w-]*)\]([+-]?)(?:[ \t]+(.*?))?[ \t]*$/
export const WIDE = '<!-- burrow:wide -->' // table stretched to the text column
export const XWIDE = '<!-- burrow:extra-wide -->' // table using the main area's width, past the column

// Column number formats: <!-- burrow:format B=kr:0 C=%:1 D=num:2 --> on its own line right above a
// table (above or below a wide marker). Each entry is COLUMN=KIND[:DECIMALS][:pre|:suf]:
//   num             a number with thousands separators
//   %               a percentage (0.34 shows as 34 %)
//   kr, NOK, $, €…  a currency: any 1–8 characters without spaces (not starting with a digit).
//                   A symbol ($, €, £) goes before the number, a word (kr, NOK, USD) after it;
//                   :pre or :suf overrides that.
//   DECIMALS        0–4; left out, as many as the value needs (at most 2; a currency 0 or 2).
// Columns go by letter (A, B, …, AA). Formats change only what a cell shows, never its value or
// the file's cells. A line that does not read exactly like this is kept as an ordinary paragraph.
// On a table block: b.fmt, an array by column index of the entries' values as written ('kr:0').
const FMT_LINE = /^<!--[ \t]+burrow:format[ \t]+(.*?)[ \t]+-->$/
const CUR = /^[^\s\d:=<>"'`|\\%+\-.,][^\s:=<>"'`|\\%]{0,7}$/u
const fmtCol = s => { let n = 0; for (const ch of s) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1 }
const fmtName = c => { let s = ''; c++; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = (c - m - 1) / 26 } return s }

/** a format entry's value ('kr:0', '%:1', '$:2:suf') -> {kind: 'num'|'pct'|'cur', cur, pre, dp} or null */
export function fmtSpec(v) {
  if (typeof v !== 'string' || !v) return null
  const [kind, ...rest] = v.split(':')
  let dp = null, pos = null
  for (const p of rest) {
    if (/^[0-4]$/.test(p) && dp == null) dp = +p
    else if ((p === 'pre' || p === 'suf') && pos == null) pos = p
    else return null
  }
  if (kind === 'num' || kind === '%') return pos ? null : { kind: kind === '%' ? 'pct' : 'num', dp }
  if (!CUR.test(kind) || ['num', 'auto', 'pre', 'suf'].includes(kind.toLowerCase())) return null
  return { kind: 'cur', cur: kind, pre: pos ? pos === 'pre' : !/\p{L}/u.test(kind), dp }
}
/** a format line -> b.fmt (array by column), or null when it is not one */
export function parseFormatLine(line) {
  const m = FMT_LINE.exec(String(line ?? '').trim())
  if (!m) return null
  const out = []
  for (const e of m[1].split(/[ \t]+/)) {
    const x = /^([A-Z]{1,3})=(.+)$/.exec(e)
    if (!x || !fmtSpec(x[2])) return null
    const c = fmtCol(x[1])
    if (out[c] != null) return null
    out[c] = x[2]
  }
  return normFmt(out)
}
/** b.fmt without trailing gaps; null when no column has a format */
export function normFmt(fmt) {
  if (!Array.isArray(fmt)) return null
  const a = Array.from(fmt, v => fmtSpec(v) ? v : null)
  while (a.length && a.at(-1) == null) a.pop()
  return a.length ? a : null
}
/** b.fmt -> its comment line (columns in order), or '' when there is none */
export function formatLine(fmt) {
  const a = normFmt(fmt)
  return a ? '<!-- burrow:format ' + a.map((v, c) => v == null ? null : fmtName(c) + '=' + v).filter(Boolean).join(' ') + ' -->' : ''
}
const metaOf = t => t === WIDE ? { t: 'wide', kind: true } : t === XWIDE ? { t: 'wide', kind: 'extra' } : (t = parseFormatLine(t)) ? { t: 'fmt', fmt: t } : null
// marker lines (wide, format) from line i down to a table, one blank line allowed after each
function metaGroup(lines, i) {
  const items = []
  for (let k = i; ;) {
    const m = metaOf(lines[k].trim())
    if (!m || items.some(x => x.t === m.t)) return null
    items.push({ ...m, k })
    const j = lines[k + 1]?.trim() ? k + 1 : k + 2
    if (j >= lines.length || !lines[j].trim()) return null
    if (j > k + 1) items.push({ t: 'blank', k: k + 1 })
    if (tableStart(lines[j].trim(), lines[j + 1]?.trim())) return { s: i, j, items }
    k = j
  }
}
const metaSig = b => JSON.stringify([b.wide || null, !!(b.wide && b.wideSep), normFmt(b.fmt)])

export function mk(type = 'p', text = '', indent = 0, extra) {
  const b = { id: uid(), type, text, indent }
  if (type === 'todo') b.checked = false
  if (type === 'toggle') b.open = false
  if (type === 'code') b.lang = ''
  if (type === 'table') { b.rows = [['', ''], ['', '']]; b.align = [null, null] }
  if (type === 'callout') Object.assign(b, { kind: 'note', kindRaw: '', title: '', fold: '' })
  Object.assign(b, extra)
  if (type === 'callout') { b.kind = calloutKind(b.kind); b.kindRaw ||= b.kind.toUpperCase() }
  return b
}

const isEmpty = b => b.type === 'p' && !String(b.text ?? '').trim()
const kindOf = b => isEmpty(b) ? 'empty' : b.type
// the block's fields, independent of key order (id and src excluded)
const sigOf = b => JSON.stringify(Object.keys(b).filter(k => k !== 'id' && k !== 'src' && b[k] !== undefined).sort().map(k => [k, b[k]]))

// ---------------------------------------------------------------- parse

const RX = {
  fence: /^(`{3,}|~{3,})[ \t]*(.*)$/,
  details: /^<details(\s[^>]*)?>(.*)$/i,
  summary: /^<summary>(.*)<\/summary>(.*)$/i,
  heading: /^(#{1,6})(?:[ \t]+(.*?))?([ \t]+#+)?[ \t]*$/,
  hr: /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/,
  todo: /^([-*+])[ \t]+\[([ xX])\](?:[ \t]+(.*))?$/,
  ul: /^([-*+])(?:[ \t]+(.*))?$/,
  ol: /^(\d{1,9})([.)])(?:[ \t]+(.*))?$/,
  quote: /^>[ \t]?(.*)$/,
  delim: /^\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?$/,
}
const CONT = new Set(['p', 'ul', 'ol', 'todo', 'quote'])

function lead(l) {
  let n = 0
  for (const c of l) { if (c === ' ') n++; else if (c === '\t') n += 4 - n % 4; else break }
  return n
}
function dedent(l, n) {
  let i = 0, w = 0
  while (i < l.length && w < n && (l[i] === ' ' || l[i] === '\t')) { w += l[i] === '\t' ? 4 - w % 4 : 1; i++ }
  return l.slice(i)
}
const fenceOf = line => {
  const m = RX.fence.exec(line)
  return m && !(m[1][0] === '`' && m[2].includes('`')) ? m : null
}
const isDelim = l => l !== undefined && l.includes('|') && l.includes('-') && RX.delim.test(l.trim())

function cells(line) {
  let t = line.trim()
  if (t.startsWith('|')) t = t.slice(1)
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1)
  const res = []
  let cur = ''
  for (let i = 0; i < t.length; i++) {
    const c = t[i]
    if (c === '\\' && t[i + 1] === '|') { cur += '|'; i++ } else if (c === '|') { res.push(cur.trim()); cur = '' } else cur += c
  }
  res.push(cur.trim())
  return res
}
const isTable = (line, next) => line.includes('|') && isDelim(next) && cells(line).length === cells(next).length

function isStart(line, next) {
  return !!(fenceOf(line) || RX.details.test(line) || RX.heading.test(line) || RX.hr.test(line) ||
    RX.ul.test(line) || RX.ol.test(line) || line[0] === '>' || isTable(line, next))
}

// the line would be parsed as the start of a table (no earlier block rule claims it)
const tableStart = (line, next) => isTable(line, next) && !(fenceOf(line) || RX.details.test(line) || RX.heading.test(line) ||
  RX.hr.test(line) || RX.todo.test(line) || RX.ul.test(line) || RX.ol.test(line) || line[0] === '>')

/**
 * markdown -> blocks. The array also carries the document's properties:
 * frontmatter (verbatim, or undefined), crlf, eol (false: no final newline),
 * bom and indent ({tab, width}: how nested lists are indented).
 */
export function parse(md) {
  let s = String(md ?? '')
  const doc = {}
  if (s[0] === '﻿') { doc.bom = true; s = s.slice(1) }
  const fm = splitFrontmatter(s)
  if (fm != null) { doc.frontmatter = fm; s = s.slice(fm.length) }
  const nls = s.match(/\r\n|\r|\n/g)
  doc.crlf = nls ? nls.every(x => x === '\r\n') : /\r\n/.test(fm || '')
  s = s.replace(/\r\n?/g, '\n')
  const out = []
  if (s) {
    doc.eol = s.endsWith('\n')
    if (doc.eol) s = s.slice(0, -1)
    const lines = s.split('\n')
    region(lines, lines, 0, out)
  }
  for (const b of out) {
    let m
    if (b.type !== 'quote' || !(m = CALLOUT.exec(b.text.split('\n')[0]))) continue
    const nl = b.text.indexOf('\n')
    Object.assign(b, { type: 'callout', kind: calloutKind(m[1]), kindRaw: m[1], fold: m[2], title: m[3] || '', text: nl < 0 ? '' : b.text.slice(nl + 1) })
  }
  for (const b of out) seal(b)
  doc.indent = indentStyle(out)
  return Object.assign(out, doc)
}

// freeze what serialize needs to tell whether (and how) a block changed
function seal(b) {
  const s = b.src
  if (!s) return
  if (s.e != null) s.lines = s.raws.slice(s.s, s.e)
  s.lines ??= s.head
  delete s.raws; delete s.s; delete s.e
  s.kind = kindOf(b)
  s.type = b.type
  s.indent = b.indent
  s.pad = /^[ \t]*/.exec(s.lines[0] ?? '')[0]
  s.sig = sigOf(b)
  if (TEXT.has(b.type)) s.tl = String(b.text).split('\n')
  if (b.type === 'callout') s.hsig = JSON.stringify([b.kindRaw, b.fold, b.title])
  if (b.type === 'code') { s.lang = b.lang; s.arg = b.arg || '' }
  if (b.type === 'todo') s.checked = b.checked
}

function region(lines, raws, base, out) {
  const stack = []
  let blank = [], prev = null, i = 0, wide = null // wide: the marker lines above a table (metaGroup)
  const empties = n => {
    for (let k = 0; k < n; k++) {
      const e = mk('p', '', base)
      e.src = { lines: [blank[k]], before: [], prev: out.at(-1)?.id ?? null }
      out.push(e)
    }
    blank = blank.slice(n)
  }
  const open = (b, s, e, style) => {
    b.src = { raws, s, e, before: blank, prev: out.at(-1)?.id ?? null, ...style }
    blank = []
  }
  while (i < lines.length) {
    const raw = lines[i]
    if (!raw.trim()) { blank.push(raws[i]); i++; continue }
    const blanks = blank.length
    const col = lead(raw), line = dedent(raw, col).trimEnd()
    const next = i + 1 < lines.length ? lines[i + 1].trim() : undefined
    // <!-- burrow:wide --> / <!-- burrow:extra-wide --> / <!-- burrow:format … --> right before a table
    // (in either order, one blank line allowed after each)
    if (line.startsWith('<!--') && metaOf(line)) {
      const g = metaGroup(lines, i)
      if (g) { wide = g; i = g.j; continue }
    }
    if (prev && !blanks && prev.type === 'p' && !prev.text.includes('\n') && /^(=+|-+)$/.test(line)) {
      prev.type = line[0] === '=' ? 'h1' : 'h2'
      prev.src.e = i + 1
      i++
      continue
    }
    if (prev && !blanks && CONT.has(prev.type) && !(isStart(line, next) && !(prev.type === 'quote' && line[0] === '>'))) {
      prev.text += '\n' + (prev.type === 'quote' ? line.replace(/^>[ \t]?/, '') : line)
      prev.src.e = i + 1
      i++
      continue
    }
    empties(prev ? Math.max(0, blanks - 1) : blanks)
    while (stack.length && stack.at(-1).col >= col) stack.pop()
    const indent = stack.length ? stack.at(-1).indent + 1 : base
    const start = wide ? wide.s : i
    let b, m, style
    if ((m = fenceOf(line))) {
      const f = m[1], body = []
      i++
      while (i < lines.length) {
        const t = lines[i].trim()
        if (t[0] === f[0] && t.length >= f.length && /^(`+|~+)$/.test(t)) { i++; break }
        body.push(dedent(lines[i], col))
        i++
      }
      const [lang = '', ...rest] = m[2].trim().split(/\s+/)
      b = mk('code', body.join('\n'), indent, rest.length ? { lang, arg: rest.join(' ') } : { lang })
      style = { fence: f, info: m[2] }
    } else if (line.startsWith('$$') && (m = mathBlock(lines, i, col, line))) {
      b = mk('math', m.text, indent); i = m.end
      style = { one: m.one }
    } else if ((m = RX.details.exec(line))) {
      const isOpen = /(^|\s)open(\s|=|$)/i.test(m[1] || '')
      let rest = m[2].trim(), title = '', j = i + 1, s = RX.summary.exec(rest)
      if (s) { title = s[1]; rest = s[2].trim() } else {
        let k = j
        while (k < lines.length && !lines[k].trim()) k++
        if (k < lines.length && (s = RX.summary.exec(lines[k].trim()))) { title = s[1]; j = k + 1 }
      }
      let k = j
      if (!/^<\/details>/i.test(rest)) {
        let depth = 1, fence = null
        for (; k < lines.length; k++) {
          const t = lines[k].trim()
          if (fence) { if (t.startsWith(fence) && /^(`+|~+)$/.test(t)) fence = null; continue }
          const fm = /^(`{3,}|~{3,})/.exec(t)
          if (fm) { fence = fm[1]; continue }
          if (/^<details[\s>]/i.test(t)) depth++
          else if (/^<\/details>/i.test(t) && --depth === 0) break
        }
      } else k = j - 1
      // one blank line at each end of the body belongs to the toggle's markup
      let a = j, z = Math.max(j, k)
      if (a < z && !lines[a].trim()) a++
      if (z > a && !lines[z - 1].trim()) z--
      b = mk('toggle', title.trim(), indent, { open: isOpen })
      open(b, start, null, { head: raws.slice(start, a), foot: raws.slice(z, k + 1) })
      out.push(b)
      region(lines.slice(a, z).map(l => dedent(l, col)), raws.slice(a, z), indent + 1, out)
      stack.push({ col, indent })
      prev = b
      wide = null
      i = k + 1
      continue
    } else if ((m = RX.heading.exec(line))) {
      b = mk('h' + m[1].length, m[2] || '', indent); i++
      style = { close: m[3] || '' }
    } else if (RX.hr.test(line)) {
      b = mk('hr', '', indent); i++
    } else if ((m = RX.todo.exec(line))) {
      b = mk('todo', m[3] || '', indent, { checked: m[2] !== ' ' }); i++
      style = { marker: m[1], box: m[2] }
    } else if ((m = RX.ul.exec(line))) {
      b = mk('ul', m[2] || '', indent); i++
      style = { marker: m[1] }
    } else if ((m = RX.ol.exec(line))) {
      b = mk('ol', m[3] || '', indent); i++
      style = { num: +m[1], numRaw: m[1], delim: m[2] }
    } else if ((m = RX.quote.exec(line))) {
      b = mk('quote', m[1], indent); i++
    } else if (isTable(line, next)) {
      const align = cells(next).map(c => {
        const l = c[0] === ':', r = c.at(-1) === ':'
        return l && r ? 'center' : r ? 'right' : l ? 'left' : null
      })
      const h = i, rows = [cells(line)], rowRaw = [raws[h]]
      i += 2
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) { rowRaw.push(raws[i]); rows.push(cells(lines[i++])) }
      for (const r of rows) { r.length = align.length; for (let c = 0; c < r.length; c++) r[c] ??= '' }
      b = mk('table', '', indent, { rows, align })
      let meta = null
      if (wide) {
        const w = wide.items.find(x => x.t === 'wide'), f = wide.items.find(x => x.t === 'fmt')
        if (w) { b.wide = w.kind; if (wide.items[wide.items.indexOf(w) + 1]?.t === 'blank') b.wideSep = true }
        if (f) b.fmt = f.fmt
        meta = { lines: raws.slice(wide.s, h), items: wide.items.map(x => ({ ...x, raw: raws[x.k], k: undefined })), sig: metaSig(b) }
      }
      style = { rowRaw, rowSig: rows.map(r => JSON.stringify(r)), delimRaw: raws[h + 1], alignSig: JSON.stringify(align), meta }
    } else {
      b = mk('p', line, indent); i++
    }
    open(b, start, i, style)
    out.push(b)
    stack.push({ col, indent })
    prev = b
    wide = null
  }
  empties(blank.length)
}

// $$ … $$ math: on one line, or from a line starting with $$ to the next line ending with $$.
// A blank line, or a $$ inside a line, means it is not one (the lines stay text).
function mathBlock(lines, i, col, line) {
  const rest = line.slice(2), e = rest.indexOf('$$')
  if (e >= 0) return rest.slice(e + 2).trim() ? null : { text: rest.slice(0, e), one: true, end: i + 1 }
  const body = rest.trim() ? [rest] : []
  for (let k = i + 1; k < lines.length; k++) {
    const t = dedent(lines[k], col).trimEnd()
    if (!t.trim()) return null
    const d = t.indexOf('$$')
    if (d >= 0) {
      if (d !== t.length - 2) return null
      if (t.slice(0, d).trim()) body.push(t.slice(0, d))
      return { text: body.join('\n'), one: false, end: k + 1 }
    }
    body.push(dedent(lines[k], col))
  }
  return null
}

// how this file indents nested list items: tabs, or spaces (and how many)
function indentStyle(bs) {
  let tab = 0, sp = 0
  const w = {}, last = []
  for (const b of bs) {
    if (isEmpty(b) || !b.src) continue
    const par = b.indent > 0 ? last[b.indent - 1] : null
    if (par?.src && LIST.has(b.type)) {
      const p = b.src.pad
      if (p[0] === '\t') tab++
      else if (p) {
        sp++
        const d = lead(p) - lead(par.src.pad)
        if (d > 0 && par.type !== 'ol') w[d] = (w[d] || 0) + 1
      }
    }
    last.length = b.indent
    last[b.indent] = b
  }
  const width = +Object.entries(w).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] || 2
  return { tab: tab > sp, width }
}

// ------------------------------------------------------------ serialize

/** display numbers of ordered list items (sequential per run) */
export function olNumbers(blocks) {
  const res = [], cnt = []
  blocks.forEach((b, i) => {
    if (isEmpty(b)) return
    cnt.length = b.indent + 1
    cnt[b.indent] = b.type === 'ol' ? (cnt[b.indent] || 0) + 1 : 0
    if (b.type === 'ol') res[i] = cnt[b.indent]
  })
  return res
}

// numbers as written: kept items keep theirs, new ones follow the previous sibling
function olWritten(blocks) {
  const res = [], cnt = []
  blocks.forEach((b, i) => {
    if (isEmpty(b)) return
    cnt.length = b.indent + 1
    if (b.type !== 'ol') { cnt[b.indent] = null; return }
    const p = cnt[b.indent], own = b.src?.type === 'ol'
    res[i] = cnt[b.indent] = { n: own ? b.src.num : p ? p.n + 1 : 1, raw: own ? b.src.numRaw : null, delim: own ? b.src.delim : p?.delim || '.' }
  })
  return res
}

function normalize(blocks) {
  let prev = -1
  return blocks.map(b => {
    if (isEmpty(b)) return b
    const ind = Math.max(0, Math.min(b.indent | 0, prev + 1))
    prev = ind
    return ind === b.indent ? b : { ...b, indent: ind }
  })
}

/** blocks -> markdown. doc carries the document properties parse() put on its result. */
export function serialize(blocks, doc = blocks) {
  doc ||= {}
  const bs = normalize(blocks || []), L = []
  ser(bs, 0, bs.length, 0, L, { nums: olWritten(bs), ind: doc.indent || {} }, '')
  const nl = doc.crlf ? '\r\n' : '\n'
  const body = L.length ? L.join(nl) + (doc.eol === false ? '' : nl) : ''
  return (doc.bom ? '﻿' : '') + (doc.frontmatter || '') + body
}

// Content column width of a block's marker: children nest under it (3 for "1. ", 4 for "10. ").
const markWidth = (b, num) => b.type === 'ol' ? String(num?.n ?? num ?? 1).length + 2 : 2
const unit = (b, num, ind) => ind.tab ? '\t' : ' '.repeat(b.type === 'ol' ? Math.max(markWidth(b, num), ind.width || 0) : Math.max(2, ind.width || 2))

function ser(bs, i, end, shift, L, ctx, base) {
  let prev = null, empties = 0
  const stk = [] // stk[r]: {col, pad, kid} of the last block at relative level r
  while (i < end) {
    const b = bs[i], src = b.src, pred = i > 0 ? bs[i - 1] : null
    if (isEmpty(b)) { L.push(src?.kind === 'empty' ? src.lines[0] : ''); empties++; i++; continue }
    // the blank lines before a block are kept while its neighbour and both kinds are unchanged
    const adj = src && src.prev === (pred ? pred.id : null) && src.kind === b.type && (!pred || (pred.src && pred.src.kind === kindOf(pred)))
    if (adj) L.push(...src.before)
    else if (prev && !(LIST.has(prev.type) && LIST.has(b.type) && !empties)) L.push('')
    empties = 0
    const r = Math.max(0, b.indent - shift), parent = r > 0 ? stk[r - 1] : null, sib = stk[r]
    // a pad must re-parse at this level: deeper than the parent, not deeper than the previous sibling
    const fits = p => p != null && (!parent || lead(p) > parent.col) && (!sib || lead(p) <= sib.col)
    let pad = src && src.indent === b.indent && fits(src.pad) ? src.pad : sib ? sib.pad : null
    for (let j = i + 1; pad == null && j < end; j++) {
      const n = bs[j]
      if (isEmpty(n)) continue
      if (n.indent < b.indent) break
      if (n.indent === b.indent) { if (n.src && n.src.indent === n.indent && fits(n.src.pad)) pad = n.src.pad; break }
    }
    if (pad == null) pad = parent ? parent.kid : base
    const num = ctx.nums[i], same = !!src && pad === src.pad && sigOf(b) === src.sig
    stk.length = r
    stk[r] = { col: lead(pad), pad, kid: pad + unit(b, num, ctx.ind) }
    if (b.type === 'toggle') {
      let j = i + 1
      while (j < end && bs[j].indent > b.indent) j++
      const sub = []
      ser(bs, i + 1, j, b.indent + 1, sub, ctx, pad)
      if (same && src.head) L.push(...src.head, ...sub, ...src.foot)
      else {
        const title = oneLine(b.text).replace(/<(?=\/?(summary|details))/gi, '\\<')
        L.push(pad + (b.open ? '<details open>' : '<details>'), pad + '<summary>' + title + '</summary>', '')
        if (sub.length) L.push(...sub, '')
        L.push(pad + '</details>')
      }
      prev = b
      i = j
      continue
    }
    if (same) L.push(...src.lines)
    else L.push(...blockLines(b, pad, num, src && src.type === b.type && src.pad === pad ? src : null))
    // a paragraph that reads as a table marker (wide, format) must not attach to the next table. One
    // kept as written before a table that has markers of its own was not attached in the file either.
    const nx = i + 1 < end ? bs[i + 1] : null
    if (b.type === 'p' && nx?.type === 'table' && L.at(-1).startsWith(pad) && metaOf(L.at(-1).slice(pad.length)) && (!same || !(nx.wide || normFmt(nx.fmt))))
      L[L.length - 1] = pad + '\\' + L.at(-1).slice(pad.length)
    prev = b
    i++
  }
}

const oneLine = t => String(t ?? '').replace(/\s*\n\s*/g, ' ').trim()

export function escapeLine(l) {
  if (/^\d{1,9}[.)](\s|$)/.test(l)) return l.replace(/^(\d+)/, '$1\\')
  if (/^(#{1,6}(\s|$)|[-*+](\s|$)|>|`{3}|~{3}|(=+|-+)\s*$|\||<\/?(details|summary)\b)/i.test(l) || RX.hr.test(l)) return '\\' + l
  return l
}

// the marker lines above a table: as written while they mean the same, else the written ones edited
// (a marker that changed is rewritten in place, a new one added: wide on top, format right above the table)
function metaLines(b, pad, st) {
  if (st && st.sig === metaSig(b)) return st.lines
  const fmt = normFmt(b.fmt), items = (st?.items || []).map(x => ({ ...x }))
  const drop = t => { const i = items.findIndex(x => x.t === t); if (i >= 0) items.splice(i, items[i + 1]?.t === 'blank' ? 2 : 1) }
  const w = items.find(x => x.t === 'wide')
  if (!b.wide) drop('wide')
  else if (!w) items.unshift({ t: 'wide', raw: pad + (b.wide === 'extra' ? XWIDE : WIDE) }, ...(b.wideSep ? [{ t: 'blank', raw: '' }] : []))
  else if (w.kind !== b.wide) w.raw = pad + (b.wide === 'extra' ? XWIDE : WIDE)
  const f = items.find(x => x.t === 'fmt')
  if (!fmt) drop('fmt')
  else if (!f) items.push({ t: 'fmt', raw: pad + formatLine(fmt) })
  else if (JSON.stringify(f.fmt) !== JSON.stringify(fmt)) f.raw = /^[ \t]*/.exec(f.raw)[0] + formatLine(fmt)
  while (items[0]?.t === 'blank') items.shift()
  return items.map(x => x.raw)
}

// lines of a changed block. st: its source (same type and pad), used to keep its style
function blockLines(b, pad, num, st) {
  const text = String(b.text ?? ''), tl = text.split('\n')
  // a text line that is unchanged keeps its source line (off: source lines before the text)
  const kept = (k, off = 0) => st?.tl && st.tl[k] === tl[k] && st.lines[k + off] != null ? st.lines[k + off] : null
  switch (b.type) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const t = oneLine(text), lv = +b.type[1]
      if (st && st.lines.length === 2 && lv <= 2 && t) return [pad + escapeLine(t), st.lines[1]] // setext
      return [pad + '#'.repeat(lv) + (t ? ' ' + t : '') + (t && st?.close ? st.close : '')]
    }
    case 'hr': return [pad + (st ? st.lines[0].trim() : '---')]
    case 'quote': case 'callout': {
      const co = b.type === 'callout'
      const out = tl.map((l, k) => kept(k, co ? 1 : 0) ?? pad + (l.trim() ? '> ' + l.trim() : '>'))
      if (!co) {
        // a quote whose first line looks like a callout header is escaped so it stays a quote
        if (CALLOUT.test(tl[0])) out[0] = pad + '> \\' + tl[0].trim()
        return out
      }
      const title = oneLine(b.title)
      const head = st && st.hsig === JSON.stringify([b.kindRaw, b.fold, b.title]) ? st.lines[0]
        : pad + '> [!' + (b.kindRaw || calloutKind(b.kind).toUpperCase()) + ']' + (b.fold === '+' || b.fold === '-' ? b.fold : '') + (title ? ' ' + title : '')
      return text === '' ? [head] : [head, ...out]
    }
    case 'code': {
      const ch = st?.fence?.[0] || '`', runs = (text.match(ch === '`' ? /`{3,}/g : /~{3,}/g) || []).map(r => r.length)
      const f = ch.repeat(Math.max(st?.fence?.length || 3, ...runs.map(n => n + 1)))
      const info = st && b.lang === st.lang && (b.arg || '') === st.arg && !(ch === '`' && st.info.includes('`')) ? st.info
        : String(b.lang || '').replace(/[\s`]/g, '') + (b.arg ? ' ' + String(b.arg).replace(/[`\n]/g, '').trim() : '')
      const out = [pad + f + info]
      if (text !== '') for (const l of text.split('\n')) out.push(l ? pad + l : '')
      out.push(pad + f)
      return out
    }
    case 'math': {
      // a blank line would end the block (and is not valid TeX)
      const ls = text.split('\n').filter(l => l.trim())
      if (st?.one && ls.length <= 1) return [pad + '$$' + (ls[0] ?? '') + '$$']
      return [pad + '$$', ...ls.map(l => pad + l), pad + '$$']
    }
    case 'table': {
      const rows = b.rows?.length ? b.rows : [['']]
      const n = Math.max(1, b.align?.length || 0, ...rows.map(r => r.length))
      const cols = Array.from({ length: n }, (_, c) => c)
      let p = 0
      const row = r => {
        const sig = JSON.stringify(cols.map(c => r[c] ?? ''))
        // an unchanged row keeps its source line (rows are matched in order)
        const k = st ? st.rowSig.indexOf(sig, p) : -1
        if (k >= 0) { p = k + 1; return st.rowRaw[k] }
        return pad + '| ' + cols.map(c => oneLine(r[c]).replace(/\|/g, '\\|')).join(' | ') + ' |'
      }
      const align = cols.map(c => b.align?.[c] || null)
      const a = st && st.alignSig === JSON.stringify(align) ? st.delimRaw : pad + '| ' + align.map(x => ({ left: ':---', center: ':---:', right: '---:' })[x] || '---').join(' | ') + ' |'
      const head = row(rows[0])
      return [...metaLines(b, pad, st?.meta), head, a, ...rows.slice(1).map(row)]
    }
  }
  // p and list items: one line per text line, blank lines dropped
  const lines = []
  tl.forEach((l, k) => { if (l.trim()) lines.push([k, l.trim()]) })
  if (!lines.length) lines.push([0, ''])
  let mark = ''
  if (b.type === 'ul') mark = (st?.marker || '-') + ' '
  else if (b.type === 'ol') mark = (num?.raw && num.n === st?.num ? num.raw : num?.n ?? 1) + (num?.delim || '.') + ' '
  else if (b.type === 'todo') mark = (st?.marker || '-') + ' [' + (b.checked ? (st && st.box !== ' ' ? st.box : 'x') : ' ') + '] '
  const [k0, l0] = lines[0]
  const first = mark && b.type !== 'todo' && /^\[[ xX]\](\s|$)/.test(l0) ? '\\' + l0 : escapeLine(l0)
  const out = [(!mark && k0 === 0 && kept(0)) || (pad + mark + first).trimEnd()]
  const w = mark ? (b.type === 'ol' ? mark.length : markWidth(b, num)) : 0
  for (const [k, l] of lines.slice(1)) out.push(kept(k) ?? pad + ' '.repeat(w) + escapeLine(l))
  return out
}

// ------------------------------------------------------- front matter
// A leading "---" ... "---" YAML block. The text is kept verbatim; the
// properties panel edits it line by line through the helpers below, which
// understand the subset notes use (scalars, quoted strings, "- item" lists,
// [] / [a, b] flow lists, empty values). Anything else is reported as
// unsupported and shown as raw text.

/** The front matter at the start of s (verbatim, including its closing line), or null. */
export function splitFrontmatter(s) {
  s = String(s ?? '')
  const m = /^---[ \t]*\r?\n/.exec(s)
  if (!m) return null
  let i = m[0].length
  for (;;) {
    const nl = s.indexOf('\n', i), end = nl < 0 ? s.length : nl + 1
    if (/^(---|\.\.\.)[ \t]*\r?$/.test(s.slice(i, nl < 0 ? s.length : nl))) return s.slice(0, end)
    if (nl < 0) return null
    i = end
  }
}

const YKEY = /^([^\s#'"?\-[\]{},&*!|>%@`](?:[^:\r\n]|:(?![ \t]|$))*?)[ \t]*:(?:([ \t]+)(.*?))?[ \t]*$/
const WIKI_ONLY = /^\[\[([^[\]\n]+)\]\]$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/

function yScalar(v) {
  if (v === '') return { v: '', q: 'plain' }
  if (v[0] === '"') {
    let o = '', i = 1
    const map = { '\\': '\\', '"': '"', '/': '/', n: '\n', t: '\t', r: '\r', 0: '\0', ' ': ' ' }
    for (; i < v.length; i++) {
      const c = v[i]
      if (c === '"') break
      if (c !== '\\') { o += c; continue }
      const e = v[++i]
      if (e in map) o += map[e]
      else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(v.slice(i + 1, i + 5))) { o += String.fromCharCode(parseInt(v.slice(i + 1, i + 5), 16)); i += 4 } else return null
    }
    return i === v.length - 1 ? { v: o, q: 'dq' } : null
  }
  if (v[0] === "'") return /^'(?:[^']|'')*'$/.test(v) ? { v: v.slice(1, -1).replace(/''/g, "'"), q: 'sq' } : null
  if (/^[[\]{}&*!|>%@`]/.test(v) || /^[-?:]([ \t]|$)/.test(v) || /[ \t]#|:[ \t]|:$/.test(v)) return null
  return { v, q: 'plain' }
}
function yFlow(v) {
  const m = /^\[(.*)\]$/.exec(v)
  if (!m) return null
  const body = m[1].trim(), out = []
  if (!body) return out
  let cur = '', q = null
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (q) { cur += c; if (q === '"' && c === '\\') cur += body[++i] ?? ''; else if (c === q) q = null; continue }
    if (c === '"' || c === "'") { q = c; cur += c } else if (c === ',') { out.push(cur.trim()); cur = '' } else cur += c
  }
  if (q) return null
  out.push(cur.trim())
  const items = out.map(yScalar)
  return items.every(x => x && x.v !== '') ? items : null
}
const plainOk = v => v !== '' && !/^[\s[\]{}&*!|>%@`'"#,]/.test(v) && !/^[-?:]([ \t]|$)/.test(v) && !/[ \t]#|:[ \t]|:$|\s$|[\n\r\t]/.test(v) && !/^(null|~)$/i.test(v)
function yQuote(v, q) {
  v = String(v)
  if (q === 'sq' && !/[\n\r]/.test(v)) return "'" + v.replace(/'/g, "''") + "'"
  if (q === 'dq' || !plainOk(v)) return '"' + v.replace(/[\\"]/g, c => '\\' + c).replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t') + '"'
  return v
}

// line model: {ok, open, close, eol, ents: [{gap, lines} | {key, kind, v, q, items, style, ind, lines}]}
function fmModel(fm) {
  const lines = String(fm ?? '').match(/[^\n]*\n|[^\n]+$/g) || []
  const eol = /\r\n$/.test(lines[0] || '') ? '\r\n' : '\n'
  const P = { ok: false, open: lines[0] ?? '---' + eol, close: lines.length > 1 ? lines.at(-1) : '---' + eol, eol, ents: [] }
  if (lines.length < 2) return P
  let cur = null
  for (const raw of lines.slice(1, -1)) {
    const l = raw.replace(/\r?\n$/, '')
    let m
    if (!l.trim() || /^[ \t]*#/.test(l)) { P.ents.push({ gap: true, lines: [raw] }); cur = null; continue }
    if ((m = /^([ \t]*)-(?:[ \t]+(.*?))?[ \t]*$/.exec(l)) && cur && (cur.kind === 'empty' || (cur.kind === 'list' && cur.style === 'block'))) {
      if (m[1].includes('\t') || (cur.kind === 'list' && cur.ind !== m[1])) return P
      const v = yScalar(m[2] ?? '')
      if (!v) return P
      cur.kind = 'list'; cur.style = 'block'; cur.ind = m[1]
      cur.items.push({ ...v, raw })
      cur.lines.push(raw)
      continue
    }
    if (!(m = YKEY.exec(l)) || P.ents.some(e => e.key === m[1])) return P
    const v = m[3] ?? ''
    cur = { key: m[1], sep: m[2] || ' ', lines: [raw], items: [] }
    if (v === '') cur.kind = 'empty'
    else if (v[0] === '[') { const f = yFlow(v); if (!f) return P; Object.assign(cur, { kind: 'list', style: 'flow', items: f }) } else {
      const s = yScalar(v)
      if (!s) return P
      Object.assign(cur, { kind: 'scalar', v: s.v, q: s.q })
    }
    P.ents.push(cur)
  }
  P.ok = true
  return P
}
function fmText(P) {
  const body = P.ents.flatMap(e => e.dirty ? entLines(e, P) : e.lines)
  return P.open + body.join('') + P.close
}
function entLines(e, P) {
  const nl = P.eol, head = e.key + ':'
  if (e.kind === 'empty') return [head + nl]
  if (e.kind === 'scalar') return [head + e.sep + yQuote(e.v, e.q) + nl]
  if (e.style === 'flow' || !e.items.length) return [head + ' [' + e.items.map(it => yQuote(it.v, it.q)).join(', ') + ']' + nl]
  const keepHead = e.lines[0] && e.headKey === e.key && /:[ \t]*\r?\n?$/.test(e.lines[0]) && e.wasBlock
  return [keepHead ? e.lines[0] : head + nl, ...e.items.map(it => it.raw ?? (e.ind + '- ' + yQuote(it.v, it.q) + nl))]
}
// listInd: the item indent this file's lists use
const listInd = P => P.ents.find(e => e.kind === 'list' && e.style === 'block')?.ind ?? '  '
function setEnt(e, value, P, opt) {
  const was = e.kind === 'list' ? e.items : []
  e.headKey ??= e.key
  e.wasBlock ??= e.kind === 'list' && e.style === 'block' || e.kind === 'empty'
  e.dirty = true
  if (Array.isArray(value)) {
    const quoted = was.length && was.every(x => x.q === 'dq') ? 'dq' : 'plain'
    let p = 0
    const items = value.map(v => {
      v = String(v)
      const k = was.findIndex((o, j) => j >= p && o.v === v)
      if (k >= 0) { p = k + 1; return was[k] }
      return { v, q: quoted }
    })
    if (e.kind !== 'list' || (e.style === 'flow' && !was.length && items.length)) { e.style = 'block'; e.ind = listInd(P) }
    if (e.style === 'flow') for (const it of items) delete it.raw
    e.kind = 'list'
    e.items = items
  } else if (value == null || (value === '' && e.q !== 'dq' && e.q !== 'sq')) {
    e.kind = 'empty'
  } else {
    if (e.kind !== 'scalar') e.q = 'plain'
    e.kind = 'scalar'
    e.v = String(value)
    if (typeof value === 'boolean' || typeof value === 'number') e.q = 'plain'
    else if (opt?.text) e.q = /^(true|false)$/i.test(e.v) || DATE.test(e.v) || DATETIME.test(e.v) || /^[-+]?\d+(\.\d+)?$/.test(e.v) ? 'dq' : 'plain'
  }
}

const propType = e => {
  if (e.kind === 'list') return 'list'
  if (e.kind === 'empty') return 'empty'
  const v = e.v
  if (WIKI_ONLY.test(v)) return 'link'
  if (e.q === 'plain') {
    if (/^(true|false)$/i.test(v)) return 'bool'
    if (DATE.test(v)) return 'date'
    if (DATETIME.test(v)) return 'datetime'
    if (/^[-+]?\d+(\.\d+)?$/.test(v)) return 'number'
  }
  return 'text'
}

/**
 * Front matter -> {ok, props: [{key, type, value}], inner, eol}. type is one of
 * text number link bool date datetime empty list; value is a string, a boolean
 * (bool) or an array of strings (list). ok false: YAML outside the supported
 * subset (edit `inner` as text instead).
 */
export function fmParse(fm) {
  const P = fmModel(fm)
  return {
    ok: P.ok, eol: P.eol, inner: fmInner(fm),
    props: P.ok ? P.ents.filter(e => !e.gap).map(e => {
      const type = propType(e)
      return { key: e.key, type, value: type === 'list' ? e.items.map(x => x.v) : type === 'bool' ? /^true$/i.test(e.v) : type === 'empty' ? '' : e.v }
    }) : [],
  }
}
/**
 * A property's value converted to another type (fmParse's {type, value} -> to: text number select
 * multi list bool date): {value, text (fmSet's opt.text), items (the value split into options)}.
 * value is null when nothing converts (an empty number or date).
 */
export function convertProp(p, to) {
  const vals = p.type === 'list' ? p.value.map(String) : p.type === 'empty' ? [] : [String(p.value)]
  const items = p.type === 'list' ? vals : vals.flatMap(x => x.split(',')).map(x => x.trim()).filter(Boolean)
  const first = vals[0]?.trim() || ''
  let value = null, text = false
  if (to === 'text') { value = vals.join(', '); text = true }
  else if (to === 'number') { const n = Number(first.replace(/\s/g, '').replace(',', '.')); value = first && Number.isFinite(n) ? n : null }
  else if (to === 'select') value = items[0] ?? null
  else if (to === 'multi' || to === 'list') value = items
  else if (to === 'bool') value = /^(true|yes|y|1|x|on|done|checked)$/i.test(first)
  else if (to === 'date') {
    const d = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}.*)?$/.test(first) ? first : first && !isNaN(Date.parse(first)) ? new Date(Date.parse(first)) : null
    value = d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : d
  }
  return { value, text, items }
}
/**
 * A database row's front matter with property `key` converted to the column type `type` (a base's:
 * text number select multiselect checkbox date). Values already of that kind, empty ones and ones
 * that don't convert (a date column's "soon") are left alone; text and relation columns change nothing.
 */
export function retypeFm(fm, key, type) {
  const to = { number: 'number', select: 'select', multiselect: 'multi', checkbox: 'bool', date: 'date' }[type]
  if (!to || !fm) return fm
  const P = fmParse(fm), p = P.ok && P.props.find(x => x.key === key)
  if (!p || p.type === 'empty' || p.type === 'link' || (p.type === 'list' && p.value.some(x => /^\[\[[^\]]+\]\]$/.test(String(x))))) return fm
  const already = { number: ['number'], bool: ['bool'], date: ['date', 'datetime'], select: ['text', 'number'], multi: ['list'] }[to]
  if (already.includes(p.type)) return fm
  const { value, text } = convertProp(p, to)
  if (value == null || (Array.isArray(value) && !value.length)) return fm
  return fmSet(fm, key, value, { text })
}
/** front matter with property `from` renamed `to` (and its `from.options` list); unchanged if it has a `to` */
export function renameFm(fm, from, to) {
  if (!fm) return fm
  const P = fmParse(fm)
  if (!P.ok || !P.props.some(x => x.key === from) || P.props.some(x => x.key === to)) return fm
  let next = fmRename(fm, from, to)
  if (P.props.some(x => x.key === from + '.options') && !P.props.some(x => x.key === to + '.options')) next = fmRename(next, from + '.options', to + '.options')
  return next
}
/** front matter without property `key` (and its `key.options` list) */
export function removeFm(fm, key) {
  if (!fm) return fm
  const P = fmParse(fm)
  if (!P.ok || !P.props.some(x => x.key === key)) return fm
  return fmRemove(fmRemove(fm, key), key + '.options')
}
/**
 * front matter with the properties named in `order` in that order, in the places they take up now
 * (others, comments, blank lines and `x.options` lists stay where they are; every line is kept as it is)
 */
export function orderFm(fm, order) {
  if (!fm || !Array.isArray(order)) return fm
  const P = fmModel(fm)
  if (!P.ok) return fm
  const rank = new Map(order.map((k, i) => [k, i]))
  const slots = P.ents.flatMap((e, i) => !e.gap && rank.has(e.key) && !e.key.endsWith('.options') ? [i] : [])
  const sorted = slots.map(i => P.ents[i]).sort((x, y) => rank.get(x.key) - rank.get(y.key))
  slots.forEach((i, j) => { P.ents[i] = sorted[j] })
  return fmText(P)
}
/** a property name the subset can write */
export const fmKeyOk = k => typeof k === 'string' && k === k.trim() && !!k && !/[\n\r]/.test(k) && YKEY.test(k + ':') && YKEY.exec(k + ':')[1] === k
/**
 * set key to value (string, number, boolean, string[] or null for empty); only that key's lines change.
 * opt.text: the value stays text when read back (quoted if it would read as a boolean, number or date).
 * opt.after: a new key goes right after this one instead of at the end.
 */
export function fmSet(fm, key, value, opt) {
  const P = fmModel(fm)
  if (!P.ok) return fm
  const e = P.ents.find(x => x.key === key)
  if (!e) return fmAdd(fm, key, value, P.eol, opt)
  setEnt(e, value, P, opt)
  return fmText(P)
}
/** add a property at the end (creates the front matter when fm is empty) */
export function fmAdd(fm, key, value = null, eol = '\n', opt) {
  if (!fmKeyOk(key)) return fm
  if (!fm) fm = '---' + eol + '---' + eol
  const P = fmModel(fm)
  if (!P.ok || P.ents.some(e => e.key === key)) return fm
  const e = { key, sep: ' ', kind: 'empty', items: [], lines: [] }
  setEnt(e, value, P, opt)
  // opt.after: right after that property (a select's options beside it), else at the end
  const at = opt?.after != null ? P.ents.findIndex(x => x.key === opt.after) : -1
  if (at >= 0) P.ents.splice(at + 1, 0, e)
  else P.ents.push(e)
  return fmText(P)
}
export function fmRemove(fm, key) {
  const P = fmModel(fm)
  if (!P.ok) return fm
  P.ents = P.ents.filter(e => e.key !== key)
  return fmText(P)
}
export function fmRename(fm, key, to) {
  const P = fmModel(fm)
  if (!P.ok || !fmKeyOk(to) || P.ents.some(e => e.key === to)) return fm
  const e = P.ents.find(x => x.key === key)
  if (!e) return fm
  e.headKey ??= e.key
  e.wasBlock ??= e.kind === 'list' && e.style === 'block'
  e.key = to
  e.dirty = true
  return fmText(P)
}
/** the YAML between the fences, and the front matter with it replaced */
export function fmInner(fm) {
  const lines = String(fm ?? '').match(/[^\n]*\n|[^\n]+$/g) || []
  return lines.slice(1, -1).join('').replace(/\r?\n$/, '')
}
export function fmWithInner(fm, inner) {
  const P = fmModel(fm), t = String(inner ?? '').replace(/\r\n?/g, '\n')
  return P.open + (t ? t.replace(/\n/g, P.eol) + P.eol : '') + P.close
}
export const wikiTarget = v => WIKI_ONLY.exec(String(v ?? ''))?.[1] ?? null

// --------------------------------------------------------------- inline

const PUNCT = /[!-/:-@[-`{-~]/
const ALNUM = /[\p{L}\p{N}]/u
const WS = /\s/
const ENT = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ENT[c])
const unHtml = s => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e])

export function sanitizeHref(href, img = false) {
  const h = String(href ?? '').trim()
  const t = h.replace(/[\u0000- \u007f-\u009f]/g, '')
  if (!t) return null
  if (/^https?:/i.test(t)) return h
  if (!img && /^mailto:/i.test(t)) return h
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return null
  return h
}

const run = (s, i, c) => { let j = i; while (s[j] === c) j++; return j - i }

function codeEnd(s, i) {
  const L = run(s, i, '`')
  let j = i + L
  while (j < s.length) {
    const k = s.indexOf('`', j)
    if (k < 0) return null
    const L2 = run(s, k, '`')
    if (L2 === L) return [i + L, k, k + L]
    j = k + L2
  }
  return null
}
// the text a code span shows
function codeText(raw) {
  const cs = codeEnd(raw, 0)
  if (!cs) return null
  let t = raw.slice(cs[0], cs[1]).replace(/\n/g, ' ')
  if (t.length > 1 && t[0] === ' ' && t.at(-1) === ' ' && t.trim()) t = t.slice(1, -1)
  return t
}

// len 0: return the run length of the first possible closer
function findCloser(s, from, ch, len) {
  for (let j = from; j < s.length; j++) {
    const c = s[j]
    if (c === '\\') { j++; continue }
    if (c === '`') { const cs = codeEnd(s, j); j = cs ? cs[2] - 1 : j + run(s, j, '`') - 1; continue }
    if (c !== ch) continue
    const k = run(s, j, ch), before = s[j - 1], after = s[j + k]
    if (before !== undefined && !WS.test(before) && (ch !== '_' || !(after && ALNUM.test(after)))) {
      if (!len) return k
      if (len === 2 && k >= 2) return j + k - 2
      if (len === 1 && k !== 2) return j + k - 1
    }
    j += k - 1
  }
  return len ? -1 : 0
}

function emph(s, i) {
  const ch = s[i], L = run(s, i, ch), after = s[i + L]
  if (!after || WS.test(after)) return null
  if (ch === '_' && i > 0 && ALNUM.test(s[i - 1])) return null
  let order
  if (ch === '~') order = L >= 2 ? [2] : []
  else if (L === 1) order = [1]
  else if (L === 2) order = [2, 1]
  else order = findCloser(s, i + L, ch, 0) === 2 ? [1, 2] : [2, 1]
  for (const len of order) {
    const start = i + len, c = findCloser(s, start, ch, len)
    if (c > start) {
      const tag = ch === '~' ? 's' : len === 2 ? 'strong' : 'em'
      const hint = ch === '_' ? ` data-md="${'_'.repeat(len)}"` : ''
      return { html: `<${tag}${hint}>${inl(s.slice(start, c))}</${tag}>`, end: c + len }
    }
  }
  return null
}

const aTag = (href, inner, extra = '') => `<a href="${escapeHtml(href)}"${extra} target="_blank" rel="noopener noreferrer">${inner}</a>`
const unesc = t => t.replace(/\\([!-/:-@[-`{-~])/g, '$1')

function link(s, i, img) {
  let depth = 0, j = i
  for (; j < s.length; j++) {
    const c = s[j]
    if (c === '\\') { j++; continue }
    if (c === '`') { const cs = codeEnd(s, j); if (cs) { j = cs[2] - 1; continue } }
    if (c === '[') depth++
    else if (c === ']' && --depth === 0) break
  }
  if (j >= s.length || s[j + 1] !== '(') return null
  let k = j + 2, href
  while (s[k] === ' ') k++
  if (s[k] === '<') {
    const e = s.indexOf('>', k)
    if (e < 0) return null
    href = s.slice(k + 1, e); k = e + 1
  } else {
    const st = k
    for (let d = 0; k < s.length; k++) {
      const c = s[k]
      if (c === '\\') { k++; continue }
      if (c === '(') d++
      else if (c === ')') { if (!d) break; d-- } else if (WS.test(c)) break
    }
    href = s.slice(st, k)
  }
  while (WS.test(s[k] || '')) k++
  if (s[k] === '"' || s[k] === "'") {
    const e = s.indexOf(s[k], k + 1)
    if (e < 0) return null
    k = e + 1
    while (WS.test(s[k] || '')) k++
  }
  if (s[k] !== ')') return null
  href = unesc(href)
  const text = s.slice(i + 1, j), end = k + 1, dest = s.slice(j + 2, k)
  // an unsafe link is shown as the text it is written as
  const literal = { html: escapeHtml((img ? '!' : '') + s.slice(i, end)), end }
  if (img) {
    const src = sanitizeHref(href, true)
    if (!src) return literal
    // Obsidian sizes: ![alt|300](x.png), ![alt|300x200](x.png)
    const raw = '!' + s.slice(i, end), sz = embedSize(unesc(text)), alt = sz ? sz.rest : unesc(text)
    // a relative file is an attachment: resolved by the editor like ![[x]]
    if (!/^([a-z][a-z0-9+.-]*:|[/#?])/i.test(src)) {
      const t = src.replace(/[?#][\s\S]*$/, '') || src
      return { html: embedSpan(raw, t, 'href', { alt, w: sz?.w, h: sz?.h, sub: /#(.*)$/s.exec(src)?.[1] }, alt || t), end }
    }
    const wh = sz ? ` width="${sz.w}"` + (sz.h ? ` height="${sz.h}"` : '') : ''
    return { html: `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${wh} data-md="${escapeHtml(raw)}" data-md-src="${escapeHtml(src)}" data-md-alt="${escapeHtml(alt)}">`, end }
  }
  const h = sanitizeHref(href)
  if (!h) return literal
  inLink++
  try { return { html: aTag(h, inl(text), ` data-md-dest="${escapeHtml(dest)}" data-md-href="${escapeHtml(h)}"`), end } } finally { inLink-- }
}
let inLink = 0

// [[target#heading|alias]] -> parts; the display is the alias, else the target
function wikiParts(inner) {
  const p = inner.indexOf('|'), tgt = (p < 0 ? inner : inner.slice(0, p)).replace(/\\$/, ''), alias = p < 0 ? '' : inner.slice(p + 1)
  const h = tgt.indexOf('#'), page = (h < 0 ? tgt : tgt.slice(0, h)).trim(), heading = h < 0 ? null : tgt.slice(h + 1).trim()
  return { tgt, page, heading, alias, display: alias.trim() || (heading != null ? (page ? page + ' › ' + heading : heading) : page) }
}
function wiki(s, i, embed) {
  const e = s.indexOf(']]', i + 2), inner = e < 0 ? '' : s.slice(i + 2, e)
  if (!inner.trim() || /[[\]\n]/.test(inner)) return null
  const raw = (embed ? '!' : '') + s.slice(i, e + 2), w = wikiParts(inner)
  if (embed) {
    const t = w.page || w.tgt.trim() || inner, sz = embedSize(w.alias)
    return { html: embedSpan(raw, t, 'wiki', { alt: sz ? sz.rest : w.alias.trim(), w: sz?.w, h: sz?.h, sub: w.heading }, t), end: e + 2 }
  }
  const hd = w.heading != null ? ` data-heading="${escapeHtml(w.heading)}"` : ''
  return { html: `<a class="md-wl" data-wikilink="${escapeHtml(w.page)}"${hd} data-md="${escapeHtml(raw)}">${escapeHtml(w.display)}</a>`, end: e + 2 }
}
// "300", "300x200" or "alt|300" -> {w, h, rest}; null when no size is given
function embedSize(a) {
  const m = /^([\s\S]*?)(?:^|\|)[ \t]*(\d{1,5})(?:x(\d{1,5}))?[ \t]*$/.exec(String(a ?? ''))
  return m && +m[2] > 0 ? { rest: m[1].trim(), w: +m[2], h: m[3] ? +m[3] : null } : null
}
// An embed (![[x]] or ![a](relative)): one atom that keeps its markdown in data-md-raw.
// The editor resolves data-t (kind data-embed: wiki | href) and renders the file inside.
function embedSpan(raw, t, kind, o, label) {
  const at = (k, v) => v == null || v === '' ? '' : ` ${k}="${escapeHtml(v)}"`
  return `<span class="md-embed" contenteditable="false" data-md-raw="${escapeHtml(raw)}" data-t="${escapeHtml(t)}" data-embed="${kind}"` +
    `${at('data-alt', o.alt)}${at('data-w', o.w)}${at('data-h', o.h)}${at('data-sub', o.sub)}>${escapeHtml(label)}</span>`
}
/** the parts of an embed's markdown: {raw: target, kind: 'wiki'|'href', alt, w, h, sub} or null */
export function embedInfo(md) {
  const m = /data-md-raw="([^"]*)" data-t="([^"]*)" data-embed="(\w+)"((?:\s+[\w-]+="[^"]*")*)>/.exec(inlineToHtml(String(md ?? '')))
  if (!m) return null
  const a = {}
  for (const x of m[4].matchAll(/([\w-]+)="([^"]*)"/g)) a[x[1]] = unHtml(x[2])
  return { raw: unHtml(m[2]), kind: m[3], alt: a['data-alt'] ?? '', w: a['data-w'] ? +a['data-w'] : null, h: a['data-h'] ? +a['data-h'] : null, sub: a['data-sub'] ?? null }
}
/** inline markdown of a wikilink */
export function wikilinkMd(target, alias) {
  const t = String(target ?? '').replace(/[[\]|\n]/g, ' ').trim(), a = String(alias ?? '').replace(/[[\]\n]/g, ' ').trim()
  return '[[' + t + (a && a !== wikiParts(t).display ? '|' + a : '') + ']]'
}

// Inline math, Obsidian's rules: $tex$ where the opening $ is not followed by white space and the
// closing one is neither preceded by white space nor followed by a digit ("$5 and $10" stays text),
// on one line; $$tex$$ is display math (may span lines). \$ is a dollar sign. i: index of the opening $.
// -> {raw, tex, display, end} or null
export function mathAt(s, i) {
  if (s[i] !== '$') return null
  const d = s[i + 1] === '$'
  if (!d && (!s[i + 1] || WS.test(s[i + 1]))) return null
  for (let j = i + (d ? 2 : 1); j < s.length; j++) {
    const c = s[j]
    if (c === '\\') { j++; continue }
    // a code span wins: a $ inside one closes nothing
    if (c === '`') { const cs = codeEnd(s, j); j = cs ? cs[2] - 1 : j + run(s, j, '`') - 1; continue }
    if (c === '\n' && !d) return null
    if (c !== '$') continue
    if (d) {
      if (s[j + 1] !== '$') continue
      const tex = s.slice(i + 2, j)
      return tex.trim() ? { raw: s.slice(i, j + 2), tex, display: true, end: j + 2 } : null
    }
    if (!WS.test(s[j - 1]) && !/[0-9]/.test(s[j + 1] || '')) return { raw: s.slice(i, j + 1), tex: s.slice(i + 1, j), display: false, end: j + 1 }
  }
  return null
}
// a formula: one atom that keeps its markdown in data-md-raw; the editor renders data-math with KaTeX
const mathSpan = r => `<span class="md-math${r.display ? ' md-math-d' : ''}" contenteditable="false" data-math="${escapeHtml(r.tex)}" data-md-raw="${escapeHtml(r.raw)}">${escapeHtml(r.tex)}</span>`
/** text -> [{t} | {raw}]: the formulas in plain text (an inline formula opened for editing shows its source) */
export function mathSplit(t) {
  const out = []
  let last = 0
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== '$') continue
    const r = mathAt(t, i)
    if (!r) { if (t[i + 1] === '$') i++; continue }
    if (i > last) out.push({ t: t.slice(last, i) })
    out.push({ raw: r.raw })
    last = r.end
    i = r.end - 1
  }
  if (last < t.length) out.push({ t: t.slice(last) })
  return out
}

const TRAIL = /[.,:;!?*_~'"\])]$/
function autolink(t) {
  let out = '', last = 0, m
  const re = /https?:\/\/[^\s<>]+/gi
  while ((m = re.exec(t))) {
    if (m.index > 0 && ALNUM.test(t[m.index - 1])) continue
    let u = m[0]
    while (TRAIL.test(u)) {
      if (u.endsWith(')') && (u.match(/\(/g) || []).length >= (u.match(/\)/g) || []).length) break
      u = u.slice(0, -1)
    }
    if (!/^https?:\/\/[^/]/i.test(u)) continue
    out += chips(t.slice(last, m.index)) + aTag(u, escapeHtml(u), ' data-md="bare"')
    last = m.index + u.length
    re.lastIndex = last
  }
  return out + chips(t.slice(last))
}

// ------------------------------------------------------------ mentions, dates and reminders
// "@sam" mentions a person (shown by name when Burrow knows them; "@owner" is the owner), "📅 2026-12-10" is a
// date and "⏰ 2026-12-10 09:00" a reminder, the way the Obsidian Tasks plugin writes them. Each is one atom
// that keeps its markdown, so the file stays as written.
let PEOPLE = null // username -> name
/** who can be mentioned: [{username, name}] (null: nobody is known, "@x" stays text) */
export function setPeople(list) { PEOPLE = list ? new Map(list.map(p => [String(p.username).toLowerCase(), p.name || p.username])) : null }
export const personName = u => PEOPLE?.get(String(u).toLowerCase()) ?? null
const pad2 = n => String(n).padStart(2, '0')
export const isoDate = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
function validIso(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return null
  const d = new Date(+m[1], +m[2] - 1, +m[3])
  return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? d : null
}
const validTime = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)
/** "Today", "Tomorrow", "Friday", "Dec 10" (and the year when it isn't this one) */
export function dateLabel(iso, now = new Date()) {
  const d = validIso(iso)
  if (!d) return iso
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const diff = Math.round((d - today) / 864e5)
  if (diff === 0) return 'Today'
  if (diff === 1) return 'Tomorrow'
  if (diff === -1) return 'Yesterday'
  if (diff > 1 && diff < 7) return d.toLocaleDateString('en-US', { weekday: 'long' })
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }) })
}
/** "09:00" -> "9:00 AM" (in the browser's style) */
export function timeLabel(hm) {
  const [h, m] = String(hm).split(':').map(Number)
  return new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}
/** the instant of a reminder, in this browser's time zone */
export const reminderAt = (date, time) => { const d = validIso(date), [h, m] = (time || '09:00').split(':').map(Number); return d ? new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m) : null }
const CHIP = /(📅|⏰)\uFE0F? ?(\d{4}-\d{2}-\d{2})(?: ([01]\d:[0-5]\d|2[0-3]:[0-5]\d))?|@([a-z0-9][a-z0-9._-]{1,39})/gu
function chips(t) {
  if (!t.includes('@') && !t.includes('📅') && !t.includes('⏰')) return escapeHtml(t)
  let out = '', last = 0, m
  CHIP.lastIndex = 0
  while ((m = CHIP.exec(t))) {
    let raw = m[0], html = null
    if (m[4]) {
      // a mention starts a word (not a@b.org), and may be followed by punctuation that isn't part of it
      const prev = t[m.index - 1]
      if (prev && /[\p{L}\p{N}_.@/\\`]/u.test(prev)) continue
      let u = m[4]
      while (u.length >= 2 && !PEOPLE?.has(u) && /[._-]$/.test(u)) u = u.slice(0, -1)
      const name = u.length >= 2 && PEOPLE?.get(u)
      if (!name) continue
      raw = '@' + u
      html = `<span class="md-chip md-at" contenteditable="false" data-md-raw="${escapeHtml(raw)}" data-t="${escapeHtml('@' + name)}" data-user="${escapeHtml(u)}" title="@${escapeHtml(u)}">${escapeHtml('@' + name)}</span>`
    } else {
      if (!validIso(m[2])) continue
      const remind = m[1] === '⏰'
      if (!remind && m[3]) raw = raw.slice(0, -(m[3].length + 1)) // a date has no time
      const time = remind ? m[3] || '' : ''
      const label = dateLabel(m[2]) + (time ? ' ' + timeLabel(time) : '')
      const past = remind && reminderAt(m[2], time) < new Date()
      html = `<span class="md-chip ${remind ? 'md-remind' : 'md-date'}${past ? ' md-past' : ''}" contenteditable="false" data-md-raw="${escapeHtml(raw)}" data-t="${escapeHtml(label)}" data-date="${m[2]}"${time ? ` data-time="${time}"` : ''} title="${remind ? 'Reminder: ' : ''}${escapeHtml(raw.replace(/^\S+\s?/, ''))}">${escapeHtml(label)}</span>`
    }
    out += escapeHtml(t.slice(last, m.index)) + html
    last = m.index + raw.length
    CHIP.lastIndex = last
  }
  return out + escapeHtml(t.slice(last))
}

// What's typed after "@" as a date or a reminder: "today", "tomorrow 3pm", "fri", "next week", "in 3 days",
// "dec 10", "10 december 2027", "2026-12-10 14:30". -> {date: "YYYY-MM-DD", time: "HH:MM" | null} or null.
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const pre = (w, list, min = 3) => w.length >= min ? list.findIndex(x => x.startsWith(w)) : -1
export function parseWhen(q, now = new Date()) {
  let s = String(q).toLowerCase().trim().replace(/\s+/g, ' ')
  if (!s) return null
  let time = null
  // a time at the end: "3pm", "3:30 pm", "15:00", "at 9"
  const tm = /(?:^|\s)(?:at\s)?(\d{1,2})(?::(\d{2}))?\s?(am|pm|a|p)?$/.exec(s)
  if (tm && (tm[2] || tm[3] || /\sat\s\d{1,2}$/.test(' ' + s)) && !/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    let h = +tm[1], mi = tm[2] ? +tm[2] : 0
    if (tm[3]) { if (h < 1 || h > 12) return null; h = h % 12 + (tm[3][0] === 'p' ? 12 : 0) }
    if (h > 23 || mi > 59) return null
    time = pad2(h) + ':' + pad2(mi)
    s = s.slice(0, tm.index).trim()
  }
  const day = (d, n) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); return x }
  const today = day(now, 0)
  let d = null
  if (!s) d = time ? (reminderAt(isoDate(today), time) > now ? today : day(today, 1)) : null
  else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) d = validIso(s)
  else if (pre(s, ['today'], 2) === 0 || s === 'now') d = today
  else if (pre(s, ['tomorrow'], 3) === 0 || s === 'tmr' || s === 'tmrw') d = day(today, 1)
  else if (pre(s, ['yesterday'], 3) === 0) d = day(today, -1)
  else if (s === 'next week') d = day(today, ((8 - today.getDay()) % 7) || 7)
  else if (/^in \d{1,3} (day|days|week|weeks)$/.test(s)) { const [, n, u] = /^in (\d+) (\w+)$/.exec(s); d = day(today, +n * (u[0] === 'w' ? 7 : 1)) }
  else {
    const w = /^(next )?(\w+)$/.exec(s), wd = w ? pre(w[2], WEEKDAYS) : -1
    if (wd >= 0) d = day(today, ((wd - today.getDay() + 7) % 7 || 7) + (w[1] ? 7 : 0))
    else {
      // "dec 10", "december 10 2027", "10 dec", "10. desember" style
      const a = /^([a-z]+)\.? (\d{1,2})(?:,? (\d{4}))?$/.exec(s), b = /^(\d{1,2})\.? ([a-z]+)\.?(?: (\d{4}))?$/.exec(s)
      const [mw, dd, yy] = a ? [a[1], a[2], a[3]] : b ? [b[2], b[1], b[3]] : []
      const mo = mw ? pre(mw, MONTHS) : -1
      if (mo >= 0) {
        let y = yy ? +yy : today.getFullYear()
        d = validIso(`${y}-${pad2(mo + 1)}-${pad2(+dd)}`)
        // without a year, a date that has passed is next year's
        if (d && !yy && d < today) d = validIso(`${y + 1}-${pad2(mo + 1)}-${pad2(+dd)}`)
      }
    }
  }
  return d ? { date: isoDate(d), time } : null
}

// ------------------------------------------------------------ colours
// Text colour and highlight, written so Obsidian shows them too: a yellow highlight is ==text==, another
// colour <mark style="background: #…">text</mark> (as Obsidian's Highlightr writes it), a text colour
// <span style="color: #…">text</span>. The palette is the option colours'; colours from elsewhere are kept
// as written and shown as they are.
export const FG_HEX = { gray: '#787774', brown: '#9f6b53', orange: '#d9730d', yellow: '#cb912f', green: '#448361', blue: '#337ea9', purple: '#9065b0', pink: '#c14c8a', red: '#d44c47' }
export const BG_HEX = { gray: '#8c8b8840', brown: '#a2735a40', orange: '#f0890040', yellow: '#f5c40066', green: '#3ba55d40', blue: '#2e8fd940', purple: '#9b5fd640', pink: '#e0559e40', red: '#e5484d40' }
const SAFE_COLOR = /^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\([\d\s.,%]{5,40}\))$/i
const colorName = (v, map) => { const x = String(v).trim().toLowerCase(); return Object.keys(map).find(k => map[k] === x) || (SAFE_COLOR.test(x) ? x : null) }
const isName = v => Object.hasOwn(FG_HEX, v)
// how a mark is written: [open, close]
function colorTags(k, v) {
  if (k === 'h') return v === 'yellow' ? ['==', '=='] : [`<mark style="background: ${isName(v) ? BG_HEX[v] : v};">`, '</mark>']
  return [`<span style="color: ${isName(v) ? FG_HEX[v] : v}">`, '</span>']
}
function colorEl(k, v, written, inner) {
  const tag = k === 'h' ? 'mark' : 'span', cls = k === 'h' ? 'md-hl' : 'md-fg'
  const look = isName(v) ? ` class="${cls} ${cls}-${v}"` : ` class="${cls}" style="${k === 'h' ? 'background' : 'color'}: ${escapeHtml(v)}"`
  return `<${tag}${look} data-${k === 'h' ? 'hl' : 'fg'}="${escapeHtml(v)}" data-md="${escapeHtml(written)}">${inner}</${tag}>`
}
// ==text==: not around whitespace, and not part of a longer run of =
function hlAt(s, i) {
  if (s[i + 2] === '=' || !s[i + 2] || WS.test(s[i + 2]) || s[i - 1] === '=') return null
  for (let j = s.indexOf('==', i + 3); j > 0; j = s.indexOf('==', j + 1)) {
    if (s[j - 1] === '\\' || s[j - 1] === '\n') return null
    if (WS.test(s[j - 1]) || s[j + 2] === '=') continue
    if (s.slice(i + 2, j).includes('\n\n')) return null
    const inner = inl(s.slice(i + 2, j))
    // a highlight inside a highlight can't be told apart once read: left as written
    if (inner.includes(' data-hl="')) return null
    return { html: colorEl('h', 'yellow', '==|==', inner), end: j + 2 }
  }
  return null
}
// the matching close of a tag that may nest (<span> in <span>)
function closeOf(s, from, name) {
  const re = new RegExp(`<(/?)${name}\\b[^>]*>`, 'gi')
  re.lastIndex = from
  let d = 1, m
  while ((m = re.exec(s))) { d += m[1] ? -1 : 1; if (!d) return { at: m.index, end: m.index + m[0].length } }
  return null
}
function colorTagAt(s, i) {
  const head = s.slice(i, i + 200)
  let m = /^<mark(?:\s+style="([^"<>]*)")?\s*>/i.exec(head), k, v
  if (m) {
    k = 'h'
    if (m[1] == null) v = 'yellow'
    else { const d = /^\s*background(?:-color)?\s*:\s*([^;]+?)\s*;?\s*$/i.exec(m[1]); v = d && colorName(d[1], BG_HEX) }
  } else if ((m = /^<span\s+style="([^"<>]*)"\s*>/i.exec(head))) {
    k = 'c'
    const d = /^\s*color\s*:\s*([^;]+?)\s*;?\s*$/i.exec(m[1]); v = d && colorName(d[1], FG_HEX)
  }
  if (!m || !v) return null
  const c = closeOf(s, i + m[0].length, k === 'h' ? 'mark' : 'span')
  if (!c || c.at === i + m[0].length) return null
  const inner = inl(s.slice(i + m[0].length, c.at))
  // a colour inside the same kind of colour can't be told apart once read: left as written
  if (inner.includes(k === 'h' ? ' data-hl="' : ' data-fg="')) return null
  return { html: colorEl(k, v, m[0] + '|' + s.slice(c.at, c.end), inner), end: c.end }
}

function inl(s) {
  let out = '', buf = '', i = 0
  const flush = () => { if (buf) { out += inLink ? escapeHtml(buf) : autolink(buf); buf = '' } }
  while (i < s.length) {
    const c = s[i]
    if (c === '\\' && PUNCT.test(s[i + 1] || '')) { flush(); out += `<span class="md-esc">${escapeHtml(s[i + 1])}</span>`; i += 2; continue }
    if (c === '\n') { flush(); out += '<br>'; i++; continue }
    if (c === '$') {
      const r = mathAt(s, i)
      if (r) { flush(); out += mathSpan(r); i = r.end; continue }
      const L = s[i + 1] === '$' ? 2 : 1; buf += s.slice(i, i + L); i += L; continue
    }
    if (c === '`') {
      const cs = codeEnd(s, i)
      if (cs) {
        flush()
        const raw = s.slice(i, cs[2]), t = codeText(raw)
        out += `<code${codeSpan(t) === raw ? '' : ` data-md="${escapeHtml(raw)}"`}>${escapeHtml(t)}</code>`
        i = cs[2]
        continue
      }
      const L = run(s, i, '`'); buf += s.slice(i, i + L); i += L; continue
    }
    if (c === '*' || c === '_' || (c === '~' && s[i + 1] === '~')) {
      const r = emph(s, i)
      if (r) { flush(); out += r.html; i = r.end; continue }
      const L = run(s, i, c); buf += s.slice(i, i + L); i += L; continue
    }
    if ((c === '[' && s[i + 1] === '[') || (c === '!' && s[i + 1] === '[' && s[i + 2] === '[')) {
      const r = wiki(s, c === '!' ? i + 1 : i, c === '!')
      if (r) { flush(); out += r.html; i = r.end; continue }
    }
    if (c === '[' || (c === '!' && s[i + 1] === '[')) {
      const r = link(s, c === '!' ? i + 1 : i, c === '!')
      if (r) { flush(); out += r.html; i = r.end; continue }
    }
    if (c === '=' && s[i + 1] === '=') {
      const r = hlAt(s, i)
      if (r) { flush(); out += r.html; i = r.end; continue }
      const L = run(s, i, '='); buf += s.slice(i, i + L); i += L; continue
    }
    if (c === '<') {
      const m = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(s.slice(i, i + 2048))
      if (m) { flush(); out += aTag(m[1], escapeHtml(m[1]), ' data-md="angle"'); i += m[0].length; continue }
      const r = colorTagAt(s, i)
      if (r) { flush(); out += r.html; i = r.end; continue }
      if (/^<u>/i.test(s.slice(i, i + 3))) {
        const e = s.toLowerCase().indexOf('</u>', i + 3)
        if (e > i + 3) {
          flush()
          out += `<u data-md="${escapeHtml(s.slice(i, i + 3) + '|' + s.slice(e, e + 4))}">${inl(s.slice(i + 3, e))}</u>`
          i = e + 4
          continue
        }
      }
    }
    buf += c
    i++
  }
  flush()
  return out
}

export function inlineToHtml(md) {
  md = String(md ?? '')
  // an Obsidian block id at the very end (" ^contact"): a marker that keeps its markdown, not text
  const id = BLOCK_ID.exec(md) || OWN_ID.exec(md)
  if (id) return inl(md.slice(0, id.index)) + `<span class="md-bid" contenteditable="false" title="Synced block (^${escapeHtml(id[1])}): other pages show it" data-bid="${escapeHtml(id[1])}" data-md-raw="${escapeHtml(id[0])}"></span>`
  return inl(md) + (md.endsWith('\n') ? '<br>' : '')
}

// ------------------------------------------------------------ block ids
// Obsidian marks a block with an id. A paragraph or list item takes it at the end of its line ("Anna Berg ^contact");
// a table, quote, callout, code block, math block or whole list takes it on a line of its own right after it
// ("^budget"); a heading has no id, it's referred to by its text and stands for its section. Another page shows
// one with ![[Page#^contact]] or ![[Page#Heading]]. Burrow uses that for synced blocks: the original stays where it
// was written, and every copy edits it there.
const BLOCK_ID = /[ \t]\^([A-Za-z0-9-]{1,64})$/
const OWN_ID = /^\^([A-Za-z0-9-]{1,64})$/
// paragraphs and list items take an id on their line; these take one on the line after them
export const ID_TYPES = new Set(['p', 'ul', 'ol', 'todo'])
export const ID_AFTER = new Set(['table', 'quote', 'callout', 'code', 'math'])
export const blockIdOf = text => BLOCK_ID.exec(String(text ?? ''))?.[1] ?? null
/** the id of a paragraph that is only an id ("^budget": the block before it is the one marked) */
export const ownLineId = b => (b?.type === 'p' && OWN_ID.exec(String(b.text ?? '').trim())?.[1]) || null
export const withBlockId = (text, id) => String(text ?? '').replace(BLOCK_ID, '').replace(/[ \t]+$/, '') + ' ^' + id
export const withoutBlockId = text => String(text ?? '').replace(BLOCK_ID, '')
// how a heading is matched by a link to it: its text without formatting, the characters a link can't hold, case
const headKey = s => String(s ?? '').replace(/[[\]#|^\\:]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
/** a heading's text as a link to it writes it ("Who to call" in ![[Plan#Who to call]]) */
export const headingRef = text => inlineToText(String(text ?? '')).replace(/[[\]#|^\\]/g, ' ').replace(/\s+/g, ' ').trim()
export const sameHeading = (a, b) => headKey(a) === headKey(b)
/** where the part a link points at (`sub`: "^id" or "Heading", or "A#B" for B under A) is in parsed blocks:
 *  {a, z} its blocks; `own` when it's marked by an id line (at z, not part of it); null if it isn't there */
export function partRange(blocks, sub) {
  sub = String(sub ?? '')
  if (sub[0] === '^') {
    const id = sub.slice(1)
    const i = blocks.findIndex(b => ID_TYPES.has(b.type) && blockIdOf(b.text) === id)
    if (i >= 0) {
      // a list item's id covers what's nested under it
      let z = i + 1
      if (LIST.has(blocks[i].type)) while (z < blocks.length && blocks[z].indent > blocks[i].indent) z++
      return { a: i, z }
    }
    const k = blocks.findIndex(b => ownLineId(b) === id)
    if (k < 1) return null
    const d = blocks[k].indent || 0, prev = blocks[k - 1]
    if (ID_AFTER.has(prev.type) && (prev.indent || 0) === d) return { a: k - 1, z: k, own: true }
    // a whole list: its items from the last one up
    let a = k
    while (a > 0 && LIST.has(blocks[a - 1].type) && (blocks[a - 1].indent || 0) >= d) a--
    return a < k && (blocks[a].indent || 0) === d ? { a, z: k, own: true } : null
  }
  // a heading, through the headings above it when it's written A#B
  const path = sub.split('#').map(x => x.trim()).filter(Boolean)
  if (!path.length) return null
  let from = 0, to = blocks.length, hit = null
  for (const name of path) {
    hit = null
    for (let i = from; i < to; i++) if (HEADINGS.includes(blocks[i].type) && !(blocks[i].indent > 0) && sameHeading(inlineToText(blocks[i].text), name)) { hit = i; break }
    if (hit == null) return null
    const lv = +blocks[hit].type[1]
    let z = hit + 1
    while (z < to && !(HEADINGS.includes(blocks[z].type) && !(blocks[z].indent > 0) && +blocks[z].type[1] <= lv)) z++
    from = hit + 1; to = z
  }
  return { a: hit, z: to, heading: true }
}
/** the part `sub` of a page's markdown, as markdown of its own (dedented); null if it isn't there */
export function partMarkdown(md, sub) {
  const bs = parse(md), r = partRange(bs, sub)
  if (!r) return null
  const part = bs.slice(r.a, r.z), d = part[0].indent || 0
  return serialize(part.map(b => ({ ...b, indent: (b.indent || 0) - d })), {})
}
/** a page's markdown with part `sub` replaced by `md`; null if it isn't there. A paragraph's or list item's id is put
 *  back if the edit lost it, and a section keeps a heading. `heading`: the section's heading text now */
export function replacePart(page, sub, md) {
  const bs = parse(page), r = partRange(bs, sub)
  if (!r) return null
  const d = bs[r.a].indent || 0
  const nb = [...parse(md)].map(b => ({ ...b, indent: (b.indent || 0) + d }))
  let heading = null
  if (r.heading) {
    if (!HEADINGS.includes(nb[0]?.type)) nb.unshift({ ...bs[r.a] })
    heading = inlineToText(nb[0].text)
  } else if (!r.own) {
    if (!nb.length) nb.push(mk('p', '', d))
    const id = String(sub).slice(1)
    const first = nb.find(b => ID_TYPES.has(b.type)) || nb[0]
    if (!ID_TYPES.has(first.type)) { first.type = 'p'; first.text = first.text || '' }
    if (blockIdOf(first.text) !== id) first.text = withBlockId(first.text, id)
  } else if (!nb.length) return null
  return { page: serialize([...bs.slice(0, r.a), ...nb, ...bs.slice(r.z)], bs), heading }
}

/** Plain text of inline markdown (no DOM). */
export const inlineToText = md => unHtml(inlineToHtml(md).replace(/<br>/g, '\n').replace(/<img [^>]*>/g, '').replace(/<[^>]+>/g, ''))

// ---------------------------------------------------- DOM -> inline md
//
// The DOM is read into pieces ({t, m} text with marks, {img}, {raw} atoms such
// as wikilinks). Elements rendered from markdown carry hints about how they
// were written (data-md: _ vs *, the link destination as written, escapes),
// so unedited text comes back exactly. Every result is checked: it must
// render to the same pieces, else escaping is added until it does.

export function htmlToInline(el) {
  const ps = settle(read(el))
  // a block id stays at the end, whatever was typed after it
  const k = ps.findIndex(p => p.bid)
  if (k >= 0 && k < ps.length - 1) ps.push(...ps.splice(k, 1))
  // typed in front of an id on a line of its own: it becomes that text's id ("text ^id")
  if (k >= 0 && ps.length > 1 && /^\^/.test(ps[ps.length - 1].raw)) ps[ps.length - 1] = { ...ps[ps.length - 1], raw: ' ' + ps[ps.length - 1].raw }
  return piecesToInline(ps)
}

function read(el) { const out = []; collect(el, {}, out); return out }
// the browser's trailing placeholder line break is not content
function settle(pieces) {
  const last = pieces.at(-1)
  if (last?.br) return pieces.slice(0, -1)
  // in pre-wrap text the browser types a line break at the end as "\n\n": the last one is a placeholder
  if (last && last.t != null && !last.esc && !last.m.code && last.t.endsWith('\n')) {
    const t = last.t.slice(0, -1)
    return t ? [...pieces.slice(0, -1), { ...last, t }] : pieces.slice(0, -1)
  }
  return pieces
}

function textOf(n) {
  let t = ''
  for (const c of n.childNodes || []) t += c.nodeType === 3 ? String(c.nodeValue) : c.nodeType === 1 ? (c.nodeName.toUpperCase() === 'BR' ? '\n' : textOf(c)) : ''
  return t
}

function wikiOut(raw, page, heading, t) {
  const inner = raw && /^\[\[([^\n]*)\]\]$/.exec(raw)?.[1]
  if (inner != null && wikiParts(inner).display === t) return raw
  const tgt = inner != null ? wikiParts(inner).tgt : (page || '') + (heading != null ? '#' + heading : '')
  return wikilinkMd(tgt, t.replace(/\]\]/g, '] ]'))
}

function collect(node, m, out) {
  for (const c of node.childNodes || []) {
    if (c.nodeType === 3) {
      const t = String(c.nodeValue)
      if (t) out.push({ t, m })
      continue
    }
    if (c.nodeType !== 1) continue
    const n = c.nodeName.toUpperCase(), at = k => c.getAttribute?.(k) ?? null, md = at('data-md')
    if (n === 'BR') out.push({ t: '\n', m: {}, br: true })
    else if (n === 'IMG') {
      const src = at('src'), alt = at('alt') || ''
      if (src) out.push({ img: { src, alt, raw: md && at('data-md-src') === src && (at('data-md-alt') ?? '') === alt ? md : null }, m })
    } else if (at('data-wikilink') != null) {
      const t = textOf(c)
      if (t) out.push({ raw: wikiOut(md, at('data-wikilink'), at('data-heading'), t), m })
    } else if (at('data-math') != null && at('data-md-raw') != null) {
      // a formula is atomic too: it is the markdown it came from
      out.push({ raw: at('data-md-raw'), m })
    } else if (/(^|\s)md-math-src(\s|$)/.test(at('class') || '')) {
      // a formula opened for editing: its text is markdown source (formulas, and plain text around them)
      for (const p of mathSplit(textOf(c))) out.push(p.raw != null ? { raw: p.raw, m } : { t: p.t, m })
    } else if (at('data-bid') != null && at('data-md-raw') != null) {
      out.push({ raw: at('data-md-raw'), m: {}, bid: true })
    } else if (at('data-embed') != null && at('data-md-raw') != null) {
      // a rendered embed is atomic: whatever it shows, it is the markdown it came from
      out.push({ raw: at('data-md-raw'), m })
    } else if (at('data-md-raw') != null) {
      const t = textOf(c)
      if (t === at('data-t')) out.push({ raw: at('data-md-raw'), m }); else if (t) out.push({ t, m })
    } else if (/(^|\s)md-esc(\s|$)/.test(at('class') || '')) {
      for (const ch of textOf(c)) out.push(PUNCT.test(ch) ? { t: ch, m, esc: 1 } : { t: ch, m })
    } else if (n === 'DIV' || n === 'P') {
      if (out.length && out.at(-1).t !== '\n') out.push({ t: '\n', m: {}, br: true })
      collect(c, m, out)
    } else if (n !== 'SCRIPT' && n !== 'STYLE') {
      const k = { ...m }, st = String(at('style') || '').toLowerCase(), had = new Set(MARKS.filter(x => m[x]))
      if (n === 'B' || n === 'STRONG' || /font-weight:\s*(bold|[6-9]00)/.test(st)) { k.b = 1; if (md === '__') k.bh = md }
      if (n === 'I' || n === 'EM' || /font-style:\s*italic/.test(st)) { k.i = 1; if (md === '_') k.ih = md }
      if (n === 'S' || n === 'DEL' || n === 'STRIKE' || /line-through/.test(st)) k.s = 1
      if (n === 'U' || /text-decoration[^;]*underline/.test(st)) k.u = md && /^<u>\|<\/u>$/i.test(md) ? md : '<u>|</u>'
      if (n === 'CODE') { k.code = 1; if (md) k.ch = md; else delete k.ch }
      // colours: ours carry data-fg / data-hl ("" takes the colour off what is inside)
      for (const [key, attr] of [['c', 'data-fg'], ['h', 'data-hl']]) {
        const v = at(attr)
        if (v == null) continue
        if (v && (isName(v) || SAFE_COLOR.test(v))) { k[key] = v; if (md && md.includes('|')) k[key + 'w'] = md; else delete k[key + 'w'] }
        else { delete k[key]; delete k[key + 'w'] }
      }
      if (n === 'A') {
        const h = at('href')
        if (h) {
          k.a = h
          delete k.ah; delete k.ak
          const d = at('data-md-dest')
          if (d != null && at('data-md-href') === h) k.ah = d
          else if (md === 'bare' || md === 'angle') k.ak = md
        }
      }
      // marks in the order the elements nest (outermost first)
      const added = MARKS.filter(x => k[x] && !had.has(x))
      if (added.length) k.ord = [...(m.ord || []), ...added]
      collect(c, k, out)
    }
  }
}

// a character that may need a backslash; the decision is made by the caller
function escapable(t, i) {
  const c = t[i]
  if ('\\*`[]$'.includes(c)) return true
  if (c === '~') return t[i - 1] === '~' || t[i + 1] === '~'
  if (c === '_') return !(ALNUM.test(t[i - 1] || '') && ALNUM.test(t[i + 1] || ''))
  if (c === '<') return /^<(https?:\/\/|mailto:|\/?u>|mark[\s>]|span\s)/i.test(t.slice(i, i + 9))
  if (c === '=') return t[i - 1] === '=' || t[i + 1] === '='
  return false
}
const escAll = t => { let o = ''; for (let i = 0; i < t.length; i++) o += (escapable(t, i) ? '\\' : '') + t[i]; return o }
const encHref = h => h.replace(/[\s()<>\\]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
function codeSpan(t) {
  const f = '`'.repeat(Math.max(0, ...(t.match(/`+/g) || []).map(r => r.length)) + 1)
  const pad = /^`|`$/.test(t) || (t[0] === ' ' && t.at(-1) === ' ' && t.trim()) ? ' ' : ''
  return f + pad + t + pad + f
}
const EMPH = { b: '**', i: '*', s: '~~' }
const MARKS = ['a', 'b', 'i', 's', 'u', 'c', 'h']
const sameMarks = (x, y) => [...MARKS, 'code'].every(k => (x[k] || 0) === (y[k] || 0))
const bareOk = h => /^https?:\/\/[^\s*~`[\]\\<>]+$/i.test(h) && !TRAIL.test(h) && !/(^|[^\p{L}\p{N}])_|_($|[^\p{L}\p{N}])/u.test(h)
const atom = p => p.img || p.raw != null || p.esc

// split text into words and whitespace; whitespace only keeps marks shared by its non-whitespace neighbours
function chunks(pieces) {
  const ch = []
  for (const p of pieces) {
    if (atom(p) || p.m.code) { ch.push(p); continue }
    for (const part of p.t.split(/(\s+)/)) if (part) ch.push({ t: part, m: p.m, ws: !/\S/.test(part) })
  }
  for (let i = 0; i < ch.length; i++) {
    if (!ch[i].ws) continue
    let a = i - 1, b = i + 1
    while (a >= 0 && ch[a].ws) a--
    while (b < ch.length && ch[b].ws) b++
    const P = ch[a]?.m, N = ch[b]?.m, own = ch[i].m, m = {}
    for (const k of ['b', 'i', 's']) if (own[k] && P?.[k] && N?.[k]) { m[k] = own[k]; if (own[k + 'h']) m[k + 'h'] = own[k + 'h'] }
    if (own.u && (P?.u === own.u || N?.u === own.u)) m.u = own.u
    for (const x of ['c', 'h']) if (own[x] && (P?.[x] === own[x] || N?.[x] === own[x])) { m[x] = own[x]; if (own[x + 'w']) m[x + 'w'] = own[x + 'w'] }
    if (own.a && (P?.a === own.a || N?.a === own.a)) Object.assign(m, { a: own.a, ah: own.ah, ak: own.ak })
    if (own.ord) m.ord = own.ord.filter(k => m[k])
    ch[i] = { t: ch[i].t, m }
  }
  return ch
}

// what the pieces render as (marks and text, not how they are written)
function shape(pieces) {
  const out = []
  for (const c of chunks(pieces)) {
    const m = c.m || {}, k = [m.a || '', m.b ? 1 : 0, m.i ? 1 : 0, m.s ? 1 : 0, m.u ? 1 : 0, m.code ? 1 : 0, m.c || '', m.h || ''].join('|')
    if (c.img) out.push(['I', c.img.src, c.img.alt, k])
    else if (c.raw != null) out.push(['R', c.raw, k])
    else { const l = out.at(-1); if (l && l[0] === 'T' && l[2] === k) l[1] += c.t; else out.push(['T', c.t, k]) }
  }
  return JSON.stringify(out)
}

// tiny parser for the HTML inlineToHtml writes (to check a result without a DOM)
function htmlNodes(html) {
  const node = (name, attrs = {}) => ({ nodeType: 1, nodeName: name, childNodes: [], getAttribute: k => attrs[k] ?? null })
  const root = node('DIV'), stack = [root], re = /<(\/?)([a-zA-Z]+)((?:\s+[\w-]+="[^"]*")*)\s*>|([^<]+)/g
  let m
  while ((m = re.exec(html))) {
    if (m[4] != null) { stack.at(-1).childNodes.push({ nodeType: 3, nodeName: '#text', nodeValue: unHtml(m[4]) }); continue }
    if (m[1]) { if (stack.length > 1) stack.pop(); continue }
    const attrs = {}
    for (const a of m[3].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = unHtml(a[2])
    const x = node(m[2].toUpperCase(), attrs)
    stack.at(-1).childNodes.push(x)
    if (!/^(br|img)$/i.test(m[2])) stack.push(x)
  }
  return root
}

function piecesToInline(pieces) {
  const want = shape(pieces)
  const ok = md => shape(settle(read(htmlNodes(inlineToHtml(md))))) === want
  // as written: hints kept, only the escapes the source had
  const plain = toMd(pieces, true, () => false)
  if (ok(plain.md)) return plain.md
  for (const hints of [true, false]) {
    const all = toMd(pieces, hints, () => true)
    if (!ok(all.md)) continue
    // drop every backslash that is not needed (groups first, then halves)
    const mask = new Array(all.n).fill(true), cur = () => toMd(pieces, hints, i => mask[i]).md
    const drop = idx => {
      if (!idx.length) return
      for (const j of idx) mask[j] = false
      if (ok(cur())) return
      for (const j of idx) mask[j] = true
      if (idx.length > 1) { const h = idx.length >> 1; drop(idx.slice(0, h)); drop(idx.slice(h)) }
    }
    drop([...mask.keys()])
    return cur()
  }
  return toMd(pieces, false, () => true).md
}

/** pieces: [{t, m:{a,b,i,s,u,code}} | {img:{src,alt}, m} | {raw, m}] -> inline markdown (every escape) */
export function runsToInline(pieces) { return toMd(pieces, true, () => true).md }

// escOn(n): whether the n-th escapable character gets a backslash
function toMd(pieces, hints, escOn) {
  let n = 0
  const esc = t => { let o = ''; for (let i = 0; i < t.length; i++) { if (escapable(t, i) && escOn(n++)) o += '\\'; o += t[i] } return o }
  const runs = []
  for (const c of chunks(pieces)) {
    const l = runs.at(-1)
    if (l && !atom(l) && !atom(c) && sameMarks(l.m, c.m)) l.t += c.t
    else runs.push({ ...c })
  }
  const out = [], stack = [], links = []
  const ext = (i, k) => { let x = 0; const v = runs[i].m[k]; while (v && runs[i + x]?.m[k] === v) x++; return x }
  const close = s => {
    if (s.k === 'a') { out.push('](' + (s.ah != null ? s.ah : encHref(s.v)) + ')'); links.push({ ...s, close: out.length - 1 }) } else out.push(s.c)
  }
  const note = (txt, nested) => { for (const s of stack) if (s.k === 'a') { s.plain += txt; if (nested) s.nested = true } }
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i], m = r.m
    let keep = 0
    while (keep < stack.length && m[stack[keep].k] === stack[keep].v) keep++
    while (stack.length > keep) close(stack.pop())
    const ord = k => { const j = m.ord ? m.ord.indexOf(k) : -1; return j < 0 ? 9 + MARKS.indexOf(k) : j }
    const open = MARKS.filter(k => m[k] && !stack.some(s => s.k === k)).sort((x, y) => ext(i, y) - ext(i, x) || ord(x) - ord(y))
    for (const k of open) {
      note('', true)
      if (k === 'a') {
        for (let j = out.length - 1; j >= 0; j--) if (out[j]) { if (/(^|[^\\])(\\\\)*!$/.test(out[j])) out[j] = out[j].slice(0, -1) + '\\!'; break }
        stack.push({ k, v: m.a, ah: hints ? m.ah ?? null : null, ak: hints ? m.ak : null, at: out.length, plain: '', nested: false })
        out.push('[')
      } else {
        const [o, c] = k === 'u' ? m.u.split('|') : k === 'c' || k === 'h' ? (hints && m[k + 'w'] ? m[k + 'w'].split('|') : colorTags(k, m[k])) : [(hints && m[k + 'h']) || EMPH[k], (hints && m[k + 'h']) || EMPH[k]]
        stack.push({ k, v: m[k], c })
        out.push(o)
      }
    }
    if (r.img) { note('', true); out.push(hints && r.img.raw ? r.img.raw : `![${escAll(r.img.alt)}](${encHref(r.img.src)})`) } else if (r.raw != null) { note('', true); out.push(r.raw) } else if (r.esc) { note(r.t, false); out.push('\\' + r.t) } else if (m.code) { note(r.t, true); out.push(hints && m.ch && codeText(m.ch) === r.t ? m.ch : codeSpan(r.t)) } else { note(r.t, false); out.push(esc(r.t)) }
  }
  while (stack.length) close(stack.pop())
  for (const l of links) {
    if (l.nested || l.plain !== l.v || l.ah != null) continue
    if (l.ak === 'angle') { for (let j = l.at; j <= l.close; j++) out[j] = ''; out[l.at] = '<' + l.v + '>'; continue }
    if (l.ak !== 'bare' && !bareOk(l.v)) continue
    const before = out.slice(0, l.at).join('').at(-1), tail = /^[^\s<>]*/.exec(out.slice(l.close + 1).join(''))[0]
    if (l.ak !== 'bare' && ((before && ALNUM.test(before)) || !/^[.,:;!?*_~'"\]]*$/.test(tail))) continue
    for (let j = l.at; j <= l.close; j++) out[j] = ''
    out[l.at] = l.v
  }
  return { md: out.join(''), n }
}

/** Plain text -> inline markdown with everything escaped. */
export const escapeInline = text => toMd([{ t: String(text ?? ''), m: {} }], false, () => true).md

// ------------------------------------------------------------ option colours
// (select and multi-select options: tables and a page's properties)
export const COLORS = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']
const HASHED = COLORS.slice(1)
/** a stable colour for an option value (FNV-1a of the trimmed, lowercased text) */
export function optionColor(value) {
  let h = 0x811c9dc5
  for (const c of String(value ?? '').trim().toLowerCase()) { h ^= c.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0 }
  return HASHED[h % HASHED.length]
}
