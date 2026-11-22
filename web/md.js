// burrow markdown <-> block model. Pure functions, no DOM required
// (htmlToInline only reads nodeType/nodeName/nodeValue/childNodes/getAttribute).

let seq = 0
export const uid = () => 'b' + (++seq).toString(36)
export const LIST = new Set(['ul', 'ol', 'todo'])
export const TEXT = new Set(['p', 'h1', 'h2', 'h3', 'ul', 'ol', 'todo', 'quote', 'toggle', 'callout'])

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
const CALLOUT = /^[ \t]*\[!([A-Za-z][\w-]*)\]([+-]?)(?:[ \t]+(.*?))?[ \t]*$/
export const WIDE = '<!-- burrow:wide -->'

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

// ---------------------------------------------------------------- parse

const RX = {
  fence: /^(`{3,}|~{3,})[ \t]*(.*)$/,
  details: /^<details(\s[^>]*)?>(.*)$/i,
  summary: /^<summary>(.*)<\/summary>(.*)$/i,
  heading: /^(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/,
  hr: /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/,
  todo: /^[-*+][ \t]+\[([ xX])\](?:[ \t]+(.*))?$/,
  ul: /^[-*+](?:[ \t]+(.*))?$/,
  ol: /^\d{1,9}[.)](?:[ \t]+(.*))?$/,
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

export function parse(md) {
  md = String(md ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  if (!md) return []
  if (md.endsWith('\n')) md = md.slice(0, -1)
  const out = []
  region(md.split('\n'), 0, out)
  for (const b of out) {
    let m
    if (b.type !== 'quote' || !(m = CALLOUT.exec(b.text.split('\n')[0]))) continue
    const nl = b.text.indexOf('\n')
    Object.assign(b, { type: 'callout', kind: calloutKind(m[1]), kindRaw: m[1], fold: m[2], title: m[3] || '', text: nl < 0 ? '' : b.text.slice(nl + 1) })
  }
  return out
}

function region(lines, base, out) {
  const stack = []
  let blanks = 0, prev = null, i = 0, wide = null
  const empties = n => { for (let k = 0; k < n; k++) out.push(mk('p', '', base)) }
  while (i < lines.length) {
    const raw = lines[i]
    if (!raw.trim()) { blanks++; i++; continue }
    const col = lead(raw), line = dedent(raw, col).trimEnd()
    const next = i + 1 < lines.length ? lines[i + 1].trim() : undefined
    // <!-- burrow:wide --> right before a table (one blank line allowed) marks it full width
    if (line === WIDE) {
      const j = lines[i + 1]?.trim() ? i + 1 : i + 2
      if (j < lines.length && lines[j].trim() && tableStart(lines[j].trim(), lines[j + 1]?.trim())) { wide = { sep: j > i + 1 }; i = j; continue }
    }
    if (prev && !blanks && prev.type === 'p' && !prev.text.includes('\n') && /^(=+|-+)$/.test(line)) {
      prev.type = line[0] === '=' ? 'h1' : 'h2'
      i++
      continue
    }
    if (prev && !blanks && CONT.has(prev.type) && !(isStart(line, next) && !(prev.type === 'quote' && line[0] === '>'))) {
      prev.text += '\n' + (prev.type === 'quote' ? line.replace(/^>[ \t]?/, '') : line)
      i++
      continue
    }
    empties(prev ? Math.max(0, blanks - 1) : blanks)
    blanks = 0
    while (stack.length && stack.at(-1).col >= col) stack.pop()
    const indent = stack.length ? stack.at(-1).indent + 1 : base
    let b, m
    if ((m = fenceOf(line))) {
      const f = m[1], body = []
      i++
      while (i < lines.length) {
        const t = lines[i].trim()
        if (t[0] === f[0] && t.length >= f.length && /^(`+|~+)$/.test(t)) { i++; break }
        body.push(dedent(lines[i], col))
        i++
      }
      b = mk('code', body.join('\n'), indent, { lang: m[2].trim().split(/\s+/)[0] || '' })
    } else if ((m = RX.details.exec(line))) {
      const open = /(^|\s)open(\s|=|$)/i.test(m[1] || '')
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
      const inner = lines.slice(j, Math.max(j, k)).map(l => dedent(l, col))
      if (inner.length && !inner[0].trim()) inner.shift()
      if (inner.length && !inner.at(-1).trim()) inner.pop()
      b = mk('toggle', title.trim(), indent, { open })
      out.push(b)
      region(inner, indent + 1, out)
      stack.push({ col, indent })
      prev = b
      i = k + 1
      continue
    } else if ((m = RX.heading.exec(line))) {
      b = mk('h' + Math.min(3, m[1].length), m[2] || '', indent); i++
    } else if (RX.hr.test(line)) {
      b = mk('hr', '', indent); i++
    } else if ((m = RX.todo.exec(line))) {
      b = mk('todo', m[2] || '', indent, { checked: m[1] !== ' ' }); i++
    } else if ((m = RX.ul.exec(line))) {
      b = mk('ul', m[1] || '', indent); i++
    } else if ((m = RX.ol.exec(line))) {
      b = mk('ol', m[1] || '', indent); i++
    } else if ((m = RX.quote.exec(line))) {
      b = mk('quote', m[1], indent); i++
    } else if (isTable(line, next)) {
      const align = cells(next).map(c => {
        const l = c[0] === ':', r = c.at(-1) === ':'
        return l && r ? 'center' : r ? 'right' : l ? 'left' : null
      })
      const rows = [cells(line)]
      i += 2
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(cells(lines[i++]))
      for (const r of rows) { r.length = align.length; for (let c = 0; c < r.length; c++) r[c] ??= '' }
      b = mk('table', '', indent, { rows, align })
      if (wide) { b.wide = true; if (wide.sep) b.wideSep = true }
    } else {
      b = mk('p', line, indent); i++
    }
    out.push(b)
    stack.push({ col, indent })
    prev = b
    wide = null
  }
  empties(blanks)
}

