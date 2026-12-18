// spreadsheet-style formula columns and table totals
import test from 'node:test'
import assert from 'node:assert/strict'
import { sheetToExpr, sheetOf, summarize, evaluate, toNotes, parseBase, runView, computedCols, computeUpdates, fmValueOf, renamePropInBase, propUses, isFolderDb, removeFormulaFromBase } from '../web/bases.js'

const cols = [{ id: 'file.name', label: 'Name' }, { id: 'price', label: 'Price' }, { id: 'qty', label: 'Qty' },
  { id: 'start', label: 'start' }, { id: 'due', label: 'Due date' }, { id: 'done', label: 'done' }, { id: 'formula.total', label: 'total' }]
const notes = toNotes([{ path: 'P/A.md', fm: 'price: 12.5\nqty: 3\nstart: 2026-12-01\ndue: 2026-12-15\ndone: true\n' }])
const run = (f, n = notes[0]) => {
  const r = sheetToExpr(f, cols)
  assert.ok(!r.error, f + ': ' + r.error)
  const e = evaluate(r.expr, n, { notes, formulas: { total: 'note["price"] * note["qty"]' }, now: new Date(2026, 11, 18) })
  assert.deepEqual(e.errors, [], f + ' -> ' + r.expr)
  return e.value
}

test('arithmetic and functions the spreadsheet way', () => {
  assert.equal(run('=Price * Qty'), 37.5)
  assert.equal(run('=price*qty + 1'), 38.5)
  assert.equal(run('=SUM(Price, Qty, 1)'), 16.5)
  assert.equal(run('=AVERAGE(Price, 7.5)'), 10)
  assert.equal(run('=ROUND(Price / Qty, 2)'), 4.17)
  assert.equal(run('=ROUNDUP(Price / Qty, 1)'), 4.2)
  assert.equal(run('=INT(Price)'), 12)
  assert.equal(run('=MAX(Price, Qty)'), 12.5)
  assert.equal(run('=total * 2'), 75)
  assert.equal(run('=50%'), 0.5)
  assert.equal(run('=-Qty'), -3)
})

test('days between dates', () => {
  assert.equal(run('=DAYS([Due date], Start)'), 14)
  assert.equal(run('=DATEDIF(Start, [Due date], "d")'), 14)
  assert.equal(run('=DAYS([Due date], TODAY())'), -3)
  assert.equal(run('=YEAR(Start)'), 2026)
  assert.equal(run('=MONTH(Start)'), 12)
})

test('logic and text', () => {
  assert.equal(run('=IF(Done, "Yes", "No")'), 'Yes')
  assert.equal(run('=IF(Price > 10, "Big", "Small")'), 'Big')
  assert.equal(run('=IF(AND(Price > 10, Qty = 3), 1, 0)'), 1)
  assert.equal(run('=IF(Qty <> 3; "x"; "y")'), 'y')
  assert.equal(run('=Name & " (" & Qty & ")"'), 'A (3)')
  assert.equal(run('=UPPER("ab")'), 'AB')
  assert.equal(run('=LEN("abc")'), 3)
})

test('mistakes say what is wrong', () => {
  assert.match(sheetToExpr('=Prise * 2', cols).error, /no column called “Prise”/)
  assert.match(sheetToExpr('=VLOOKUP(1)', cols).error, /isn’t a function/)
  assert.match(sheetToExpr('=SUM(Price', cols).error, /isn’t closed/)
  assert.match(sheetToExpr('=ROUND(1, 2, 3)', cols).error, /takes 1 to 2/)
  assert.match(sheetToExpr('=', cols).error, /Type a formula/)
  assert.match(sheetToExpr('=DATEDIF(Start, Due date, "m")', cols).error, /in days/)
})

test('the typed text is kept beside the formula', () => {
  const cfg = parseBase('formulas:\n  days: (date(note["due"]) - date(note["start"])).days\nproperties:\n  formula.days:\n    sheet: =DAYS(Due date, Start)\n').config
  assert.equal(sheetOf(cfg, 'formula.days'), '=DAYS(Due date, Start)')
  assert.equal(sheetOf(cfg, 'formula.other'), null)
  // a name with spaces works without brackets too
  assert.equal(sheetToExpr('=DAYS(Due date, Start)', cols).expr, cfg.formulas.days)
})

