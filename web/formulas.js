// Spreadsheet formulas in page tables. Pure: no DOM.
//
// A cell whose markdown starts with "=" is a formula; the file keeps the formula text as written
// (a literal leading "=" is written "\=" or put in a code span). References are A1 style:
// columns A, B, …, row 1 is the header row, data starts at row 2. B2, B2:B9, C:C (the whole
// column below the header, minus the formula's own cell), $B$2 (the $ only matters for
// fill-down), and other tables by name: Expenses!C2:C9, 'Monthly budget'!B3. A table's name is its
// own (`<!-- burrow:name … -->` above it, set from the table menu), else the nearest heading above it.
// Names match case-insensitively; two tables with the same own name, or two different headings with
// the same name, are ambiguous (#REF!), and several tables under one heading go by the first.
//
// Numbers in cells are read the way people write them here: "12.345 kr", "1.234,56", "9,5 %",
// "1 234,5", "1234.5", "-5", "−5", "$5", "€5", "10 NOK". A percent reads as a fraction (9,5 % is
// 0.095). Blank cells are 0 in arithmetic and skipped by AVERAGE and COUNT. Dates written as text
// (2025-06, 2025-06-15) count as dates in arithmetic, in criteria ("<="&TODAY()) and in lookups
// (XLOOKUP, MATCH, LOOKUP, MAXIFS, MINIFS); MAXIFS and MINIFS return the winning cell as written.
//
// Results are shown in the format of the first number the formula reads that has a unit (kr,
// $, %, …), else of the first number: its unit and its thousands and decimal separators. Decimals:
// as many as the result needs, at most 2, but at least as many as the numbers of that kind read
// (21,90 kr × 2 shows 43,80 kr). Only the display is rounded, never the value.
// Percent: + and -, unary minus and SUM, AVERAGE, MIN, MAX, ROUND, ABS, IF keep a percentage a
// percentage; × and ÷ never do (amount × rate is an amount, 9,2 % × 100 is 9,2). Dividing by a
// value with a currency unit drops the unit (kr / kr is a ratio). Counts, lengths and date parts
// are plain integers; TODAY() and date arithmetic show ISO dates (2026-11-23). A formula that
// reads no formatted number uses the page's style: Norwegian (12.000,5) when most numbers on the
// page are written that way.

import { parse, serialize, inlineToText, fmtSpec } from './md.js'

// a cell starting with = is a formula; one starting with == is a highlight (==text==), never a formula
export const isFormula = s => typeof s === 'string' && s[0] === '=' && s[1] !== '='

// ------------------------------------------------------------------ numbers

const UNIT_PRE = /^(kr\.?|nok|\$|€|£)\s*/i
const UNIT_SUF = /\s*(kr\.?|nok|\$|€|£|%)$/i
const SP = '[ \\u00a0\\u202f\\u2009]'
const SPACED = new RegExp(`^\\d{1,3}(${SP}\\d{3})+([.,]\\d+)?$`)

/** text -> {n, f} (f: how it was written) or null when it is not a number */
export function numInfo(s) {
  let t = String(s ?? '').trim()
  if (!t) return null
  let neg = false, minus = '-', pre = '', suf = '', pct = false
  const sign = () => { if (/^[-−]/.test(t)) { if (neg) return false; neg = true; minus = t[0]; t = t.slice(1).trimStart() } return true }
  sign()
  let m = UNIT_PRE.exec(t)
  if (m) { pre = m[0]; t = t.slice(m[0].length) }
  if (!sign()) return null
  m = UNIT_SUF.exec(t)
  if (m) { suf = m[0]; pct = m[1] === '%'; t = t.slice(0, -m[0].length) }
  if (!t || !/\d/.test(t)) return null
  let thou, dec, int = t, frac = ''
  if ((m = SPACED.exec(t))) {
    thou = /[\u00a0\u202f\u2009]/.exec(t)?.[0] || ' '
    if (m[2]) { dec = m[2][0]; frac = m[2].slice(1) }
    int = t.slice(0, m[2] ? -m[2].length : undefined).replace(new RegExp(SP, 'g'), '')
  } else if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) {
    thou = '.'; dec = ','
    ;[int, frac = ''] = t.split(','); int = int.replaceAll('.', '')
  } else if (/^\d{1,3}(,\d{3})+\.\d+$/.test(t) || /^\d{1,3}(,\d{3}){2,}$/.test(t)) {
    thou = ','; dec = '.'
    ;[int, frac = ''] = t.split('.'); int = int.replaceAll(',', '')
  } else if (/^\d+,\d+$/.test(t)) {
    dec = ','; [int, frac] = t.split(',')
  } else if (/^(\d+(\.\d*)?|\.\d+)$/.test(t)) {
    if (t.includes('.')) { dec = '.'; [int, frac] = t.split('.') }
  } else return null
  let n = Number((int || '0') + (frac ? '.' + frac : ''))
  if (!Number.isFinite(n)) return null
  if (neg) n = -n
  if (pct) n /= 100
  return { n, f: { pre, suf, thou, dec, dp: frac.length, pct, minus } }
}

/** text -> number or null. The shared helper; the finance dashboard keeps its own rules. */
export const num = s => numInfo(s)?.n ?? null

const DATE_RE = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/
const EPOCH = Date.UTC(1899, 11, 30)
const serial = (y, m, d) => (Date.UTC(y, m - 1, d) - EPOCH) / 864e5
const fromSerial = n => { const d = new Date(EPOCH + Math.floor(n) * 864e5); return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()] }
const isoDate = n => fromSerial(n).map((v, i) => String(v).padStart(i ? 2 : 4, '0')).join('-')
function dateText(s) {
  const m = DATE_RE.exec(String(s).trim())
  if (!m) return null
  const y = +m[1], mo = +m[2], d = m[3] ? +m[3] : 1
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  return serial(y, mo, d)
}

// ---------------------------------------------------------------- formatting

/** how the page writes numbers: {thou, dec, pct} (pct: the percent suffix, " %" or "%") */
export function pageStyle(tables) {
  const votes = { no: 0, en: 0, plain: 0 }, sp = { '.': 0, ' ': 0 }, pcts = { ' %': 0, '%': 0 }
  for (const t of tables) for (const row of t.rows) for (const cell of row) {
    if (!cell || isFormula(cell)) continue
    const x = numInfo(inlineToText(cell))
    if (!x) continue
    const f = x.f
    if (f.pct) pcts[/\s/.test(f.suf) ? ' %' : '%']++
    if (f.thou === ',') votes.en++
    else if (f.dec === ',' || f.thou === '.' || (f.thou && f.dec !== '.')) { votes.no++; if (f.thou) sp[f.thou === '.' ? '.' : ' ']++ }
    else if (f.dec === '.') votes.plain++
  }
  const no = votes.no > votes.en && votes.no > votes.plain, en = !no && votes.en > votes.plain
  return {
    thou: no ? (sp[' '] > sp['.'] ? ' ' : '.') : en ? ',' : '',
    dec: no ? ',' : '.',
    pct: pcts[' %'] || pcts['%'] ? (pcts[' %'] >= pcts['%'] ? ' %' : '%') : no ? ' %' : '%',
  }
}

