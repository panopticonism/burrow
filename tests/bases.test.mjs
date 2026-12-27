// node tests/bases.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { parseBase, toNotes, runView, formatValue, newNoteProps, editBase, makeResolver, evaluate, parseExpression, Link, propertyField, optionColor, COLORS, normType, dbRow, renameInExpr, renamePropInBase, removePropFromBase, propUses } from '../web/bases.js'
import { fmSet } from '../web/fm.js'

const NOW = new Date(2026, 10, 22, 12, 0, 0)
const row = (path, fm, extra = {}) => ({ path, fm, size: 100, mtime: +new Date(2026, 10, 20), ctime: +new Date(2026, 0, 1), ...extra })
const ev = (src, note = null, opts = {}) => evaluate(src, note, { now: NOW, ...opts })
const val = (src, note, opts) => ev(src, note, opts).value
const rows = r => r.view.groups.flatMap(g => g.rows.map(x => x.path))

// ------------------------------------------------------------ YAML subset
test('yaml: nesting, lists of maps, comments, quotes', () => {
  const { config, errors } = parseBase(`# top comment
filters:
  and:
    - note["base"] == link("X.base")   # trailing comment
    - "status != \\"a #b\\"" # c
  # inner comment
properties:
  file.name:
    displayName: Name
  "odd key: yes":
    displayName: 'Quoted'
views:
  - type: table
    name: Table View
    order:
      - file.name
      - Status
    limit: 10
  -   type: cards
      name: "Cards: all"
`)
  assert.deepEqual(errors, [])
  assert.deepEqual(config.filters.and, ['note["base"] == link("X.base")', 'status != "a #b"'])
  assert.equal(config.properties['file.name'].displayName, 'Name')
  assert.equal(config.properties['odd key: yes'].displayName, 'Quoted')
  assert.deepEqual(config.views, [{ type: 'table', name: 'Table View', order: ['file.name', 'Status'], limit: 10 }, { type: 'cards', name: 'Cards: all' }])
})
test('yaml: scalars, inline lists and maps, same-indent lists', () => {
  const { config, errors } = parseBase(`a: 12
b: -1.5
c: true
d: null
e: ~
f:
g: [one, "two, 2", 'three', [4, 5]]
h: {x: 1, y: [a, b]}
i: plain text # comment
j: "esc\\n\\u00e9"
k:
- x
- y
l: url://host/path
m: multi
  line plain
`)
  assert.deepEqual(errors, [])
  assert.deepEqual(config, { a: 12, b: -1.5, c: true, d: null, e: null, f: null, g: ['one', 'two, 2', 'three', [4, 5]], h: { x: 1, y: ['a', 'b'] },
    i: 'plain text', j: 'esc\né', k: ['x', 'y'], l: 'url://host/path', m: 'multi line plain' })
})
test('yaml: block scalars', () => {
  const { config } = parseBase(`lit: |
  line one
    indented
  # not a comment

  last
fold: >
  a
  b

  c
strip: |-
  x
keep: |+
  y

after: done
item:
  - |
    in list
`)
  assert.equal(config.lit, 'line one\n  indented\n# not a comment\n\nlast\n')
  assert.equal(config.fold, 'a b\nc\n')
  assert.equal(config.strip, 'x')
  assert.equal(config.keep, 'y\n\n')
  assert.equal(config.after, 'done')
  assert.deepEqual(config.item, ['in list\n'])
})
test('yaml: errors are reported with line numbers, never thrown', () => {
  const r = parseBase('a: 1\n   b: 2\nc: [1, 2\nd: "open\na: 3\n')
  assert.ok(r.errors.some(e => /^Line 2: unexpected indentation/.test(e)))
  assert.ok(r.errors.some(e => /^Line 3:/.test(e)))
  assert.ok(r.errors.some(e => /^Line 4: unterminated/.test(e)))
  assert.ok(r.errors.some(e => /duplicate key "a"/.test(e)))
  assert.deepEqual(parseBase('').config, {})
  assert.ok(parseBase('- a\n- b').errors.length)
  assert.ok(parseBase('filters: note.x = 1').errors.some(e => /^filters: Use "==" to compare/.test(e)))
  assert.ok(parseBase('formulas:\n  f: "1 +"').errors.some(e => /^formula\.f: Unexpected end of expression/.test(e)))
})

// ------------------------------------------------------------ expressions
const N = toNotes([row('Projects/Alpha.md', `title: Alpha
status: Active
priority: 3
done: false
due: 2026-12-01
started: 2026-11-20T09:30:00
tags: [work, work/urgent]
owner: "[[People/Ann]]"
related:
  - "[[Beta]]"
  - plain
empty:
note with space: yes
`)])[0]
test('parser: precedence, errors with positions', () => {
  assert.equal(val('1 + 2 * 3 - 4 / 2'), 5)
  assert.equal(val('(1 + 2) * 3 % 4'), 1)
  assert.equal(val('-2 * -3'), 6)
  assert.equal(val('!true || 1 < 2 && 2 >= 2'), true)
  assert.equal(val('1 == 1 && 2 != 3'), true)
  assert.equal(val('"a" + 1 + 2'), 'a12')
  assert.equal(val("[1, 2, 'x'].length"), 3)
  assert.equal(val('[1, [2, 3]][1][0]'), 2)
  assert.equal(val('[1,2,3][-1]'), 3)
  assert.throws(() => parseExpression('1 +'), /Unexpected end of expression at position 4/)
  assert.throws(() => parseExpression('(1 + 2'), /Expected "\)" to close "\(" but found end of expression at position 7/)
  assert.throws(() => parseExpression('a b'), /Unexpected "b"; expected an operator at position 3/)
  assert.throws(() => parseExpression('"abc'), /Unterminated string starting at position 1/)
  assert.throws(() => parseExpression('a # b'), /Unexpected character "#" at position 3/)
  assert.throws(() => parseExpression('a & b'), /Use "&&"/)
  assert.throws(() => parseExpression('x.'), /Expected a name after "\."/)
  assert.throws(() => parseExpression('f(1,'), /Unexpected end/)
})
test('properties: note., note[""], bare, file.*', () => {
  assert.equal(val('note.status', N), 'Active')
  assert.equal(val('note["note with space"]', N), 'yes')
  assert.equal(val('status', N), 'Active')
  assert.equal(val('STATUS', N), 'Active')
  assert.equal(val('priority + 1', N), 4)
  assert.equal(val('done', N), false)
  assert.equal(val('empty', N), null)
  assert.equal(val('missing', N), null)
  assert.equal(val('file.name', N), 'Alpha.md')
  assert.equal(val('file.basename', N), 'Alpha')
  assert.equal(val('file.folder', N), 'Projects')
  assert.equal(val('file.ext', N), 'md')
  assert.equal(val('file.path', N), 'Projects/Alpha.md')
  assert.equal(val('file.size', N), 100)
  assert.equal(val('file.mtime.day', N), 20)
  assert.deepEqual(val('file.tags', N), ['work', 'work/urgent'])
  assert.equal(val('file.links.length', N), 2)
  const r = ev('file.nope', N)
  assert.equal(r.value, null)
  assert.deepEqual(r.errors, ['Unknown file property "file.nope"'])
})
test('null safety', () => {
  for (const s of ['missing.x', 'missing.x.y()', 'missing + 1', 'missing * 2', 'missing[0]', '-missing', 'missing.lower()', 'date(missing)', 'number(missing)']) assert.equal(val(s, N), null, s)
  assert.equal(val('missing == null', N), true)
  assert.equal(val('missing != 1', N), true)
  assert.equal(val('missing > 1', N), false)
  assert.equal(val('missing.isEmpty()', N), true)
  assert.equal(val('!missing', N), true)
  assert.equal(val('1 / 0'), null)
})
test('global functions', () => {
  assert.equal(val('if(priority > 2, "high", "low")', N), 'high')
  assert.equal(val('if(false, 1)'), null)
  assert.equal(val('if(true, 1, unknownFn())'), 1)
  assert.equal(val('number("42")'), 42)
  assert.equal(val('number(true)'), 1)
  assert.equal(val('number("x")'), null)
  assert.deepEqual(val('list(1)'), [1])
  assert.deepEqual(val('list([1])'), [1])
  assert.equal(val('max(1, 5, [7, 2], missing)', N), 7)
  assert.equal(val('min(4, 2, 9)'), 2)
  assert.equal(val('max(date("2026-01-01"), date("2025-01-01")).year'), 2026)
  assert.equal(val('now().hour'), 12)
  assert.equal(val('today().hour'), 0)
  assert.equal(val('today().format("YYYY-MM-DD")'), '2026-11-22')
  assert.equal(val('date("2026-03-04").month'), 3)
  assert.equal(val('duration("1d 2h").hours'), 26)
  assert.equal(val('duration("bogus")'), null)
  assert.ok(val('link("A")') instanceof Link)
  assert.equal(val('link("A", "Shown")').display, 'Shown')
  const r = ev('nope(1)')
  assert.equal(r.value, null)
  assert.deepEqual(r.errors, ['Unknown function "nope()"'])
})
test('string, list, number and file methods', () => {
  assert.equal(val('status.contains("ctiv")', N), true)
  assert.equal(val('status.startsWith("Act")', N), true)
  assert.equal(val('status.endsWith("ve")', N), true)
  assert.equal(val('status.lower()', N), 'active')
  assert.equal(val('status.upper()', N), 'ACTIVE')
  assert.equal(val('status.length', N), 6)
  assert.equal(val('"".isEmpty()'), true)
  assert.equal(val('" x ".trim()'), 'x')
  assert.deepEqual(val('"a,b".split(",")'), ['a', 'b'])
  assert.equal(val('"aXbX".replace("X", "-")'), 'a-b-')
  assert.equal(val('tags.contains("work")', N), true)
  assert.equal(val('tags.contains("home")', N), false)
  assert.equal(val('tags.length', N), 2)
  assert.equal(val('tags.containsAny("x", "work")', N), true)
  assert.equal(val('tags.containsAll("x", "work")', N), false)
  assert.equal(val('tags.join(" | ")', N), 'work | work/urgent')
  assert.equal(val('[].isEmpty()'), true)
  assert.deepEqual(val('[1, 1, 2].unique()'), [1, 2])
  assert.equal(val('(2.345).toFixed(1)'), '2.3')
  assert.equal(val('(2.345).round(2)'), 2.35)
  assert.equal(val('file.inFolder("Projects")', N), true)
  assert.equal(val('file.inFolder("Proj")', N), false)
  assert.equal(val('file.hasTag("work")', N), true)
  assert.equal(val('file.hasTag("#urgent", "work/urgent")', N), true)
  assert.equal(val('file.hasTag("home")', N), false)
  assert.equal(val('file.hasProperty("status")', N), true)
  assert.equal(val('file.hasProperty("empty")', N), true)
  assert.equal(val('file.hasProperty("nope")', N), false)
  assert.equal(val('file.hasLink("Beta")', N), true)
  assert.equal(val('file.hasLink(link("People/Ann"))', N), true)
  assert.equal(val('related.contains(link("Beta"))', N), true)
  assert.equal(val('file.asLink().path', N), 'Projects/Alpha.md')
  const r = ev('status.frob()', N)
  assert.equal(r.value, null)
  assert.deepEqual(r.errors, ['Unknown method "frob()" on string'])
})
test('dates and durations', () => {
  assert.ok(val('due') === null)
  assert.equal(val('note.due.year', N), 2026)
  assert.equal(val('note.due.month', N), 12)
  assert.equal(val('note.due.day', N), 1)
  assert.equal(val('due.format("D MMM YYYY, dddd")', N), '1 Dec 2026, Tuesday')
  assert.equal(val('started.format("HH:mm [at] h A")', N), '09:30 at 9 AM')
  assert.equal(val('(due - today()).days', N), 9)
  assert.equal(val('(now() - started).hours', N), 50)
  assert.equal(val('due - "1w"', N).getDate(), 24)
  assert.equal(val('(due + "1M").month', N), 1)
  assert.equal(val('(due + duration("2d")).day', N), 3)
  assert.equal(val('due > today()', N), true)
  assert.equal(val('due > "2026-11-30"', N), true)
  assert.equal(val('due == date("2026-12-01")', N), true)
  assert.equal(val('now() - started < "3d"', N), true)
  assert.equal(val('now() - started > duration("1d")', N), true)
  assert.equal(val('(due - "2026-11-01").days', N), 30)
  assert.equal(val('date("2026-11-20T10:00:00Z").format("YYYY")'), '2026')
  assert.equal(val('due.date() == due', N), true)
})

