// node tests/fm.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { fmAdd, fmParse, fmRemove, fmRename, fmSet, orderFm, removeFm, renameFm, retypeFm } from '../web/fm.js'

test('front matter properties: types, and an edit touches only its key', () => {
  const fm = '---\nsource-id: 1-2\nbase: "[[Projects.base]]"\nTags:\n  - one\n  - "[[Two]]"\nCreated: 2024-03-18T09:30:00\nDate: 2024-03-18\nDone: false\nVersion: 3\ncover:\nFiles: []\nSummary: \'it\'\'s\'\n---\n'
  const P = fmParse(fm)
  assert.equal(P.ok, true)
  assert.deepEqual(P.props.map(p => [p.key, p.type, p.value]), [
    ['source-id', 'text', '1-2'], ['base', 'link', '[[Projects.base]]'], ['Tags', 'list', ['one', '[[Two]]']],
    ['Created', 'datetime', '2024-03-18T09:30:00'], ['Date', 'date', '2024-03-18'], ['Done', 'bool', false],
    ['Version', 'number', '3'], ['cover', 'empty', ''], ['Files', 'list', []], ['Summary', 'text', "it's"]])
  const only = (a, b) => { const x = a.split('\n'), y = b.split('\n'); return x.filter(l => !y.includes(l)) }
  assert.equal(fmSet(fm, 'source-id', 'abc'), fm.replace('source-id: 1-2', 'source-id: abc'))
  assert.equal(fmSet(fm, 'Summary', 'new'), fm.replace("Summary: 'it''s'", "Summary: 'new'"))
  assert.equal(fmSet(fm, 'Done', true), fm.replace('Done: false', 'Done: true'))
  assert.equal(fmSet(fm, 'cover', 'x: y'), fm.replace('cover:', 'cover: "x: y"'))
  // lists keep untouched items' lines; new wikilink items are quoted
  assert.equal(fmSet(fm, 'Tags', ['one', '[[Two]]', '[[Three]]']), fm.replace('  - "[[Two]]"\n', '  - "[[Two]]"\n  - "[[Three]]"\n'))
  assert.equal(fmSet(fm, 'Tags', ['[[Two]]']), fm.replace('  - one\n', ''))
  assert.equal(fmSet(fm, 'Tags', []), fm.replace('Tags:\n  - one\n  - "[[Two]]"\n', 'Tags: []\n'))
  assert.equal(fmSet(fm, 'Files', ['a']), fm.replace('Files: []', 'Files:\n  - a'))
  assert.deepEqual(only(fmRemove(fm, 'Version'), fm), [])
  assert.equal(fmRemove(fm, 'Version'), fm.replace('Version: 3\n', ''))
  assert.equal(fmRename(fm, 'Tags', 'tags'), fm.replace('Tags:', 'tags:'))
  assert.equal(fmRename(fm, 'Tags', 'Done'), fm) // taken
  assert.equal(fmAdd(fm, 'New key', ['a']), fm.replace('---\n', '').replace(/---\n$/, '') .replace(/^/, '---\n') + 'New key:\n  - a\n---\n')
  // CRLF front matter writes CRLF lines
  const c = '---\r\na: 1\r\nb: 2\r\n---\r\n'
  assert.equal(fmSet(c, 'a', 'x'), '---\r\na: x\r\nb: 2\r\n---\r\n')
  assert.equal(fmAdd(c, 'z', 'q'), '---\r\na: 1\r\nb: 2\r\nz: q\r\n---\r\n')
})

test('a database property renamed or retyped in a row', () => {
  const fm = '---\nstatus: Open\nstatus.options: [Open, Done]\ndue: soon\ntags: a, b\nn: "5"\n---\n'
  assert.equal(renameFm(fm, 'status', 'state'), '---\nstate: Open\nstate.options: [Open, Done]\ndue: soon\ntags: a, b\nn: "5"\n---\n')
  assert.equal(renameFm(fm, 'nope', 'x'), fm)
  assert.equal(renameFm(fm, 'status', 'due'), fm) // the row has one already: left alone
  assert.equal(retypeFm(fm, 'tags', 'multiselect'), '---\nstatus: Open\nstatus.options: [Open, Done]\ndue: soon\ntags:\n  - a\n  - b\nn: "5"\n---\n')
  assert.equal(retypeFm(fm, 'n', 'number'), fm.replace('n: "5"', 'n: 5'))
  assert.equal(retypeFm(fm, 'due', 'date'), fm) // doesn't convert: kept
  assert.equal(retypeFm(fm, 'status', 'select'), fm) // already one value
  assert.equal(retypeFm(fm, 'status', 'text'), fm)
  assert.equal(retypeFm(fm, 'missing', 'number'), fm)
  assert.equal(retypeFm('---\nx: [[A]]\n---\n', 'x', 'number'), '---\nx: [[A]]\n---\n')
})

test('a database property deleted from a row', () => {
  const fm = '---\nstatus: Open\nstatus.options: [Open, Done]\nowner: Sam\n---\n'
  assert.equal(removeFm(fm, 'status'), '---\nowner: Sam\n---\n')
  assert.equal(removeFm(fm, 'owner'), '---\nstatus: Open\nstatus.options: [Open, Done]\n---\n')
  assert.equal(removeFm(fm, 'nope'), fm)
})

test('orderFm: properties take a new order in their own places, every line kept', () => {
  const fm = '---\ntitle: A\n# a comment\ntags:\n  - x\n  - "y"\nstatus: Done\nstatus.options: [Done, Open]\n\nrating: 5\n---\n'
  assert.equal(orderFm(fm, ['rating', 'status', 'tags', 'title']),
    '---\nrating: 5\n# a comment\nstatus: Done\ntags:\n  - x\n  - "y"\nstatus.options: [Done, Open]\n\ntitle: A\n---\n')
  // back again, byte for byte
  assert.equal(orderFm(orderFm(fm, ['rating', 'status', 'tags', 'title']), ['title', 'tags', 'status', 'rating']), fm)
  // a row with only some of them orders those, the rest stay put
  assert.equal(orderFm('---\nb: 2\nz: 0\na: 1\n---\n', ['a', 'b']), '---\na: 1\nz: 0\nb: 2\n---\n')
  assert.equal(orderFm('---\r\nb: 2\r\na: 1\r\n---\r\n', ['a', 'b']), '---\r\na: 1\r\nb: 2\r\n---\r\n')
  // unparsed front matter is left alone
  const odd = '---\na: [1,\n---\n'
  assert.equal(orderFm(odd, ['a']), odd)
})
