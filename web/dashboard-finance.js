// Finance dashboard calculator for the ```dashboard finance``` live block.
//
// A port of the an earlier app plugin `the original calculator` (itself a port of an Obsidian
// script script). It reads the note's own Data tables (Balances, Salary, Personfradrag,
// ASK deposits, Expenses, Accounts, Pay, Deposits) and produces exactly the markdown the
// plugin inserted, byte for byte. Function names and structure follow the Python file so the
// two can be read side by side.
//
// Where the Python differs from plain JavaScript, the Python wins, because its output is the
// reference: Python's Unicode `\s`, `\d` and `strip()`, code-point string ordering, `sum()`
// with Neumaier compensation (Python 3.12+), `max()` keeping its first argument, exact integer
// printing and Decimal-style toFixed beyond 1e21. Where Python raises (division by zero,
// infinite or NaN to integer, Decimal overflow), this throws an Error whose `name` and
// `message` are Python's exception type and text, so a caller can show
// `**Dashboard error:** ${e.name}: ${e.message}` exactly as the plugin did.
//
// Pure: no DOM, no dependencies, no clock access except the `today` default.

// ---------- Python semantics ----------

class PyError extends Error {
  constructor(name, message) {
    super(message)
    this.name = name
  }
}

const WS = '\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000' // str.isspace()
const STRIP_RE = new RegExp(`^[${WS}]+|[${WS}]+$`, 'gu')
const strip = s => s.replace(STRIP_RE, '') // str.strip()

const truthy = x => x !== null && x !== undefined && x !== 0 && x !== '' && x !== false // NaN is truthy in Python
const or = (x, d) => (truthy(x) ? x : d) // `x or d`
const get = (m, k, d = null) => (m.has(k) ? m.get(k) : d) // dict.get
const pyMax = (a, b) => (b > a ? b : a) // max(a, b): keeps a unless b is greater (also for NaN)
const last = a => a[a.length - 1]

function div(a, b) { // a / b, raising like Python on a zero divisor
  if (b === 0) throw new PyError('ZeroDivisionError', 'division by zero')
  return a / b
}

function floor(x) { // math.floor: an int, so infinity and NaN raise
  if (Number.isNaN(x)) throw new PyError('ValueError', 'cannot convert float NaN to integer')
  if (!Number.isFinite(x)) throw new PyError('OverflowError', 'cannot convert float infinity to integer')
  return Math.floor(x)
}

const int = x => (floor(x), Math.trunc(x)) // int(float): raises like floor, truncates towards zero

const intStr = n => BigInt(n).toString() // str(int): exact digits, never exponent notation

function pySum(vals) { // sum(): Neumaier-compensated for floats since Python 3.12
  let f = 0, c = 0
  for (const x of vals) {
    const t = f + x
    c += Math.abs(f) >= Math.abs(x) ? (f - t) + x : (x - t) + f
    f = t
  }
  return c && Number.isFinite(c) ? f + c : f
}

const ND = /^\p{Nd}$/u
function asciiDigits(s) { // Python's int() and float() accept any Unicode decimal digit
  if (/^[\x00-\x7f]*$/.test(s)) return s
  return s.replace(/\p{Nd}/gu, ch => {
    const cp = ch.codePointAt(0)
    let z = cp // digits come in runs of whole 0..9 blocks
    while (z > 0 && ND.test(String.fromCodePoint(z - 1))) z--
    return String((cp - z) % 10)
  })
}

function pyInt(s) { // int(s) for the slices of dates this file takes
  if (!/^[+-]?\p{Nd}+$/u.test(s)) throw new PyError('ValueError', `invalid literal for int() with base 10: '${s}'`)
  return Number(asciiDigits(s))
}

const chars = s => Array.from(s) // Python indexes by code point
const slice = (s, a, b) => chars(s).slice(a, b).join('')

function cmp(a, b) { // Python compares strings by code point, JavaScript by UTF-16 unit
  if (!/[\ud800-\udfff]/.test(a + b)) return a < b ? -1 : a > b ? 1 : 0
  const x = chars(a), y = chars(b)
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0)
    if (d) return d
  }
  return x.length - y.length
}
const sortBy = (a, key) => a.sort((p, q) => cmp(key(p), key(q))) // stable, like sorted()

// ---------- JavaScript-compatible helpers ----------

const JS_NUMBER_RE = /^[+-]?(\p{Nd}+\.?\p{Nd}*|\.\p{Nd}+)([eE][+-]?\p{Nd}+)?$/u