const PLAIN = { thou: '', dec: '.', pct: '%' }

/** a number in a value's format (f, may be null) on a page with style `page` */
export function formatNumber(n, f, page = PLAIN) {
  if (f?.date) return isoDate(n)
  let thou, dec
  if (!f || f.int) { thou = f?.int ? '' : page.thou; dec = page.dec } else {
    dec = f.dec ?? (f.thou ? (f.thou === ',' ? '.' : ',') : page.dec)
    thou = f.thou ?? (dec === page.dec ? page.thou : dec === ',' ? '.' : '')
    if (thou === dec) thou = dec === ',' ? '.' : ','
  }
  let x = f?.pct ? n * 100 : n
  const neg = x < 0
  x = Math.abs(x)
  const nat = (() => { const s = x.toFixed(2); return s.endsWith('00') ? 0 : s.endsWith('0') ? 1 : 2 })()
  const dp = f?.int ? 0 : Math.max(nat, Math.min(f?.dp || 0, 2))
  let [int, frac] = x.toFixed(dp).split('.')
  if (thou && int.length > 3 && /^\d+$/.test(int)) int = int.replace(/\B(?=(\d{3})+$)/g, thou)
  const body = int + (frac ? dec + frac : '')
  const sgn = neg && /[1-9]/.test(body) ? (f?.minus || '-') : ''
  if (f?.pct) return sgn + (f.pre || '') + body + (f.suf || page.pct)
  return sgn + (f?.pre || '') + body + (f?.suf || '')
}

// Column formats (<!-- burrow:format … --> above a table, see md.js) change what a column's cells
// show, like a spreadsheet's number format: every number in the column, a literal or a formula result,
// is shown in the format, with the page's separators (pageStyle) and the format's decimals. A
// literal written with its own unit shows in the column's (a "$5" cell in a kr column shows 5 kr;
// "34 %" is 0.34, and 0.34 in a % column shows 34 %). Text, dates, errors and the header row are
// shown as usual. Only the display changes: values, the file and evalMarkdown's output do not.

// |x| rounded to dp decimals, as a string. Halves round up, like Math.round and the finance
// dashboard (-400.5 shows as -400); binary noise is ignored (2.675 is 2.68).
function fixed(x, dp) {
  const p = 10 ** dp, v = Math.round(Number((x * p).toPrecision(15)))
  return (Math.abs(v) / p).toFixed(dp)
}

/** n in a column format (fmtSpec(...) or its text) on a page with style `page` */
export function formatAs(n, spec, page = PLAIN) {
  if (typeof spec === 'string') spec = fmtSpec(spec)
  if (!spec) return formatNumber(n, null, page)
  const dec = page.dec || '.', thou = page.thou || (dec === ',' ? '.' : ',')
  const x = spec.kind === 'pct' ? n * 100 : n
  let dp = spec.dp
  if (dp == null) {
    const s = fixed(x, 2), nat = s.endsWith('00') ? 0 : s.endsWith('0') ? 1 : 2
    dp = spec.kind === 'cur' && nat ? 2 : nat
  }
  let [int, frac] = fixed(x, dp).split('.')
  // a percentage has no thousands separators (as spreadsheets show 0.0 %)
  if (int.length > 3 && spec.kind !== 'pct') int = int.replace(/\B(?=(\d{3})+$)/g, thou)
  const body = int + (frac ? dec + frac : '')
  const sgn = x < 0 && /[1-9]/.test(body) ? '-' : '' // never -0
  if (spec.kind === 'pct') return sgn + body + (page.pct || '%')
  if (spec.kind === 'num') return sgn + body
  const word = /\p{L}/u.test(spec.cur)
  return spec.pre ? sgn + spec.cur + (word ? ' ' : '') + body : sgn + body + ' ' + spec.cur
}

/**
 * What a table cell shows under its column's format: the formatted number, or null when the
 * format does not apply (no format, text, a date, an error). raw: the cell's markdown; res: its
 * formula result (evaluate().get), for a formula cell.
 */
export function formatCell(raw, res, spec, page = PLAIN) {
  if (typeof spec === 'string') spec = fmtSpec(spec)
  if (!spec || raw == null) return null
  if (isFormula(raw)) return res && !res.err && res.v?.k === 'n' && !res.v.f?.date ? formatAs(res.v.n, spec, page) : null
  const x = numInfo(inlineToText(raw).trim())
  return x ? formatAs(x.n, spec, page) : null
}

// ------------------------------------------------------------------ values
// {k:'n', n, f} number (f: format or null) | {k:'s', s} | {k:'b', b} | {k:'0'} blank |
// {k:'e', e, why} error | {k:'r', v: [values], w, h} a range (function arguments only)

const N = (n, f = null) => ({ k: 'n', n, f })
const S = s => ({ k: 's', s })
const B = b => ({ k: 'b', b })
const BLANK = { k: '0' }
export const ERR = (e, why) => ({ k: 'e', e, why })
class FxError extends Error { constructor(e, why) { super(why); this.e = e } }
const fail = (e, why) => { throw new FxError(e, why) }
const INT = { int: true }

// ------------------------------------------------------------------ tokens

const colNum = s => { let n = 0; for (const ch of s.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1 }
export const colName = c => { let s = ''; c++; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = (c - m - 1) / 26 } return s }

const SHEET = String.raw`(?:'((?:[^']|'')+)'|([\p{L}_][\p{L}\p{N}_.]*))!`
const CELL = String.raw`(\$?)([A-Za-z]{1,3})(\$?)([0-9]+)`
const COLS = String.raw`(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})`
const REF_RE = new RegExp(`(?:${SHEET})?(?:${CELL}(?::${CELL})?|${COLS})(?![\\p{L}\\p{N}_(!])`, 'uy')
const ERRS = ['#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#CYCLE!', '#ERROR!', '#N/A', '#NUM!']

/**
 * formula text (with or without the leading =) -> tokens [{t, s, e, …}]: num, str, ref, fn, name,
 * bool, err, op, lp, rp, sep, ws, bad. ref tokens: {sheet (as written, or null), name, a, b, cols}
 * where a and b are {c, r, ac, ar} (r is a 0-based row index, null for whole columns).
 */