// ------------------------------------------------------------ link equality
test('links: [[X]], [[X.base]] and [[Folder/X]] resolve to the same file', () => {
  const paths = ['Bases/X.base', 'Bases/X.md', 'Other/X.base', 'Notes/A.md', 'Notes/Sub/B.md', 'Folder/Y.md', 'Y.md']
  const resolve = makeResolver(paths)
  assert.equal(resolve('X.base', 'Bases/Note.md'), 'Bases/X.base')
  assert.equal(resolve('X.base', 'Other/Deep/Note.md'), 'Other/X.base')
  assert.equal(resolve('X', 'Notes/A.md'), 'Bases/X.md')
  assert.equal(resolve('Y'), 'Y.md')
  assert.equal(resolve('Folder/Y'), 'Folder/Y.md')
  assert.equal(resolve('b#heading|alias'), 'Notes/Sub/B.md')
  assert.equal(resolve('Nope'), null)
  const n = fm => toNotes([row('Bases/n.md', fm)])[0]
  const opts = { resolve, basePath: 'Bases/X.base' }
  assert.equal(val('note.base == link("X.base")', n('base: "[[X.base]]"'), opts), true)
  assert.equal(val('note.base == link("X.base")', n('base: "[[Bases/X.base]]"'), opts), true)
  assert.equal(val('note.base == link("Bases/X.base")', n('base: "[[X.base|Alias]]"'), opts), true)
  assert.equal(val('note.base == link("X.base")', n('base: "[[Other/X.base]]"'), opts), false)
  assert.equal(val('note.page == link("X")', n('page: "[[Bases/X]]"'), opts), true)
  assert.equal(val('note.page == link("X.md")', n('page: "[[X]]"'), opts), true)
  assert.equal(val('note.page == "[[X]]"', n('page: "[[Bases/X.md]]"'), opts), true)
  assert.equal(val('note.page == link("X")', n('page: "[[X.base]]"'), opts), false)
  assert.equal(val('note.page != link("Y")', n('page: "[[Folder/Y]]"'), opts), true)
  // without a resolver: compares normalised names
  assert.equal(val('note.base == link("X.base")', n('base: "[[X.base]]"')), true)
})

// ------------------------------------------------------------ notes
test('toNotes: wraps raw fm (LF, CRLF, empty, null), keeps first and last props, types values', () => {
  const [a, b, c, d, e] = toNotes([
    row('A.md', 'first: 1\nmid: x\nlast: "[[L]]"\n'),
    row('B.md', 'first: true\r\nlast: 2026-01-02\r\n'),
    row('C.md', 'only: no newline'),
    row('D.md', ''),
    row('E.md', null),
  ])
  assert.deepEqual(Object.keys(a.props), ['first', 'mid', 'last'])
  assert.equal(a.props.first, 1)
  assert.ok(a.props.last instanceof Link)
  assert.equal(a.props.last.target, 'L')
  assert.equal(b.props.first, true)
  assert.ok(b.props.last instanceof Date && b.props.last.dateOnly)
  assert.equal(c.props.only, 'no newline')
  assert.deepEqual(d.props, {})
  assert.deepEqual(e.props, {})
  assert.equal(e.file.mtime.getDate(), 20)
  // outside md.js's subset: falls back to the YAML parser
  const [f] = toNotes([row('F.md', 'nested:\n  a: 1\nlinks:\n  - "[[Q]]"\n')])
  assert.deepEqual(f.props.nested, { a: 1 })
  assert.ok(f.props.links[0] instanceof Link)
  // eager link paths
  const [g] = toNotes([row('G.md', 'x: "[[A]]"')], makeResolver(['Z/A.md']))
  assert.equal(g.props.x.path, 'Z/A.md')
})
test('formatValue', () => {
  assert.deepEqual(formatValue(null), { text: '', kind: 'empty' })
  assert.deepEqual(formatValue([]), { text: '', kind: 'empty' })
  assert.deepEqual(formatValue(''), { text: '', kind: 'empty' })
  assert.deepEqual(formatValue(true), { text: 'true', kind: 'bool' })
  assert.deepEqual(formatValue(0.1 + 0.2), { text: '0.3', kind: 'number' })
  assert.deepEqual(formatValue('hi'), { text: 'hi', kind: 'text' })
  assert.equal(formatValue(N.props.due).text, '2026-12-01')
  assert.equal(formatValue(N.props.started).text, '2026-11-20 09:30')
  assert.equal(formatValue(N.props.due).kind, 'date')
  const l = formatValue(new Link('[[Folder/Some Page|Shown]]'))
  assert.equal(l.kind, 'link'); assert.equal(l.text, 'Shown'); assert.equal(l.links[0].target, 'Folder/Some Page')
  assert.equal(formatValue(new Link('Folder/Some Page.md')).text, 'Some Page')
  const li = formatValue(N.props.related)
  assert.equal(li.kind, 'list'); assert.equal(li.text, 'Beta, plain'); assert.equal(li.links.length, 1); assert.equal(li.items.length, 2)
  assert.equal(formatValue(val('duration("1d 2h 3m")')).text, '1d 2h')
})