export function js_number(t) { // Number(t) for the inputs these tables contain; null where JS gives NaN
  if (t === '') return 0
  return JS_NUMBER_RE.test(t) ? Number(asciiDigits(t)) : null
}

export function js_round(x) { // Math.round: halves round towards +infinity
  return floor(x + 0.5)
}

const NUM_STRIP_RE = new RegExp(`kr\\.?|[${WS}]|%`, 'giu')
const THOUSANDS_RE = /^-?\p{Nd}{1,3}(\.\p{Nd}{3})+(,\p{Nd}+)?$/u

export function num(s) {
  if (s === null || s === undefined) return null
  let t = String(s).replace(NUM_STRIP_RE, '')
  if (t === '') return null
  if (THOUSANDS_RE.test(t)) t = t.replaceAll('.', '').replace(',', '.')
  else if (t.includes(',')) t = t.replace(',', '.')
  return js_number(t)
}

export function rate(s) {
  const n = num(s)
  if (n === null) return null
  return String(s).includes('%') || n > 1 ? n / 100 : n
}

export function fmt(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '–'
  const r = js_round(n)
  const neg = r < 0 || (r === 0 && n < 0) // Math.round keeps the sign of -0
  return (neg ? '-' : '') + intStr(Math.abs(r)).replace(/\B(?=(\d{3})+$)/g, '.') + ' kr'
}

export function _to_fixed(x, digits) { // Number.prototype.toFixed: exact binary value, ties away from zero
  if (Number.isNaN(x)) return 'NaN'
  if (!Number.isFinite(x)) return x > 0 ? 'Infinity' : '-Infinity'
  if (x === 0) x = 0
  if (Math.abs(x) < 1e21) return x.toFixed(digits)
  // Python keeps plain digits where JS switches to exponent notation (every such double is an
  // integer), and Decimal's 28-digit context refuses a longer result.
  const s = intStr(Math.abs(x))
  if (s.length + digits > 28) throw new PyError('InvalidOperation', "[<class 'decimal.InvalidOperation'>]")
  return (x < 0 ? '-' : '') + s + (digits ? '.' + '0'.repeat(digits) : '')
}

export function pct(n) {
  return _to_fixed(n * 100, 1).replace('.', ',') + ' %'
}

export function delta(n, text) {
  if (n === null || n === undefined || Number.isNaN(n) || js_round(n) === 0) return text !== undefined ? text : fmt(n)
  return `${n > 0 ? '▲' : '▼'} ${text !== undefined ? text : fmt(n)}`
}

const YM_RE = /^\p{Nd}{4}-\p{Nd}{2}$/u

export function idx(n) {
  return pyInt(slice(n, 0, 4)) * 12 + pyInt(slice(n, 5, 7)) - 1
}

export function add_months(n, k) {
  const t = idx(n) + k
  return `${Math.floor(t / 12)}-${String((((t % 12) + 12) % 12) + 1).padStart(2, '0')}`
}

export function bold(s) {
  return `**${s}**`
}

// ---------- calculation ----------

const HEADING_RE = new RegExp(`^#{1,6}[${WS}]+([^\\n]*)$`, 'u')
const SEP_RE = /^:?-+:?$/

export function _sections(text) { // heading text -> its table lines; fenced code is skipped
  const sections = new Map()
  let cur = null, fenced = false
  for (const line of text.split('\n')) {
    if (strip(line).startsWith('```')) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const h = HEADING_RE.exec(line)
    if (h) {
      cur = strip(h[1])
      sections.set(cur, [])
      continue
    }
    if (cur && strip(line).startsWith('|')) sections.get(cur).push(line)
  }
  return sections
}

export function _table(lines) { // table lines -> rows as Map(header -> cell)
  let rows = lines.map(l => strip(l).replace(/^\||\|$/g, '').split('|').map(strip))
  rows = rows.filter(c => !c.every(x => SEP_RE.test(x)))
  if (!rows.length) return []
  const head = rows[0]
  return rows.slice(1).map(r => {
    const m = new Map()
    head.forEach((h, i) => m.set(h, i < r.length ? r[i] : ''))
    return m
  })
}

function calendar(today) { // [year, month] of a local calendar date; no timezone conversion
  if (typeof today === 'string') {
    const m = /^(\d{4,})-(\d{2})/.exec(today)
    if (!m) throw new TypeError(`today must be a Date or "YYYY-MM-DD", got ${JSON.stringify(today)}`)
    return [Number(m[1]), Number(m[2])]
  }
  return [today.getFullYear(), today.getMonth() + 1]
}