export function tokenize(src) {
  const out = []
  let i = src[0] === '=' ? 1 : 0
  if (i) out.push({ t: 'eq', s: 0, e: 1 })
  while (i < src.length) {
    const ch = src[i], s = i
    let m
    if (/\s/.test(ch)) { while (i < src.length && /\s/.test(src[i])) i++; out.push({ t: 'ws', s, e: i }); continue }
    if (ch === '"') {
      let v = ''; i++
      for (;;) {
        if (i >= src.length) { out.push({ t: 'bad', s, e: i, why: 'A text in quotes is not closed' }); break }
        if (src[i] === '"') { if (src[i + 1] === '"') { v += '"'; i += 2; continue } i++; out.push({ t: 'str', v, s, e: i }); break }
        v += src[i++]
      }
      continue
    }
    if (ch === '#') {
      const e = ERRS.find(x => src.startsWith(x, i) || src.slice(i, i + x.length).toUpperCase() === x)
      if (e) { i += e.length; out.push({ t: 'err', v: e, s, e: i }); continue }
    }
    REF_RE.lastIndex = i
    if ((m = REF_RE.exec(src))) {
      const sheet = m[1] != null ? m[1].replace(/''/g, "'") : m[2] ?? null
      const tok = { t: 'ref', s, e: i + m[0].length, sheet, raw: m[0] }
      if (m[3] != null) {
        tok.a = { ac: !!m[3], c: colNum(m[4]), ar: !!m[5], r: +m[6] - 1 }
        if (m[8] != null) tok.b = { ac: !!m[7], c: colNum(m[8]), ar: !!m[9], r: +m[10] - 1 }
      } else {
        tok.cols = true
        tok.a = { ac: !!m[11], c: colNum(m[12]), ar: false, r: null }
        tok.b = { ac: !!m[13], c: colNum(m[14]), ar: false, r: null }
      }
      if (tok.a.r === -1 || tok.b?.r === -1) tok.t = 'badref'
      out.push(tok)
      i = tok.e
      continue
    }
    if ((m = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i)))) { i += m[0].length; out.push({ t: 'num', v: Number(m[0]), s, e: i }); continue }
    if ((m = /^[\p{L}_][\p{L}\p{N}_.]*/u.exec(src.slice(i)))) {
      i += m[0].length
      let j = i
      while (/\s/.test(src[j] || '')) j++
      const up = m[0].toUpperCase()
      out.push(src[j] === '(' ? { t: 'fn', v: up, s, e: i } : up === 'TRUE' || up === 'FALSE' ? { t: 'bool', v: up === 'TRUE', s, e: i } : { t: 'name', v: m[0], s, e: i })
      continue
    }
    if ((m = /^(<>|<=|>=|[-+*/^&=<>%])/.exec(src.slice(i)))) { i += m[0].length; out.push({ t: 'op', v: m[0], s, e: i }); continue }
    if (ch === '(') { out.push({ t: 'lp', s, e: ++i }); continue }
    if (ch === ')') { out.push({ t: 'rp', s, e: ++i }); continue }
    if (ch === ',' || ch === ';') { out.push({ t: 'sep', s, e: ++i }); continue }
    out.push({ t: 'bad', s, e: ++i, why: `Unexpected “${ch}”` })
  }
  return out
}

// ------------------------------------------------------------------ parser