// ------------------------------------------------------------ views
const vault = toNotes([
  row('Books/Dune.md', 'base: "[[Books.base]]"\nauthor: Herbert\nrating: 5\nstatus: read\nyear: 1965\ntags: [scifi]'),
  row('Books/Emma.md', 'base: "[[Books.base]]"\nauthor: Austen\nrating: 4\nstatus: reading\nyear: 1815'),
  row('Books/Ulysses.md', 'base: "[[Books.base]]"\nauthor: Joyce\nstatus: want\nyear: 1922'),
  row('Books/Neuromancer.md', 'base: "[[Books.base]]"\nauthor: Gibson\nrating: 5\nstatus: read\nyear: 1984\ntags: [scifi, cyberpunk]'),
  row('Books/Draft.md', 'base: "[[Other.base]]"\nrating: 1'),
  row('Inbox/Loose.md', 'author: Nobody\nrating: 3'),
  row('Books/No fm.md', null),
])
const paths = [...vault.map(n => n.path), 'Books/Books.base', 'Books/Other.base']
const resolve = makeResolver(paths)
const run = (yaml, o = {}) => { const { config, errors } = parseBase(yaml); assert.deepEqual(errors, []); return runView(config, vault, { thisPath: 'Books/Books.base', resolve, now: NOW, ...o }) }
const BASE = 'filters:\n  and:\n    - note["base"] == link("Books.base")\n'
test('global filter, columns, labels, defaults', () => {
  const r = run(BASE + 'properties:\n  author:\n    displayName: Writer\n  note.rating:\n    displayName: Stars\nviews:\n  - type: table\n    name: All\n    order: [file.name, note.author, rating, formula.x, file.mtime]\nformulas:\n  x: rating * 2\n')
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.views, [{ name: 'All', type: 'table' }])
  assert.equal(r.view.total, 4)
  assert.deepEqual(rows(r), ['Books/Dune.md', 'Books/Emma.md', 'Books/Ulysses.md', 'Books/Neuromancer.md'])
  assert.deepEqual(r.view.columns.map(c => [c.id, c.label, c.kind, c.prop, c.editable]), [
    ['file.name', 'Name', 'file', null, false], ['note.author', 'Writer', 'note', 'author', true], ['rating', 'Stars', 'note', 'rating', true],
    ['formula.x', 'x', 'formula', null, false], ['file.mtime', 'Modified', 'file', null, false]])
  const c = r.view.groups[0].rows[0].cells
  assert.equal(formatValue(c['file.name']).text, 'Dune')
  assert.equal(c['file.name'].path, 'Books/Dune.md')
  assert.equal(c['note.author'], 'Herbert')
  assert.equal(c['formula.x'], 10)
  assert.equal(r.view.groups[0].rows[2].cells['formula.x'], null)
  // no views: a default table of the properties (or file.name)
  const d = run(BASE)
  assert.deepEqual(d.views, [{ name: 'Table', type: 'table' }])
  assert.deepEqual(d.view.columns.map(c => c.id), ['file.name'])
  assert.equal(d.view.total, 4)
})
test('filter groups: and / or / not, nested; view filters', () => {
  const r = run(`filters:
  or:
    - and:
        - note["base"] == link("Books.base")
        - rating >= 5
    - not:
        - file.inFolder("Books")
        - author == "Nobody"
views:
  - type: table
    name: A
  - type: cards
    name: B
    filters: author.startsWith("G")
  - type: list
    name: C
    filters:
      not:
        - author.startsWith("G")
`)
  assert.deepEqual(r.views.map(v => v.type), ['table', 'cards', 'list'])
  assert.deepEqual(rows(r).sort(), ['Books/Dune.md', 'Books/Neuromancer.md'])
})
test('view filters, view by name and index', () => {
  const y = BASE + 'views:\n  - type: table\n    name: A\n  - type: cards\n    name: B\n    filters: author.startsWith("G")\n  - type: list\n    name: C\n    filters:\n      not:\n        - author.startsWith("G")\n'
  assert.deepEqual(rows(run(y, { viewName: 'B' })), ['Books/Neuromancer.md'])
  assert.deepEqual(rows(run(y, { viewName: 1 })), ['Books/Neuromancer.md'])
  assert.equal(run(y, { viewName: 'C' }).view.total, 3)
  assert.equal(run(y, { viewName: 'missing' }).view.name, 'A')
  assert.equal(run(y, { viewName: 'C' }).view.type, 'list')
})
test('sort: multiple keys, direction, nulls last both ways', () => {
  const y = d => BASE + `views:\n  - type: table\n    name: S\n    sort:\n      - property: rating\n        direction: ${d}\n      - property: file.name\n        direction: ASC\n`
  assert.deepEqual(rows(run(y('DESC'))), ['Books/Dune.md', 'Books/Neuromancer.md', 'Books/Emma.md', 'Books/Ulysses.md'])
  assert.deepEqual(rows(run(y('ASC'))), ['Books/Emma.md', 'Books/Dune.md', 'Books/Neuromancer.md', 'Books/Ulysses.md'])
  assert.deepEqual(run(y('desc')).view.sort, [{ property: 'rating', direction: 'DESC' }, { property: 'file.name', direction: 'ASC' }])
  const s = run(BASE + 'views:\n  - type: table\n    name: S\n    sort:\n      - property: author\n        direction: ASC\n')
  assert.deepEqual(rows(s), ['Books/Emma.md', 'Books/Neuromancer.md', 'Books/Dune.md', 'Books/Ulysses.md'])
})
test('groupBy and limit', () => {
  const r = run(BASE + 'views:\n  - type: table\n    name: G\n    groupBy:\n      property: rating\n      direction: DESC\n    sort:\n      - property: year\n        direction: ASC\n')
  assert.deepEqual(r.view.groups.map(g => [g.label, g.rows.map(x => x.path)]), [
    ['5', ['Books/Dune.md', 'Books/Neuromancer.md']], ['4', ['Books/Emma.md']], ['', ['Books/Ulysses.md']]])
  assert.deepEqual(r.view.groupBy, { property: 'rating', direction: 'DESC' })
  const s = run(BASE + 'views:\n  - type: table\n    name: G\n    groupBy:\n      property: status\n')
  assert.deepEqual(s.view.groups.map(g => g.label), ['read', 'reading', 'want'])
  const l = run(BASE + 'views:\n  - type: table\n    name: L\n    limit: 2\n    sort:\n      - property: year\n        direction: DESC\n')
  assert.deepEqual(rows(l), ['Books/Neuromancer.md', 'Books/Dune.md'])
  assert.equal(l.view.total, 4); assert.equal(l.view.shown, 2); assert.equal(l.view.limit, 2)
})
test('cards image column, this', () => {
  const r = run(BASE + 'views:\n  - type: cards\n    name: C\n    order: [file.name]\n    image: cover\n')
  assert.equal(r.view.image, 'cover')
  assert.ok('cover' in r.view.groups[0].rows[0].cells)
  // this = the base file (or the embedding note)
  assert.equal(run('filters: file.folder == this.file.folder && rating > 4').view.total, 2)
  assert.equal(run('filters: author == this.author', { thisPath: 'Inbox/Loose.md', basePath: 'Books/Books.base' }).view.total, 1)
})
test('formulas: chained, cycles detected, unknowns reported once', () => {
  const r = run(BASE + `formulas:
  double: rating * 2
  quad: formula.double * 2
  label: if(formula.quad > 16, "top", "ok") + " " + author
  age: (today() - date(year + "-01-01")).days > 365 * 100
  a: formula.b + 1
  b: formula.a + 1
  self: formula.self
  bad: rating.frob()
views:
  - type: table
    name: F
    order: [formula.quad, formula.label, formula.age, formula.a, formula.self, formula.bad, formula.nope, nofn]
    filters: nope(1) || true
`)
  const c = r.view.groups[0].rows[0].cells
  assert.equal(c['formula.quad'], 20)
  assert.equal(c['formula.label'], 'top Herbert')
  assert.equal(c['formula.age'], false)
  assert.equal(r.view.groups[0].rows[1].cells['formula.age'], true)
  assert.equal(c['formula.a'], null)
  assert.equal(c['formula.self'], null)
  assert.deepEqual(r.errors.sort(), ['Formula cycle: a → b → a', 'Formula cycle: self → self', 'Unknown formula "formula.nope"', 'Unknown function "nope()"', 'Unknown method "frob()" on number'].sort())
})
test('bad expressions exclude rows and report, never throw', () => {
  const { config } = parseBase('filters: rating >')
  const r = runView(config, vault, {})
  assert.equal(r.view.total, 0)
  assert.equal(r.errors.length, 1)
  assert.match(r.errors[0], /Unexpected end of expression/)
  assert.doesNotThrow(() => runView(null, null))
  assert.doesNotThrow(() => runView({ views: 'x', filters: { bogus: 1 } }, vault))
})