// Returns the dashboard as blocks: ['headline', b, text], ['h', text], ['p', text] or ['t', headers, rows].
// opts.skip: section ids to leave out ('budget', 'ask'), for pages that keep those as formula tables.
// Skipping only drops their blocks; everything else is calculated exactly as without it.
export function compute(text, today = new Date(), opts = {}) {
  const skip = new Set(opts.skip || [])
  const sections = _sections(text)
  const cache = new Map()

  function tbl(name) {
    if (!cache.has(name)) cache.set(name, _table(get(sections, name, [])))
    return cache.get(name)
  }

  const [Y, today_m] = calendar(today)
  const today_ym = `${Y}-${String(today_m).padStart(2, '0')}`

  const salaries = []
  for (const r of tbl('Salary')) {
    const s = { from: get(r, 'From', ''), gross: num(get(r, 'Gross / month')),
      emp: rate(get(r, 'Employer pension %')), own: rate(get(r, 'Own pension %')) }
    if (YM_RE.test(s.from || '') && s.gross !== null) salaries.push(s)
  }
  sortBy(salaries, s => s.from)
  let e = 0.10, o = 0.05
  for (const s of salaries) { // blank = same % as the row before
    if (s.emp === null) s.emp = e
    if (s.own === null) s.own = o
    e = s.emp
    o = s.own
    s.pct = s.emp + s.own
  }

  const ask_deps = []
  for (const r of tbl('ASK deposits')) {
    const y = js_number(strip(get(r, 'Year', '')))
    if (truthy(y)) ask_deps.push({ year: int(y),
      dep: num(get(r, 'Deposited')), limit: num(get(r, 'Limit')) })
  }
  ask_deps.sort((a, b) => a.year - b.year)

  const accounts = []
  for (const r of tbl('Accounts')) {
    if (get(r, 'Account')) {
      accounts.push({ name: r.get('Account'), rate: or(rate(get(r, 'Return / year')), 0),
        depRaw: get(r, 'Monthly deposit') || '', group: get(r, 'Group') || '',
        excl: /^(no|nej)/iu.test(get(r, 'Accessible') || '') })
    }
  }
  const deposit_hist = new Map()
  for (const r of tbl('Deposits')) {
    const m = get(r, 'Month', ''), n = num(get(r, 'Amount'))
    if (!YM_RE.test(m) || !get(r, 'Account') || n === null) continue
    if (!deposit_hist.has(r.get('Account'))) deposit_hist.set(r.get('Account'), { byMonth: new Map(), end: m })
    const h = deposit_hist.get(r.get('Account'))
    h.byMonth.set(m, get(h.byMonth, m, 0) + n)
    if (cmp(m, h.end) > 0) h.end = m
  }

  let bal = tbl('Balances').map(r => ({ date: get(r, 'Date', ''),
    v: new Map(accounts.map(a => [a.name, num(get(r, a.name))])) }))
  bal = sortBy(bal.filter(r => YM_RE.test(r.date)), r => r.date)

  // Same balances, but a blank cell takes the account's latest earlier value
  const bal_f = [], lastSeen = new Map()
  for (const r of bal) {
    const v = new Map()
    for (const a of accounts) {
      if (r.v.get(a.name) !== null) lastSeen.set(a.name, r.v.get(a.name))
      v.set(a.name, r.v.get(a.name) !== null ? r.v.get(a.name) : get(lastSeen, a.name))
    }
    bal_f.push({ date: r.date, v })
  }

  const units = []
  for (const a of accounts) {
    if (a.group) {
      let u = units.find(x => x.group && x.name === a.group)
      if (!u) {
        u = { name: a.group, members: [], group: true }
        units.push(u)
      }
      u.members.push(a)
    } else {
      units.push({ name: a.name, members: [a], group: false })
    }
  }
  units.forEach((u, i) => {
    u.i = i
    u.excl = u.members.every(a => a.excl)
  })

  function sum_or_null(vals) {
    return vals.every(v => v === null) ? null : pySum(vals.map(v => or(v, 0)))
  }

  function unit_bal(u, r) {
    return sum_or_null(u.members.map(a => r.v.get(a.name)))
  }

  function unit_complete(u, r) {
    return u.members.every(a => r.v.get(a.name) !== null)
  }

  function salary_at(n) {
    let s = null
    for (const x of salaries) if (cmp(x.from, n) <= 0) s = x
    return s
  }

  function pension_at(n) {
    const s = salary_at(n)
    return s ? s.gross * s.pct : 0
  }

  function ask_year(y) {
    const d = ask_deps.find(x => x.year === y)
    return d && d.dep !== null ? d.dep : 0
  }

  const ask_account = accounts.find(a => /ask/iu.test(a.depRaw)) ?? null

  function ask_value_in(y) {
    if (!ask_account) return null
    const q = bal.filter(r => r.date.startsWith(`${intStr(y)}-`) && r.v.get(ask_account.name) !== null)
    return q.length ? last(q).v.get(ask_account.name) : null
  }

  let ask_latest = null
  if (ask_account) {
    const q = bal.filter(r => r.v.get(ask_account.name) !== null)
    ask_latest = q.length ? last(q).date : null
  }

  function ask_room_for(y) {
    const d = ask_deps.find(x => x.year === y)
    const v = ask_value_in(y)
    return d && d.limit !== null && v !== null ? pyMax(0, d.limit - v) : null
  }

  let ask_room = ask_room_for(Y)
  ask_room = ask_room === null ? 0 : ask_room

  function budget_at(n) {
    const cur_sal = salary_at(n) || salary_at(bal.length ? last(bal).date : n)
    if (!cur_sal) return null
    const pay = new Map(tbl('Pay').map(r => [get(r, 'Setting'), get(r, 'Value')]))

    function P(k) {
      const v = num(get(pay, k))
      return v === null ? 0 : v
    }

    function PR(k) {
      const v = rate(get(pay, k))
      return v === null ? 0 : v
    }

    const gross = cur_sal.gross
    const own = gross * cur_sal.own
    const bed = gross * (1 + cur_sal.emp) * PR('Bededagskompensation')
    const atp = P('ATP (employee, per month)')
    const am_base = gross + P('Taxable benefits (phone, insurance)') + bed - own - atp
    const am = floor(am_base * PR('AM-bidrag'))
    const pf_rows = sortBy(tbl('Personfradrag')
      .filter(r => YM_RE.test(get(r, 'From', '')) && num(get(r, 'Per month')) !== null)
      .map(r => ({ from: get(r, 'From', ''), v: num(get(r, 'Per month')) })), r => r.from)
    const started = pf_rows.filter(r => cmp(r.from, n) <= 0)
    const personfradrag = started.length ? last(started).v : (pf_rows.length ? pf_rows[0].v : 0)
    const tax_base = am_base - am - personfradrag
    const tax = pyMax(0, floor(tax_base * PR('A-skat')))
    const canteen = P('Canteen (per month)'), staff = P('Staff association (per month)')
    const net = gross - own + bed - atp - am - tax - canteen - staff

    function factor(f) {
      if (/kvart|quart/iu.test(f)) return 1 / 3
      if (/halv|semi/iu.test(f)) return 1 / 6
      if (/år|year|annual/iu.test(f)) return 1 / 12
      return 1
    }

    const items = []
    for (const r of tbl('Expenses')) {
      const x = { name: get(r, 'Expense', ''), amt: num(get(r, 'Amount')), freq: get(r, 'Frequency') || 'Monthly',
        saving: /sav|spar/iu.test(get(r, 'Type') || '') }
      if (x.name && x.amt !== null) {
        x.month = x.amt * factor(x.freq)
        items.push(x)
      }
    }
    const spend = items.filter(x => !x.saving)
    const save = items.filter(x => x.saving)
    const spend_total = pySum(spend.map(x => x.month))
    const save_total = pySum(save.map(x => x.month))
    const available = net - spend_total
    return { curSal: cur_sal, gross, own, bed, atp, am, amBase: am_base, tax, taxBase: tax_base, personfradrag,
      canteen, staff, net, PR, spend, save, spendTotal: spend_total, saveTotal: save_total, available,
      left: available - save_total }
  }

  const budget_cache = new Map()

  function budget_left(n) {
    if (!budget_cache.has(n)) {
      const b = budget_at(n)
      budget_cache.set(n, b ? b.left : null)
    }
    return budget_cache.get(n)
  }

  const budget = budget_at(today_ym)

  function dep_at(a, n) {
    const hist = get(deposit_hist, a.name)
    if (hist && cmp(n, hist.end) <= 0) return get(hist.byMonth, n, 0) // real recorded deposits
    if (/auto/iu.test(a.depRaw)) return pension_at(n)
    if (/budget/iu.test(a.depRaw)) {
      if (cmp(n, today_ym) > 0) {
        const left = budget_left(n)
        return pyMax(0, left === null ? 0 : left)
      }
      return 0
    }
    if (/ask/iu.test(a.depRaw)) {
      const y = pyInt(slice(n, 0, 4))
      if (cmp(n, today_ym) <= 0) return ask_latest && cmp(n, ask_latest) > 0 ? 0 : ask_year(y) / 12
      if (y === Y) return today_m < 12 ? ask_room / (12 - today_m) : 0
      return ask_year(y) / 12
    }
    const v = num(a.depRaw)
    return v === null ? 0 : v
  }

  function grow(a, start_name, start_bal, months) {
    let b = start_bal, dep = 0
    const r = a.rate / 12
    for (let k = 1; k <= months; k++) {
      const d = dep_at(a, add_months(start_name, k))
      dep += d
      b = b * (1 + r) + d
    }
    return { v: b, dep }
  }

  const out = []
  if (!bal.length) {
    out.push(['p', 'Add at least one row under **Balances**.'])
    return out
  }

  const open_ = units.filter(u => !u.excl)
  const locked = units.filter(u => u.excl)
  const locked_names = locked.map(u => u.name).join(', ')
  const total_label = locked.length ? `Total excl. ${locked_names}` : 'Total'
  const open_accounts = open_.flatMap(u => u.members)

  function total(r) {
    return pySum(open_accounts.map(a => or(r.v.get(a.name), 0)))
  }

  // ---------- Projection (computed first so the headline can use it) ----------
  const targets = [Y, Y + 1, Y + 5, Y + 10].map(y => [`Dec ${y}`, `${y}-12`])
  const latest = new Map()
  for (const a of accounts) {
    const q = bal.filter(r => r.v.get(a.name) !== null)
    latest.set(a.name, q.length ? last(q) : null)
  }
  const proj = []
  for (const [label, target] of targets) {
    const by_unit = []
    let tot = 0, deposits = 0, start = 0
    for (const u of units) {
      let uv = null
      for (const a of u.members) {
        const l = latest.get(a.name)
        if (!l) continue
        const n = idx(target) - idx(l.date)
        const b0 = l.v.get(a.name)
        const g = n > 0 ? grow(a, l.date, b0, n) : { v: b0, dep: 0 }
        uv = or(uv, 0) + g.v
        if (!u.excl) {
          tot += g.v
          deposits += g.dep
          start += b0
        }
      }
      by_unit[u.i] = uv
    }
    proj.push({ label, byUnit: by_unit, tot, ret: tot - start - deposits, deposits })
  }
  const now_total = pySum(open_accounts.map(a => (latest.get(a.name) ? latest.get(a.name).v.get(a.name) : 0)))
  const first = proj[0]
  out.push(['headline',
    bold(`Expected by Dec ${Y}: ${fmt(first.tot)}`) + (locked.length ? ` (excluding ${locked_names})` : ''),
    `From ${fmt(now_total)} in your latest records, plus about ${fmt(first.deposits)} deposited and ` +
    `${fmt(first.ret)} return. ASK room left this year: ${fmt(ask_room)}.`])

  // ---------- Total ----------
  out.push(['h', 'Total' + (locked.length ? ` (excl. ${locked_names})` : '')])
  let rows = [], prev_full = null
  for (const r of bal_f) {
    const ok = open_.every(u => unit_complete(u, r))
    const cur = ok ? total(r) : null
    const prev = ok && prev_full ? total(prev_full) : null
    if (ok) prev_full = r
    rows.push([bold(r.date), ...open_.map(u => fmt(unit_bal(u, r))),
      ok ? fmt(cur) : '–',
      prev === null ? '–' : delta(cur - prev),
      truthy(prev) ? delta(cur - prev, pct((cur - prev) / prev)) : '–'])
  }
  out.push(['t', ['Date', ...open_.map(u => u.name), total_label, 'Change kr', 'Change %'], rows])
  out.push(['p', 'Where an account has no record for a date, its latest earlier value is used.'])

  // ---------- Year by year ----------
  out.push(['h', 'Year by year'])
  out.push(['p', 'Actual growth per calendar year: from the last record of the previous year to the latest record ' +
    "in the year. The first year has no baseline until you add a second year's records. A year that " +
    "isn't finished is measured up to the latest record. Where an account has no record for a date, " +
    'its latest earlier value is used.'])

  function year_of(r) {
    return pyInt(slice(r.date, 0, 4))
  }

  const year_list = [...new Set(bal.map(year_of))]

  function yrow(yr, src) {
    const per = []
    let t_chg = 0, t_dep = 0, t_start = 0, ok = true, any_open = false
    const froms = [], tos = []
    for (const u of units) {
      const done = src.filter(r => unit_complete(u, r))
      const start_r = last(done.filter(r => year_of(r) < yr)) ?? null
      const end_r = last(done.filter(r => year_of(r) === yr)) ?? null
      if (!start_r || !end_r) {
        per[u.i] = null
        if (!u.excl) ok = false
        continue
      }
      const s = unit_bal(u, start_r), e = unit_bal(u, end_r)
      let dep = 0, w = 0
      const N = idx(end_r.date) - idx(start_r.date)
      for (let k = 1; k <= N; k++) { // w = deposits weighted by how long they were invested
        const n = add_months(start_r.date, k)
        const d = pySum(u.members.map(a => dep_at(a, n)))
        dep += d
        w += d * (N - (k - 1)) / N
      }
      per[u.i] = { chg: e - s, dep, w, s, e, sd: start_r.date, ed: end_r.date,
        mem: new Map(u.members.map(a => [a.name, end_r.v.get(a.name)])) }
      if (!u.excl) {
        t_chg += e - s
        t_dep += dep
        t_start += s
        any_open = true
        if (!froms.includes(start_r.date)) froms.push(start_r.date)
        if (!tos.includes(end_r.date)) tos.push(end_r.date)
      }
    }
    return { per, tChg: t_chg, tDep: t_dep, tStart: t_start,
      ok: ok && any_open && froms.length === 1 && tos.length === 1,
      from: froms.length ? froms[0] : null, to: tos.length ? tos[0] : null }
  }

  const yrows = year_list.map(yr => ({ Yr: yr, ...yrow(yr, bal_f) })) // gaps filled: used for totals
  const yrows_own = year_list.map(yr => ({ Yr: yr, ...yrow(yr, bal) })) // each account's own records only
  out.push(['t', ['Year', 'Period', ...open_.map(u => u.name), 'Total change', 'Change %', ...locked.map(u => u.name)],
    yrows.map(r => [bold(r.Yr), r.ok ? `${r.from} → ${r.to}` : '–',
      ...open_.map(u => (r.per[u.i] ? delta(r.per[u.i].chg) : '–')),
      r.ok ? delta(r.tChg) : '–',
      r.ok && truthy(r.tStart) ? delta(r.tChg, pct(r.tChg / r.tStart)) : '–',
      ...locked.map(u => (r.per[u.i] ? delta(r.per[u.i].chg) : '–'))])])

  // ---------- One table per account (or group) ----------
  for (const u of units) {
    out.push(['h', u.name])
    const own = yrows_own.filter(r => r.per[u.i])
    if (!own.length) {
      out.push(['p', 'Needs records from two different years to show yearly growth.'])
    } else {
      rows = []
      for (const r of own) {
        const x = r.per[u.i]
        const g = x.chg - x.dep, base = x.s + x.w
        const ytd = pyInt(slice(x.ed, 0, 4)) === Y && cmp(x.ed, `${Y}-12`) < 0
        rows.push([bold(`${r.Yr}${ytd ? ' (YTD)' : ''}`), `${x.sd} → ${x.ed}`, fmt(x.s),
          fmt(x.dep), ...(u.group ? u.members.map(a => fmt(x.mem.get(a.name))) : []),
          fmt(x.e), delta(g), truthy(base) ? delta(g, pct(g / base)) : '–'])
      }
      out.push(['t', ['Year', 'Period', 'Start', 'Moved in',
        ...(u.group ? u.members.map(a => a.name) : []),
        u.group ? 'End (Σ)' : 'End', 'Growth', 'Growth %'], rows])
    }
    out.push(['p', 'Growth = end − start − moved in, i.e. what the money earned. Growth % is the return on the ' +
      'money invested over time: a deposit made late in the year counts for less.'])
    if (u.members.some(a => /auto/iu.test(a.depRaw))) {
      out.push(['p', 'Pension contributions follow the Salary table: gross salary × (employer % + own %).'])
      rows = []
      salaries.forEach((s, i) => {
        const prev = i ? salaries[i - 1] : null

        function pc(x, y) {
          return prev && x !== y ? delta(x - y, pct(x)) : pct(x)
        }

        rows.push([bold(s.from), fmt(s.gross),
          prev ? delta(s.gross - prev.gross) : '–',
          prev && prev.gross !== 0 ? delta(s.gross - prev.gross, pct(div(s.gross - prev.gross, prev.gross))) : '–', // burrow: '–' instead of the plugin's ZeroDivisionError
          pc(s.emp, prev ? prev.emp : null), pc(s.own, prev ? prev.own : null),
          fmt(s.gross * s.pct)])
      })
      out.push(['t', ['From', 'Gross / month', 'Change kr', 'Change %', 'Employer %', 'Own %',
        'Into pension / month'], rows])
    }
  }

  // ---------- Monthly budget ----------
  if (skip.has('budget')) {
    // left out (```dashboard finance -budget)
  } else if (!budget) {
    out.push(['h', 'Monthly budget'])
    out.push(['p', 'Add a row to the Salary table to see the budget.'])
  } else {
    out.push(['h', 'Monthly budget'])
    const B = budget

    function L(name, amt, note = '') {
      return [name, note, amt === 0 ? '–' : delta(amt, fmt(amt))]
    }

    out.push(['p', `Based on your current gross salary of **${fmt(B.gross)}** (from ${B.curSal.from}), ` +
      'calculated line by line like your payslip.'])
    out.push(['t', ['Line', 'Rate / note', 'Amount'], [
      ['Gross salary', '', fmt(B.gross)],
      L('Own pension', -B.own, pct(B.curSal.own) + ' of gross'),
      L('Bededagskompensation', B.bed, pct(B.PR('Bededagskompensation')) + ' of gross + employer pension'),
      L('ATP', -B.atp, 'fixed'),
      L('AM-bidrag', -B.am, pct(B.PR('AM-bidrag')) + ' of ' + fmt(B.amBase)),
      L('A-skat', -B.tax, pct(B.PR('A-skat')) + ' of ' + fmt(pyMax(0, B.taxBase)) +
        ' (after personfradrag of ' + fmt(B.personfradrag) + ')'),
      L('Canteen', -B.canteen), L('Staff association', -B.staff),
      [bold('Net to your account'), '', fmt(B.net)]]])

    function row(x) {
      return [x.name, fmt(x.amt), x.freq, fmt(x.month), truthy(B.net) ? pct(x.month / B.net) : '–']
    }

    out.push(['t', ['Expense', 'Amount', 'Frequency', 'Per month', '% of net'], [
      ...B.spend.map(row),
      [bold('Total expenses'), '', '', fmt(B.spendTotal), B.net !== 0 ? pct(div(B.spendTotal, B.net)) : '–'], // burrow: '–' instead of ZeroDivisionError
      ...B.save.map(row)]])
    const into_ops = accounts.find(a => /budget/iu.test(a.depRaw)) ?? null
    out.push(['t', ['Per month', 'Amount'], [
      ['Net to your account', fmt(B.net)],
      ['− Expenses', delta(-B.spendTotal, fmt(-B.spendTotal))],
      [bold('= Available to save'), fmt(B.available)],
      ['of which already saved (' + (B.save.map(x => x.name).join(', ') || '–') + ')', fmt(B.saveTotal)],
      [bold('Still unallocated' + (into_ops ? ' → ' + into_ops.name : '')), fmt(B.left)]]])
    out.push(['p', `That is about **${fmt(B.available * 12)} per year** available to save, ` +
      `**${fmt(B.saveTotal * 12)}** of it already going to savings.` +
      (into_ops ? ` The unallocated ${fmt(pyMax(0, B.left))} per month is deposited into ` +
        `**${into_ops.name}** in the projection.` : '')])
  }

  // ---------- ASK ----------
  if (ask_deps.length && !skip.has('ask')) {
    out.push(['h', 'ASK deposits'])
    rows = []
    for (const d of ask_deps) {
      const room = ask_room_for(d.year)
      rows.push([bold(intStr(d.year)), fmt(d.dep), fmt(d.limit), fmt(ask_value_in(d.year)),
        room === null ? '–' : fmt(room)])
    }
    out.push(['t', ['Year', 'Net deposited this year', 'Limit', 'ASK value (latest record)', 'Room left'], rows])
    out.push(['p', "Room left = limit − the ASK's value. Returns count towards the limit, so once the account is " +
      "worth more than the limit you can't deposit more until the limit rises above the value."])
  }

  // ---------- Expected vs actual ----------
  out.push(['h', 'Expected vs. actual'])
  out.push(['p', 'Only the newest record of the current year, per account. It starts from the previous record, ' +
    'applies the assumed return and deposits, and compares with the actual balance. Grouped accounts ' +
    "are added together, so moving money between them doesn't show up."])
  const checks = []
  for (const u of units) {
    const pts = bal.filter(r => unit_complete(u, r))
    if (pts.length < 2) continue
    const frm = pts[pts.length - 2], to = last(pts)
    if (pyInt(slice(to.date, 0, 4)) !== Y) continue // expected values only for the current year
    let start = 0, dep = 0, exp = 0, act = 0
    for (const a of u.members) {
      const g = grow(a, frm.date, frm.v.get(a.name), idx(to.date) - idx(frm.date))
      start += frm.v.get(a.name)
      dep += g.dep
      exp += g.v
      act += to.v.get(a.name)
    }
    checks.push([bold(u.name), `${frm.date} → ${to.date}`, fmt(start), fmt(dep), fmt(exp), fmt(act),
      delta(act - exp)])
  }
  if (checks.length) {
    out.push(['t', ['Account', 'Period', 'Start', 'Deposited', 'Expected', 'Actual', 'Actual − expected'], checks])
  } else {
    out.push(['p', 'Needs two recorded balances per account.'])
  }

  // ---------- Projection ----------
  out.push(['h', 'Projection'])
  out.push(['t', ['When', ...open_.map(u => u.name), total_label, 'Return', ...locked.map(u => u.name)],
    proj.map(p => [bold(p.label), ...open_.map(u => fmt(p.byUnit[u.i])), fmt(p.tot), delta(p.ret),
      ...locked.map(u => fmt(p.byUnit[u.i]))])])
  out.push(['p', "Starts from each account's latest recorded balance. Deposits: Månedsops. as set in Accounts; " +
    'ASK deposits only fill room left under the limit (0 while the account is above it), plus any ' +
    'deposit you enter for a future year in the ASK deposits table; accounts marked Accessible = no ' +
    'are shown but left out of the total. Return is before tax.'])
  return out
}

