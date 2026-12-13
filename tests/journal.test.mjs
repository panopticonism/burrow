// node tests/journal.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { ymd, DAY_RE, journalText, dayTemplate, fillTemplate } from '../web/journal.js'
import { parseBase } from '../web/bases.js'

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