// ------------------------------------------------------------ newNoteProps
test('newNoteProps: equality filters become property values', () => {
  const { config } = parseBase(`filters:
  and:
    - note["base"] == link("Books.base")
    - status == "want" && rating == 3
    - '"x y" == note.kind'
    - done == false
    - archived
    - '!hidden'
    - file.hasTag("#to-read")
    - shelves.contains("fiction")
    - rating > 2
  or:
    - ignored == 1
views:
  - type: table
    name: V
    filters: owner == this
`)
  assert.deepEqual(newNoteProps(config, 'V', 'Books/Books.base'), {
    base: '"[[Books.base]]"', status: 'want', rating: '3', kind: 'x y', done: 'false', archived: 'true', hidden: 'false', tags: '[to-read]', shelves: '[fiction]', owner: '"[[Books.base]]"' })
  assert.deepEqual(newNoteProps(parseBase(BASE).config), { base: '"[[Books.base]]"' })
  assert.deepEqual(newNoteProps({}), {})
  // the props really pass the filters
  const props = newNoteProps(parseBase(BASE).config)
  const fm = Object.entries(props).map(([k, v]) => `${k}: ${v}\n`).join('')
  const n = toNotes([row('Books/New.md', fm)])
  assert.equal(runView(parseBase(BASE).config, n, { thisPath: 'Books/Books.base', resolve: makeResolver([...paths, 'Books/New.md']) }).view.total, 1)
})

// ------------------------------------------------------------ editBase
const SRC = `filters:
  and:
    - note["base"] == link("Books.base")
# a comment that must survive
views:
  - type: table
    name: Table View   # name comment
    order:
      - file.name
      - author
  - type: cards
    name: Cards
`
const changed = (a, b) => { const x = a.split('\n'), y = b.split('\n'); return { kept: x.filter(l => y.includes(l)).length, x, y } }
test('editBase: no-op edits return the text unchanged', () => {
  assert.equal(editBase(SRC, { type: 'order', view: 0, order: ['file.name', 'author'] }), SRC)
  assert.equal(editBase(SRC, { type: 'view-rename', view: 'Cards', name: 'Cards' }), SRC)
  assert.equal(editBase(SRC, { type: 'sort', view: 0, sort: [] }), SRC)
  assert.equal(editBase(SRC, { type: 'set', view: 1, key: 'limit', value: null }), SRC)
  assert.equal(editBase(SRC, { type: 'order', view: 'missing', order: ['x'] }), SRC)
  assert.equal(editBase(SRC, null), SRC)
})
test('editBase: order, sort, rename, set, view-add change only their lines', () => {
  const o = editBase(SRC, { type: 'order', view: 'Table View', order: ['file.name', 'rating', 'note["x y"]'] })
  assert.equal(o, SRC.replace('      - author\n', '      - rating\n      - "note[\\"x y\\"]"\n'))
  assert.deepEqual(parseBase(o).config.views[0].order, ['file.name', 'rating', 'note["x y"]'])
  const s = editBase(SRC, { type: 'sort', view: 1, sort: [{ property: 'rating', direction: 'desc' }] })
  assert.equal(s, SRC + '    sort:\n      - property: rating\n        direction: DESC\n')
  const s2 = editBase(s, { type: 'sort', view: 1, sort: [{ property: 'file.name', direction: 'ASC' }] })
  assert.equal(s2, SRC + '    sort:\n      - property: file.name\n        direction: ASC\n')
  assert.equal(editBase(s2, { type: 'sort', view: 1, sort: [] }), SRC)
  const r = editBase(SRC, { type: 'view-rename', view: 'Table View', name: 'Everything: all' })
  assert.equal(r, SRC.replace('    name: Table View   # name comment\n', '    name: "Everything: all"\n'))
  const r0 = editBase(SRC, { type: 'view-rename', view: 0, name: 'T' }).split('\n')
  assert.equal(r0[6], '    name: T')
  const a = editBase(SRC, { type: 'view-add', view: { type: 'list', name: 'New view', order: ['file.name'] } })
  assert.equal(a, SRC + '  - type: list\n    name: New view\n    order:\n      - file.name\n')
  assert.equal(parseBase(a).config.views[2].name, 'New view')
  const l = editBase(SRC, { type: 'set', view: 0, key: 'limit', value: 5 })
  assert.equal(parseBase(l).config.views[0].limit, 5)
  assert.equal(editBase(l, { type: 'set', view: 0, key: 'limit', value: null }), SRC)
  assert.equal(changed(SRC, l).kept, SRC.split('\n').length)
})
test('editBase: first key on the dash line, CRLF, missing views, no trailing newline', () => {
  const t = 'views:\n  - name: A\n    type: table\n'
  assert.equal(editBase(t, { type: 'view-rename', view: 'A', name: 'B' }), 'views:\n  - name: B\n    type: table\n')
  assert.equal(editBase(t, { type: 'set', view: 0, key: 'name', value: null }), 'views:\n  - type: table\n')
  const crlf = SRC.replace(/\n/g, '\r\n')
  assert.equal(editBase(crlf, { type: 'order', view: 0, order: ['x'] }), SRC.replace('      - file.name\n      - author\n', '      - x\n').replace(/\n/g, '\r\n'))
  assert.equal(editBase(crlf, { type: 'order', view: 0, order: ['file.name', 'author'] }), crlf)
  assert.equal(editBase('filters: x == 1\n', { type: 'view-add', view: { name: 'T' } }), 'filters: x == 1\nviews:\n  - type: table\n    name: T\n')
  assert.equal(editBase('filters: x == 1', { type: 'view-add', view: { name: 'T' } }), 'filters: x == 1\nviews:\n  - type: table\n    name: T')
  assert.equal(editBase('views: []\n', { type: 'view-add', view: { name: 'T' } }), 'views:\n  - type: table\n    name: T\n')
  assert.equal(editBase('views:\n  - type: table\n    name: T', { type: 'set', view: 0, key: 'limit', value: 3 }), 'views:\n  - type: table\n    name: T\n    limit: 3')
})

// BASES_VAULT=/path/to/vault-copy: every .base there survives no-op edits byte-for-byte
test('editBase: vault bases round-trip unchanged', { skip: !process.env.BASES_VAULT }, () => {
  const out = [], walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) if (!e.name.startsWith('.')) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : p.endsWith('.base') && out.push(p) } }
  walk(process.env.BASES_VAULT)
  assert.ok(out.length)
  for (const f of out) {
    const text = fs.readFileSync(f, 'utf8'), { config, errors } = parseBase(text)
    assert.deepEqual(errors, [])
    config.views.forEach((v, i) => {
      for (const e of [{ type: 'order', order: v.order }, { type: 'view-rename', name: v.name }, { type: 'sort', sort: [] }, { type: 'set', key: 'type', value: v.type }])
        assert.equal(editBase(text, { ...e, view: i }), text)
      const s = editBase(text, { type: 'sort', view: i, sort: [{ property: 'file.name', direction: 'ASC' }] })
      assert.notEqual(s, text)
      assert.equal(editBase(s, { type: 'sort', view: i, sort: [] }), text)
    })
  }
})

// ------------------------------------------------------------ select / multi-select
const fnotes = list => toNotes(list.map((fm, i) => row(`n${i}.md`, fm)))
const fieldOf = (list, id, cfg = {}) => propertyField(cfg, fnotes(list), id)

test('optionColor: stable, from the palette, case and space insensitive', () => {
  const pal = COLORS.slice(1)
  for (const v of ['Done', 'In progress', 'sci-fi', '', '日本語', 'a'.repeat(200)]) assert.ok(pal.includes(optionColor(v)), v)
  assert.equal(optionColor('Done'), optionColor('Done'))
  assert.equal(optionColor(' done '), optionColor('Done'))
  // a known value pins the hash, so colours don't shift between releases
  assert.equal(optionColor('Done'), optionColor('DONE'))
  const spread = new Set(['Planned', 'In progress', 'Done', 'Blocked', 'Idea', 'Review', 'fiction', 'design', 'programming', 'science', 'web', 'home'].map(optionColor))
  assert.ok(spread.size >= 5, 'hashes spread over the palette: ' + [...spread])
  assert.ok(!pal.includes('gray'), 'gray is only for explicit colours')
})