// ------------------------------------------------------------ serialize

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

function normalize(blocks) {
  let prev = -1
  return blocks.map(b => {
    if (isEmpty(b)) return b
    const ind = Math.max(0, Math.min(b.indent | 0, prev + 1))
    prev = ind
    return ind === b.indent ? b : { ...b, indent: ind }
  })
}

export function serialize(blocks) {
  const bs = normalize(blocks || []), L = []
  ser(bs, 0, bs.length, 0, L, olNumbers(bs))
  return L.length ? L.join('\n') + '\n' : ''
}

// Content column width of a block's marker: children nest under it (3 for "1. ", 4 for "10. ").
const markWidth = (b, num) => b.type === 'ol' ? String(num || 1).length + 2 : 2

function ser(bs, i, end, shift, L, nums, base = '') {
  let prev = null, empties = 0
  const kids = [] // kids[r] = pad for children of the last block at relative level r
  while (i < end) {
    const b = bs[i]
    if (isEmpty(b)) { empties++; i++; continue }
    const n = prev ? (LIST.has(prev.type) && LIST.has(b.type) && !empties ? 0 : empties + 1) : empties
    for (let k = 0; k < n; k++) L.push('')
    empties = 0
    const r = Math.max(0, b.indent - shift)
    const pad = r === 0 ? base : (kids[r - 1] ?? kids.at(-1) ?? base) + '  '.repeat(Math.max(0, r - kids.length))
    kids.length = r
    kids[r] = pad + ' '.repeat(markWidth(b, nums[i]))
    if (b.type === 'toggle') {
      let j = i + 1
      while (j < end && bs[j].indent > b.indent) j++
      const title = oneLine(b.text).replace(/<(?=\/?(summary|details))/gi, '\\<')
      L.push(pad + (b.open ? '<details open>' : '<details>'), pad + '<summary>' + title + '</summary>', '')
      const sub = []
      ser(bs, i + 1, j, b.indent + 1, sub, nums, pad)
      if (sub.length) L.push(...sub, '')
      L.push(pad + '</details>')
      prev = b
      i = j
      continue
    }
    L.push(...blockLines(b, pad, nums[i]))
    // a paragraph that reads as the wide marker must not turn the next table wide
    if (b.type === 'p' && i + 1 < end && bs[i + 1].type === 'table' && L.at(-1) === pad + WIDE) L[L.length - 1] = pad + '\\' + WIDE
    prev = b
    i++
  }
  for (let k = 0; k < empties; k++) L.push('')
}

const oneLine = t => String(t ?? '').replace(/\s*\n\s*/g, ' ').trim()