const PREC = { '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5 }
const parsed = new Map()

/** formula text -> AST (cached); throws FxError('#ERROR!') on a syntax error */
export function parseFormula(src) {
  const hit = parsed.get(src)
  if (hit) { if (hit instanceof FxError) throw hit; return hit }
  let res
  try { res = parseTokens(tokenize(src)) } catch (e) { res = e instanceof FxError ? e : new FxError('#ERROR!', String(e.message)) }
  if (parsed.size > 5000) parsed.clear()
  parsed.set(src, res)
  if (res instanceof FxError) throw res
  return res
}

function parseTokens(all) {
  const bad = all.find(t => t.t === 'bad')
  if (bad) fail('#ERROR!', bad.why)
  const ts = all.filter(t => t.t !== 'ws' && t.t !== 'eq')
  let p = 0
  const peek = () => ts[p], next = () => ts[p++]
  const desc = t => !t ? 'the end' : t.t === 'op' ? `“${t.v}”` : t.t === 'rp' ? '“)”' : t.t === 'sep' ? 'a comma' : 'a value'
  if (!ts.length) fail('#ERROR!', 'The formula is empty')
  function expr(min = 1) {
    let a = unary()
    for (;;) {
      const t = peek()
      if (!t || t.t !== 'op' || !(t.v in PREC) || PREC[t.v] < min) return a
      next()
      // ^ is left-associative, as in spreadsheets
      a = { t: 'bin', op: t.v, a, b: expr(PREC[t.v] + 1) }
    }
  }
  function unary() {
    const t = peek()
    if (t?.t === 'op' && (t.v === '-' || t.v === '+')) { next(); const a = unary(); return t.v === '-' ? { t: 'neg', a } : a }
    return postfix(primary())
  }
  function postfix(a) {
    while (peek()?.t === 'op' && peek().v === '%') { next(); a = { t: 'pct', a } }
    return a
  }
  function primary() {
    const t = next()
    if (!t) fail('#ERROR!', 'The formula ends too early')
    if (t.t === 'num') return { t: 'num', v: t.v }
    if (t.t === 'str') return { t: 'str', v: t.v }
    if (t.t === 'bool') return { t: 'bool', v: t.v }
    if (t.t === 'err') return { t: 'err', v: t.v }
    if (t.t === 'badref') fail('#REF!', `${t.raw} is not a cell (rows start at 1)`)
    if (t.t === 'ref') return { t: 'ref', tok: t }
    if (t.t === 'name') return { t: 'name', v: t.v }
    if (t.t === 'lp') {
      const a = expr()
      if (next()?.t !== 'rp') fail('#ERROR!', 'A “(” is not closed')
      return a
    }
    if (t.t === 'fn') {
      next() // (
      const args = []
      if (peek()?.t === 'rp') { next(); return { t: 'fn', name: t.v, args } }
      for (;;) {
        args.push(peek()?.t === 'sep' || peek()?.t === 'rp' ? { t: 'none' } : expr())
        const s = next()
        if (s?.t === 'rp') break
        if (s?.t !== 'sep') fail('#ERROR!', `Expected “,” or “)” in ${t.v}( but found ${desc(s)}`)
      }
      return { t: 'fn', name: t.v, args }
    }
    fail('#ERROR!', `Unexpected ${desc(t)}`)
  }
  const root = expr()
  if (p < ts.length) fail('#ERROR!', `Unexpected ${desc(ts[p])}`)
  return root
}

// ------------------------------------------------------------------ tables

/**
 * blocks (from md.parse or the editor) -> the page's tables in order:
 * [{id, name, hid, rows}] where name is the plain text of the nearest heading above (or '').
 */
export function pageTables(blocks) {
  const out = []
  let name = '', hid = -1
  blocks.forEach((b, i) => {
    if (/^h[1-6]$/.test(b.type)) { name = inlineToText(b.text || '').trim(); hid = i }
    else if (b.type === 'table' && b.rows?.length) out.push({ id: b.id, name: b.name || name, own: !!b.name, hid, rows: b.rows })
  })
  return out
}

/** tables -> name => its index, -1 when no table has it, -2 when it is ambiguous */
export function tableIndex(tables) {
  const own = new Map(), head = new Map()
  tables.forEach((t, i) => {
    const k = (t.name || '').toLowerCase()
    if (!k) return
    if (t.own) own.set(k, own.has(k) ? -2 : i)
    else if (!head.has(k)) head.set(k, { i, hid: t.hid })
    else if (head.get(k).hid !== t.hid) head.get(k).i = -2
  })
  return name => { const k = String(name).trim().toLowerCase(); return own.has(k) ? own.get(k) : head.get(k)?.i ?? -1 }
}

export const hasFormulas = tables => tables.some(t => t.rows.some(r => r.some(isFormula)))

const refText = (a, b, cols) => cols ? `${a.ac ? '$' : ''}${colName(a.c)}:${b.ac ? '$' : ''}${colName(b.c)}`
  : `${a.ac ? '$' : ''}${colName(a.c)}${a.ar ? '$' : ''}${a.r + 1}` + (b ? `:${b.ac ? '$' : ''}${colName(b.c)}${b.ar ? '$' : ''}${b.r + 1}` : '')
export const sheetText = name => name == null ? '' : (/^[\p{L}_][\p{L}\p{N}_.]*$/u.test(name) ? name : `'${name.replace(/'/g, "''")}'`) + '!'

// ------------------------------------------------------------------ evaluation

/**
 * Evaluates every formula on a page.
 * tables: [{name, hid, rows}] as pageTables gives; opts.today: a Date (TODAY()).
 * -> {get(ti, r, c) -> result | null, page}
 *    result: {text, v (value), numeric, err, why, refs: [{ti, a, b, cols, s, e}]}
 */
export function evaluate(tables, opts = {}) {
  const today = opts.today instanceof Date ? opts.today : new Date()
  const page = pageStyle(tables)
  const find = tableIndex(tables)
  const plain = new Map(), memo = new Map(), state = new Map()
  const key = (ti, r, c) => ti + ':' + r + ':' + c
  const widths = new Map(), width = ti => { if (!widths.has(ti)) widths.set(ti, Math.max(0, ...tables[ti].rows.map(r => r.length))); return widths.get(ti) }

  function tableOf(name, ti) {
    if (name == null) return ti
    const i = find(name)
    if (i === -1) fail('#REF!', `No table is named “${name}”`)
    if (i === -2) fail('#REF!', `More than one table is named “${name}”`)
    return i
  }

  function cellValue(ti, r, c) {
    const rows = tables[ti].rows, raw = rows[r]?.[c]
    if (raw == null || raw === '') return BLANK
    if (isFormula(raw)) return formula(ti, r, c).v
    const k = key(ti, r, c)
    let v = plain.get(k)
    if (!v) {
      const s = inlineToText(raw).trim(), ck = /^\[([ xX])\]$/.exec(s)
      const x = s && !ck ? numInfo(s) : null
      v = !s ? BLANK : ck ? B(ck[1] !== ' ') : x ? N(x.n, x.f) : S(s)
      plain.set(k, v)
    }
    return v
  }

  function formula(ti, r, c) {
    const k = key(ti, r, c)
    if (memo.has(k)) return memo.get(k)
    if (state.get(k) === 1) return { v: ERR('#CYCLE!', `${colName(c)}${r + 1} depends on itself`), cycle: true }
    state.set(k, 1)
    const src = tables[ti].rows[r][c]
    let v, refs = []
    try {
      const ast = parseFormula(src)
      refs = refList(src, ti)
      v = scalar(ev(ast, { ti, r, c }))
      if (v.k === '0') v = N(0)
      if (v.k === 'n' && !Number.isFinite(v.n)) v = ERR('#VALUE!', 'The result is too large')
    } catch (e) {
      if (!(e instanceof FxError)) throw e
      v = ERR(e.e, e.message)
    }
    state.set(k, 2)
    const res = { v, refs }
    memo.set(k, res)
    return res
  }

  // the references in a formula, resolved to tables (for highlighting)
  function refList(src, ti) {
    const out = []
    for (const t of tokenize(src)) {
      if (t.t !== 'ref') continue
      let to
      try { to = tableOf(t.sheet, ti) } catch { continue }
      out.push({ ti: to, a: t.a, b: t.b || null, cols: !!t.cols, s: t.s, e: t.e })
    }
    return out
  }

  function rangeOf(tok, ctx) {
    const ti = tableOf(tok.sheet, ctx.ti), rows = tables[ti].rows
    const c1 = Math.min(tok.a.c, tok.b.c), c2 = Math.max(tok.a.c, tok.b.c)
    let r1, r2
    if (tok.cols) { r1 = 1; r2 = rows.length - 1 } else { r1 = Math.min(tok.a.r, tok.b.r); r2 = Math.max(tok.a.r, tok.b.r) }
    const v = []
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
      if (tok.cols && ti === ctx.ti && r === ctx.r && c === ctx.c) continue
      v.push(cellValue(ti, r, c))
    }
    return { k: 'r', v, w: c2 - c1 + 1, h: r2 - r1 + 1 }
  }

  function ev(n, ctx) {
    switch (n.t) {
      case 'num': return N(n.v)
      case 'str': return S(n.v)
      case 'bool': return B(n.v)
      case 'err': return ERR(n.v, n.v === '#REF!' ? 'A referenced cell was deleted' : `${n.v} in the formula`)
      case 'none': return BLANK
      case 'name': {
        const k = n.v.toLowerCase()
        if (ctx.vars?.has(k)) return ctx.vars.get(k)
        fail('#NAME?', `Unknown name “${n.v}”`)
      }
      case 'ref': {
        const tok = n.tok
        if (tok.b || tok.cols) return rangeOf(tok, ctx)
        const ti = tableOf(tok.sheet, ctx.ti), rows = tables[ti].rows
        if (tok.a.r >= rows.length || tok.a.c >= width(ti)) fail('#REF!', `${tok.raw} is outside the table`)
        return cellValue(ti, tok.a.r, tok.a.c)
      }
      case 'neg': { const x = toNum(scalar(ev(n.a, ctx))); return N(-x.n, x.f) }
      case 'pct': { const x = toNum(scalar(ev(n.a, ctx))); return N(x.n / 100, { ...(x.f || {}), pre: '', suf: '', pct: true, date: false, int: false }) }
      case 'bin': return binary(n.op, scalar(ev(n.a, ctx)), scalar(ev(n.b, ctx)))
      case 'fn': return call(n.name, n.args, ctx)
    }
    fail('#ERROR!', 'Unknown expression')
  }

  // a range where one value is expected: a single cell is that cell
  function scalar(v) {
    if (v.k === 'r') { if (v.v.length === 1) return scalar(v.v[0]); fail('#VALUE!', 'A range cannot be used here; wrap it in SUM or another function') }
    if (v.k === 'e') throw new FxError(v.e, v.why)
    return v
  }

  function toNum(v) {
    if (v.k === 'n') return v
    if (v.k === '0') return N(0)
    if (v.k === 'b') return N(v.b ? 1 : 0)
    if (v.k === 's') {
      const x = numInfo(v.s)
      if (x) return N(x.n, x.f)
      const d = dateText(v.s)
      if (d != null) return N(d, { date: true })
      fail('#VALUE!', `“${v.s}” is not a number`)
    }
    fail('#VALUE!', 'Not a number')
  }

  const text = v => v.k === 's' ? v.s : v.k === 'n' ? formatNumber(v.n, v.f, page) : v.k === 'b' ? (v.b ? 'TRUE' : 'FALSE') : ''
  const truth = v => {
    if (v.k === 'b') return v.b
    if (v.k === 'n') return v.n !== 0
    if (v.k === '0') return false
    const u = v.s.trim().toUpperCase()
    if (u === 'TRUE') return true
    if (u === 'FALSE') return false
    fail('#VALUE!', `“${v.s}” is not TRUE or FALSE`)
  }
  const unit = f => !!(f && !f.pct && !f.date && (f.pre || f.suf))
  // the format a result takes: the first one with a unit (or percent), else the first
  // with the most decimals among the numbers of its kind (amounts or percentages)
  const pick = (...fs) => {
    const f = fs.find(f => f && (f.pre || f.suf || f.pct)) || fs.find(Boolean)
    if (!f || f.int || f.date) return f || null
    const dp = Math.max(...fs.filter(g => g && !g.int && !g.date && !!g.pct === !!f.pct).map(g => g.dp || 0))
    return dp === (f.dp || 0) ? f : { ...f, dp }
  }

  function cmp(a, b) {
    const rank = v => v.k === 'n' || v.k === '0' ? 0 : v.k === 's' ? 1 : 2
    // blank compares like 0 against a number, like "" against text
    if (a.k === '0' && b.k === 's') a = S('')
    if (b.k === '0' && a.k === 's') b = S('')
    const ra = rank(a), rb = rank(b)
    if (ra !== rb) return ra - rb
    if (ra === 0) { const x = a.k === '0' ? 0 : a.n, y = b.k === '0' ? 0 : b.n; return x < y ? -1 : x > y ? 1 : 0 }
    if (ra === 1) { const x = a.s.toLowerCase(), y = b.s.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0 }
    return (a.b ? 1 : 0) - (b.b ? 1 : 0)
  }

  function binary(op, a, b) {
    if (op === '&') return S(text(a) + text(b))
    if (['=', '<>', '<', '>', '<=', '>='].includes(op)) {
      const d = cmp(a, b)
      return B(op === '=' ? d === 0 : op === '<>' ? d !== 0 : op === '<' ? d < 0 : op === '>' ? d > 0 : op === '<=' ? d <= 0 : d >= 0)
    }
    const x = toNum(a), y = toNum(b), fx = x.f, fy = y.f
    let n, f
    if (op === '+' || op === '-') {
      n = op === '+' ? x.n + y.n : x.n - y.n
      f = fx?.date && fy?.date ? (op === '-' ? INT : null) : fx?.date ? fx : fy?.date ? (op === '+' ? fy : null) : pick(fx, fy)
    } else if (op === '*') {
      n = x.n * y.n
      f = fx?.date || fy?.date ? null : fx?.pct ? (fy?.pct ? null : fy) : fy?.pct ? fx : pick(fx, fy)
    } else if (op === '/') {
      if (y.n === 0) fail('#DIV/0!', 'Division by zero')
      n = x.n / y.n
      f = fx?.date || fx?.pct ? null : unit(fy) ? (fx ? { ...fx, pre: '', suf: '' } : null) : fx
    } else if (op === '^') {
      n = x.n ** y.n
      f = fx?.pct || fx?.date ? null : fx
    }
    if (Number.isNaN(n)) fail('#VALUE!', 'Not a real number')
    return N(n, f)
  }

  // ---- functions
  const flat = (args, ctx) => args.map(a => { const v = ev(a, ctx); return v.k === 'r' ? { range: true, v: v.v } : { range: false, v: [v] } })
  // numbers of SUM-like functions: numbers in ranges (text and blanks skipped), direct arguments coerced
  function nums(args, ctx) {
    const out = [], fs = []
    for (const g of flat(args, ctx)) for (const v of g.v) {
      if (v.k === 'e') throw new FxError(v.e, v.why)
      if (g.range) { if (v.k === 'n') { out.push(v.n); fs.push(v.f) } continue }
      if (v.k === '0' && args.length) continue
      const x = toNum(v)
      out.push(x.n)
      fs.push(x.f)
    }
    return { xs: out, f: pick(...fs) }
  }
  const arity = (name, args, lo, hi = lo) => {
    if (args.length < lo || args.length > hi) fail('#ERROR!', `${name} takes ${lo === hi ? lo : hi === Infinity ? `at least ${lo}` : `${lo} to ${hi}`} argument${hi === 1 && lo === 1 ? '' : 's'}`)
  }
  const one = (a, ctx) => scalar(ev(a, ctx))
  const round = (mode, x, d) => {
    const p = 10 ** d, v = Number((Math.abs(x) * p).toPrecision(15))
    const r = mode === 'up' ? Math.ceil(v) : mode === 'down' ? Math.floor(v) : Math.round(v)
    return Math.sign(x) * r / p
  }
  // a date written as text ("2025-06") as its serial number, for comparing with dates
  const dateNum = v => v.k === 'n' ? v.n : v.k === 's' ? dateText(v.s) : null
  function crit(cv) {
    // a date criterion ("<="&TODAY(), "2025-01", a date value) compares dates, also ones written as text
    const dop = cv.k === 's' ? /^(<>|<=|>=|=|<|>)?\s*(\d{4}-\d{2}(?:-\d{2})?)\s*$/.exec(cv.s) : null
    const dx = dop ? dateText(dop[2]) : cv.k === 'n' && cv.f?.date ? cv.n : null
    if (dx != null) {
      const op = dop?.[1] || '='
      return v => { const d = dateNum(v); if (d == null) return op === '<>'; const e = d - dx; return op === '=' ? e === 0 : op === '<>' ? e !== 0 : op === '<' ? e < 0 : op === '>' ? e > 0 : op === '<=' ? e <= 0 : e >= 0 }
    }
    if (cv.k === 'n' || cv.k === 'b') return v => cmp(v, cv) === 0
    if (cv.k === '0') return v => v.k === '0'
    const m = /^(<>|<=|>=|=|<|>)?(.*)$/s.exec(cv.s), op = m[1] || '=', rhs = m[2]
    const x = numInfo(rhs)
    if (x) return v => { if (v.k !== 'n') return op === '<>'; const d = v.n - x.n; return op === '=' ? d === 0 : op === '<>' ? d !== 0 : op === '<' ? d < 0 : op === '>' ? d > 0 : op === '<=' ? d <= 0 : d >= 0 }
    if (op === '=' || op === '<>') {
      if (rhs === '') return v => (v.k === '0' || (v.k === 's' && !v.s)) === (op === '=')
      const re = new RegExp('^' + rhs.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/~?\*/g, s => s === '*' ? '.*' : '\\*').replace(/~?\?/g, s => s === '?' ? '.' : '\\?') + '$', 'is')
      return v => (v.k !== '0' && re.test(text(v))) === (op === '=')
    }
    return v => { if (v.k !== 's') return false; const d = cmp(v, S(rhs)); return op === '<' ? d < 0 : op === '>' ? d > 0 : op === '<=' ? d <= 0 : d >= 0 }
  }
  function ifs(name, args, ctx) {
    arity(name, args, 2, name === 'COUNTIF' ? 2 : 3)
    const r = ev(args[0], ctx), test = crit(one(args[1], ctx))
    const cells = r.k === 'r' ? r.v : [r]
    const sr = args[2] && name !== 'COUNTIF' ? ev(args[2], ctx) : null
    const vals = sr ? (sr.k === 'r' ? sr.v : [sr]) : cells
    let n = 0, sum = 0
    const fs = []
    cells.forEach((v, i) => {
      if (v.k === 'e' || !test(v)) return
      if (name === 'COUNTIF') { n++; return }
      const w = vals[i]
      if (!w) return
      if (w.k === 'e') throw new FxError(w.e, w.why)
      if (w.k !== 'n') return
      n++; sum += w.n
      fs.push(w.f)
    })
    const f = pick(...fs)
    if (name === 'COUNTIF') return N(n, INT)
    if (name === 'SUMIF') return N(sum, f)
    if (!n) fail('#DIV/0!', 'No cells match, so there is nothing to average')
    return N(sum / n, f)
  }
  // SUMIFS, COUNTIFS, AVERAGEIFS, MAXIFS, MINIFS: (value range,) then range/criterion pairs
  function multiIfs(name, args, ctx) {
    const lead = name === 'COUNTIFS' ? 0 : 1
    if (args.length < lead + 2 || (args.length - lead) % 2) fail('#ERROR!', `${name} takes ${lead ? 'a range, then ' : ''}pairs of a range and a criterion`)
    const cells = a => { const r = ev(a, ctx); return r.k === 'r' ? r.v : [r] }
    const vals = lead ? cells(args[0]) : null
    const tests = []
    for (let i = lead; i < args.length; i += 2) {
      const cs = cells(args[i])
      if (vals && cs.length !== vals.length || tests.length && cs.length !== tests[0][0].length) fail('#VALUE!', `The ranges in ${name} must be the same size`)
      tests.push([cs, crit(one(args[i + 1], ctx))])
    }
    const hit = i => tests.every(([cs, t]) => cs[i].k !== 'e' && t(cs[i]))
    const n0 = tests[0][0].length
    if (name === 'COUNTIFS') { let n = 0; for (let i = 0; i < n0; i++) if (hit(i)) n++; return N(n, INT) }
    let n = 0, sum = 0, best = null, bestN = 0
    const fs = []
    for (let i = 0; i < n0; i++) {
      if (!hit(i)) continue
      const w = vals[i]
      if (w.k === 'e') throw new FxError(w.e, w.why)
      if (name === 'MAXIFS' || name === 'MINIFS') {
        // numbers, and dates written as text (the result is that cell's value, so "2025-06" stays text)
        const x = w.k === 'n' ? w.n : w.k === 's' ? dateText(w.s) : null
        if (x == null) continue
        if (!best || (name === 'MAXIFS' ? x > bestN : x < bestN)) { best = w; bestN = x }
        continue
      }
      if (w.k !== 'n') continue
      n++; sum += w.n
      fs.push(w.f)
    }
    if (name === 'MAXIFS' || name === 'MINIFS') return best || N(0)
    if (name === 'SUMIFS') return N(sum, pick(...fs))
    if (!n) fail('#DIV/0!', 'No cells match, so there is nothing to average')
    return N(sum / n, pick(...fs))
  }
  // lookups compare dates written as text as dates, and text case-insensitively
  const lkey = v => v.k === 's' && dateText(v.s) != null ? N(dateText(v.s)) : v
  const wild = s => new RegExp('^' + s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/~?[*?]/g, t => t === '*' ? '.*' : t === '?' ? '.' : '\\' + t[1]) + '$', 'is')
  function lookupIndex(x, list, mode, last) {
    // mode 0 exact, -1 exact or next smaller, 1 exact or next larger, 2 wildcard; last: search from the end
    const key = lkey(x), re = mode === 2 && x.k === 's' ? wild(x.s) : null
    let at = -1, near = -1, nearV = null
    const order = list.map((_, i) => i)
    if (last) order.reverse()
    for (const i of order) {
      const v = list[i]
      if (v.k === '0' || v.k === 'e') continue
      if (re ? v.k === 's' && re.test(v.s) : cmp(lkey(v), key) === 0) { at = i; break }
      if (mode === -1 || mode === 1) {
        const k = lkey(v), d = cmp(k, key)
        if ((k.k === 'n') !== (key.k === 'n') || (mode === -1 ? d > 0 : d < 0)) continue
        if (near < 0 || (mode === -1 ? cmp(k, nearV) > 0 : cmp(k, nearV) < 0)) { near = i; nearV = k }
      }
    }
    return at >= 0 ? at : near
  }
  // MATCH and LOOKUP on sorted data: the last value that is <= x (type 1) or >= x (type -1)
  function sortedIndex(x, list, type) {
    const key = lkey(x)
    let at = -1
    for (let i = 0; i < list.length; i++) {
      const v = list[i]
      if (v.k === '0' || v.k === 'e') continue
      const k = lkey(v)
      if ((k.k === 'n') !== (key.k === 'n')) continue
      const d = cmp(k, key)
      if (type === 1 ? d <= 0 : d >= 0) at = i
      else if (type === 1) break
    }
    return at
  }
  const rangeArg = (a, ctx) => { const r = ev(a, ctx); return r.k === 'r' ? r : { k: 'r', v: [scalar(r)], w: 1, h: 1 } }
  const intArg = (a, ctx) => Math.trunc(toNum(one(a, ctx)).n)
  function datePart(name, args, ctx) {
    arity(name, args, 1)
    const v = one(args[0], ctx)
    let d = v.k === 's' ? dateText(v.s) : v.k === 'n' ? v.n : null
    if (d == null) fail('#VALUE!', `${name} needs a date like 2026-03-15`)
    const [y, m, day] = fromSerial(d)
    return N(name === 'YEAR' ? y : name === 'MONTH' ? m : day, INT)
  }

  function call(name, args, ctx) {
    switch (name) {
      case 'SUM': { const { xs, f } = nums(args, ctx); return N(xs.reduce((a, b) => a + b, 0), f) }
      case 'AVERAGE': {
        arity(name, args, 1, Infinity)
        const { xs, f } = nums(args, ctx)
        if (!xs.length) fail('#DIV/0!', 'No numbers to average')
        return N(xs.reduce((a, b) => a + b, 0) / xs.length, f)
      }
      case 'MIN': case 'MAX': {
        const { xs, f } = nums(args, ctx)
        return N(xs.length ? (name === 'MIN' ? Math.min(...xs) : Math.max(...xs)) : 0, f)
      }
      case 'COUNT': {
        let n = 0
        for (const g of flat(args, ctx)) for (const v of g.v) {
          if (v.k === 'n') n++
          else if (!g.range && v.k === 's' && (numInfo(v.s) || dateText(v.s) != null)) n++
          else if (!g.range && v.k === 'b') n++
        }
        return N(n, INT)
      }
      case 'COUNTA': {
        let n = 0
        for (const g of flat(args, ctx)) for (const v of g.v) if (v.k !== '0') n++
        return N(n, INT)
      }
      case 'ROUND': case 'ROUNDUP': case 'ROUNDDOWN': {
        arity(name, args, 1, 2)
        const x = toNum(one(args[0], ctx)), d = args[1] ? Math.trunc(toNum(one(args[1], ctx)).n) : 0
        return N(round(name === 'ROUND' ? 'near' : name === 'ROUNDUP' ? 'up' : 'down', x.n, d), x.f && !x.f.int && !x.f.date ? { ...x.f, dp: Math.min(x.f.dp || 0, Math.max(d - (x.f.pct ? 2 : 0), 0)) } : x.f)
      }
      case 'ABS': { arity(name, args, 1); const x = toNum(one(args[0], ctx)); return N(Math.abs(x.n), x.f) }
      case 'IF': {
        arity(name, args, 2, 3)
        const c = truth(one(args[0], ctx))
        return c ? ev(args[1], ctx) : args[2] ? ev(args[2], ctx) : B(false)
      }
      case 'IFERROR': {
        arity(name, args, 2)
        try { return one(args[0], ctx) } catch (e) { if (!(e instanceof FxError)) throw e; return ev(args[1], ctx) }
      }
      case 'AND': case 'OR': {
        arity(name, args, 1, Infinity)
        const bs = []
        for (const g of flat(args, ctx)) for (const v of g.v) {
          if (v.k === 'e') throw new FxError(v.e, v.why)
          if (g.range && (v.k === 's' || v.k === '0')) continue
          bs.push(truth(v))
        }
        if (!bs.length) fail('#VALUE!', `${name} found no TRUE or FALSE values`)
        return B(name === 'AND' ? bs.every(Boolean) : bs.some(Boolean))
      }
      case 'NOT': arity(name, args, 1); return B(!truth(one(args[0], ctx)))
      case 'SUMIF': case 'COUNTIF': case 'AVERAGEIF': return ifs(name, args, ctx)
      case 'CONCAT': case 'CONCATENATE': {
        let s = ''
        for (const g of flat(args, ctx)) for (const v of g.v) { if (v.k === 'e') throw new FxError(v.e, v.why); s += text(v) }
        return S(s)
      }
      case 'LEN': arity(name, args, 1); return N([...text(one(args[0], ctx))].length, INT)
      case 'UPPER': arity(name, args, 1); return S(text(one(args[0], ctx)).toUpperCase())
      case 'LOWER': arity(name, args, 1); return S(text(one(args[0], ctx)).toLowerCase())
      case 'TODAY': arity(name, args, 0); return N(serial(today.getFullYear(), today.getMonth() + 1, today.getDate()), { date: true })
      case 'YEAR': case 'MONTH': case 'DAY': return datePart(name, args, ctx)
      case 'INT': { arity(name, args, 1); const x = toNum(one(args[0], ctx)); return N(Math.floor(x.n), x.f) }
      case 'ISNUMBER': {
        arity(name, args, 1)
        try { return B(one(args[0], ctx).k === 'n') } catch (e) { if (!(e instanceof FxError)) throw e; return B(false) }
      }
      case 'SEARCH': case 'FIND': {
        // position (from 1) of the first text in the second; SEARCH ignores case and takes * and ? wildcards
        arity(name, args, 2, 3)
        const f = text(one(args[0], ctx)), w = text(one(args[1], ctx)), from = args[2] ? intArg(args[2], ctx) : 1
        if (from < 1 || from > w.length + 1) fail('#VALUE!', `${name}: the start is outside the text`)
        let i
        if (name === 'FIND') i = w.indexOf(f, from - 1)
        else if (/[*?]/.test(f)) { const m = new RegExp(wild(f).source.slice(1, -1), 'is').exec(w.slice(from - 1)); i = m ? m.index + from - 1 : -1 }
        else i = w.toLowerCase().indexOf(f.toLowerCase(), from - 1)
        if (i < 0) fail('#VALUE!', `“${f}” is not in “${w}”`)
        return N(i + 1, INT)
      }
      case 'DATE': {
        arity(name, args, 3)
        const [y, m, d] = args.map(a => intArg(a, ctx))
        const n = (Date.UTC(y, m - 1, d) - EPOCH) / 864e5
        if (!Number.isFinite(n) || n < 0) fail('#NUM!', 'Not a valid date')
        return N(n, { date: true })
      }
      case 'EDATE': {
        arity(name, args, 2)
        const v = one(args[0], ctx), d = v.k === 's' ? dateText(v.s) : v.k === 'n' ? v.n : null
        if (d == null) fail('#VALUE!', 'EDATE needs a date like 2026-03-15')
        const [y, m, day] = fromSerial(d), k = intArg(args[1], ctx)
        const last = new Date(Date.UTC(y, m - 1 + k + 1, 0)).getUTCDate()
        return N((Date.UTC(y, m - 1 + k, Math.min(day, last)) - EPOCH) / 864e5, { date: true })
      }
      case 'ROWS': case 'COLUMNS': { arity(name, args, 1); const r = rangeArg(args[0], ctx); return N(name === 'ROWS' ? r.h : r.w, INT) }
      case 'INDEX': {
        arity(name, args, 2, 3)
        const r = rangeArg(args[0], ctx)
        let row = intArg(args[1], ctx), col = args[2] && args[2].t !== 'none' ? intArg(args[2], ctx) : 1
        if (r.h === 1 && !args[2]) { col = row; row = 1 } // one row: the index is the column
        if (row < 1 || col < 1 || row > r.h || col > r.w) fail('#REF!', 'INDEX: the position is outside the range')
        return r.v[(row - 1) * r.w + col - 1]
      }
      case 'MATCH': {
        arity(name, args, 2, 3)
        const x = one(args[0], ctx), list = rangeArg(args[1], ctx).v, type = args[2] ? intArg(args[2], ctx) : 1
        const i = type === 0 ? lookupIndex(x, list, x.k === 's' && /[*?]/.test(x.s) ? 2 : 0, false) : sortedIndex(x, list, type > 0 ? 1 : -1)
        if (i < 0) fail('#N/A', 'MATCH found no match')
        return N(i + 1, INT)
      }
      case 'LOOKUP': {
        arity(name, args, 2, 3)
        const x = one(args[0], ctx), keys = rangeArg(args[1], ctx).v, res = args[2] ? rangeArg(args[2], ctx).v : keys
        const i = sortedIndex(x, keys, 1)
        if (i < 0 || i >= res.length) fail('#N/A', 'LOOKUP found no value that small')
        return res[i]
      }
      case 'XLOOKUP': {
        arity(name, args, 3, 6)
        const x = one(args[0], ctx), keys = rangeArg(args[1], ctx).v, res = rangeArg(args[2], ctx).v
        if (keys.length !== res.length) fail('#VALUE!', 'XLOOKUP: the lookup and return ranges must be the same size')
        const opt = (k, d) => args[k] && args[k].t !== 'none' ? intArg(args[k], ctx) : d
        const i = lookupIndex(x, keys, opt(4, 0), opt(5, 1) < 0)
        if (i >= 0) return res[i]
        if (args[3] && args[3].t !== 'none') return ev(args[3], ctx)
        fail('#N/A', 'XLOOKUP found no match')
      }
      case 'SUMIFS': case 'COUNTIFS': case 'AVERAGEIFS': case 'MAXIFS': case 'MINIFS': return multiIfs(name, args, ctx)
      case 'LET': {
        // LET(name, value, [name, value, …], calculation)
        if (args.length < 3 || args.length % 2 === 0) fail('#ERROR!', 'LET takes pairs of a name and a value, then a calculation')
        const vars = new Map(ctx.vars || [])
        const inner = { ...ctx, vars }
        for (let i = 0; i < args.length - 1; i += 2) {
          const a = args[i]
          if (a.t !== 'name') fail('#ERROR!', 'LET needs a name (like x) before each value')
          vars.set(a.v.toLowerCase(), ev(args[i + 1], inner))
        }
        return ev(args[args.length - 1], inner)
      }
    }
    fail('#NAME?', `Unknown function ${name}`)
  }

  function result(ti, r, c) {
    const raw = tables[ti]?.rows[r]?.[c]
    if (!isFormula(raw)) return null
    const { v, refs } = formula(ti, r, c)
    if (v.k === 'e') return { text: v.e, v, numeric: false, err: v.e, why: v.why, refs }
    return { text: text(v), v, numeric: v.k === 'n', refs }
  }
  return { get: result, page }
}