test('propertyField: options by frequency then name; lists are multi-select', () => {
  const f = fieldOf(['status: Done', 'status: Planned', 'status: Done', 'status: In progress', 'status: Planned', 'status: Done', 'other: 1'], 'status')
  assert.equal(f.type, 'select'); assert.equal(f.inferred, 'select'); assert.equal(f.configured, false)
  assert.deepEqual(f.options.map(o => [o.value, o.count]), [['Done', 3], ['Planned', 2], ['In progress', 1]])
  assert.equal(f.options[0].color, optionColor('Done'))
  const t = fieldOf(['tags:\n  - b\n  - a', 'tags: [a, c]', 'tags: [a]', 'tags:\n  - c'], 'tags')
  assert.equal(t.type, 'multiselect')
  assert.deepEqual(t.options.map(o => o.value), ['a', 'c', 'b'])
  // a scalar in a mostly-list column still counts as one option
  assert.equal(fieldOf(['tags: [a, b]', 'tags: a', 'tags: [b]'], 'tags').type, 'multiselect')
  // ties: name order (numeric aware)
  assert.deepEqual(fieldOf(['k: b', 'k: a', 'k: a', 'k: b', 'k: c'], 'k').options.map(o => o.value), ['a', 'b', 'c'])
  // note.x and note["x"] ids
  assert.equal(fieldOf(['status: A', 'status: A', 'status: A'], 'note.status').type, 'select')
  assert.equal(fieldOf(['status: A', 'status: A', 'status: A'], 'note["status"]').type, 'select')
})

test('propertyField inference: conservative negatives', () => {
  const rep = (k, vals) => vals.map(v => `${k}: ${v}`)
  // too few repeats
  assert.equal(fieldOf(rep('author', ['Ann', 'Bob', 'Cy', 'Dee']), 'author').type, 'text')
  assert.equal(fieldOf(rep('author', ['Ann', 'Ann', 'Bob']), 'author').type, 'text')
  assert.equal(fieldOf(rep('owner', ['Ann', 'Ann', 'Bob', 'Bob']), 'owner').type, 'select')
  // titles and other names never become selects
  for (const k of ['title', 'Title', 'name', 'description', 'url', 'cover', 'aliases']) assert.notEqual(fieldOf(rep(k, ['A', 'A', 'A', 'B']), k).type, 'select', k)
  assert.equal(propertyField({}, fnotes(['x: 1']), 'file.name').type, null)
  assert.equal(propertyField({}, fnotes(['x: 1']), 'formula.x').type, null)
  // URLs
  assert.equal(fieldOf(rep('site', ['https://a.com', 'https://a.com', 'https://a.com']), 'site').type, 'text')
  assert.equal(fieldOf(rep('site', ['www.a.com', 'www.a.com', 'www.a.com']), 'site').type, 'text')
  // numbers, dates, booleans keep their types
  assert.equal(fieldOf(rep('rating', [4, 5, 5, 4, 5]), 'rating').type, 'number')
  assert.equal(fieldOf(rep('due', ['2026-01-01', '2026-01-01', '2026-01-01']), 'due').type, 'date')
  assert.equal(fieldOf(rep('done', ['true', 'false', 'true', 'true']), 'done').type, 'checkbox')
  // mixed numbers and text
  assert.equal(fieldOf(rep('k', ['a', 'a', 'a', 3]), 'k').type, 'text')
  // long text
  const long = 'This is a sentence that is clearly prose and far too long for a pill'
  assert.equal(fieldOf(rep('summary2', [long, long, long]), 'summary2').type, 'text')
  // more than 12 distinct values
  const many = Array.from({ length: 13 }, (_, i) => 'v' + i)
  assert.equal(fieldOf(rep('k', [...many, ...many]), 'k').type, 'text')
  assert.equal(fieldOf(rep('k', [...many.slice(0, 12), ...many.slice(0, 12)]), 'k').type, 'select')
  // lists of links stay links
  assert.equal(fieldOf(['rel:\n  - "[[A]]"\n  - "[[B]]"', 'rel: ["[[A]]"]'], 'rel').type, 'link')
  // empty column
  assert.equal(fieldOf(['x: 1'], 'nothing').type, 'text')
})

test('propertyField: configured type and options win; colours validated', () => {
  const cfg = parseBase(`properties:
  status:
    displayName: Status
    type: select
    options:
      - value: Planned
        color: gray
      - value: Done
        color: GREEN
      - value: Wild
        color: chartreuse
      - Plain
  note.author:
    type: multi-select
  rating:
    type: Select
`).config
  const notes = fnotes(['status: Done\nauthor: Ann\nrating: 4', 'status: Blocked\nauthor: Bob\nrating: 5'])
  const f = propertyField(cfg, notes, 'status')
  assert.equal(f.type, 'select'); assert.equal(f.configured, true)
  assert.deepEqual(f.options.map(o => [o.value, o.color, o.count, o.configured]), [
    ['Planned', 'gray', 0, true], ['Done', 'green', 1, true], ['Wild', optionColor('Wild'), 0, true], ['Plain', optionColor('Plain'), 0, true], ['Blocked', optionColor('Blocked'), 1, false]])
  assert.equal(propertyField(cfg, notes, 'author').type, 'multiselect')
  const r = propertyField(cfg, notes, 'rating')
  assert.equal(r.type, 'select'); assert.equal(r.inferred, 'number')
  assert.deepEqual(r.options.map(o => o.value), ['4', '5'])
  assert.deepEqual(['multiselect', 'Multi-select', 'multi_select', 'select', 'CHECKBOX', 'date', 'number', 'text', 'nope'].map(normType),
    ['multiselect', 'multiselect', 'multiselect', 'select', 'checkbox', 'date', 'number', 'text', null])
})

test('runView: columns carry fields; options come from every note the base sees', () => {
  const B = `filters: 'base == "x"'\nviews:\n  - type: table\n    name: T\n    filters: 'status == "Done"'\n    order: [file.name, status, tags]\n    groupBy: status\n    cardSize: 180\n`
  const ns = fnotes(['base: x\nstatus: Done\ntags: [a]', 'base: x\nstatus: Done\ntags: [a, b]', 'base: x\nstatus: Planned', 'base: x\nstatus: Planned', 'status: Other\nbase: y'])
  const r = runView(parseBase(B).config, ns, { viewName: 'T' })
  assert.deepEqual(rows(r), ['n0.md', 'n1.md'])
  const st = r.view.columns.find(c => c.id === 'status').field
  assert.equal(st.type, 'select')
  assert.deepEqual(st.options.map(o => o.value), ['Done', 'Planned'])
  assert.equal(r.view.columns.find(c => c.id === 'tags').field.type, 'multiselect')
  assert.equal(r.view.columns[0].field.type, null)
  assert.equal(r.view.groupField.type, 'select')
  assert.equal(r.view.cardSize, 180)
})

const PSRC = `filters:
  and:
    - note["base"] == link("P.base")
properties:
  file.name:
    displayName: Project   # keep me
  status:
    displayName: Status
views:
  - type: table
    name: All
`
const diffLines = (a, b) => { const x = a.split('\n'), y = b.split('\n'); let i = 0; while (i < x.length && x[i] === y[i]) i++; let j = 0; while (j < x.length - i && j < y.length - i && x.at(-1 - j) === y.at(-1 - j)) j++; return { del: x.slice(i, x.length - j), add: y.slice(i, y.length - j) } }

test('editBase property: type and options, line-preserving and reversible', () => {
  const a = editBase(PSRC, { type: 'property', id: 'status', key: 'type', value: 'select' })
  assert.deepEqual(diffLines(PSRC, a), { del: [], add: ['    type: select'] })
  assert.ok(parseBase(a).errors.length === 0)
  assert.equal(parseBase(a).config.properties.status.type, 'select')
  const b = editBase(a, { type: 'property', id: 'status', key: 'type', value: 'multiselect' })
  assert.deepEqual(diffLines(a, b), { del: ['    type: select'], add: ['    type: multiselect'] })
  const opts = [{ value: 'Done', color: 'green' }, { value: 'In progress', color: 'blue' }, { value: '2026', color: 'red' }]
  const c = editBase(b, { type: 'property', id: 'status', key: 'options', value: opts })
  assert.deepEqual(diffLines(b, c).del, [])
  assert.deepEqual(diffLines(b, c).add, ['    options:', '      - value: Done', '        color: green', '      - value: In progress', '        color: blue', '      - value: "2026"', '        color: red'])
  assert.deepEqual(parseBase(c).config.properties.status.options, [{ value: 'Done', color: 'green' }, { value: 'In progress', color: 'blue' }, { value: '2026', color: 'red' }])
  // replacing options only touches the options block
  const d = editBase(c, { type: 'property', id: 'status', key: 'options', value: [{ value: 'Done', color: 'purple' }] })
  assert.deepEqual(diffLines(c, d), { del: ['        color: green', '      - value: In progress', '        color: blue', '      - value: "2026"', '        color: red'], add: ['        color: purple'] })
  // removing returns the original text
  assert.equal(editBase(editBase(d, { type: 'property', id: 'status', key: 'options', value: null }), { type: 'property', id: 'status', key: 'type', value: null }), PSRC)
  // no-ops
  assert.equal(editBase(a, { type: 'property', id: 'status', key: 'type', value: 'select' }), a)
  assert.equal(editBase(PSRC, { type: 'property', id: 'status', key: 'type', value: null }), PSRC)
  assert.equal(editBase(PSRC, { type: 'property', id: 'nope', key: 'type', value: null }), PSRC)
  assert.equal(editBase(PSRC, { type: 'property', id: '', key: 'type', value: 'x' }), PSRC)
})

