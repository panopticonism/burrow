// Journals: databases whose pages are days (Diary/Diary.base with `journal: true`, Diary/2026-12-08.md).
// The pure parts: day names, the base a new journal gets, and template filling.

const p2 = n => String(n).padStart(2, '0')
export const ymd = d => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
export const DAY_RE = /^(\d{4}-\d{2}-\d{2})\.md$/
const dateOf = day => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d) }
/** a day as people in Europe read it, day first, names in the browser's language: "Sunday 13 December 2026".
 * weekday / month: 'long' | 'short' | null (left out); year: false leaves it out. */
export function dayLabel(day, { weekday = 'long', month = 'long', year = true } = {}) {
  const o = { day: 'numeric', ...(weekday && { weekday }), ...(month && { month }), ...(year && { year: 'numeric' }) }
  const p = Object.fromEntries(new Intl.DateTimeFormat(undefined, o).formatToParts(dateOf(day)).map(x => [x.type, x.value]))
  return [p.weekday, p.day, p.month, p.year].filter(Boolean).join(' ')
}
/** a page named for a day ("2026-12-13", or "2026-12-13 2" for a second one) -> "Sun 13 Dec 2026" ("Sun 13 Dec 2026 (2)");
 * any other name -> null */
export function dayTitle(name) {
  const m = /^(\d{4}-\d{2}-\d{2})(?: (\d{1,3}))?$/.exec(name)
  if (!m || ymd(dateOf(m[1])) !== m[1]) return null
  return dayLabel(m[1], { weekday: 'short', month: 'short' }) + (m[2] ? ' (' + m[2] + ')' : '')
}

// month names a typed date may use: the browser's language and English, short and long ("dec." -> 12)
// and weekday names ("mon", "monday")
let MONTHS = null, WEEKDAYS = null
const names = (key, n, at) => [undefined, 'en'].flatMap(loc => ['short', 'long'].flatMap(form =>
  Array.from({ length: n }, (_, i) => [new Intl.DateTimeFormat(loc, { [key]: form }).format(at(i)).toLowerCase().replace(/\./g, ''), i + 1])))
const monthWords = () => MONTHS ||= new Map(names('month', 12, i => new Date(2026, i, 1)))
const weekdayWords = () => WEEKDAYS ||= new Set(names('weekday', 7, i => new Date(2026, 0, 4 + i)).map(([w]) => w))
/** a day typed as dayTitle shows it ("Mon 21 Dec 2026", "21 Dec 2026", "Dec 21, 2026", "Monday 21 December 2026", "21 Dec 2026 (2)")
 * -> the name a day's page has ("2026-12-21", "2026-12-21 2"); anything else -> null */
export function dayFromTitle(s) {
  const m = /^(.*?)(?:\s*\((\d{1,3})\))?$/.exec(String(s).trim()), words = m[1].toLowerCase().replace(/[.,]/g, ' ').split(/\s+/).filter(Boolean)
  if (words.length === 4 && weekdayWords().has(words[0])) words.shift()
  if (words.length !== 3) return null
  const y = words.find(w => /^\d{4}$/.test(w)), d = words.find(w => /^\d{1,2}$/.test(w)), mo = words.map(w => monthWords().get(w)).find(Boolean)
  if (!y || !d || !mo) return null
  const day = y + '-' + p2(mo) + '-' + p2(d)
  return ymd(dateOf(day)) === day ? day + (m[2] ? ' ' + m[2] : '') : null
}

export function journalText(folder) {
  const q = s => /:\s|\s#|^[\s'"]|[\s]$/.test(s) ? "'" + s.replace(/'/g, "''") + "'" : s
  return 'journal: true\nfilters:\n  and:\n    - ' + q('file.inFolder(' + JSON.stringify(folder) + ')') + '\n    - file.ext == "md"\n'
    + 'formulas:\n  month: file.name.slice(0, 7)\n'
    + 'views:\n  - type: table\n    name: Days\n    groupBy:\n      property: formula.month\n      direction: DESC\n    order:\n      - file.name\n    sort:\n      - property: file.name\n        direction: DESC\n'
}

// A journal's usual template: one named Daily (or Day, Journal, Entry), else the only one.
export const dayTemplate = ts => (ts.find(x => /^(daily|day|journal|entry)/i.test(x.name)) || (ts.length === 1 ? ts[0] : null))?.path || null

// {{title}}, {{date}} and {{time}} filled in, as Obsidian's templates do.
export function fillTemplate(text, title, now = new Date()) {
  return text.replace(/\{\{\s*(title|date|time)\s*\}\}/gi, (_, k) => {
    k = k.toLowerCase()
    return k === 'title' ? title : k === 'date' ? ymd(now) : p2(now.getHours()) + ':' + p2(now.getMinutes())
  })
}

// A journal folder in the sidebar, newest first: the newest month's days as they are, then the older
// months of that year folded, then each year before (its months inside). Pages that aren't days
// ("Templates", "Ideas") come first, in the order given. items: tree nodes; nameOf gives a file name.
const DAYISH = /^((\d{4})-(\d{2}))-\d{2}(?: \d{1,3})?\.md$/
const monthName = (ym, year) => new Intl.DateTimeFormat(undefined, { month: 'long', ...(year && { year: 'numeric' }) }).format(new Date(+ym.slice(0, 4), +ym.slice(5) - 1, 1))
/** a month written "2026-12" -> "December 2026" (the browser's language); anything else -> null */
export const monthTitle = s => (/^\d{4}-(0[1-9]|1[0-2])$/.test(s) ? monthName(s, true) : null)
export function dayGroups(items, nameOf) {
  const other = [], days = []
  for (const it of items) { const m = DAYISH.exec(nameOf(it)); m && ymd(dateOf(nameOf(it).slice(0, 10))) === nameOf(it).slice(0, 10) ? days.push([nameOf(it).slice(0, -3), m[1], m[2], it]) : other.push(it) }
  days.sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
  const out = { other, days: [], months: [], years: [] }
  if (!days.length) return out
  const top = days[0][1], topYear = days[0][2]
  let mo = null, yr = null
  for (const [, ym, y, it] of days) {
    if (ym === top) { out.days.push(it); continue }
    if (y === topYear) {
      if (mo?.key !== ym) out.months.push(mo = { key: ym, label: monthName(ym, true), items: [] })
      mo.items.push(it); continue
    }
    if (yr?.key !== y) out.years.push(yr = { key: y, label: y, months: [] })
    const last = yr.months[yr.months.length - 1]
    if (last?.key === ym) last.items.push(it); else yr.months.push({ key: ym, label: monthName(ym, false), items: [it] })
  }
  return out
}
