// Bases engine: Obsidian-style .base files (YAML subset), the filter/formula
// expression language, and view evaluation. Pure ES module, no DOM.
import { optionColor, COLORS } from './md.js'
import { fmParse } from './fm.js'
export { optionColor, COLORS }

const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k)
const isObj = v => v != null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Link) && !(v instanceof Dur)
const arr = v => v == null ? [] : Array.isArray(v) ? v : [v]
const pairs = o => isObj(o) ? Object.entries(o) : []

// ------------------------------------------------------------ YAML subset
// Lines become records {n, ind, s} (a "- " prefix becomes its own record, so
// "- key: v" is a dash at ind plus a key at ind+2). Nodes keep their line spans.
const KEY = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s#'"[\]{},&*!|>%@`](?:[^:]|:(?=\S))*?))[ \t]*:(?:[ \t]+(.*))?$/
function scalar(v) {
  if (v === '' || v === '~' || /^null$/i.test(v)) return null
  if (/^(true|false)$/i.test(v)) return /^t/i.test(v)
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(v)) return Number(v)
  return v
}
function quoted(s, i, bs = s[i] === '"') {
  const q = s[i], E = { n: '\n', t: '\t', r: '\r', 0: '\0' }
  let v = ''
  for (i++; i < s.length; i++) {
    const c = s[i]
    if (c === q) { if (q === "'" && s[i + 1] === "'") { v += "'"; i++; continue } return [v, i + 1] }
    if (c === '\\' && bs) {
      const e = s[++i]
      if (e === 'u') { v += String.fromCharCode(parseInt(s.substr(i + 1, 4), 16)); i += 4 } else v += E[e] ?? e
    } else v += c
  }
  return null
}
function flow(s, i) {
  const ws = () => { while (s[i] === ' ' || s[i] === '\t') i++ }
  const val = () => {
    ws()
    const c = s[i]
    if (c === '[' || c === '{') {
      const close = c === '[' ? ']' : '}', out = c === '[' ? [] : {}
      i++; ws()
      if (s[i] === close) { i++; return out }
      for (;;) {
        const k = val(); ws()
        if (close === '}') { let v = null; if (s[i] === ':') { i++; v = val(); ws() } out[k] = v } else out.push(k)
        if (s[i] === ',') { i++; ws(); if (s[i] === close) { i++; return out } continue }
        if (s[i] === close) { i++; return out }
        throw new Error(`expected "," or "${close}" in an inline ${close === ']' ? 'list' : 'map'}`)
      }
    }
    if (c === '"' || c === "'") { const q = quoted(s, i); if (!q) throw new Error('unterminated quoted string'); i = q[1]; return q[0] }
    const m = /^(?:[^,[\]{}:]|:(?=\S))*/.exec(s.slice(i))
    i += m[0].length
    return scalar(m[0].trim())
  }
  const v = val()
  return [v, i]
}
const fold = b => b.reduce((a, l, i) => i === 0 ? l : l === '' ? a + '\n' : a + (b[i - 1] === '' ? '' : ' ') + l, '')

function yaml(text) {
  const raw = String(text ?? '').split('\n').map(l => l.replace(/\r$/, '')), R = [], errors = []
  raw.forEach((l, n) => {
    if (/^\s*(#|$)/.test(l) || /^(---|\.\.\.)\s*$/.test(l)) return
    let ind = /^ */.exec(l)[0].length, s = l.slice(ind), m
    if (/^\t/.test(s)) { errors.push(`Line ${n + 1}: tabs can't be used for indentation`); s = s.trimStart() }
    while ((m = /^-(?:[ \t]+|$)/.exec(s))) { R.push({ n, ind, dash: 1 }); ind += m[0].length; s = s.slice(m[0].length); if (!s) break }
    if (s && s[0] !== '#') R.push({ n, ind, s })
  })
  let p = 0, last = -1
  const take = () => { const r = R[p++]; last = Math.max(last, r.n); return r }
  const err = (r, m) => errors.push(`Line ${r.n + 1}: ${m}`)
  const skipLine = () => { const n = R[p].n; while (R[p] && R[p].n === n) p++ }
  const rest = (r, s, i) => { if (s.slice(i).trim() && !/^\s+#/.test(s.slice(i))) err(r, 'unexpected text after value') }
  function inline(r, s, pind) {
    let m
    if ((m = /^([|>])([+-]?)\d*[ \t]*(#.*)?$/.exec(s))) {
      const out = []
      let bi = -1
      for (let n = r.n + 1; n < raw.length; n++) {
        const l = raw[n], i = /^ */.exec(l)[0].length
        if (!l.trim()) { out.push(''); continue }
        if (i <= pind || (bi >= 0 && i < bi)) break
        if (bi < 0) bi = i
        out.push(l.slice(bi))
      }
      let k = out.length
      while (k && out[k - 1] === '') k--
      const body = out.slice(0, k), end = r.n + k
      last = Math.max(last, end)
      while (R[p] && R[p].n <= end) p++
      let v = m[1] === '|' ? body.join('\n') : fold(body)
      if (m[2] === '+') v += '\n'.repeat(out.length - k + 1)
      else if (m[2] !== '-' && body.length) v += '\n'
      return v
    }
    if (s[0] === '[' || s[0] === '{') {
      try { const [v, i] = flow(s, 0); rest(r, s, i); return v } catch (e) { err(r, e.message); return null }
    }
    if (s[0] === '"' || s[0] === "'") {
      const q = quoted(s, 0)
      if (!q) { err(r, 'unterminated quoted string'); return null }
      rest(r, s, q[1])
      return q[0]
    }
    let v = s.replace(/[ \t]+#.*$/, '').trim()
    while (R[p] && R[p].n > r.n && R[p].ind > pind) {
      if (R[p].dash || KEY.test(R[p].s)) { err(R[p], 'unexpected indentation'); skipLine(); continue }
      const n = R[p].n; v += ' ' + raw[n].trim(); while (R[p] && R[p].n === n) p++; last = Math.max(last, n) }
    return scalar(v)
  }
  function node(ind, pind) {
    const r = R[p]
    if (r.dash) return list(ind)
    if (KEY.test(r.s)) return map(ind)
    take()
    return { k: 'scalar', v: inline(r, r.s, pind) }
  }
  function map(ind) {
    const nd = { k: 'map', ind, entries: [], v: {} }
    while (R[p] && R[p].ind >= ind) {
      const r = R[p], m = !r.dash && r.ind === ind && KEY.exec(r.s)
      if (!m) { err(r, r.dash ? 'unexpected list item' : r.ind > ind ? 'unexpected indentation' : 'expected "key: value"'); skipLine(); continue }
      take()
      const key = m[1] != null ? quoted('"' + m[1] + '"', 0)[0] : m[2] != null ? m[2].replace(/''/g, "'") : m[3]
      const val = (m[4] ?? '').trim(), e = { key, line: r.n, ind, node: null }
      if (!val || val[0] === '#') {
        if (R[p] && (R[p].ind > ind || (R[p].ind === ind && R[p].dash))) e.node = node(R[p].ind, ind)
      } else e.node = { k: 'scalar', v: inline(r, val, ind) }
      e.end = last + 1
      if (own(nd.v, key)) err(r, `duplicate key "${key}"`)
      nd.v[key] = e.node ? e.node.v : null
      nd.entries.push(e)
    }
    return nd
  }
  function list(ind) {
    const nd = { k: 'list', ind, items: [], v: [] }
    while (R[p] && R[p].dash && R[p].ind === ind) {
      const d = take(), it = { line: d.n, node: null }
      if (R[p] && R[p].ind > ind) it.node = node(R[p].ind, ind)
      it.end = last + 1
      nd.items.push(it)
      nd.v.push(it.node ? it.node.v : null)
    }
    return nd
  }
  let doc = null
  if (R.length) {
    doc = node(R[0].ind, -1)
    while (p < R.length) { err(R[p], 'unexpected content'); skipLine() }
  }
  return { v: doc ? doc.v : null, doc, errors }
}

/** .base text -> {config, errors}. config is the parsed YAML map ({} when unusable). */
export function parseBase(text) {
  const { v, errors } = yaml(text), config = isObj(v) ? v : {}
  if (v != null && !isObj(v)) errors.push('A .base file must be a map (filters, formulas, properties, views)')
  if (config.views != null && !Array.isArray(config.views)) errors.push('"views" must be a list')
  const chk = (s, where) => { const c = compile(String(s)); if (c.error) errors.push(`${where}: ${c.error}`) }
  walkFilters(config.filters, s => chk(s, 'filters'))
  for (const [k, f] of pairs(config.formulas)) chk(f, `formula.${k}`)
  arr(config.views).forEach((vw, i) => walkFilters(vw?.filters, s => chk(s, `view "${vw?.name ?? i + 1}" filters`)))
  return { config, errors }
}
function walkFilters(f, cb) {
  if (f == null) return
  if (Array.isArray(f)) f.forEach(x => walkFilters(x, cb))
  else if (isObj(f)) ['and', 'or', 'not'].forEach(k => own(f, k) && walkFilters(f[k], cb))
  else cb(f)
}

// ------------------------------------------------------------ values
export class Link {
  constructor(target, display = null, from = null) {
    let t = String(target ?? '').trim()
    const m = /^!?\[\[([^\]]*)\]\]$/.exec(t)
    if (m) t = m[1]
    const [a, alias] = t.split('|')
    this.target = a.trim(); this.display = display ?? alias?.trim() ?? null; this.from = from; this.path = null
  }
  get text() { return this.display || this.target.split('#')[0].split('/').pop().replace(/\.md$/i, '') || this.target }
  toString() { return this.text }
}
export class Dur {
  constructor(ms = 0, mo = 0) { this.ms = ms; this.mo = mo }
  get total() { return this.ms + this.mo * 2629746000 }
}
const DAY = 864e5
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/
const mkDate = (t, dateOnly) => { const d = new Date(t); if (isNaN(d)) return null; if (dateOnly) d.dateOnly = true; return d }
function parseDate(s) {
  const m = DATE_RE.exec(String(s).trim())
  if (!m) { const t = Date.parse(s); return isNaN(t) ? null : new Date(t) }
  if (m[8]) return mkDate(Date.parse(String(s).trim().replace(' ', 'T')))
  return mkDate(new Date(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), Math.round((m[7] || 0) * 1000)), !m[4])
}
const UNITS = { y: [0, 12], year: [0, 12], yr: [0, 12], M: [0, 1], mo: [0, 1], month: [0, 1], w: [7 * DAY], week: [7 * DAY], d: [DAY], day: [DAY], h: [36e5], hr: [36e5], hour: [36e5], m: [6e4], min: [6e4], minute: [6e4], s: [1e3], sec: [1e3], second: [1e3], ms: [1], millisecond: [1] }
function parseDur(s) {
  if (s instanceof Dur) return s
  if (typeof s === 'number') return new Dur(s)
  const str = String(s ?? '').trim(), re = /([-+]?\d*\.?\d+)\s*([a-zA-Z]+)[\s,]*/y
  let ms = 0, mo = 0, m, i = 0
  if (!str) return null
  while ((m = re.exec(str))) {
    const u = UNITS[m[2]] ?? UNITS[m[2].toLowerCase().replace(/s$/, '')] ?? (m[2].length > 1 ? null : UNITS[m[2].toLowerCase()])
    if (!u) return null
    if (u[0]) ms += m[1] * u[0]; else mo += m[1] * u[1]
    i = re.lastIndex
  }
  return i === str.length ? new Dur(ms, mo) : null
}
function addDur(d, u, sign) {
  const r = new Date(d)
  if (u.mo) r.setMonth(r.getMonth() + sign * u.mo)
  if (u.ms % DAY === 0) r.setDate(r.getDate() + sign * u.ms / DAY); else r.setTime(r.getTime() + sign * u.ms)
  if (d.dateOnly && u.ms % DAY === 0) r.dateOnly = true
  return r
}
const pad = (n, w = 2) => String(n).padStart(w, '0')
const MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
function fmtDate(d, f = 'YYYY-MM-DD') {
  const h = d.getHours(), T = {
    YYYY: d.getFullYear(), YY: pad(d.getFullYear() % 100), MMMM: MON[d.getMonth()], MMM: MON[d.getMonth()].slice(0, 3), MM: pad(d.getMonth() + 1), M: d.getMonth() + 1,
    DD: pad(d.getDate()), D: d.getDate(), dddd: WD[d.getDay()], ddd: WD[d.getDay()].slice(0, 3), HH: pad(h), H: h, hh: pad(h % 12 || 12), h: h % 12 || 12,
    mm: pad(d.getMinutes()), ss: pad(d.getSeconds()), A: h < 12 ? 'AM' : 'PM', a: h < 12 ? 'am' : 'pm',
  }
  return String(f).replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|ss|A|a/g, (t, lit) => lit ?? String(T[t]))
}
function fmtDur(u) {
  let ms = Math.abs(u.total)
  const out = [], sign = u.total < 0 ? '-' : ''
  for (const [n, k] of [[DAY, 'd'], [36e5, 'h'], [6e4, 'm'], [1e3, 's']]) if (ms >= n && out.length < 2) { out.push(Math.floor(ms / n) + k); ms %= n }
  return out.length ? sign + out.join(' ') : '0s'
}
const truthy = v => v == null ? false : Array.isArray(v) ? v.length > 0 : typeof v === 'number' ? v !== 0 && !isNaN(v) : v === '' ? false : !!v
const isEmpty = v => v == null || v === '' || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length)
const typeName = v => v == null ? 'null' : Array.isArray(v) ? 'list' : v instanceof Date ? 'date' : v instanceof Link ? 'link' : v instanceof Dur ? 'duration' : v instanceof NS ? v.kind : typeof v
const str = v => v == null ? '' : formatValue(v).text

// ------------------------------------------------------------ expressions
const OPS = ['==', '!=', '>=', '<=', '&&', '||', '>', '<', '!', '+', '-', '*', '/', '%', '(', ')', '[', ']', ',', '.']
const BP = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '>': 4, '<=': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 }
function lex(src) {
  const T = []
  let i = 0, m
  while (i < src.length) {
    const c = src[i], at = i, rest = src.slice(i)
    if (/\s/.test(c)) { i++; continue }
    if ((m = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(rest)) && !(c === '.' && T.length && /id|\)|\]/.test(T.at(-1).k + T.at(-1).v))) { T.push({ k: 'num', v: +m[0], at }); i += m[0].length; continue }
    if (c === '"' || c === "'") { const q = quoted(src, i, true); if (!q) throw new SyntaxError(`Unterminated string starting at position ${at + 1}`); T.push({ k: 'str', v: q[0], at }); i = q[1]; continue }
    if ((m = /^[\p{L}_$][\p{L}\p{N}_$]*/u.exec(rest))) { T.push({ k: 'id', v: m[0], at }); i += m[0].length; continue }
    const op = OPS.find(o => src.startsWith(o, i))
    if (!op) throw new SyntaxError(c === '=' ? `Use "==" to compare (position ${at + 1})` : c === '&' || c === '|' ? `Use "${c}${c}" (position ${at + 1})` : `Unexpected character "${c}" at position ${at + 1}`)
    T.push({ k: 'op', v: op, at }); i += op.length
  }
  T.push({ k: 'end', at: src.length })
  return T
}
/** expression source -> AST; throws SyntaxError with a position */
export function parseExpression(src) {
  const T = lex(String(src))
  let p = 0
  const desc = t => t.k === 'end' ? 'end of expression' : t.k === 'str' ? 'string' : `"${t.v}"`
  const fail = (msg, t = T[p]) => { throw new SyntaxError(`${msg} at position ${t.at + 1}`) }
  const is = v => T[p].k === 'op' && T[p].v === v
  const expect = (v, open) => { if (is(v)) return p++; fail(`Expected "${v}"${open ? ` to close "${open}"` : ''} but found ${desc(T[p])}`) }
  const args = (close, open) => { const a = []; while (!is(close)) { a.push(expr(0)); if (!is(',')) break; p++ } expect(close, open); return a }
  function prefix() {
    const t = T[p++]
    if (t.k === 'num' || t.k === 'str') return { t: 'lit', v: t.v }
    if (t.k === 'id') return t.v === 'true' || t.v === 'false' ? { t: 'lit', v: t.v === 'true' } : t.v === 'null' ? { t: 'lit', v: null } : { t: 'id', name: t.v }
    if (t.v === '(') { const e = expr(0); expect(')', '('); return e }
    if (t.v === '[') return { t: 'arr', items: args(']', '[') }
    if (t.v === '!' || t.v === '-') return { t: 'un', op: t.v, a: expr(7) }
    p--
    fail(t.k === 'end' ? 'Unexpected end of expression' : `Unexpected ${desc(t)}`)
  }
  function expr(min) {
    let left = prefix()
    for (;;) {
      const t = T[p]
      if (t.k === 'end') break
      if (t.k !== 'op') fail(`Unexpected ${desc(t)}; expected an operator`)
      if (t.v === '.') { p++; const id = T[p++]; if (id.k !== 'id') fail('Expected a name after "."', id); left = { t: 'mem', o: left, name: id.v }; continue }
      if (t.v === '[') { p++; const i = expr(0); expect(']', '['); left = { t: 'idx', o: left, i }; continue }
      if (t.v === '(') { p++; left = { t: 'call', f: left, args: args(')', '(') }; continue }
      const bp = BP[t.v]
      if (!bp || bp <= min) break
      p++
      left = { t: 'bin', op: t.v, a: left, b: expr(bp) }
    }
    return left
  }
  const e = expr(0)
  if (T[p].k !== 'end') fail(`Unexpected ${desc(T[p])}`)
  return e
}
const CACHE = new Map()
function compile(src) {
  let c = CACHE.get(src)
  if (!c) { try { c = { ast: parseExpression(src) } } catch (e) { c = { error: e.message } } if (CACHE.size > 5000) CACHE.clear(); CACHE.set(src, c) }
  return c
}