export const FUNCTIONS = ['ABS', 'AND', 'AVERAGE', 'AVERAGEIF', 'AVERAGEIFS', 'COLUMNS', 'CONCAT', 'COUNT', 'COUNTA', 'COUNTIF', 'COUNTIFS', 'DATE',
  'DAY', 'EDATE', 'FIND', 'IF', 'IFERROR', 'INDEX', 'INT', 'ISNUMBER', 'LEN', 'LET', 'LOOKUP', 'LOWER', 'MATCH', 'MAX', 'MAXIFS', 'MIN', 'MINIFS',
  'MONTH', 'NOT', 'OR', 'ROUND', 'ROUNDDOWN', 'ROUNDUP', 'ROWS', 'SEARCH', 'SUM', 'SUMIF', 'SUMIFS', 'TODAY', 'UPPER', 'XLOOKUP', 'YEAR']

// ------------------------------------------------------------------ rewriting

function rewrite(src, fn) {
  if (!isFormula(src)) return src
  let out = '', last = 0
  for (const t of tokenize(src)) {
    if (t.t !== 'ref') continue
    const rep = fn(t)
    if (rep == null) continue
    out += src.slice(last, t.s) + rep
    last = t.e
  }
  return last ? out + src.slice(last) : src
}

/** fill-down / copy: relative parts of every reference move by dr rows and dc columns ($ parts stay) */
export function shiftFormula(src, dr, dc) {
  return rewrite(src, t => {
    const mv = p => p && { ...p, c: p.ac ? p.c : p.c + dc, r: p.r == null || p.ar ? p.r : p.r + dr }
    const a = mv(t.a), b = mv(t.b)
    if ([a, b].some(p => p && (p.c < 0 || (p.r != null && p.r < 0)))) return '#REF!'
    return sheetText(t.sheet) + refText(a, b, t.cols)
  })
}