test('totals', () => {
  const d = s => { const [y, m, dd] = s.split('-').map(Number); const x = new Date(y, m - 1, dd); x.dateOnly = true; return x }
  assert.equal(summarize('Sum', [1, 2, '3', null]), 6)
  assert.equal(summarize('Average', [1, 2, null]), 1.5)
  assert.equal(summarize('Median', [5, 1, 3, 2]), 2.5)
  assert.equal(summarize('Min', [4, 2]), 2)
  assert.equal(summarize('Range', [4, 2, 9]), 7)
  assert.equal(summarize('Range', [d('2026-12-01'), d('2026-12-15')]), '14 days')
  assert.equal(+summarize('Earliest', [d('2026-12-15'), d('2026-12-01')]), +d('2026-12-01'))
  assert.equal(summarize('Checked', [true, false, null, true]), 2)
  assert.equal(summarize('Filled', ['a', '', null, [], 'b']), 2)
  assert.equal(summarize('Unique', ['a', 'a', 'b']), 2)
  assert.equal(summarize('Sum', []), 0)
  assert.equal(summarize('Average', []), null)
})

test('a view passes its summaries through', () => {
  const b = parseBase('views:\n  - type: table\n    name: T\n    order: [file.name, price]\n    summaries:\n      price: Sum\n')
  const r = runView(b.config, notes, { viewName: 'T' })
  assert.deepEqual(r.view.summaries, { price: 'Sum' })
})

test('saved formulas: what each page needs written', () => {
  const cfg = parseBase('properties:\n  days:\n    computed: (date(note["end"]) - date(note["start"])).days\n    sheet: =DAYS(End, Start)\n  note.label:\n    computed: note["who"].toString() + "!"\n  formula.x:\n    computed: 1\n').config
  assert.deepEqual(computedCols(cfg).map(c => c.key), ['days', 'label'])
  const ns = toNotes([
    { path: 'D/a.md', fm: 'start: 2026-12-01\nend: 2026-12-15\nwho: Jo\n' },
    { path: 'D/b.md', fm: 'start: 2026-12-01\nend: 2026-12-03\ndays: 2\nlabel: Sam!\nwho: Sam\n' },
    { path: 'D/c.md', fm: 'who: Kim\ndays: 5\n' },
  ])
  const ups = computeUpdates(cfg, ns)
  assert.deepEqual(ups, [
    { path: 'D/a.md', set: { days: 14, label: 'Jo!' } },
    // no dates: the old value goes
    { path: 'D/c.md', set: { days: null, label: 'Kim!' } },
  ])
  assert.deepEqual(computeUpdates(cfg, ns, {}, ['D/b.md']), [])
  const d = new Date(2026, 11, 1); d.dateOnly = true
  assert.equal(fmValueOf(d), '2026-12-01')
  assert.equal(fmValueOf(2.5), 2.5)
  assert.equal(fmValueOf(''), null)
  assert.deepEqual(fmValueOf(['a', null, 'b']), ['a', 'b'])
})

test('saved formulas: renames follow, a broken one keeps the last value, only folder databases', () => {
  const base = 'properties:\n  days:\n    computed: (date(note["due"]) - date(note["start"])).days\n'
  const out = renamePropInBase(base, 'start', 'begin')
  const [c] = computedCols(parseBase(out).config)
  assert.ok(/begin/.test(c.expr) && !/start/.test(c.expr), c.expr)
  assert.equal(propUses(base, 'start'), true)
  assert.equal(propUses(base, 'other'), false)
  const bad = parseBase('properties:\n  days:\n    computed: nope(1)\n').config
  assert.deepEqual(computeUpdates(bad, toNotes([{ path: 'D/a.md', fm: 'days: 5\n' }])), [])
  assert.equal(isFolderDb('Work/Projects/Projects.base'), true)
  assert.equal(isFolderDb('Work/Meetings.base'), false)
  assert.equal(isFolderDb('Meetings.base'), false)
})

test('deleting a formula column leaves nothing of it in the base', () => {
  const base = 'formulas:\n  Ago: 1 + 1\n  Keep: 2\nproperties:\n  formula.Ago:\n    sheet: =1+1\nviews:\n  - type: table\n    name: A\n    order:\n      - file.name\n      - formula.Ago\n    sort:\n      - property: formula.Ago\n        direction: ASC\n    summaries:\n      formula.Ago: Sum\n  - type: table\n    name: B\n    order:\n      - formula.Ago\n      - formula.Keep\n'
  const out = removeFormulaFromBase(base, 'Ago')
  assert.ok(!/Ago/.test(out), out)
  assert.deepEqual(parseBase(out).config.formulas, { Keep: 2 })
})
test('a saved formula without a result is still in the page, empty', () => {
  const cfg = parseBase('properties:\n  days:\n    computed: (date(note["due"]) - date(note["start"])).days\n').config
  assert.deepEqual(computeUpdates(cfg, toNotes([{ path: 'D/a.md', fm: 'x: 1\n' }, { path: 'D/b.md', fm: 'days:\n' }])), [{ path: 'D/a.md', set: { days: null } }])
})
