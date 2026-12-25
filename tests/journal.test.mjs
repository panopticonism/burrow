// node tests/journal.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { ymd, DAY_RE, dayLabel, dayTitle, dayFromTitle, journalText, dayTemplate, fillTemplate, dayGroups, monthTitle } from '../web/journal.js'
import { parseBase, runView, toNotes } from '../web/bases.js'

test('days are named YYYY-MM-DD', () => {
  assert.equal(ymd(new Date(2026, 0, 5)), '2026-01-05')
  assert.equal(DAY_RE.exec('2026-12-08.md')?.[1], '2026-12-08')
  for (const n of ['2026-12-08 2.md', 'Notes.md', '2026-12-08.base']) assert.equal(DAY_RE.exec(n), null)
})

test('a new journal base is a journal of its own folder, newest day first', () => {
  for (const folder of ['Journal', 'My notes/Diary: 2026', "Bob's #log"]) {
    const c = parseBase(journalText(folder)).config
    assert.equal(c.journal, true)
    assert.deepEqual(c.filters.and[0], 'file.inFolder(' + JSON.stringify(folder) + ')')
    assert.equal(c.views[0].sort[0].direction, 'DESC')
  }
})

test('the day template: Daily-like by name, else the only one', () => {
  const t = (...names) => names.map(name => ({ name, path: 'T/' + name + '.md' }))
  assert.equal(dayTemplate(t('Meeting', 'Daily note')), 'T/Daily note.md')
  assert.equal(dayTemplate(t('Entry')), 'T/Entry.md')
  assert.equal(dayTemplate(t('Meeting')), 'T/Meeting.md')
  assert.equal(dayTemplate(t('Meeting', 'Book')), null)
  assert.equal(dayTemplate([]), null)
})

test('templates fill in title, date and time', () => {
  const now = new Date(2026, 11, 8, 9, 5)
  assert.equal(fillTemplate('# {{title}}\n{{ date }} at {{TIME}} {{other}}', 'Plan', now), '# Plan\n2026-12-08 at 09:05 {{other}}')
})

test('day pages read as dates, day first', () => {
  assert.equal(dayTitle('2026-12-13'), 'Sun 13 Dec 2026')
  assert.equal(dayLabel('2026-12-13'), 'Sunday 13 December 2026')
  assert.equal(dayLabel('2026-12-13', { weekday: 'short', month: 'short', year: false }), 'Sun 13 Dec')
  assert.equal(dayTitle('2026-12-13 2'), 'Sun 13 Dec 2026 (2)')
  for (const x of ['2026-02-31', '2026-12-13 two', 'Plan', '13-12-2026']) assert.equal(dayTitle(x), null, x)
})

test('a journal in the sidebar: newest month open, older months and years folded', () => {
  const names = ['2025-03-02.md', 'Templates', '2026-12-08.md', '2026-11-20.md', '2026-12-13.md', '2026-12-08 2.md', '2025-03-30.md', '2024-07-01.md', 'Ideas.md', '2026-02-30.md', '2026-11-21.md', '2025-11-01.md']
  const g = dayGroups(names, x => x)
  assert.deepEqual(g.other, ['Templates', 'Ideas.md', '2026-02-30.md'])
  assert.deepEqual(g.days, ['2026-12-13.md', '2026-12-08 2.md', '2026-12-08.md'])
  assert.deepEqual(g.months.map(m => [m.key, m.items]), [['2026-11', ['2026-11-21.md', '2026-11-20.md']]])
  assert.match(g.months[0].label, /2026/)
  assert.deepEqual(g.years.map(y => [y.key, y.months.map(m => [m.key, m.items])]),
    [['2025', [['2025-11', ['2025-11-01.md']], ['2025-03', ['2025-03-30.md', '2025-03-02.md']]]], ['2024', [['2024-07', ['2024-07-01.md']]]]])
  assert.doesNotMatch(g.years[0].months[0].label, /2025/)
  assert.deepEqual(dayGroups(['a.md'], x => x), { other: ['a.md'], days: [], months: [], years: [] })
})

test('a journal database groups its days by month, newest first', () => {
  const text = journalText('Diary'), config = parseBase(text).config
  assert.equal(config.formulas.month, 'file.name.slice(0, 7)')
  assert.deepEqual(config.views[0].groupBy, { property: 'formula.month', direction: 'DESC' })
  const notes = toNotes(['Diary/2026-11-20.md', 'Diary/2026-12-08.md', 'Diary/2025-12-24.md', 'Diary/2026-12-13.md'].map(path => ({ path, fm: '' })))
  const r = runView(config, notes, { basePath: 'Diary/Diary.base' })
  assert.deepEqual(r.view.groups.map(g => [g.label, g.rows.map(x => x.path)]),
    [['2026-12', ['Diary/2026-12-13.md', 'Diary/2026-12-08.md']], ['2026-11', ['Diary/2026-11-20.md']], ['2025-12', ['Diary/2025-12-24.md']]])
  assert.match(monthTitle('2026-12'), /2026/)
  assert.doesNotMatch(monthTitle('2026-12'), /12/)
  for (const s of ['2026-13', '2026-1', 'Dec 2026', '2026-12-01']) assert.equal(monthTitle(s), null)
})

test('a day typed as it is shown is a day again', () => {
  const back = '2026-12-21'
  assert.equal(dayFromTitle(dayTitle(back)), back)
  assert.equal(dayFromTitle(dayTitle('2026-12-21 2')), '2026-12-21 2')
  assert.equal(dayFromTitle(dayLabel(back)), back)
  for (const t of ['21 Dec 2026', '21 december 2026', 'Dec 21, 2026', 'Monday 21 December 2026', ' 1 jan 2027 ']) assert.ok(dayFromTitle(t), t)
  assert.equal(dayFromTitle('1 jan 2027'), '2027-01-01')
  assert.equal(dayFromTitle('Mon 20 Dec 2026'), '2026-12-20', 'the number changed and the weekday left as it was')
  for (const t of ['31 Feb 2026', 'Dec 2026', 'Meeting 21 Dec 2026', 'Ideas', '2026-12-21', '21 Dec 26']) assert.equal(dayFromTitle(t), null, t)
})