export function escapeLine(l) {
  if (/^\d{1,9}[.)](\s|$)/.test(l)) return l.replace(/^(\d+)/, '$1\\')
  if (/^(#{1,6}(\s|$)|[-*+](\s|$)|>|`{3}|~{3}|(=+|-+)\s*$|\||<\/?(details|summary)\b)/i.test(l) || RX.hr.test(l)) return '\\' + l
  return l
}

function blockLines(b, pad, num) {
  const text = String(b.text ?? '')
  switch (b.type) {
    case 'h1': case 'h2': case 'h3': {
      const t = oneLine(text)
      return [pad + '#'.repeat(+b.type[1]) + (t ? ' ' + t : '')]
    }
    case 'hr': return [pad + '---']
    case 'quote': case 'callout': {
      const out = text.split('\n').map(l => l.trim()).map(l => pad + (l ? '> ' + l : '>'))
      if (b.type === 'quote') {
        // a quote whose first line looks like a callout header is escaped so it stays a quote
        if (CALLOUT.test(text.split('\n')[0])) out[0] = pad + '> \\' + text.split('\n')[0].trim()
        return out
      }
      const title = oneLine(b.title)
      const head = pad + '> [!' + (b.kindRaw || calloutKind(b.kind).toUpperCase()) + ']' + (b.fold === '+' || b.fold === '-' ? b.fold : '') + (title ? ' ' + title : '')
      return text === '' ? [head] : [head, ...out]
    }
    case 'code': {
      const longest = Math.max(2, ...(text.match(/`{3,}/g) || []).map(r => r.length))
      const f = '`'.repeat(longest + 1), out = [pad + f + String(b.lang || '').replace(/[\s`]/g, '')]
      if (text !== '') for (const l of text.split('\n')) out.push(l ? pad + l : '')
      out.push(pad + f)
      return out
    }
    case 'table': {
      const rows = b.rows?.length ? b.rows : [['']]
      const n = Math.max(1, b.align?.length || 0, ...rows.map(r => r.length))
      const cols = Array.from({ length: n }, (_, c) => c)
      const row = r => pad + '| ' + cols.map(c => oneLine(r[c]).replace(/\|/g, '\\|')).join(' | ') + ' |'
      const a = cols.map(c => ({ left: ':---', center: ':---:', right: '---:' })[b.align?.[c]] || '---')
      return [...(b.wide ? [pad + WIDE, ...(b.wideSep ? [''] : [])] : []), row(rows[0]), pad + '| ' + a.join(' | ') + ' |', ...rows.slice(1).map(row)]
    }
  }
  // p and list items: one line per text line, blank lines dropped
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
  if (!lines.length) lines.push('')
  let mark = ''
  if (b.type === 'ul') mark = '- '
  else if (b.type === 'ol') mark = (num || 1) + '. '
  else if (b.type === 'todo') mark = b.checked ? '- [x] ' : '- [ ] '
  const first = mark && b.type !== 'todo' && /^\[[ xX]\](\s|$)/.test(lines[0]) ? '\\' + lines[0] : escapeLine(lines[0])
  const out = [(pad + mark + first).trimEnd()]
  for (const l of lines.slice(1)) out.push(pad + ' '.repeat(mark ? markWidth(b, num) : 0) + escapeLine(l))
  return out
}

// --------------------------------------------------------------- inline

const PUNCT = /[!-/:-@[-`{-~]/
const ALNUM = /[\p{L}\p{N}]/u
const WS = /\s/
const ENT = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ENT[c])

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
      return { html: `<${tag}>${inl(s.slice(start, c))}</${tag}>`, end: c + len }
    }
  }
  return null
}

const aTag = (href, inner) => `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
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
  const text = s.slice(i + 1, j), end = k + 1
  if (img) {
    const src = sanitizeHref(href, true)
    return { html: src ? `<img src="${escapeHtml(src)}" alt="${escapeHtml(unesc(text))}">` : escapeHtml(unesc(text)), end }
  }
  const h = sanitizeHref(href)
  return { html: h ? aTag(h, inl(text)) : inl(text), end }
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
    out += escapeHtml(t.slice(last, m.index)) + aTag(u, escapeHtml(u))
    last = m.index + u.length
    re.lastIndex = last
  }
  return out + escapeHtml(t.slice(last))
}

function inl(s) {
  let out = '', buf = '', i = 0
  const flush = () => { if (buf) { out += autolink(buf); buf = '' } }
  while (i < s.length) {
    const c = s[i]
    if (c === '\\' && PUNCT.test(s[i + 1] || '')) { buf += s[i + 1]; i += 2; continue }
    if (c === '\n') { flush(); out += '<br>'; i++; continue }
    if (c === '`') {
      const cs = codeEnd(s, i)
      if (cs) {
        flush()
        let t = s.slice(cs[0], cs[1]).replace(/\n/g, ' ')
        if (t.length > 1 && t[0] === ' ' && t.at(-1) === ' ' && t.trim()) t = t.slice(1, -1)
        out += `<code>${escapeHtml(t)}</code>`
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
    if (c === '[' || (c === '!' && s[i + 1] === '[')) {
      const r = link(s, c === '!' ? i + 1 : i, c === '!')
      if (r) { flush(); out += r.html; i = r.end; continue }
    }
    if (c === '<') {
      const m = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(s.slice(i, i + 2048))
      if (m) { flush(); out += aTag(m[1], escapeHtml(m[1])); i += m[0].length; continue }
    }
    buf += c
    i++
  }
  flush()
  return out
}

export function inlineToHtml(md) {
  md = String(md ?? '')
  return inl(md) + (md.endsWith('\n') ? '<br>' : '')
}

/** Plain text of inline markdown (no DOM). */
export const inlineToText = md => inlineToHtml(md).replace(/<br>/g, '\n').replace(/<img [^>]*>/g, '')
  .replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e])

// ---------------------------------------------------- DOM -> inline md

export function htmlToInline(el) {
  const pieces = []
  collect(el, {}, pieces)
  const last = pieces.at(-1)
  if (last?.br) pieces.pop() // browser's trailing placeholder <br>
  // in pre-wrap text the browser types a line break at the end as "\n\n": the last one is a placeholder
  else if (last && !last.img && !last.m.code && last.t.endsWith('\n')) { last.t = last.t.slice(0, -1); if (!last.t) pieces.pop() }
  return runsToInline(pieces)
}

function collect(node, m, out) {
  for (const c of node.childNodes || []) {
    if (c.nodeType === 3) {
      const t = String(c.nodeValue).replace(/ /g, ' ').replace(/​/g, '')
      if (t) out.push({ t, m })
    } else if (c.nodeType === 1) {
      const n = c.nodeName.toUpperCase()
      if (n === 'BR') out.push({ t: '\n', m: {}, br: true })
      else if (n === 'IMG') { const src = c.getAttribute('src'); if (src) out.push({ img: { src, alt: c.getAttribute('alt') || '' }, m }) }
      else if (n === 'DIV' || n === 'P') {
        if (out.length && out.at(-1).t !== '\n') out.push({ t: '\n', m: {}, br: true })
        collect(c, m, out)
      } else if (n !== 'SCRIPT' && n !== 'STYLE') {
        const k = { ...m }, st = String(c.getAttribute?.('style') || '').toLowerCase()
        if (n === 'B' || n === 'STRONG' || /font-weight:\s*(bold|[6-9]00)/.test(st)) k.b = 1
        if (n === 'I' || n === 'EM' || /font-style:\s*italic/.test(st)) k.i = 1
        if (n === 'S' || n === 'DEL' || n === 'STRIKE' || /line-through/.test(st)) k.s = 1
        if (n === 'CODE') k.code = 1
        if (n === 'A') { const h = c.getAttribute('href'); if (h) k.a = h }
        collect(c, k, out)
      }
    }
  }
}

function escText(t) {
  let o = ''
  for (let i = 0; i < t.length; i++) {
    const c = t[i]
    if ('\\*`[]'.includes(c)) o += '\\' + c
    else if (c === '~' && (t[i - 1] === '~' || t[i + 1] === '~')) o += '\\~'
    else if (c === '_' && !(ALNUM.test(t[i - 1] || '') && ALNUM.test(t[i + 1] || ''))) o += '\\_'
    else if (c === '<' && /^<(https?:\/\/|mailto:)/i.test(t.slice(i, i + 9))) o += '\\<'
    else o += c
  }
  return o
}
const encHref = h => h.replace(/[\s()<>\\]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
function codeSpan(t) {
  const f = '`'.repeat(Math.max(0, ...(t.match(/`+/g) || []).map(r => r.length)) + 1)
  const pad = /^`|`$/.test(t) || (t[0] === ' ' && t.at(-1) === ' ' && t.trim()) ? ' ' : ''
  return f + pad + t + pad + f
}
const EMPH = { b: '**', i: '*', s: '~~' }
const MARKS = ['a', 'b', 'i', 's']
const sameMarks = (x, y) => [...MARKS, 'code'].every(k => (x[k] || 0) === (y[k] || 0))
const bareOk = h => /^https?:\/\/[^\s*~`[\]\\<>]+$/i.test(h) && !TRAIL.test(h) && !/(^|[^\p{L}\p{N}])_|_($|[^\p{L}\p{N}])/u.test(h)

/** pieces: [{t, m:{a,b,i,s,code}} | {img:{src,alt}, m}] -> inline markdown */
export function runsToInline(pieces) {
  const ch = []
  for (const p of pieces) {
    if (p.img || p.m.code) { ch.push(p); continue }
    for (const part of p.t.split(/(\s+)/)) if (part) ch.push({ t: part, m: p.m, ws: !/\S/.test(part) })
  }
  // whitespace only keeps marks shared by its non-whitespace neighbours
  for (let i = 0; i < ch.length; i++) {
    if (!ch[i].ws) continue
    let a = i - 1, b = i + 1
    while (a >= 0 && ch[a].ws) a--
    while (b < ch.length && ch[b].ws) b++
    const P = ch[a]?.m, N = ch[b]?.m, m = {}
    if (P && N) {
      for (const k of ['b', 'i', 's']) if (P[k] && N[k]) m[k] = 1
      if (P.a && P.a === N.a) m.a = P.a
    }
    ch[i] = { t: ch[i].t, m }
  }
  const runs = []
  for (const c of ch) {
    const l = runs.at(-1)
    if (l && !l.img && !c.img && sameMarks(l.m, c.m)) l.t += c.t
    else runs.push({ ...c })
  }
  const out = [], stack = [], links = []
  const ext = (i, k) => { let n = 0; const v = runs[i].m[k]; while (v && runs[i + n]?.m[k] === v) n++; return n }
  const close = s => {
    if (s.k === 'a') { out.push(''); links.push({ ...s, close: out.length - 1 }); out[out.length - 1] = '](' + encHref(s.v) + ')' } else out.push(EMPH[s.k])
  }
  const note = (txt, nested) => { for (const s of stack) if (s.k === 'a') { s.plain += txt; if (nested) s.nested = true } }
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i], m = r.m
    let keep = 0
    while (keep < stack.length && m[stack[keep].k] === stack[keep].v) keep++
    while (stack.length > keep) close(stack.pop())
    const open = MARKS.filter(k => m[k] && !stack.some(s => s.k === k)).sort((x, y) => ext(i, y) - ext(i, x))
    for (const k of open) {
      note('', true)
      if (k === 'a') {
        for (let j = out.length - 1; j >= 0; j--) if (out[j]) { if (out[j].endsWith('!')) out[j] = out[j].slice(0, -1) + '\\!'; break }
        stack.push({ k, v: m.a, at: out.length, plain: '', nested: false })
        out.push('[')
      } else { stack.push({ k, v: m[k] }); out.push(EMPH[k]) }
    }
    if (r.img) { note('', true); out.push(`![${escText(r.img.alt)}](${encHref(r.img.src)})`) } else if (m.code) { note(r.t, true); out.push(codeSpan(r.t)) } else { note(r.t, false); out.push(escText(r.t)) }
  }
  while (stack.length) close(stack.pop())
  for (const l of links) {
    if (l.nested || l.plain !== l.v || !bareOk(l.v)) continue
    const before = out.slice(0, l.at).join('').at(-1), tail = /^[^\s<>]*/.exec(out.slice(l.close + 1).join(''))[0]
    if ((before && ALNUM.test(before)) || !/^[.,:;!?*_~'"\]]*$/.test(tail)) continue
    for (let j = l.at; j <= l.close; j++) out[j] = ''
    out[l.at] = l.v
  }
  return out.join('')
}

/** Plain text -> inline markdown with everything escaped. */
export const escapeInline = text => runsToInline([{ t: String(text ?? ''), m: {} }])