class NS { constructor(kind, note) { this.kind = kind; this.note = note } }
const err = (cx, m) => cx.errs.add(m)
function prop(note, k) {
  if (!note) return null
  if (own(note.props, k)) return note.props[k] ?? null
  const lk = String(k).toLowerCase(), hit = Object.keys(note.props).find(x => x.toLowerCase() === lk)
  return hit ? note.props[hit] ?? null : null
}
function fileTags(note) {
  const t = prop(note, 'tags') ?? prop(note, 'tag')
  return (Array.isArray(t) ? t : t == null ? [] : String(t).split(/[\s,]+/)).map(x => String(x).replace(/^#/, '')).filter(Boolean)
}
const fileLinks = note => Object.values(note.props).flatMap(v => arr(v)).filter(v => v instanceof Link)
function fileField(note, k, cx) {
  if (!note) return null
  const f = note.file
  if (k === 'tags') return fileTags(note)
  if (k === 'links') return fileLinks(note)
  if (k === 'properties') return note.props
  if (k === 'file') return new NS('file', note)
  if (own(f, k)) return f[k] ?? null
  err(cx, `Unknown file property "file.${k}"`)
  return null
}
function formula(name, cx) {
  if (cx.fc.has(name)) return cx.fc.get(name)
  if (!cx.F.has(name)) { err(cx, `Unknown formula "formula.${name}"`); return null }
  if (cx.fs.includes(name)) { err(cx, `Formula cycle: ${[...cx.fs.slice(cx.fs.indexOf(name)), name].join(' → ')}`); return null }
  cx.fs.push(name)
  const v = evalSrc(String(cx.F.get(name)), cx, `formula.${name}`)
  cx.fs.pop()
  cx.fc.set(name, v)
  return v
}
function evalSrc(src, cx, where) {
  const c = compile(src)
  if (c.error) { err(cx, `${where}: ${c.error}`); return null }
  try { return ev(c.ast, cx) } catch (e) { err(cx, `${where}: ${e.message}`); return null }
}
function ev(n, cx) {
  switch (n.t) {
    case 'lit': return n.v
    case 'arr': return n.items.map(x => ev(x, cx))
    case 'id': if (cx.vars && own(cx.vars, n.name)) return cx.vars[n.name]
      return n.name === 'note' || n.name === 'file' || n.name === 'formula' ? new NS(n.name, cx.note) : n.name === 'this' ? new NS('this', cx.self) : prop(cx.note, n.name)
    case 'un': { const a = ev(n.a, cx); return n.op === '!' ? !truthy(a) : typeof a === 'number' ? -a : a instanceof Dur ? new Dur(-a.ms, -a.mo) : null }
    case 'mem': return member(ev(n.o, cx), n.name, cx)
    case 'idx': {
      const o = ev(n.o, cx), i = ev(n.i, cx)
      if (o instanceof NS) return member(o, String(i), cx)
      if ((Array.isArray(o) || typeof o === 'string') && typeof i === 'number') return o.at(Math.trunc(i)) ?? null
      return isObj(o) && own(o, i) ? o[i] : null
    }
    case 'call': return call(n, cx)
    case 'bin': {
      if (n.op === '&&') return truthy(ev(n.a, cx)) && truthy(ev(n.b, cx))
      if (n.op === '||') return truthy(ev(n.a, cx)) || truthy(ev(n.b, cx))
      const a = ev(n.a, cx), b = ev(n.b, cx)
      if (n.op === '==') return eq(a, b, cx)
      if (n.op === '!=') return !eq(a, b, cx)
      if (BP[n.op] === 4) { const c = cmp(a, b); return c == null ? false : n.op === '<' ? c < 0 : n.op === '>' ? c > 0 : n.op === '<=' ? c <= 0 : c >= 0 }
      return arith(n.op, a, b)
    }
  }
}
function member(o, k, cx) {
  if (o == null) return null
  if (o instanceof NS) {
    if (o.kind === 'note') return prop(o.note, k)
    if (o.kind === 'file') return fileField(o.note, k, cx)
    if (o.kind === 'formula') return formula(k, cx)
    return k === 'file' ? new NS('file', o.note) : k === 'note' ? new NS('note', o.note) : prop(o.note, k)
  }
  if (k === 'length' && (typeof o === 'string' || Array.isArray(o))) return o.length
  if (o instanceof Date) {
    const D = { year: o.getFullYear(), month: o.getMonth() + 1, day: o.getDate(), hour: o.getHours(), minute: o.getMinutes(), second: o.getSeconds(), millisecond: o.getMilliseconds() }
    if (own(D, k)) return D[k]
  }
  if (o instanceof Dur) { const U = { days: DAY, hours: 36e5, minutes: 6e4, seconds: 1e3, milliseconds: 1 }; if (own(U, k)) return Math.trunc(o.total / U[k]) }
  if (o instanceof Link && (k === 'path' || k === 'display')) return k === 'path' ? o.path ?? linkPath(o, cx) : o.text
  // an object's key (a page's properties): empty when that page doesn't have it, any case as a fallback
  if (isObj(o)) { if (own(o, k)) return o[k]; const lk = String(k).toLowerCase(), hit = Object.keys(o).find(x => x.toLowerCase() === lk); return hit ? o[hit] : null }
  err(cx, `Unknown property "${k}" on ${typeName(o)}`)
  return null
}
const FUNCS = {
  link: (cx, t, d) => t instanceof Link ? t : t == null ? null : new Link(String(t), d == null ? null : str(d), cx.basePath),
  date: (cx, x) => x instanceof Date ? new Date(x) : typeof x === 'number' ? mkDate(x) : x == null ? null : parseDate(str(x)),
  now: cx => new Date(cx.now),
  today: cx => { const d = new Date(cx.now); return mkDate(new Date(d.getFullYear(), d.getMonth(), d.getDate()), true) },
  number: (cx, x) => typeof x === 'number' ? x : typeof x === 'boolean' ? +x : x instanceof Date ? +x : x instanceof Dur ? x.total : typeof x === 'string' && x.trim() && !isNaN(+x) ? +x : null,
  list: (cx, x) => arr(x),
  duration: (cx, x) => parseDur(x),
  max: (cx, ...a) => extreme(a, 1),
  min: (cx, ...a) => extreme(a, -1),
}
function extreme(a, s) {
  let best = null
  for (const v of a.flat()) if (v != null && (best == null || (cmp(v, best) ?? 0) * s > 0)) best = v
  return best
}
function call(n, cx) {
  const f = n.f, A = () => n.args.map(x => ev(x, cx))
  if (f.t === 'id') {
    if (f.name === 'if') return truthy(ev(n.args[0] ?? { t: 'lit', v: null }, cx)) ? (n.args[1] ? ev(n.args[1], cx) : null) : (n.args[2] ? ev(n.args[2], cx) : null)
    if (own(FUNCS, f.name)) return FUNCS[f.name](cx, ...A())
    err(cx, `Unknown function "${f.name}()"`)
    return null
  }
  if (f.t !== 'mem') { err(cx, 'That is not a function'); return null }
  // list.map(…), filter(…), reduce(…, start): the expression runs for each item, with value, index (and acc)
  if (f.name === 'map' || f.name === 'filter' || f.name === 'reduce') {
    const o = ev(f.o, cx)
    if (o == null) return null
    if (!Array.isArray(o)) { err(cx, `Unknown method "${f.name}()" on ${typeName(o)}`); return null }
    const x = n.args[0]
    if (!x) { err(cx, `${f.name}() needs an expression`); return null }
    const at = (value, index, acc) => ev(x, { ...cx, vars: { ...cx.vars, value, index, ...(f.name === 'reduce' ? { acc } : {}) } })
    if (f.name === 'map') return o.map((v, i) => at(v, i))
    if (f.name === 'filter') return o.filter((v, i) => truthy(at(v, i)))
    let acc = n.args[1] ? ev(n.args[1], cx) : null
    o.forEach((v, i) => { acc = at(v, i, acc) })
    return acc
  }
  return method(ev(f.o, cx), f.name, A(), cx)
}
const tagNorm = t => String(t).replace(/^#/, '').toLowerCase()
function method(o, k, a, cx) {
  if (k === 'isEmpty') return isEmpty(o)
  if (k === 'toString') return str(o)
  if (o == null) return null
  if (o instanceof NS && o.kind === 'file') {
    const note = o.note
    if (!note) return null
    if (k === 'inFolder') { const f = str(a[0]).replace(/^\/+|\/+$/g, ''); return !f || note.file.folder === f || note.file.folder.startsWith(f + '/') }
    if (k === 'hasTag') { const T = fileTags(note).map(tagNorm); return a.flat().some(t => T.some(x => x === tagNorm(t) || x.startsWith(tagNorm(t) + '/'))) }
    if (k === 'hasLink') { const key = linkKey(toLink(a[0], cx, cx.basePath), cx); return fileLinks(note).some(l => linkKey(l, cx) === key) }
    if (k === 'hasProperty') return prop(note, str(a[0])) != null || own(note.props, str(a[0]))
    if (k === 'asLink') { const l = new Link(note.path, a[0] == null ? note.file.basename : str(a[0])); l.path = note.path; return l }
  }
  // the note a link points at (a relation's pages: rel.map(value.asFile().properties.Hours))
  if (o instanceof Link && (k === 'asFile' || k === 'linksTo')) {
    const p = linkPath(o, cx), note = p ? cx.byPath?.get(p) ?? null : null
    if (k === 'asFile') return note ? new NS('file', note) : null
    const other = a[0] instanceof NS ? a[0].note?.path : a[0] instanceof Link ? linkPath(a[0], cx) : a[0] == null ? null : cx.resolve?.(str(a[0]), cx.note?.path) ?? null
    return !!(note && other && fileLinks(note).some(l => linkPath(l, cx) === other))
  }
  if (Array.isArray(o)) {
    const has = x => o.some(y => eq(y, x, cx))
    const L = { contains: () => has(a[0]), containsAll: () => a.flat().every(has), containsAny: () => a.flat().some(has), join: () => o.map(str).join(a[0] == null ? ', ' : str(a[0])),
      unique: () => o.filter((x, i) => o.findIndex(y => eq(x, y, cx)) === i),
      sort: () => [...o].sort((x, y) => sortCmp(x, y, 1)), reverse: () => [...o].reverse(), flat: () => o.flat(),
      slice: () => o.slice(a[0] ?? 0, a[1] ?? undefined) }
    if (own(L, k)) return L[k]()
  }
  if (o instanceof Date) {
    if (k === 'format') return fmtDate(o, a[0] == null ? undefined : str(a[0]))
    if (k === 'date') return mkDate(new Date(o.getFullYear(), o.getMonth(), o.getDate()), true)
  }
  if (typeof o === 'number') {
    const N = { toFixed: () => o.toFixed(a[0] ?? 0), round: () => { const m = 10 ** (a[0] ?? 0); return Math.round(o * m) / m }, abs: () => Math.abs(o), ceil: () => Math.ceil(o), floor: () => Math.floor(o) }
    if (own(N, k)) return N[k]()
  }
  if (typeof o === 'string' || o instanceof Link) {
    const s = o instanceof Link ? o.target : o, x = str(a[0])
    const S = { contains: () => s.includes(x), startsWith: () => s.startsWith(x), endsWith: () => s.endsWith(x), lower: () => s.toLowerCase(), upper: () => s.toUpperCase(),
      trim: () => s.trim(), split: () => s.split(a[0] == null ? ',' : x), replace: () => s.split(x).join(str(a[1])),
      slice: () => s.slice(Number(a[0] ?? 0) || 0, a[1] == null ? undefined : Number(a[1]) || 0) }
    if (own(S, k)) return S[k]()
  }
  err(cx, `Unknown method "${k}()" on ${typeName(o)}`)
  return null
}
const toLink = (v, cx, from) => v instanceof Link ? v : new Link(str(v), null, from ?? cx.note?.path ?? null)
const linkPath = (l, cx) => l.path || (cx.resolve ? cx.resolve(l.target, l.from) : null) || null
const linkKey = (l, cx) => { const p = linkPath(l, cx); return p ? 'p:' + p : 't:' + l.target.split('#')[0].trim().toLowerCase().split('/').pop().replace(/\.md$/, '') }
function eq(a, b, cx) {
  if (a == null || b == null) return a == null && b == null
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => eq(x, b[i], cx))
  if (a instanceof Link || b instanceof Link) return linkKey(toLink(a, cx), cx) === linkKey(toLink(b, cx), cx)
  if (a instanceof Date || b instanceof Date || a instanceof Dur || b instanceof Dur || typeof a !== typeof b) { const c = cmp(a, b); if (c != null) return c === 0 }
  return a === b
}
const toDate = x => x instanceof Date ? x : typeof x === 'string' ? parseDate(x) : typeof x === 'number' ? new Date(x) : null
const numStr = x => typeof x === 'string' && x.trim() !== '' && !isNaN(+x)
const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
function cmp(a, b) {
  if (a == null || b == null) return null
  if (a instanceof Date || b instanceof Date) { const x = toDate(a), y = toDate(b); return x && y ? Math.sign(x - y) : null }
  if (a instanceof Dur || b instanceof Dur) { const x = parseDur(a), y = parseDur(b); return x && y ? Math.sign(x.total - y.total) : null }
  if (typeof a === 'number' || typeof b === 'number') { const x = typeof a === 'number' ? a : numStr(a) ? +a : null, y = typeof b === 'number' ? b : numStr(b) ? +b : null; return x == null || y == null ? null : Math.sign(x - y) }
  if (typeof a === 'boolean' && typeof b === 'boolean') return a - b
  if ((typeof a === 'string' || a instanceof Link) && (typeof b === 'string' || b instanceof Link)) return Math.sign(coll.compare(str(a), str(b)))
  return null
}
function arith(op, a, b) {
  if (a == null || b == null) return null
  if (typeof a === 'number' && typeof b === 'number') return op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : b === 0 ? null : op === '/' ? a / b : a % b
  if (a instanceof Date && (op === '+' || op === '-')) {
    if (op === '-' && (b instanceof Date || (typeof b === 'string' && !parseDur(b) && toDate(b)))) return new Dur(a - toDate(b))
    const u = parseDur(b)
    return u ? addDur(a, u, op === '+' ? 1 : -1) : null
  }
  if (b instanceof Date && op === '+') return arith('+', b, a)
  if (a instanceof Dur) {
    const u = parseDur(b)
    if ((op === '+' || op === '-') && u && !(b instanceof Date)) { const s = op === '+' ? 1 : -1; return new Dur(a.ms + s * u.ms, a.mo + s * u.mo) }
    if (typeof b === 'number' && (op === '*' || op === '/') && (op === '*' || b)) { const f = op === '*' ? b : 1 / b; return new Dur(a.ms * f, a.mo * f) }
  }
  if (op === '+' && Array.isArray(a) && Array.isArray(b)) return [...a, ...b]
  if (op === '+' && (typeof a === 'string' || typeof b === 'string')) return str(a) + str(b)
  return null
}

/** evaluate one expression for one note (handy for tests and previews) */
export function evaluate(src, note = null, opts = {}) {
  const cx = context({ formulas: opts.formulas }, arr(opts.notes), opts)
  const v = evalSrc(String(src), { ...cx, note, fc: new Map(), fs: [] }, 'expression')
  return { value: v, errors: [...cx.errs] }
}
function context(config, notes, o) {
  const self = notes.find(n => n.path === o.thisPath) || (o.thisPath ? { path: o.thisPath, props: {}, file: fileInfo(o.thisPath, {}) } : null)
  // byPath: every note by path, for links to them (link.asFile())
  return { self, now: o.now != null ? new Date(o.now) : new Date(), resolve: o.resolve, errs: new Set(), F: new Map(pairs(config.formulas)), basePath: o.basePath ?? o.thisPath ?? null, byPath: new Map(notes.map(n => [n.path, n])) }
}

// ------------------------------------------------------------ notes
function fileInfo(path, r) {
  const name = path.split('/').pop(), dot = name.lastIndexOf('.')
  return { name, basename: dot > 0 ? name.slice(0, dot) : name, ext: dot > 0 ? name.slice(dot + 1) : '', path, folder: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
    size: r.size ?? null, ctime: r.ctime != null ? new Date(r.ctime) : null, mtime: r.mtime != null ? new Date(r.mtime) : null }
}
const WIKI = /^\[\[[^[\]\n]+\]\]$/
function retype(v, from) {
  if (Array.isArray(v)) return v.map(x => retype(x, from))
  if (typeof v !== 'string') return v
  if (WIKI.test(v)) return new Link(v, null, from)
  return DATE_RE.test(v) ? parseDate(v) ?? v : v
}
/**
 * /api/props rows [{path, fm, size, mtime, ctime}] -> [{path, props, file}]. Shared-page rows
 * (/api/base-rows) have {id, name: "X.md"} and no path: the name stands in for it, id is kept.
 */
export function toNotes(rows, resolvePath) {
  return arr(rows).map(r => {
    // Shared-page rows have no path: make a unique stand-in "<id>/<name>" so two notes with the same
    // name in different folders stay separate rows; their folder is blanked below.
    const nm = /\.md$/i.test(String(r.name ?? '')) ? String(r.name) : String(r.name ?? r.id ?? '') + '.md'
    const path = r.path != null ? String(r.path) : r.id != null ? String(r.id) + '/' + nm : nm
    const props = {}, fm = r.fm
    if (typeof fm === 'string') {
      const nl = fm.includes('\r\n') ? '\r\n' : '\n'
      const P = fmParse('---' + nl + fm + (fm === '' || fm.endsWith('\n') ? '' : nl) + '---' + nl)
      if (P.ok) {
        for (const { key, type, value } of P.props) {
          props[key] = type === 'number' ? Number(value) : type === 'bool' ? value : type === 'empty' ? null : type === 'date' || type === 'datetime' ? parseDate(value) ?? value
            : type === 'link' ? new Link(value, null, path) : type === 'list' ? value.map(x => WIKI.test(x) ? new Link(x, null, path) : x) : value
        }
      } else {
        const y = yaml(fm).v
        if (isObj(y)) for (const k of Object.keys(y)) props[k] = retype(y[k], path)
      }
    }
    if (resolvePath) for (const l of Object.values(props).flatMap(arr)) if (l instanceof Link) l.path = resolvePath(l.target, path) ?? null
    const note = { path, props, file: fileInfo(path, r) }
    if (r.id != null) { note.id = r.id; if (r.path == null) note.file.folder = '' }
    return note
  })
}
/**
 * Link resolver over every vault path (notes and other files): the name as
 * written, then as a note (.md); exact path first, then basename/suffix matches
 * ranked by the folder they share with `from`, then the shortest path.
 */
export function makeResolver(paths) {
  const P = [...paths], exact = new Map(), lower = new Map(), byName = new Map(), memo = new Map()
  P.forEach(p => { exact.set(p, p); const l = p.toLowerCase(); if (!lower.has(l)) lower.set(l, p); const n = l.split('/').pop(); byName.has(n) ? byName.get(n).push(p) : byName.set(n, [p]) })
  return (target, from = '') => {
    const t = String(target ?? '').split('|')[0].split('#')[0].trim().replace(/^\/+/, '')
    if (!t) return null
    const dir = String(from || '').split('/').slice(0, -1), key = t + '\0' + dir.join('/')
    if (memo.has(key)) return memo.get(key)
    let r = null
    for (const f of /\.md$/i.test(t) ? [t] : [t, t + '.md']) {
      const lf = f.toLowerCase()
      r = exact.get(f) ?? lower.get(lf) ?? null
      if (r) break
      const near = p => { const s = p.split('/'); let i = 0; while (i < dir.length && i < s.length - 1 && s[i] === dir[i]) i++; return i }
      const hits = (byName.get(lf.split('/').pop()) || []).filter(p => p.toLowerCase().endsWith('/' + lf))
      hits.sort((a, b) => near(b) - near(a) || a.split('/').length - b.split('/').length || a.length - b.length || a.localeCompare(b))
      if ((r = hits[0] ?? null)) break
    }
    memo.set(key, r)
    return r
  }
}

// ------------------------------------------------------------ property types and options
// A burrow extension Obsidian ignores: properties: {id: {type, options: [{value, color}]}}.
export const PROP_TYPES = ['text', 'select', 'multiselect', 'checkbox', 'date', 'number', 'relation']
export function normType(t) {
  const s = String(t ?? '').toLowerCase().replace(/[-_\s]/g, '')
  return s === 'multiselect' || s === 'multi' ? 'multiselect' : s === 'select' ? 'select' : s === 'checkbox' || s === 'bool' || s === 'boolean' ? 'checkbox'
    : s === 'date' || s === 'datetime' ? 'date' : s === 'number' ? 'number' : s === 'text' || s === 'string' ? 'text' : s === 'relation' ? 'relation' : null
}
function propConfig(P, id) {
  if (!isObj(P)) return null
  const pr = colKind(id) === 'note' ? propName(id) : null
  for (const k of [id, pr && 'note.' + pr, pr]) if (k && own(P, k) && isObj(P[k])) return P[k]
  return null
}
// never offered as selects without config: names, prose, links, media
const NOT_SELECT = /^(title|name|aliases?|description|summary|notes?|comment|url|link|source|href|cover|image|banner|thumbnail|icon|base)$/i
const MAX_SELECT = 12, MAX_OPT_LEN = 40
const optText = v => typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : null
/**
 * A property column's field: {type, inferred, configured, options:[{value, color, count}]}.
 * type is the configured type, else the inferred one: select, multiselect, checkbox,
 * date, number, link, text (null for file.* and formula columns). Options come from the
 * configured list first, then every value seen, by frequency then name.
 */
export function propertyField(config, notes, id) {
  id = String(id)
  if (colKind(id) !== 'note') return { type: null, inferred: null, configured: false, options: [] }
  const pr = propName(id), pc = propConfig(config?.properties, id), cfg = normType(pc?.type)
  const counts = new Map(), n = { list: 0, str: 0, num: 0, bool: 0, date: 0, link: 0, other: 0 }
  let linkItems = false, wild = false
  const count = s => { if (!s) return; const c = counts.get(s); c ? c.count++ : counts.set(s, { value: s, count: 1 }) }
  for (const note of arr(notes)) {
    const v = prop(note, pr)
    if (isEmpty(v)) continue
    if (Array.isArray(v)) { n.list++; for (const x of v) { if (x instanceof Link) linkItems = true; else count(optText(x)) } continue }
    if (typeof v === 'string') {
      n.str++
      const s = v.trim()
      if (s.length > MAX_OPT_LEN || /\n/.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^www\./i.test(s)) wild = true
      count(s)
    } else if (typeof v === 'number') { n.num++; count(optText(v)) }
    else if (typeof v === 'boolean') n.bool++
    else if (v instanceof Date) n.date++
    else if (v instanceof Link) n.link++
    else n.other++
  }
  const scalars = n.num + n.bool + n.date + n.link + n.other
  let inferred
  if (n.list && !linkItems && n.list >= n.str && !scalars) inferred = 'multiselect'
  else if (n.list) inferred = linkItems ? 'link' : 'text'
  else if (n.str && !scalars && !wild && !NOT_SELECT.test(pr) && counts.size <= MAX_SELECT && n.str - counts.size >= 2) inferred = 'select'
  else {
    const top = [['text', n.str], ['number', n.num], ['checkbox', n.bool], ['date', n.date], ['link', n.link]].sort((a, b) => b[1] - a[1])[0]
    inferred = top[1] ? top[0] : 'text'
  }
  const type = cfg || inferred, opts = [], seen = new Set()
  if (type === 'select' || type === 'multiselect') {
    for (const o of arr(pc?.options)) {
      const value = optText(isObj(o) ? o.value ?? o.name : o)
      if (!value || seen.has(value)) continue
      seen.add(value)
      const color = isObj(o) && COLORS.includes(String(o.color).toLowerCase()) ? String(o.color).toLowerCase() : optionColor(value)
      opts.push({ value, color, count: counts.get(value)?.count || 0, configured: true })
    }
    const rest = [...counts.values()].filter(c => !seen.has(c.value)).sort((a, b) => b.count - a.count || coll.compare(a.value, b.value))
    for (const c of rest) opts.push({ value: c.value, color: optionColor(c.value), count: c.count, configured: false })
  }
  return { type, inferred, configured: !!cfg, options: opts, ...(type === 'relation' ? { database: pc?.database != null ? String(pc.database) : null } : {}) }
}

// ------------------------------------------------------------ relations and rollups
// A relation is a property holding links to pages of another database (Tasks: ["[[Write copy]]", "[[Design]]"]);
// its column's config says which database: properties: {note.Tasks: {type: relation, database: Tasks/Tasks.base}}.
// A rollup is a formula column over a relation, written in Obsidian's formula language so Obsidian computes
// it too; its config keeps what it was made from (properties: {formula.Hours: {rollup: {…}}}) for editing.
export const ROLLUPS = [
  ['show', 'Show values'], ['count', 'COUNT', 'pages'], ['counta', 'COUNTA', 'values'], ['unique', 'COUNTUNIQUE', 'different values'],
  ['sum', 'SUM'], ['average', 'AVERAGE'], ['min', 'MIN'], ['max', 'MAX'], ['checked', 'Checked'], ['percent', 'Percent checked'],
]
const ident = k => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !['note', 'file', 'formula', 'this', 'true', 'false', 'null', 'value', 'index', 'acc'].includes(k)
const jsq = k => '"' + String(k).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
/** the formula of a rollup {relation, property, fn}: property null means the related pages themselves */
export function rollupFormula({ relation, property, fn }) {
  const rel = 'list(' + (ident(relation) ? relation : 'note[' + jsq(relation) + ']') + ')'
  if (fn === 'count') return rel + '.length'
  const vals = property == null || property === '' ? rel
    : rel + '.map(value.asFile().properties' + (ident(property) ? '.' + property : '[' + jsq(property) + ']') + ')'
  const has = vals + '.filter(!value.isEmpty())', sum = has + '.reduce(acc + number(value), 0)'
  switch (fn) {
    case 'counta': return has + '.length'
    case 'unique': return has + '.unique().length'
    case 'sum': return sum
    case 'average': return 'if(' + has + '.length > 0, ' + sum + ' / ' + has + '.length)'
    case 'min': return has + '.sort()[0]'
    case 'max': return has + '.sort().reverse()[0]'
    case 'checked': return vals + '.filter(value == true).length'
    case 'percent': return 'if(' + rel + '.length > 0, (' + vals + '.filter(value == true).length / ' + rel + '.length * 100).round() + "%")'
    default: return has
  }
}
/** a formula column's rollup, when its formula is still the one made from it */
export function rollupOf(config, id) {
  const pc = propConfig(config?.properties, id), r = pc?.rollup, name = String(id).replace(/^formula\./, '')
  if (!isObj(r) || r.relation == null) return null
  const ru = { relation: String(r.relation), property: r.property == null ? null : String(r.property), fn: String(r.function ?? r.fn ?? 'show') }
  return String(config?.formulas?.[name] ?? '') === rollupFormula(ru) ? ru : null
}
// ------------------------------------------------------------ spreadsheet formulas
// A formula column typed the spreadsheet way: =Price * Qty, =DAYS(Due, Start), =IF(Done, "✓", "").
// Columns go by name ([Due date] when the name has spaces, or written out: Due date - Start). It's
// saved as the Obsidian formula it means (so Obsidian computes the same), with the text as typed
// kept beside it (`sheet` in the column's properties) for editing.
const SHEET_FN = ['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'ROUND', 'ROUNDUP', 'ROUNDDOWN', 'INT', 'ABS', 'IF', 'AND', 'OR', 'NOT',
  'TODAY', 'NOW', 'DAYS', 'DATEDIF', 'YEAR', 'MONTH', 'DAY', 'LEN', 'UPPER', 'LOWER', 'TRIM', 'CONCAT', 'CONCATENATE']
export const SHEET_FUNCTIONS = SHEET_FN
/**
 * "=DAYS(Due, Start)" -> {expr: "(date(note[\"Due\"]) - date(note[\"Start\"])).days"} or {error}.
 * cols: [{id, label}] the columns it may name (by label or property name, any case).
 */
export function sheetToExpr(text, cols) {
  let src = String(text ?? '').trim()
  if (src.startsWith('=')) src = src.slice(1)
  if (!src.trim()) return { error: 'Type a formula, like =Price * Qty.' }
  const fail = m => { throw new SyntaxError(m) }
  // tokens
  const T = []
  for (let i = 0; i < src.length;) {
    const c = src[i]
    if (/\s/.test(c)) { i++; continue }
    if (c === '"') { let j = i + 1, out = ''; for (; j < src.length; j++) { if (src[j] === '"') { if (src[j + 1] === '"') { out += '"'; j++; continue } break } out += src[j] } if (j >= src.length) fail('A text in quotes isn’t closed.'); T.push({ t: 'str', v: out }); i = j + 1; continue }
    if (c === '[') { const j = src.indexOf(']', i); if (j < 0) fail('A [column name] isn’t closed.'); T.push({ t: 'name', v: src.slice(i + 1, j).trim(), br: true }); i = j + 1; continue }
    const two = src.slice(i, i + 2)
    if (['<=', '>=', '<>'].includes(two)) { T.push({ t: 'op', v: two }); i += 2; continue }
    if ('+-*/&=<>(),;%'.includes(c)) { T.push({ t: 'op', v: c === ';' ? ',' : c }); i++; continue }
    if (c === '^') fail('^ isn’t supported here: multiply instead (x * x).')
    const num = /^\d+(?:[.,]\d+)?/.exec(src.slice(i))
    if (num && !/[\p{L}_]/u.test(src[i + num[0].length] || '')) { T.push({ t: 'num', v: +num[0].replace(',', '.') }); i += num[0].length; continue }
    // a name: words and the spaces between them, up to an operator
    const m = /^[\p{L}\p{N}_.'’][\p{L}\p{N}_.'’ ]*/u.exec(src.slice(i))
    if (!m) fail(`“${c}” can’t be used here.`)
    T.push({ t: 'name', v: m[0].trim() }); i += m[0].length
  }
  let k = 0
  const peek = v => T[k] && T[k].t === 'op' && T[k].v === v, take = v => peek(v) && ++k
  const need = (v, m) => take(v) || fail(m)
  const P = x => /^[\w."[\]()]+$/.test(x) ? x : '(' + x + ')'
  const col = name => {
    const l = name.toLowerCase(), bare = id => String(id).replace(/^(note|formula)\./, '').toLowerCase()
    const c = cols.find(c => String(c.label ?? '').toLowerCase() === l) || cols.find(c => String(c.id).toLowerCase() === l || bare(c.id) === l)
    if (!c) fail(`There’s no column called “${name}”.`)
    const id = String(c.id)
    if (id === 'file.name') return 'file.basename'
    if (id.startsWith('file.')) return id
    if (id.startsWith('formula.')) return 'formula[' + JSON.stringify(id.slice(8)) + ']'
    return 'note[' + JSON.stringify(id.replace(/^note\./, '')) + ']'
  }
  const list = a => '[' + a.join(', ') + '].filter(!value.isEmpty())'
  const sum = a => list(a) + '.reduce(acc + number(value), 0)'
  const digits = (a, fn) => {
    const n = a[1] == null ? 0 : +a[1]
    if (!Number.isInteger(n) || n < 0 || n > 10) fail(fn + '’s number of digits must be a whole number from 0 to 10.')
    return n
  }
  const call = (fn, a) => {
    const want = (lo, hi = lo) => { if (a.length < lo || a.length > hi) fail(`${fn} takes ${lo === hi ? lo : lo + ' to ' + hi} value${hi === 1 ? '' : 's'}.`) }
    switch (fn) {
      case 'SUM': want(1, 99); return sum(a)
      case 'AVERAGE': want(1, 99); return 'if(' + list(a) + '.length > 0, ' + sum(a) + ' / ' + list(a) + '.length)'
      case 'COUNT': want(1, 99); return list(a) + '.length'
      case 'MIN': want(1, 99); return 'min(' + a.join(', ') + ')'
      case 'MAX': want(1, 99); return 'max(' + a.join(', ') + ')'
      case 'ROUND': want(1, 2); return 'number(' + a[0] + ').round(' + digits(a, fn) + ')'
      case 'ROUNDUP': case 'ROUNDDOWN': {
        want(1, 2); const n = digits(a, fn), m = fn === 'ROUNDUP' ? 'ceil' : 'floor'
        return n ? '(number(' + a[0] + ') * ' + 10 ** n + ').' + m + '() / ' + 10 ** n : 'number(' + a[0] + ').' + m + '()'
      }
      case 'INT': want(1); return 'number(' + a[0] + ').floor()'
      case 'ABS': want(1); return 'number(' + a[0] + ').abs()'
      case 'IF': want(2, 3); return 'if(' + a.join(', ') + ')'
      case 'AND': want(1, 99); return a.map(P).join(' && ')
      case 'OR': want(1, 99); return a.map(P).join(' || ')
      case 'NOT': want(1); return '!' + P(a[0])
      case 'TODAY': want(0); return 'today()'
      case 'NOW': want(0); return 'now()'
      case 'DAYS': want(2); return '(date(' + a[0] + ') - date(' + a[1] + ')).days'
      case 'DATEDIF': {
        want(3); if (!/^"d"$/i.test(a[2])) fail('DATEDIF works in days here: =DATEDIF(Start, End, "d"), or use DAYS(End, Start).')
        return '(date(' + a[1] + ') - date(' + a[0] + ')).days'
      }
      case 'YEAR': case 'MONTH': case 'DAY': want(1); return 'date(' + a[0] + ').' + fn.toLowerCase()
      case 'LEN': want(1); return P(a[0]) + '.toString().length'
      case 'UPPER': case 'LOWER': case 'TRIM': want(1); return P(a[0]) + '.toString().' + fn.toLowerCase() + '()'
      case 'CONCAT': case 'CONCATENATE': want(1, 99); return a.map(x => P(x) + '.toString()').join(' + ')
    }
    fail(`${fn}() isn’t a function here. You can use ${SHEET_FN.join(', ')}.`)
  }
  // expr := cmp; cmp := cat (op cat)*; cat := add (& add)*; add := mul (+|- mul)*; mul := un (*|/ un)*
  const CMP = { '=': '==', '<>': '!=', '<': '<', '>': '>', '<=': '<=', '>=': '>=' }
  function expr() {
    let x = cat()
    while (T[k]?.t === 'op' && CMP[T[k].v]) { const op = CMP[T[k++].v]; x = P(x) + ' ' + op + ' ' + P(cat()) }
    return x
  }
  function cat() { let x = add(); while (take('&')) x = P(x) + '.toString() + ' + P(add()) + '.toString()'; return x }
  function add() { let x = mul(); for (;;) { if (take('+')) x = x + ' + ' + P(mul()); else if (take('-')) x = x + ' - ' + P(mul()); else return x } }
  function mul() { let x = un(); for (;;) { if (take('*')) x = P(x) + ' * ' + P(un()); else if (take('/')) x = P(x) + ' / ' + P(un()); else return x } }
  function un() { if (take('-')) return '-' + P(un()); if (take('+')) return un(); let x = prim(); if (take('%')) x = P(x) + ' / 100'; return x }
  function prim() {
    const t = T[k]
    if (!t) fail('The formula ends too early.')
    if (take('(')) { const x = expr(); need(')', 'A “(” isn’t closed.'); return '(' + x + ')' }
    if (t.t === 'num') { k++; return String(t.v) }
    if (t.t === 'str') { k++; return JSON.stringify(t.v) }
    if (t.t === 'name') {
      k++
      const up = t.v.toUpperCase()
      if (!t.br && peek('(')) {
        k++; const a = []
        if (!take(')')) { do a.push(expr()); while (take(',')); need(')', `${up}( isn’t closed.`) }
        return call(up, a)
      }
      if (!t.br && (up === 'TRUE' || up === 'FALSE')) return up.toLowerCase()
      return col(t.v)
    }
    fail(`“${t.v}” can’t be used here.`)
  }
  try {
    const out = expr()
    if (k < T.length) fail(`Something after “${src.slice(0, 30)}…” doesn’t fit: check for a missing operator or comma.`)
    return { expr: out }
  } catch (e) { return { error: e.message } }
}
/** the spreadsheet text a formula column was typed as, if it still means its formula */
export function sheetOf(config, id) {
  const pc = propConfig(config?.properties, id), sh = pc?.sheet, name = String(id).replace(/^formula\./, '')
  return typeof sh === 'string' && config?.formulas?.[name] != null ? sh : null
}

// ------------------------------------------------------------ saved formulas
// A property column turned into a formula keeps being a property: Burrow works its value out and
// writes it into each page (days: 14), so Obsidian and anything else reading the files see it.
// The base says how: properties: { days: { computed: '<formula>', sheet: '=DAYS(End, Start)' } }.
/** the saved-formula columns of a base: [{key, expr, sheet}] */
export function computedCols(config) {
  const P = isObj(config?.properties) ? config.properties : {}
  return Object.entries(P).filter(([id, pc]) => isObj(pc) && typeof pc.computed === 'string' && pc.computed.trim() && !/^(file|formula)\./.test(id))
    .map(([id, pc]) => ({ key: id.replace(/^note\./, ''), expr: pc.computed, sheet: typeof pc.sheet === 'string' ? pc.sheet : null }))
}
/** a saved formula's value as it goes in front matter (fmSet): number, boolean, text, list or null */
export function fmValueOf(v) {
  if (isEmpty(v)) return null
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : null
  if (typeof v === 'boolean') return v
  if (Array.isArray(v)) { const a = v.map(fmValueOf).filter(x => x != null).map(String); return a.length ? a : null }
  if (v instanceof Link) return '[[' + v.target + ']]'
  return formatValue(v).text
}
/**
 * What saved formulas need written: [{path, set: {key: fmValue}}] for the rows (`only`: some paths)
 * whose value differs from what the page has. notes: the database's rows; opts as evaluate's.
 */
export function computeUpdates(config, notes, opts = {}, only = null) {
  const C = computedCols(config)
  if (!C.length) return []
  const want = only ? new Set(only) : null, out = []
  for (const n of notes) {
    if (want && !want.has(n.path)) continue
    const set = {}
    for (const c of C) {
      const now = fmValueOf(n.props?.[c.key]), r = evaluate(c.expr, n, { ...opts, formulas: config?.formulas, notes: opts.notes ?? notes })
      if (r.errors.length) continue // a broken formula leaves the pages' last values alone
      const next = fmValueOf(r.value)
      // (no result yet: the property is still in the page, empty)
      if (JSON.stringify(next) !== JSON.stringify(now) || !own(n.props ?? {}, c.key)) set[c.key] = next
    }
    if (Object.keys(set).length) out.push({ path: n.path, set })
  }
  return out
}

// ------------------------------------------------------------ totals (a view's `summaries`)
// Under a table, each column can show one total, saved in the view as Obsidian does:
// summaries: { price: Sum, due: Earliest }.
export const SUMMARIES = {
  number: ['Sum', 'Average', 'Median', 'Min', 'Max', 'Range'],
  date: ['Earliest', 'Latest', 'Range'],
  checkbox: ['Checked', 'Unchecked'],
  any: ['Filled', 'Empty', 'Unique'],
}
/** the total `name` of a column's values: a number, a date, or text ("12 days") */
export function summarize(name, values) {
  const vs = values.map(v => Array.isArray(v) && v.length === 1 ? v[0] : v)
  const filled = vs.filter(v => !isEmpty(v))
  const nums = filled.map(v => typeof v === 'number' ? v : typeof v === 'string' && v.trim() && !isNaN(+v) ? +v : v instanceof Dur ? v.total / DAY : null).filter(x => x != null && Number.isFinite(x))
  const dates = filled.filter(v => v instanceof Date && !isNaN(v)).map(v => +v)
  const r6 = x => Math.round(x * 1e6) / 1e6
  switch (name) {
    case 'Sum': return r6(nums.reduce((a, b) => a + b, 0))
    case 'Average': return nums.length ? r6(nums.reduce((a, b) => a + b, 0) / nums.length) : null
    case 'Median': { if (!nums.length) return null; const s = [...nums].sort((a, b) => a - b), m = s.length >> 1; return r6(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) }
    case 'Min': return nums.length ? Math.min(...nums) : null
    case 'Max': return nums.length ? Math.max(...nums) : null
    case 'Range':
      if (dates.length) { const d = Math.round((Math.max(...dates) - Math.min(...dates)) / DAY); return d + (d === 1 ? ' day' : ' days') }
      return nums.length ? r6(Math.max(...nums) - Math.min(...nums)) : null
    case 'Earliest': return dates.length ? filled.find(v => v instanceof Date && +v === Math.min(...dates)) : null
    case 'Latest': return dates.length ? filled.find(v => v instanceof Date && +v === Math.max(...dates)) : null
    case 'Checked': return vs.filter(v => v === true).length
    case 'Unchecked': return vs.filter(v => v !== true).length
    case 'Filled': return filled.length
    case 'Empty': return vs.length - filled.length
    case 'Unique': return new Set(filled.map(v => formatValue(v).text)).size
  }
  return null
}

/** the pages a relation to `base` can point at: the database's rows */
export const relationRows = (base, notes) => {
  const dir = String(base || '').includes('/') ? base.slice(0, base.lastIndexOf('/')) : ''
  return arr(notes).filter(n => /\.md$/i.test(n.path) && (!dir || n.path.startsWith(dir + '/')) && dbRow(base, n.path))
}

// ------------------------------------------------------------ views
const VIEW_TYPES = new Set(['table', 'cards', 'list'])
function testFilter(f, cx) {
  if (f == null) return true
  if (Array.isArray(f)) return f.every(x => testFilter(x, cx))
  if (isObj(f)) {
    if (own(f, 'and')) return arr(f.and).every(x => testFilter(x, cx))
    if (own(f, 'or')) return arr(f.or).some(x => testFilter(x, cx))
    if (own(f, 'not')) return !arr(f.not).some(x => testFilter(x, cx))
    err(cx, 'Filter groups must use "and", "or" or "not"')
    return false
  }
  return truthy(evalSrc(String(f), cx, `filter "${f}"`))
}
const propName = id => { const m = /^note\[(["'])(.*)\1\]$/.exec(id) || /^note\.(.+)$/.exec(id); return m ? m[2] ?? m[1] : id }
const colKind = id => /^file\./.test(id) ? 'file' : /^formula\./.test(id) ? 'formula' : 'note'
function colValue(id, cx) {
  const k = colKind(id)
  return k === 'file' ? fileField(cx.note, id.slice(5), cx) : k === 'formula' ? formula(id.slice(8), cx) : prop(cx.note, propName(id))
}
const FILE_LABEL = { 'file.name': 'Name', 'file.basename': 'Name', 'file.path': 'Path', 'file.folder': 'Folder', 'file.ext': 'Extension', 'file.size': 'Size', 'file.ctime': 'Created', 'file.mtime': 'Modified', 'file.tags': 'Tags', 'file.links': 'Links' }
function column(id, P) {
  const kind = colKind(id), pr = kind === 'note' ? propName(id) : null
  const d = [id, pr && 'note.' + pr, pr].map(k => k && own(P, k) && isObj(P[k]) ? P[k].displayName : null).find(x => x != null)
  return { id, label: d != null ? String(d) : kind === 'file' ? FILE_LABEL[id] ?? id.slice(5) : kind === 'formula' ? id.slice(8) : pr, kind, prop: pr, editable: kind === 'note' }
}
function sortCmp(a, b, dir) {
  const ea = isEmpty(a), eb = isEmpty(b)
  if (ea || eb) return ea && eb ? 0 : ea ? 1 : -1
  const c = cmp(Array.isArray(a) ? str(a) : a, Array.isArray(b) ? str(b) : b)
  return dir * (c ?? (coll.compare(typeName(a), typeName(b)) || coll.compare(str(a), str(b))))
}
const viewList = config => (Array.isArray(config?.views) && config.views.length ? config.views : [{ type: 'table', name: 'Table' }]).map(v => isObj(v) ? v : {})
function pickView(config, name) {
  const views = viewList(config), names = views.map((v, i) => v.name != null ? String(v.name) : `View ${i + 1}`)
  let i = typeof name === 'number' ? name : names.indexOf(name)
  if (!(i >= 0 && i < views.length)) i = 0
  return { views, names, i, V: views[i] }
}
function attachPaths(v, cx) {
  for (const l of arr(v)) if (l instanceof Link && !l.path) l.path = linkPath(l, cx)
  return v
}
/** run one view: see the contract for the result shape */
// A base in a folder of its own name (Projects/Projects.base) is that folder's database. Of the notes
// inside the folder, its rows are the pages directly in it and the main page of a row that has pages
// inside it (Projects/Idea/Idea.md); anything deeper belongs to those rows, or to a database nested
// in it. Notes elsewhere are up to the filters. (Obsidian, without this rule, lists them all.) The
// pages in the base's Templates folder (its New ▾ templates) are never rows.
/** whether a base is its folder's database (Projects/Projects.base): every page in it is a row */
export const isFolderDb = base => { const p = String(base || '').split('/'); return p.length > 1 && p.at(-1).replace(/\.base$/i, '') === p.at(-2) }
export function dbRow(base, note) {
  base = String(base || ''); note = String(note || '')
  const i = base.lastIndexOf('/'), dir = i < 0 ? '' : base.slice(0, i)
  if (note.startsWith(dir ? dir + '/Templates/' : 'Templates/')) return false
  if (i < 0) return true
  const name = base.slice(i + 1).replace(/\.base$/i, '')
  if (dir.slice(dir.lastIndexOf('/') + 1) !== name || !note.startsWith(dir + '/')) return true
  const rest = note.slice(dir.length + 1), j = rest.indexOf('/')
  return j < 0 || rest.slice(j + 1) === rest.slice(0, j) + '.md'
}
export function runView(config, notes, opts = {}) {
  config = isObj(config) ? config : {}
  notes = arr(notes)
  const { views, names, i: vi, V } = pickView(config, opts.viewName), base = context(config, notes, opts)
  // prefiltered: the rows were already filtered for this view (shared pages, /api/base-rows)
  const rows = [], seen = [], pre = !!opts.prefiltered
  for (const note of notes) {
    const cx = { ...base, note, fc: new Map(), fs: [] }
    if (!pre && (!dbRow(opts.basePath, note.path) || !testFilter(config.filters, cx))) continue
    seen.push(note)
    if (pre || testFilter(V.filters, cx)) rows.push(cx)
  }
  // front matter keys of the notes the base sees, most used first (for adding columns)
  const kc = new Map()
  for (const n of seen) for (const k of Object.keys(n.props)) kc.set(k, (kc.get(k) || 0) + 1)
  const propKeys = [...kc].sort((a, b) => b[1] - a[1] || coll.compare(a[0], b[0])).map(x => x[0])
  const fields = new Map(), field = id => fields.get(id) ?? fields.set(id, propertyField(config, seen, id)).get(id)
  const sort = arr(V.sort).map(s => typeof s === 'string' ? { property: s } : s).filter(s => isObj(s) && s.property != null)
    .map(s => ({ property: String(s.property), direction: /^desc/i.test(s.direction) ? 'DESC' : 'ASC' }))
  const keyed = rows.map((cx, i) => ({ cx, i, k: sort.map(s => colValue(s.property, cx)) }))
  keyed.sort((a, b) => { for (let j = 0; j < sort.length; j++) { const c = sortCmp(a.k[j], b.k[j], sort[j].direction === 'DESC' ? -1 : 1); if (c) return c } return a.i - b.i })
  const limit = typeof V.limit === 'number' && V.limit > 0 ? Math.floor(V.limit) : null, shown = limit ? keyed.slice(0, limit) : keyed
  let ids = arr(V.order).map(String)
  if (!ids.length) ids = Object.keys(isObj(config.properties) ? config.properties : {})
  if (!ids.length) ids = ['file.name']
  const image = V.image != null ? String(V.image) : null, cellIds = image && !ids.includes(image) ? [...ids, image] : ids
  const mk = ({ cx }) => ({ path: cx.note.path, ...(cx.note.id != null ? { id: cx.note.id } : {}), cells: Object.fromEntries(cellIds.map(id => {
    if (id === 'file.name') { const l = new Link(cx.note.path, cx.note.file.basename); l.path = cx.note.path; return [id, l] }
    return [id, attachPaths(colValue(id, cx), cx)]
  })) })
  const g = isObj(V.groupBy) ? V.groupBy : typeof V.groupBy === 'string' ? { property: V.groupBy } : null
  let groups, groupBy = null
  if (g && g.property != null) {
    groupBy = { property: String(g.property), direction: /^desc/i.test(g.direction) ? 'DESC' : 'ASC' }
    const m = new Map()
    for (const r of shown) {
      const v = attachPaths(colValue(groupBy.property, r.cx), r.cx)
      const k = isEmpty(v) ? '' : v instanceof Link ? linkKey(v, r.cx) : v instanceof Date ? 'd:' + +v : typeName(v) + ':' + str(v).toLowerCase()
      if (!m.has(k)) m.set(k, { key: k, value: isEmpty(v) ? null : v, rows: [] })
      m.get(k).rows.push(mk(r))
    }
    groups = [...m.values()].sort((a, b) => sortCmp(a.value, b.value, groupBy.direction === 'DESC' ? -1 : 1)).map(x => ({ key: x.key, label: str(x.value), value: x.value, rows: x.rows }))
  } else groups = [{ key: null, label: '', value: null, rows: shown.map(mk) }]
  return {
    views: views.map((v, i) => ({ name: names[i], type: VIEW_TYPES.has(v.type) ? v.type : 'table' })),
    view: { index: vi, name: names[vi], type: VIEW_TYPES.has(V.type) ? V.type : 'table', columns: ids.map(id => ({ ...column(id, config.properties), field: field(id) })), groups, total: rows.length, shown: shown.length, limit, image, sort, groupBy, groupField: groupBy ? field(groupBy.property) : null, cardSize: V.cardSize ?? null, columnSize: isObj(V.columnSize) ? V.columnSize : null, summaries: isObj(V.summaries) ? V.summaries : null, width: V.width === 'fit' || V.width === 'extra' ? V.width : null, propKeys, rowPaths: seen.map(n => n.path), hasOrder: Array.isArray(V.order) && V.order.length > 0 },
    errors: [...base.errs],
  }
}

/** a value -> {text, kind, links?, items?} for display */
export function formatValue(v) {
  if (isEmpty(v)) return { text: '', kind: 'empty' }
  if (typeof v === 'boolean') return { text: String(v), kind: 'bool' }
  if (typeof v === 'number') return { text: Number.isFinite(v) ? String(Math.round(v * 1e6) / 1e6) : String(v), kind: 'number' }
  if (v instanceof Date) return isNaN(v) ? { text: '', kind: 'empty' } : { text: fmtDate(v, v.dateOnly ? 'YYYY-MM-DD' : 'YYYY-MM-DD HH:mm'), kind: 'date' }
  if (v instanceof Link) return { text: v.text, kind: 'link', links: [{ text: v.text, target: v.target, path: v.path }] }
  if (v instanceof Dur) return { text: fmtDur(v), kind: 'text' }
  if (Array.isArray(v)) { const items = v.map(formatValue).filter(x => x.kind !== 'empty'); return { text: items.map(x => x.text).join(', '), kind: 'list', items, links: items.flatMap(x => x.links || []) } }
  if (isObj(v)) return { text: JSON.stringify(v), kind: 'text' }
  return { text: String(v), kind: 'text' }
}

// ------------------------------------------------------------ new rows
const yq = s => { s = String(s); return /^[\p{L}_][\p{L}\p{N} _./()-]*$/u.test(s) && !/\s$/.test(s) && !/^(true|false|null|yes|no|on|off)$/i.test(s) ? s : JSON.stringify(s) }
const yval = v => typeof v === 'string' ? yq(v) : v == null ? 'null' : String(v)
/** properties a new note needs to pass the view's equality filters: {key: yamlValueText} */
export function newNoteProps(config, viewName, thisPath) {
  const out = {}, { V } = pickView(isObj(config) ? config : {}, viewName)
  const wiki = t => JSON.stringify(`[[${t}]]`)
  const selfLink = () => thisPath ? wiki(String(thisPath).split('/').pop().replace(/\.md$/i, '')) : null
  const isId = (n, name) => n?.t === 'id' && n.name === name
  const propOf = n => n.t === 'id' && !['note', 'file', 'formula', 'this'].includes(n.name) ? n.name
    : n.t === 'mem' && isId(n.o, 'note') ? n.name : n.t === 'idx' && isId(n.o, 'note') && n.i.t === 'lit' ? String(n.i.v) : null
  const yamlOf = n => {
    if (n.t === 'lit') return n.v == null ? null : yval(n.v)
    if (n.t === 'call' && isId(n.f, 'link') && n.args[0]?.t === 'lit') return wiki(new Link(String(n.args[0].v)).target + (n.args[1]?.t === 'lit' ? '|' + n.args[1].v : ''))
    if (isId(n, 'this') || (n.t === 'mem' && isId(n.o, 'this') && n.name === 'file') || (n.t === 'call' && n.f.t === 'mem' && n.f.name === 'asLink' && n.f.o.t === 'mem' && isId(n.f.o.o, 'this'))) return selfLink()
    if (n.t === 'arr' && n.items.every(x => x.t === 'lit')) return '[' + n.items.map(x => yval(x.v)).join(', ') + ']'
    return null
  }
  const conj = n => {
    if (n.t === 'bin' && n.op === '&&') { conj(n.a); conj(n.b); return }
    if (n.t === 'bin' && n.op === '==') {
      let k = propOf(n.a), v = n.b
      if (k == null) { k = propOf(n.b); v = n.a }
      const y = k != null ? yamlOf(v) : null
      if (y != null) out[k] = y
      return
    }
    if (propOf(n) != null) { out[propOf(n)] = 'true'; return }
    if (n.t === 'un' && n.op === '!' && propOf(n.a) != null) { out[propOf(n.a)] = 'false'; return }
    if (n.t === 'call' && n.f.t === 'mem') {
      const lits = n.args.filter(x => x.t === 'lit' && x.v != null).map(x => yval(String(x.v).replace(/^#/, '')))
      if (n.f.name === 'hasTag' && isId(n.f.o, 'file') && lits.length) out.tags = '[' + lits.slice(0, 1).join(', ') + ']'
      const k = propOf(n.f.o)
      if (n.f.name === 'contains' && k != null && n.args[0]) { const y = yamlOf(n.args[0]); if (y != null) out[k] = '[' + y + ']' }
    }
  }
  const visit = f => {
    if (Array.isArray(f)) f.forEach(visit)
    else if (isObj(f)) { if (own(f, 'and')) visit(arr(f.and)) }
    else if (f != null) { const c = compile(String(f)); if (c.ast) conj(c.ast) }
  }
  visit(config?.filters)
  visit(V.filters)
  return out
}

// ------------------------------------------------------------ editing
function emit(key, v, ind, off = 2) {
  const head = ' '.repeat(ind) + yqKey(key) + ':'
  if (Array.isArray(v)) return v.length ? [head, ...v.flatMap(x => emitItem(x, ind + off))] : [head + ' []']
  if (isObj(v)) { const ks = Object.keys(v); return ks.length ? [head, ...ks.flatMap(k => emit(k, v[k], ind + 2))] : [head + ' {}'] }
  return [head + (v == null ? '' : ' ' + yval(v))]
}
const yqKey = k => /^[^\s#'"[\]{},&*!|>%@`-][^:#]*$/.test(k) && !/\s$/.test(k) ? k : JSON.stringify(k)
function emitItem(x, ind) {
  const sp = ' '.repeat(ind)
  if (isObj(x) && Object.keys(x).length) { const ls = Object.keys(x).flatMap(k => emit(k, x[k], ind + 2)); ls[0] = sp + '- ' + ls[0].slice(ind + 2); return ls }
  if (Array.isArray(x)) return [sp + '- [' + x.map(yval).join(', ') + ']']
  return [sp + '- ' + yval(x)]
}
/**
 * Line-preserving edit of .base text. edit is one of
 *   {type:'sort', view, sort:[{property, direction}]}   (empty list removes it)
 *   {type:'order', view, order:[ids]}
 *   {type:'view-rename', view, name}
 *   {type:'view-add', view:{type, name, order?, ...}}
 *   {type:'set', view, key, value}                      (value null removes it)
 *   {type:'property', id, key, value}                   (properties[id][key]; null removes it)
 *   {type:'view-delete', view}                          (never the last view)
 *   {type:'view-move', view, to}                        (to: the new index)
 *   {type:'view-duplicate', view, name}                 (the copy goes right after it)
 * `view` is a view name or index. Unchanged values return the text as is.
 */
// ------------------------------------------------------------ renaming a property
const NS_IDS = new Set(['note', 'file', 'formula', 'this'])
const isIdent = s => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(s) && !NS_IDS.has(s) && !['true', 'false', 'null'].includes(s)
/** an expression with note property `from` renamed `to` (bare `from`, `note.from` and `note["from"]`) */
export function renameInExpr(src, from, to) {
  src = String(src ?? '')
  if (from === to || NS_IDS.has(from)) return src
  let T
  try { T = lex(src) } catch { return src }
  const ref = isIdent(to) ? to : `note[${JSON.stringify(to)}]`, noteRef = isIdent(to) ? 'note.' + to : `note[${JSON.stringify(to)}]`
  const isOp = (t, v) => t && t.k === 'op' && t.v === v
  const edits = []
  T.forEach((t, i) => {
    const a = T[i - 1], b = T[i - 2]
    if (t.k === 'id' && t.v === from) {
      if (isOp(a, '.')) { if (b?.k === 'id' && b.v === 'note' && !isOp(T[i - 3], '.')) edits.push([b.at, t.at + from.length, noteRef]) }
      else if (!isOp(T[i + 1], '(')) edits.push([t.at, t.at + from.length, ref])
    } else if (t.k === 'str' && t.v === from && isOp(a, '[') && b?.k === 'id' && b.v === 'note' && isOp(T[i + 1], ']')) {
      edits.push([b.at, T[i + 1].at + 1, noteRef])
    }
  })
  for (const [x, y, r] of edits.reverse()) src = src.slice(0, x) + r + src.slice(y)
  return src
}
/**
 * A base with note property `from` renamed `to` everywhere it's used: its property settings, every
 * view's columns, sort, grouping, card image and column widths, and the filters and formulas. Only
 * the top-level entries that change are rewritten.
 */
export function renamePropInBase(text, from, to) {
  text = String(text ?? '')
  const { doc } = yaml(text)
  if (!doc || doc.k !== 'map' || from === to || !from || !to) return text
  const C = doc.v, id = x => x === from ? to : x === 'note.' + from ? 'note.' + to : x
  const ex = f => Array.isArray(f) ? f.map(ex) : isObj(f) ? Object.fromEntries(Object.entries(f).map(([k, v]) => [k, ex(v)])) : typeof f === 'string' ? renameInExpr(f, from, to) : f
  const next = {}
  // its settings move to the new name, without its old display name (the name is now its own);
  // a rollup over it as a relation follows
  const prop = v => {
    if (!isObj(v)) return v
    const w = { ...v }
    if (typeof v.computed === 'string') w.computed = renameInExpr(v.computed, from, to)
    if (isObj(v.rollup) && (v.rollup.relation === from || v.rollup.relation === 'note.' + from)) w.rollup = { ...v.rollup, relation: id(v.rollup.relation) }
    return w
  }
  if (isObj(C.properties)) next.properties = Object.fromEntries(Object.entries(C.properties).map(([k, v]) => {
    if (id(k) === k || own(C.properties, id(k))) return [k, prop(v)]
    const w = prop(v)
    if (isObj(w)) delete w.displayName
    return [id(k), isObj(w) && !Object.keys(w).length ? null : w]
  }).filter(([, v]) => v !== null))
  if (C.filters != null) next.filters = ex(C.filters)
  if (isObj(C.formulas)) next.formulas = Object.fromEntries(Object.entries(C.formulas).map(([k, v]) => [k, typeof v === 'string' ? renameInExpr(v, from, to) : v]))
  if (Array.isArray(C.views)) next.views = C.views.map(v => {
    if (!isObj(v)) return v
    const w = { ...v }
    if (Array.isArray(v.order)) w.order = v.order.map(x => typeof x === 'string' ? id(x) : x)
    if (v.sort != null) w.sort = arr(v.sort).map(x => typeof x === 'string' ? id(x) : isObj(x) && typeof x.property === 'string' ? { ...x, property: id(x.property) } : x)
    if (isObj(v.groupBy) && typeof v.groupBy.property === 'string') w.groupBy = { ...v.groupBy, property: id(v.groupBy.property) }
    else if (typeof v.groupBy === 'string') w.groupBy = id(v.groupBy)
    if (typeof v.image === 'string') w.image = id(v.image)
    if (isObj(v.columnSize)) w.columnSize = Object.fromEntries(Object.entries(v.columnSize).map(([k, n]) => [id(k), n]))
    if (isObj(v.summaries)) w.summaries = Object.fromEntries(Object.entries(v.summaries).map(([k, n]) => [id(k), n]))
    if (v.filters != null) w.filters = ex(v.filters)
    return w
  })
  return rewriteEntries(text, doc, next)
}
// the top-level entries of a base whose value in `next` differs, rewritten (undefined removes one)
function rewriteEntries(text, doc, next) {
  const C = doc.v, cr = /\r\n/.test(text) ? '\r' : '', L = text.split('\n')
  const changed = doc.entries.filter(e => own(next, e.key) && JSON.stringify(next[e.key]) !== JSON.stringify(C[e.key])).sort((a, b) => b.line - a.line)
  for (const e of changed) {
    const lines = next[e.key] === undefined ? [] : emit(e.key, next[e.key], e.ind).map(l => l + cr)
    const last = e.end >= L.length && !/\r$/.test(L.at(-1) ?? '')
    if (last && lines.length) lines[lines.length - 1] = lines.at(-1).replace(/\r$/, '')
    L.splice(e.line, e.end - e.line, ...lines)
  }
  return L.join('\n')
}
/**
 * A base with note property `key` deleted: its settings, and its place in every view's columns,
 * sort, grouping, card image and column widths. Filters and formulas that use it are left as they
 * are (they then see it as empty); `propUses` tells whether there are any.
 */
export function removePropFromBase(text, key) {
  text = String(text ?? '')
  const { doc } = yaml(text)
  if (!doc || doc.k !== 'map' || !key) return text
  return dropColumn(text, doc, x => x === key || x === 'note.' + key)
}
/** A base with formula column `name` deleted: the formula, its settings, and its place in every view. */
export function removeFormulaFromBase(text, name) {
  text = String(text ?? '')
  const { doc } = yaml(text)
  if (!doc || doc.k !== 'map' || !name) return text
  return dropColumn(text, doc, x => x === 'formula.' + name, name)
}
function dropColumn(text, doc, is, formula = null) {
  const C = doc.v, next = {}
  if (formula != null && isObj(C.formulas)) {
    const F = Object.fromEntries(Object.entries(C.formulas).filter(([k]) => k !== formula))
    next.formulas = Object.keys(F).length ? F : undefined
  }
  if (isObj(C.properties)) {
    const P = Object.fromEntries(Object.entries(C.properties).filter(([k]) => !is(k)))
    next.properties = Object.keys(P).length ? P : undefined
  }
  if (Array.isArray(C.views)) next.views = C.views.map(v => {
    if (!isObj(v)) return v
    const w = { ...v }
    if (Array.isArray(v.order)) w.order = v.order.filter(x => typeof x !== 'string' || !is(x))
    if (v.sort != null) { const s = arr(v.sort).filter(x => !is(typeof x === 'string' ? x : isObj(x) ? x.property : null)); if (s.length) w.sort = s; else delete w.sort }
    if ((isObj(v.groupBy) && is(v.groupBy.property)) || (typeof v.groupBy === 'string' && is(v.groupBy))) delete w.groupBy
    if (typeof v.image === 'string' && is(v.image)) delete w.image
    if (isObj(v.columnSize)) { const z = Object.fromEntries(Object.entries(v.columnSize).filter(([k]) => !is(k))); if (Object.keys(z).length) w.columnSize = z; else delete w.columnSize }
    if (isObj(v.summaries)) { const z = Object.fromEntries(Object.entries(v.summaries).filter(([k]) => !is(k))); if (Object.keys(z).length) w.summaries = z; else delete w.summaries }
    return w
  })
  return rewriteEntries(text, doc, next)
}
/** whether a base's filters or formulas use note property `key` */
export function propUses(text, key) {
  const C = yaml(String(text ?? '')).doc?.v
  if (!isObj(C)) return false
  const srcs = []
  const walk = f => Array.isArray(f) ? f.forEach(walk) : isObj(f) ? Object.values(f).forEach(walk) : typeof f === 'string' && srcs.push(f)
  walk(C.filters)
  if (Array.isArray(C.views)) C.views.forEach(v => isObj(v) && walk(v.filters))
  if (isObj(C.formulas)) Object.values(C.formulas).forEach(walk)
  if (isObj(C.properties)) Object.values(C.properties).forEach(v => isObj(v) && walk(v.computed))
  return srcs.some(s => renameInExpr(s, key, key + '\u0001') !== s)
}

export function editBase(text, edit) {
  text = String(text ?? '')
  const { doc } = yaml(text), L = text.split('\n'), cr = /\r\n/.test(text) ? '\r' : ''
  const splice = (at, del, add) => {
    const atEnd = at + del >= L.length && !/\r$/.test(L.at(-1))
    if (at >= L.length && L.length && L.at(-1) !== '') L[L.length - 1] += cr
    const lines = add.map(l => l + cr)
    if (atEnd && lines.length && at + del >= L.length) lines[lines.length - 1] = lines.at(-1).replace(/\r$/, '')
    L.splice(at, del, ...lines)
    return L.join('\n')
  }
  if (!edit || (doc && doc.k !== 'map')) return text
  const ve = doc?.entries.find(e => e.key === 'views'), items = ve?.node?.k === 'list' ? ve.node.items : null
  if (edit.type === 'property') return editProperty(text, doc, ve, splice, edit, L)
  if (edit.type === 'formula') return editFormula(doc, ve, splice, edit, L)
  if (edit.type === 'view-delete' || edit.type === 'view-move' || edit.type === 'view-duplicate') return editViews(text, edit)
  if (edit.type === 'view-add') {
    const v = isObj(edit.view) ? { type: 'table', ...edit.view } : { type: edit.viewType || 'table', name: String(edit.name ?? 'View') }
    if (items) return splice(ve.end, 0, emitItem(v, ve.node.ind))
    if (ve) return splice(ve.line, ve.end - ve.line, [' '.repeat(ve.ind) + 'views:', ...emitItem(v, ve.ind + 2)])
    return splice(L.at(-1) === '' ? L.length - 1 : L.length, 0, ['views:', ...emitItem(v, 2)])
  }
  if (!items) return text
  const idx = typeof edit.view === 'number' ? edit.view : items.findIndex(it => it.node?.k === 'map' && String(it.node.v.name) === String(edit.view))
  const it = items[idx], m = it?.node
  if (m?.k !== 'map') return text
  const norm = s => arr(s).map(x => typeof x === 'string' ? { property: x, direction: 'ASC' } : { property: String(x.property), direction: /^desc/i.test(x.direction) ? 'DESC' : 'ASC' })
  const [key, value] = edit.type === 'sort' ? ['sort', norm(edit.sort)] : edit.type === 'order' ? ['order', arr(edit.order).map(String)]
    : edit.type === 'view-rename' ? ['name', String(edit.name)] : edit.type === 'set' && edit.key ? [String(edit.key), edit.value ?? null] : []
  if (!key) return text
  const remove = value == null || (key === 'sort' && !value.length)
  const e = m.entries.find(x => x.key === key)
  if (e ? JSON.stringify(m.v[key]) === JSON.stringify(value) : remove) return text
  if (!e) return splice(m.entries.at(-1).end, 0, emit(key, value, m.ind))
  const add = remove ? [] : emit(key, value, e.ind, e.node?.k === 'list' ? e.node.ind - e.ind : 2)
  if (e.line === it.line) {
    const pre = L[e.line].replace(/\r$/, '').slice(0, e.ind), nx = m.entries[m.entries.indexOf(e) + 1]
    if (add.length) add[0] = pre + add[0].slice(e.ind)
    else if (nx) { L[nx.line] = pre + L[nx.line].slice(nx.ind) } else add.push(pre.trimEnd())
  }
  return splice(e.line, e.end - e.line, add)
}
// properties[id][key] = value. Block maps are edited in place; a flow map ({…}) or an
// empty entry on the way is rewritten as a block, so only that entry's lines change.
function editProperty(text, doc, ve, splice, edit, L) {
  const id = String(edit.id ?? ''), key = String(edit.key ?? ''), value = edit.value ?? null
  if (!id || !key) return text
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  const clone = v => isObj(v) ? JSON.parse(JSON.stringify(v)) : {}
  const rewrite = (e, v) => splice(e.line, e.end - e.line, emit(e.key, v, e.ind))
  const pe = doc?.entries.find(e => e.key === 'properties')
  if (!pe) {
    if (value == null) return text
    const add = emit('properties', { [id]: { [key]: value } }, 0)
    return ve ? splice(ve.line, 0, add) : splice(L.at(-1) === '' ? L.length - 1 : L.length, 0, add)
  }
  if (pe.node?.k !== 'map') {
    const P = clone(doc.v.properties), cur = clone(P[id])
    if (same(cur[key], value)) return text
    if (value == null) delete cur[key]; else cur[key] = value
    P[id] = cur
    return rewrite(pe, P)
  }
  const P = pe.node, pr = colKind(id) === 'note' ? propName(id) : null
  const ie = P.entries.find(e => e.key === id) || (pr && P.entries.find(e => e.key === 'note.' + pr || e.key === pr))
  if (!ie) return value == null ? text : splice(P.entries.at(-1).end, 0, emit(id, { [key]: value }, P.ind))
  const M = ie.node
  if (M?.k !== 'map') {
    const cur = clone(P.v[ie.key])
    if (same(cur[key], value)) return text
    if (value == null) delete cur[key]; else cur[key] = value
    return rewrite(ie, Object.keys(cur).length ? cur : null)
  }
  const ke = M.entries.find(e => e.key === key)
  if (!ke) return value == null ? text : splice(M.entries.at(-1).end, 0, emit(key, value, M.ind))
  if (same(M.v[key], value)) return text
  if (value == null && M.entries.length === 1 && P.entries.length > 1) return splice(ie.line, ie.end - ie.line, [])
  return splice(ke.line, ke.end - ke.line, value == null ? [] : emit(key, value, ke.ind, ke.node?.k === 'list' ? ke.node.ind - ke.ind : 2))
}
// formulas[name] = value (null removes it). Only that formula's lines change; a flow map is rewritten as a block.
function editFormula(doc, ve, splice, edit, L) {
  const name = String(edit.name ?? ''), value = edit.value == null ? null : String(edit.value)
  const text = L.join('\n')
  if (!name) return text
  const fe = doc?.entries.find(e => e.key === 'formulas')
  if (!fe) {
    if (value == null) return text
    const add = emit('formulas', { [name]: value }, 0)
    const pe = doc?.entries.find(e => e.key === 'properties')
    return pe ? splice(pe.line, 0, add) : ve ? splice(ve.line, 0, add) : splice(L.at(-1) === '' ? L.length - 1 : L.length, 0, add)
  }
  if (fe.node?.k !== 'map') {
    const F = isObj(doc.v.formulas) ? { ...doc.v.formulas } : {}
    if ((F[name] ?? null) === value) return text
    if (value == null) delete F[name]; else F[name] = value
    return splice(fe.line, fe.end - fe.line, emit('formulas', Object.keys(F).length ? F : null, fe.ind))
  }
  const M = fe.node, e = M.entries.find(x => x.key === name)
  if (!e) return value == null ? text : splice(M.entries.at(-1).end, 0, emit(name, value, M.ind))
  if (String(M.v[name] ?? '') === (value ?? '') && value != null) return text
  if (value == null && M.entries.length === 1) return splice(fe.line, fe.end - fe.line, [])
  return splice(e.line, e.end - e.line, value == null ? [] : emit(name, value, e.ind))
}
// Whole views as blocks of lines: delete, move or copy one. The view's own lines (comments inside it
// included) move byte for byte; nothing else changes. Only block-style `views:` lists are handled.
function editViews(text, edit) {
  const nl = /\r\n/.test(text) ? '\r\n' : '\n', open = text !== '' && !text.endsWith('\n')
  const t = open ? text + nl : text, { doc } = yaml(t)
  const ve = doc?.k === 'map' ? doc.entries.find(e => e.key === 'views') : null, items = ve?.node?.k === 'list' ? ve.node.items : null
  if (!items) return text
  const i = typeof edit.view === 'number' ? edit.view : items.findIndex(it => it.node?.k === 'map' && String(it.node.v.name) === String(edit.view))
  if (!(i >= 0 && i < items.length)) return text
  const L = t.split('\n')
  // a view's block starts at its comment lines right above it (they describe it and move with it)
  const start = k => { let n = items[k].line; const floor = k ? items[k - 1].end : ve.line + 1; while (n > floor && /^\s*#/.test(L[n - 1])) n--; return n }
  const it = { line: start(i), end: items[i].end }, block = L.slice(it.line, it.end)
  const done = lines => { const out = lines.join('\n'); return open ? out.slice(0, -nl.length) : out }
  if (edit.type === 'view-delete') {
    if (items.length < 2) return text
    L.splice(it.line, it.end - it.line)
    return done(L)
  }
  if (edit.type === 'view-move') {
    const to = Math.max(0, Math.min(items.length - 1, Math.floor(Number(edit.to))))
    if (!Number.isFinite(to) || to === i) return text
    // where the block goes, in the original numbering: before the target, or after it when moving down
    const at = to > i ? items[to].end : start(to)
    const out = [...L.slice(0, at), ...block, ...L.slice(at)]
    out.splice(it.line + (at <= it.line ? block.length : 0), block.length)
    return done(out)
  }
  // duplicate, then rename the copy (a line-preserving edit of its name line)
  const name = String(edit.name ?? '')
  if (!name) return text
  L.splice(it.end, 0, ...L.slice(items[i].line, it.end))
  return done(editBase(L.join('\n'), { type: 'set', view: i + 1, key: 'name', value: name }).split('\n'))
}