/**
 * Keeps references on the same cells when rows or columns of a table are inserted, deleted or moved.
 * axis: 'row' | 'col'; map(i) -> the new 0-based index of old row/column i, or -1 when deleted.
 * opts.target(sheet) -> whether a reference (sheet: its table name, or null for the formula's own
 * table) points at the changed table. opts.insert: the new index of an inserted row and opts.self
 * the formula's own new row: a range ending right above an inserted row grows to include it when
 * the formula sits below (a total under the data keeps adding up every row).
 * A reference to a deleted cell becomes #REF!; a range loses its deleted rows or columns.
 */
export function adjustFormula(src, axis, map, opts = {}) {
  const target = opts.target || (s => s == null)
  return rewrite(src, t => {
    if (!target(t.sheet)) return null
    const k = axis === 'row' ? 'r' : 'c'
    if (t.cols && axis === 'row') return null
    const a = { ...t.a }, b = t.b ? { ...t.b } : null
    if (!b) {
      const n = map(a[k])
      if (n < 0) return '#REF!'
      if (n === a[k]) return null
      a[k] = n
      return sheetText(t.sheet) + refText(a, null, false)
    }
    const swap = a[k] > b[k], lo = swap ? b : a, hi = swap ? a : b
    let nlo = -1, nhi = -1
    for (let i = lo[k]; i <= hi[k]; i++) { const n = map(i); if (n >= 0) { nlo = n; break } }
    for (let i = hi[k]; i >= lo[k]; i--) { const n = map(i); if (n >= 0) { nhi = n; break } }
    if (nlo < 0) return '#REF!'
    if (axis === 'row' && opts.insert != null && nhi === opts.insert - 1 && opts.self != null && opts.self > opts.insert && !(t.a.r === t.b.r)) nhi = opts.insert
    if (nlo > nhi) [nlo, nhi] = [nhi, nlo]
    if (nlo === lo[k] && nhi === hi[k]) return null
    lo[k] = nlo; hi[k] = nhi
    return sheetText(t.sheet) + refText(a, b, t.cols)
  })
}

