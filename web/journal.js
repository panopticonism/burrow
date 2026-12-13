// Journals: databases whose pages are days (Diary/Diary.base with `journal: true`, Diary/2026-12-08.md).
// The pure parts: day names, the base a new journal gets, and template filling.

const p2 = n => String(n).padStart(2, '0')
export const ymd = d => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
export const DAY_RE = /^(\d{4}-\d{2}-\d{2})\.md$/
const dateOf = day => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d) }
export const dayLabel = (day, o = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) => dateOf(day).toLocaleDateString(undefined, o)

export function journalText(folder) {
  const q = s => /:\s|\s#|^[\s'"]|[\s]$/.test(s) ? "'" + s.replace(/'/g, "''") + "'" : s
  return 'journal: true\nfilters:\n  and:\n    - ' + q('file.inFolder(' + JSON.stringify(folder) + ')') + '\n    - file.ext == "md"\n'
    + 'views:\n  - type: table\n    name: Days\n    order:\n      - file.name\n    sort:\n      - property: file.name\n        direction: DESC\n'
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