// ---------- rendering ----------

const _NOWRAP = [[/ (kr|%)/g, ' $1'], [/([▲▼]) /g, '$1 ']]

export function _cell(c) { // keeps '1.234 kr', '9,2 %' and '▲ x' on one line; narrow tables otherwise split the unit off
  let s = String(c)
  for (const [rx, rep] of _NOWRAP) s = s.replace(rx, rep)
  return s ? s : ' '
}

// The markdown the plugin inserted between its start and end markers (without the markers).
export function render(blocks) {
  const parts = []
  for (const b of blocks) {
    if (b[0] === 'headline') {
      parts.push(`> ${b[1]}\n> \n> ${b[2]}`)
    } else if (b[0] === 'h') {
      parts.push(`## ${b[1]}`)
    } else if (b[0] === 'p') {
      parts.push(b[1])
    } else {
      const [, head, rows] = b
      const lines = ['| ' + head.join(' | ') + ' |',
        '| ' + ['---', ...Array(head.length - 1).fill('---:')].join(' | ') + ' |']
      for (const r of rows) lines.push('| ' + r.map(_cell).join(' | ') + ' |')
      parts.push(lines.join('\n'))
    }
  }
  return parts.join('\n\n')
}

// Structured form for a native UI: one entry per table, titled by its section heading.
// Paragraphs attach to the table before them in the same section (or to the first table when
// they come before it); a section without a table becomes an entry with no columns.
// The headline is the first entry, titled 'Summary'. Cells and notes are inline markdown
// (`**bold**`), without the no-break spaces `render` adds.
export function tables(blocks) {
  const out = []
  let title = null, section = null, pending = []
  const flush = () => {
    if (pending.length) out.push({ title, columns: [], rows: [], notes: pending })
    pending = []
  }
  for (const b of blocks) {
    if (b[0] === 'headline') {
      flush()
      out.push({ title: 'Summary', columns: [], rows: [], notes: [b[1], b[2]] })
      title = null
      section = null
    } else if (b[0] === 'h') {
      flush()
      title = b[1]
      section = null
    } else if (b[0] === 'p') {
      if (section) section.notes.push(b[1])
      else pending.push(b[1])
    } else {
      section = { title, columns: b[1], rows: b[2], notes: pending }
      pending = []
      out.push(section)
    }
  }
  flush()
  return out
}

export default { id: 'finance', title: 'Finance', compute, render, tables }