test('editBase property: new entries, note.x ids, flow maps, missing properties, CRLF', () => {
  const a = editBase(PSRC, { type: 'property', id: 'tags', key: 'type', value: 'multiselect' })
  assert.deepEqual(diffLines(PSRC, a), { del: [], add: ['  tags:', '    type: multiselect'] })
  // removing the only key drops the entry again
  assert.equal(editBase(a, { type: 'property', id: 'tags', key: 'type', value: null }), PSRC)
  // note.status finds the bare "status" entry
  const n = editBase(PSRC, { type: 'property', id: 'note.status', key: 'type', value: 'select' })
  assert.equal(n, editBase(PSRC, { type: 'property', id: 'status', key: 'type', value: 'select' }))
  // flow maps are rewritten as blocks for that entry only
  const flow = 'properties:\n  status: { displayName: Status }\n  owner: {displayName: Owner}\nviews: []\n'
  assert.equal(editBase(flow, { type: 'property', id: 'status', key: 'type', value: 'select' }), 'properties:\n  status:\n    displayName: Status\n    type: select\n  owner: {displayName: Owner}\nviews: []\n')
  const flow2 = 'properties: {status: {displayName: S}}\nviews: []\n'
  assert.equal(editBase(flow2, { type: 'property', id: 'status', key: 'type', value: 'select' }), 'properties:\n  status:\n    displayName: S\n    type: select\nviews: []\n')
  // no properties: inserted before views, or at the end
  assert.equal(editBase('filters: x\nviews:\n  - type: table\n', { type: 'property', id: 'k', key: 'type', value: 'select' }), 'filters: x\nproperties:\n  k:\n    type: select\nviews:\n  - type: table\n')
  assert.equal(editBase('filters: x', { type: 'property', id: 'k', key: 'type', value: 'select' }), 'filters: x\nproperties:\n  k:\n    type: select')
  assert.equal(editBase('', { type: 'property', id: 'k', key: 'type', value: 'select' }), 'properties:\n  k:\n    type: select\n')
  assert.equal(editBase('properties:\nviews: []\n', { type: 'property', id: 'k', key: 'type', value: 'select' }), 'properties:\n  k:\n    type: select\nviews: []\n')
  // CRLF stays CRLF
  const crlf = PSRC.replace(/\n/g, '\r\n'), c = editBase(crlf, { type: 'property', id: 'status', key: 'type', value: 'select' })
  assert.equal(c, editBase(PSRC, { type: 'property', id: 'status', key: 'type', value: 'select' }).replace(/\n/g, '\r\n'))
  // comments on other lines survive
  assert.ok(editBase(PSRC, { type: 'property', id: 'file.name', key: 'type', value: 'text' }).includes('    displayName: Project   # keep me\n    type: text\n'))
})

test('editBase set cardSize on a view', () => {
  const a = editBase(PSRC, { type: 'set', view: 'All', key: 'cardSize', value: 240 })
  assert.deepEqual(diffLines(PSRC, a), { del: [], add: ['    cardSize: 240'] })
  const b = editBase(a, { type: 'set', view: 'All', key: 'cardSize', value: 320 })
  assert.deepEqual(diffLines(a, b), { del: ['    cardSize: 240'], add: ['    cardSize: 320'] })
})

test('multi-select values are written as YAML block lists, like Tags', () => {
  const fm = '---\nbase: "[[P.base]]"\nstatus: Done\ntags:\n  - app\n  - release\nowner: Sam\n---\n'
  // add one: only the list grows
  const a = fmSet(fm, 'tags', ['app', 'release', 'web'])
  assert.equal(a, fm.replace('  - release\n', '  - release\n  - web\n'))
  // remove one
  assert.equal(fmSet(fm, 'tags', ['release']), fm.replace('  - app\n', ''))
  // a new multi-select property is a block list
  assert.equal(fmSet(fm, 'genres', ['fiction', 'sci-fi']), fm.replace(/---\n$/, 'genres:\n  - fiction\n  - sci-fi\n---\n'))
  // a scalar becomes a block list
  assert.equal(fmSet(fm, 'status', ['Done', 'Planned']), fm.replace('status: Done\n', 'status:\n  - Done\n  - Planned\n'))
  // flow lists stay flow
  assert.equal(fmSet('---\ntags: [a]\n---\n', 'tags', ['a', 'b']), '---\ntags: [a, b]\n---\n')
  // select: a plain string
  assert.equal(fmSet(fm, 'status', 'In progress'), fm.replace('status: Done', 'status: In progress'))
  // values that need quotes get them
  assert.equal(fmSet(fm, 'status', 'a: b'), fm.replace('status: Done', 'status: "a: b"'))
})

test('view width: set, change and remove only the width line; runView normalises it', () => {
  const a = editBase(PSRC, { type: 'set', view: 'All', key: 'width', value: 'extra' })
  assert.deepEqual(diffLines(PSRC, a), { del: [], add: ['    width: extra'] })
  const b = editBase(a, { type: 'set', view: 'All', key: 'width', value: 'fit' })
  assert.deepEqual(diffLines(a, b), { del: ['    width: extra'], add: ['    width: fit'] })
  assert.equal(editBase(b, { type: 'set', view: 'All', key: 'width', value: null }), PSRC)
  assert.equal(editBase(PSRC, { type: 'set', view: 'All', key: 'width', value: null }), PSRC)
  assert.equal(editBase(a, { type: 'set', view: 'All', key: 'width', value: 'extra' }), a)
  // the first key on the dash line, CRLF
  const t = 'views:\n  - name: T\n    type: table\n'
  assert.equal(editBase(t, { type: 'set', view: 'T', key: 'width', value: 'fit' }), t + '    width: fit\n')
  assert.equal(editBase(PSRC.replace(/\n/g, '\r\n'), { type: 'set', view: 0, key: 'width', value: 'extra' }), a.replace(/\n/g, '\r\n'))
  const w = x => runView(parseBase(x).config, [], {}).view.width
  assert.equal(w(a), 'extra'); assert.equal(w(b), 'fit'); assert.equal(w(PSRC), null)
  assert.equal(w(editBase(PSRC, { type: 'set', view: 0, key: 'width', value: 'huge' })), null)
})


