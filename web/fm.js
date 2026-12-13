// Front matter: a page's properties block (`---` YAML at the top), read, typed and edited line by line
// so everything else in it is kept exactly as written.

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