/**
 * Applies a row/column change of table `ti` to every formula on the page (in place).
 * tables: pageTables(…); the changed table's rows must already be rearranged.
 * For an inserted row, `insert` is its index (fill-down is the caller's business).
 */
export function adjustPage(tables, ti, axis, map, insert) {
  const find = tableIndex(tables)
  tables.forEach((t, j) => {
    t.rows.forEach((row, r) => row.forEach((cell, c) => {
      if (!isFormula(cell)) return
      const target = s => s == null ? j === ti : find(s) === ti
      const next = adjustFormula(cell, axis, map, { target, insert: j === ti ? insert : null, self: j === ti && axis === 'row' ? r : null })
      if (next !== cell) row[c] = next
    }))
  })
}

/**
 * Table `ti` takes the name `to`: every formula on the page that names it follows (in place).
 * Call before the table's name changes, while references still find it by the old one.
 */
export function renameTable(tables, ti, to) {
  const find = tableIndex(tables)
  for (const t of tables) t.rows.forEach(row => row.forEach((cell, c) => {
    const next = rewrite(cell, x => x.sheet != null && find(x.sheet) === ti ? sheetText(to) + refText(x.a, x.b, x.cols) : null)
    if (next !== cell) row[c] = next
  }))
}

// ------------------------------------------------------------------ markdown

/**
 * Markdown with every formula cell replaced by its formatted result (other bytes unchanged):
 * what the dashboards read, so a formula in a Data table counts as the number it shows.
 */
export function evalMarkdown(md, today = new Date()) {
  md = String(md ?? '')
  if (!/(^|\|)[ \t]*=/m.test(md)) return md
  const bs = parse(md), tables = pageTables(bs)
  if (!hasFormulas(tables)) return md
  const R = evaluate(tables, { today: typeof today === 'string' ? new Date(today + 'T12:00:00') : today })
  const out = tables.map((t, ti) => t.rows.map((row, r) => row.map((cell, c) => isFormula(cell) ? R.get(ti, r, c).text : cell)))
  tables.forEach((t, ti) => { out[ti].forEach((row, r) => { t.rows[r] = row }) })
  return serialize(bs)
}