// ------------------------------------------------------------ views as blocks; columns
const VSRC = `filters: x == 1
views:
  - type: table
    name: A   # first
    order:
      - file.name
  # between A and B
  - type: cards
    name: B
  - name: C
    type: list
    limit: 3
`
const names = t => parseBase(t).config.views.map(v => v.name)
test('editBase view-move: blocks move intact, round trip, edges', () => {
  const a = editBase(VSRC, { type: 'view-move', view: 'A', to: 2 })
  assert.deepEqual(names(a), ['B', 'C', 'A'])
  assert.ok(a.includes('  - type: table\n    name: A   # first\n    order:\n      - file.name\n'))
  assert.ok(a.includes('  # between A and B\n'))
  assert.deepEqual(parseBase(a).errors, [])
  assert.equal(editBase(a, { type: 'view-move', view: 'A', to: 0 }), VSRC)
  const b = editBase(VSRC, { type: 'view-move', view: 2, to: 1 })
  assert.deepEqual(names(b), ['A', 'C', 'B'])
  assert.equal(editBase(b, { type: 'view-move', view: 'C', to: 2 }), VSRC)
  assert.equal(editBase(VSRC, { type: 'view-move', view: 'A', to: 0 }), VSRC)
  assert.equal(editBase(VSRC, { type: 'view-move', view: 'A', to: 99 }), editBase(VSRC, { type: 'view-move', view: 'A', to: 2 }))
  assert.equal(editBase(VSRC, { type: 'view-move', view: 'nope', to: 1 }), VSRC)
  // no trailing newline and CRLF
  const open = VSRC.slice(0, -1), crlf = VSRC.replace(/\n/g, '\r\n')
  assert.equal(editBase(open, { type: 'view-move', view: 'C', to: 0 }), editBase(VSRC, { type: 'view-move', view: 'C', to: 0 }).slice(0, -1))
  assert.equal(editBase(crlf, { type: 'view-move', view: 'C', to: 0 }), editBase(VSRC, { type: 'view-move', view: 'C', to: 0 }).replace(/\n/g, '\r\n'))
})
test('editBase view-delete and view-duplicate', () => {
  const d = editBase(VSRC, { type: 'view-delete', view: 'B' })
  assert.deepEqual(names(d), ['A', 'C'])
  assert.deepEqual(diffLines(VSRC, d), { del: ['  # between A and B', '  - type: cards', '    name: B'], add: [] }, 'its comment goes with it')
  assert.equal(editBase('views:\n  - name: Only\n', { type: 'view-delete', view: 0 }), 'views:\n  - name: Only\n', 'never the last view')
  assert.deepEqual(names(editBase(VSRC, { type: 'view-delete', view: 'C' })), ['A', 'B'])
  const c = editBase(VSRC, { type: 'view-duplicate', view: 'A', name: 'A copy' })
  assert.deepEqual(names(c), ['A', 'A copy', 'B', 'C'])
  assert.deepEqual(diffLines(VSRC, c), { del: [], add: ['  - type: table', '    name: A copy', '    order:', '      - file.name'] })
  // first key on the dash line
  assert.deepEqual(names(editBase(VSRC, { type: 'view-duplicate', view: 'C', name: 'D' })), ['A', 'B', 'C', 'D'])
  assert.ok(editBase(VSRC, { type: 'view-duplicate', view: 'C', name: 'D' }).endsWith('  - name: C\n    type: list\n    limit: 3\n  - name: D\n    type: list\n    limit: 3\n'))
  assert.equal(editBase(VSRC, { type: 'view-duplicate', view: 'C', name: '' }), VSRC)
})
test('editBase: view add, rename, type, order, hide, displayName change only their lines', () => {
  const a = editBase(VSRC, { type: 'view-add', view: { type: 'list', name: 'List 2', order: ['file.name', 'status'] } })
  assert.deepEqual(diffLines(VSRC, a), { del: [], add: ['  - type: list', '    name: List 2', '    order:', '      - file.name', '      - status'] })
  const r = editBase(VSRC, { type: 'view-rename', view: 'B', name: 'Gallery' })
  assert.deepEqual(diffLines(VSRC, r), { del: ['    name: B'], add: ['    name: Gallery'] })
  const ty = editBase(VSRC, { type: 'set', view: 'B', key: 'type', value: 'table' })
  assert.deepEqual(diffLines(VSRC, ty), { del: ['  - type: cards'], add: ['  - type: table'] })
  const o = editBase(VSRC, { type: 'order', view: 'A', order: ['status', 'file.name'] })
  assert.deepEqual(diffLines(VSRC, o), { del: [], add: ['      - status'] })
  const hide = editBase(o, { type: 'order', view: 'A', order: ['file.name'] })
  assert.equal(hide, VSRC)
  const dn = editBase(VSRC, { type: 'property', id: 'status', key: 'displayName', value: 'State' })
  assert.deepEqual(diffLines(VSRC, dn), { del: [], add: ['properties:', '  status:', '    displayName: State'] })
  assert.equal(editBase(dn, { type: 'property', id: 'status', key: 'displayName', value: null }), dn.replace('properties:\n  status:\n    displayName: State\n', 'properties:\n  status:\n'))
})

// ------------------------------------------------------------ shared pages: prefiltered rows
test('toNotes: shared-page rows use the name as the path and keep the id', () => {
  const ns = toNotes([{ id: 'r1', name: 'Burrow 1.0.md', fm: 'status: Done', mtime: 1, ctime: 1, size: 9 }, { id: 'r2', name: 'Bare', fm: null }])
  assert.equal(ns[0].path, 'r1/Burrow 1.0.md'); assert.equal(ns[0].file.basename, 'Burrow 1.0'); assert.equal(ns[0].file.folder, ''); assert.equal(ns[0].id, 'r1')
  // two shared rows with the same name stay separate
  const dup = toNotes([{ id: 'r0', name: 'Notes.md', fm: '' }, { id: 'r1', name: 'Notes.md', fm: '' }])
  assert.notEqual(dup[0].path, dup[1].path); assert.equal(dup[1].file.name, 'Notes.md')
  assert.equal(ns[1].path, 'r2/Bare.md'); assert.equal(ns[1].file.basename, 'Bare')
})
test('runView prefiltered: no filters run; sort, group, formulas and fields still do', () => {
  const B = `filters: 'base == "x"'
formulas:
  twice: rating * 2
views:
  - type: table
    name: T
    filters: 'rating > 100'
    order: [file.name, status, formula.twice, tags]
    sort:
      - property: rating
        direction: DESC
    groupBy: status
`
  const rows = [{ id: 'a', name: 'A.md', fm: 'status: Done\nrating: 3\ntags: [x]' }, { id: 'b', name: 'B.md', fm: 'status: Done\nrating: 5\ntags: [x, y]' },
    { id: 'c', name: 'C.md', fm: 'status: Planned\nrating: 4' }, { id: 'd', name: 'D.md', fm: 'status: Planned\nrating: 1' }]
  const cfg = parseBase(B).config, ns = toNotes(rows)
  assert.equal(runView(cfg, ns, { viewName: 'T' }).view.total, 0, 'without the option the filters exclude them')
  const r = runView(cfg, ns, { viewName: 'T', prefiltered: true })
  assert.equal(r.view.total, 4)
  assert.deepEqual(r.view.groups.map(g => [g.label, g.rows.map(x => x.path)]), [['Done', ['b/B.md', 'a/A.md']], ['Planned', ['c/C.md', 'd/D.md']]])
  assert.deepEqual(r.view.groups[0].rows.map(x => x.id), ['b', 'a'])
  assert.equal(r.view.groups[0].rows[0].cells['formula.twice'], 10)
  assert.equal(r.view.groups[0].rows[0].cells['file.name'].text, 'B')
  assert.equal(r.view.columns.find(c => c.id === 'status').field.type, 'select')
  assert.equal(r.view.columns.find(c => c.id === 'tags').field.type, 'multiselect')
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.view.propKeys, ['rating', 'status', 'tags'])
})

test('relations and rollups: list lambdas, link.asFile() and the rollup formulas', async () => {
  const { rollupFormula, rollupOf, relationRows, ROLLUPS } = await import('../web/bases.js')
  const P = ['T/T.base', 'T/A.md', 'T/B.md', 'T/C.md', 'P/X.md'], R = makeResolver(P)
  const notes = toNotes([
    { path: 'T/A.md', fm: 'Hours: 3\nDone: true\n' }, { path: 'T/B.md', fm: 'Hours: 4.5\nDone: false\n' }, { path: 'T/C.md', fm: 'Done: true\n' },
    { path: 'P/X.md', fm: 'My tasks:\n  - "[[A]]"\n  - "[[B]]"\n  - "[[C]]"\n  - "[[Gone]]"\n' },
  ], R)
  const x = notes[3], run = (fn, property) => {
    const r = evaluate(rollupFormula({ relation: 'My tasks', property, fn }), x, { resolve: R, notes })
    assert.deepEqual(r.errors, [], fn)
    return r.value
  }
  assert.equal(run('count', 'Hours'), 4)
  assert.equal(run('counta', 'Hours'), 2)
  assert.equal(run('sum', 'Hours'), 7.5)
  assert.equal(run('average', 'Hours'), 3.75)
  assert.equal(run('min', 'Hours'), 3)
  assert.equal(run('max', 'Hours'), 4.5)
  assert.equal(run('unique', 'Done'), 2)
  assert.equal(run('checked', 'Done'), 2)
  assert.equal(run('percent', 'Done'), '50%')
  assert.deepEqual(run('show', 'Hours'), [3, 4.5])
  assert.equal(ROLLUPS.length, 10)
  // the lambdas on their own
  const ev = s => evaluate(s, x, { resolve: R, notes }).value
  assert.deepEqual(ev('[1, 2, 3].map(value * 10 + index)'), [10, 21, 32])
  assert.deepEqual(ev('[1, 2, 3, 4].filter(value > 2)'), [3, 4])
  assert.equal(ev('[1, 2, 3].reduce(acc + value, 10)'), 16)
  assert.deepEqual(ev('[3, 1, 2].sort().reverse()'), [3, 2, 1])
  assert.equal(ev('(-2.5).abs().ceil()'), 3)
  // a rollup's config counts only while its formula is the one made from it
  const ru = { relation: 'tasks', property: 'hours', function: 'sum' }
  const cfg = { formulas: { H: rollupFormula({ relation: 'tasks', property: 'hours', fn: 'sum' }) }, properties: { 'formula.H': { rollup: ru } } }
  assert.deepEqual(rollupOf(cfg, 'formula.H'), { relation: 'tasks', property: 'hours', fn: 'sum' })
  assert.equal(rollupOf({ ...cfg, formulas: { H: '1' } }, 'formula.H'), null)
  assert.deepEqual(relationRows('T/T.base', notes).map(n => n.path), ['T/A.md', 'T/B.md', 'T/C.md'])
  // a relation column's type and database
  const f = propertyField({ properties: { tasks: { type: 'relation', database: 'T/T.base' } } }, notes, 'tasks')
  assert.equal(f.type, 'relation'); assert.equal(f.database, 'T/T.base')
  // formulas written into a .base and removed again, the rest byte for byte
  const t0 = 'filters:\n  and:\n    - file.ext == "md"\nviews:\n  - type: table\n    name: T\n'
  const t1 = editBase(t0, { type: 'formula', name: 'H', value: 'a + "b"' })
  assert.equal(parseBase(t1).config.formulas.H, 'a + "b"')
  assert.equal(editBase(t1, { type: 'formula', name: 'H', value: null }), t0)
})

test('a base never lists the pages in its Templates folder', () => {
  for (const [b, n, want] of [
    ['W/Projects/Projects.base', 'W/Projects/Templates/Brief.md', false],
    ['W/Projects/Projects.base', 'W/Projects/Templates/Templates.md', false],
    ['W/Projects/Projects.base', 'W/Projects/Idea.md', true],
    ['W/Mixed.base', 'W/Templates/Brief.md', false],
    ['W/Mixed.base', 'W/Sub/Templates/Brief.md', true],
    ['W/Mixed.base', 'W/Templatesx/Brief.md', true],
    ['W/Mixed.base', 'Templates/Brief.md', true],
    ['Top.base', 'Templates/Brief.md', false],
    ['Top.base', 'A/Templates/Brief.md', true],
  ]) assert.equal(dbRow(b, n), want, `${b} ${n}`)
  const { config } = parseBase('filters:\n  and:\n    - file.inFolder("W")\n')
  const r = runView(config, toNotes([row('W/A.md', ''), row('W/Templates/T.md', '')]), { basePath: 'W/Mixed.base', now: NOW })
  assert.deepEqual(rows(r), ['W/A.md'])
})

test('renaming a property in expressions', () => {
  const r = (s, a = 'status', b = 'state') => renameInExpr(s, a, b)
  assert.equal(r('status == "Open" && note.status != "x" && note["status"]'), 'state == "Open" && note.state != "x" && note.state')
  // other names, method calls, related rows' properties and strings stay
  assert.equal(r('statusx && list(status).map(value.status) && "status" && file.status'), 'statusx && list(state).map(value.status) && "status" && file.status')
  assert.equal(r('status == 1', 'status', 'read on'), 'note["read on"] == 1')
  assert.equal(r('note.status', 'status', 'read on'), 'note["read on"]')
  assert.equal(r('status(', 'status', 'x'), 'status(')
  assert.equal(r('file.name', 'file', 'x'), 'file.name')
})

test('renaming a property in a base', () => {
  const base = [
    'filters:',
    '  and:',
    '    - file.inFolder("P")',
    '    - due != null',
    'formulas:',
    '  Late: "if(due < today(), \\"late\\")"',
    '  Hours: "list(tasks).map(value.asFile().properties.hours)"',
    'properties:',
    '  due:',
    '    displayName: Due',
    '    type: date',
    '  status:',
    '    displayName: Status',
    '  formula.Hours:',
    '    rollup:',
    '      relation: tasks',
    '      property: hours',
    'views:',
    '  - type: table',
    '    name: All',
    '    order:',
    '      - file.name',
    '      - due',
    '    sort:',
    '      - property: due',
    '        direction: ASC',
    '    columnSize:',
    '      note.due: 120',
    '  - type: list',
    '    name: By due',
    '    groupBy:',
    '      property: due',
    '      direction: ASC',
    '',
  ].join('\n')
  const out = renamePropInBase(base, 'due', 'deadline')
  const { config, errors } = parseBase(out)
  assert.deepEqual(errors, [])
  assert.deepEqual(config.filters, { and: ['file.inFolder("P")', 'deadline != null'] })
  assert.equal(config.formulas.Late, 'if(deadline < today(), "late")')
  assert.equal(config.formulas.Hours, base.match(/Hours: "(.*)"/)[1])
  assert.deepEqual(config.properties.deadline, { type: 'date' })
  assert.equal(config.properties.due, undefined)
  assert.deepEqual(config.properties.status, { displayName: 'Status' })
  assert.deepEqual(config.views[0].order, ['file.name', 'deadline'])
  assert.deepEqual(config.views[0].sort, [{ property: 'deadline', direction: 'ASC' }])
  assert.deepEqual(config.views[0].columnSize, { 'note.deadline': 120 })
  assert.equal(config.views[1].groupBy.property, 'deadline')
  // a relation renamed: its rollups follow
  assert.equal(parseBase(renamePropInBase(base, 'tasks', 'work')).config.properties['formula.Hours'].rollup.relation, 'work')
  // nothing else moves, and an unused name changes nothing
  assert.equal(renamePropInBase(base, 'nope', 'x'), base)
  // a property whose only setting was its display name leaves properties (its name is its own now)
  const st = renamePropInBase(base, 'status', 'state')
  assert.deepEqual(base.split('\n').filter(l => !st.split('\n').includes(l)), ['  status:', '    displayName: Status'])
  assert.equal(st.split('\n').length, base.split('\n').length - 2)
})

test('deleting a property from a base', () => {
  const base = [
    'filters:',
    '  and:',
    '    - file.inFolder("P")',
    'formulas:',
    '  Late: "if(due < today(), \\"late\\")"',
    'properties:',
    '  due:',
    '    displayName: Due',
    'views:',
    '  - type: table',
    '    name: All',
    '    order:',
    '      - file.name',
    '      - due',
    '      - status',
    '    sort:',
    '      - property: due',
    '        direction: ASC',
    '    columnSize:',
    '      note.due: 120',
    '  - type: cards',
    '    name: Cards',
    '    image: note.due',
    '    groupBy:',
    '      property: due',
    '      direction: ASC',
    '    sort:',
    '      - property: status',
    '        direction: DESC',
    '',
  ].join('\n')
  const out = removePropFromBase(base, 'due')
  const { config, errors } = parseBase(out)
  assert.deepEqual(errors, [])
  assert.equal(config.properties, undefined)
  assert.deepEqual(config.views[0], { type: 'table', name: 'All', order: ['file.name', 'status'] })
  assert.deepEqual(config.views[1], { type: 'cards', name: 'Cards', sort: [{ property: 'status', direction: 'DESC' }] })
  // filters and formulas stay; propUses says whether they use it
  assert.equal(config.formulas.Late, 'if(due < today(), "late")')
  assert.ok(propUses(base, 'due'))
  assert.ok(!propUses(base, 'status'))
  assert.ok(propUses('filters:\n  and:\n    - note["read on"] == true\n', 'read on'))
  assert.equal(removePropFromBase(base, 'nope'), base)
  assert.ok(out.startsWith('filters:\n  and:\n    - file.inFolder("P")\nformulas:\n  Late: '))
})

// ------------------------------------------------------------ the server's port
test('filters give the rows the server gives (src/bases/tests.rs runs the same cases)', () => {
  const { notes, cases } = JSON.parse(fs.readFileSync(new URL('./base-filters.json', import.meta.url), 'utf8'))
  const paths = Object.keys(notes), resolvePath = makeResolver(paths)
  const all = toNotes(paths.map(p => row(p, /^---\n([\s\S]*?\n)---/.exec(notes[p])?.[1] ?? null)), resolvePath)
  for (const { filter, this: self = 'a.md', rows } of cases) {
    const r = runView({ filters: filter, views: [{ type: 'table', name: 'V' }] }, all, { resolve: resolvePath, basePath: 'x.base', thisPath: self })
    assert.deepEqual(r.view.groups.flatMap(g => g.rows.map(x => x.path)).sort(), rows, filter)
  }
})
test('formulas give the values the server gives (src/bases/tests.rs runs the same cases)', () => {
  const { now, zone, notes, formulas, cases } = JSON.parse(fs.readFileSync(new URL('./base-values.json', import.meta.url), 'utf8'))
  const was = process.env.TZ
  process.env.TZ = zone
  try {
    const paths = Object.keys(notes), resolve = makeResolver(paths)
    const all = toNotes(paths.map(p => row(p, /^---\n([\s\S]*?\n)---/.exec(notes[p])?.[1] ?? null)), resolve)
    for (const [expr, want] of cases) assert.equal(formatValue(evaluate(expr, all[0], { formulas, notes: all, resolve, now }).value).text, want, expr)
  } finally { if (was == null) delete process.env.TZ; else process.env.TZ = was }
})
