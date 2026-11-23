// node tests/switcher.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { fuzzy, rank, fold } from '../web/switcher.js'
import { tokens, withToken, withoutToken, quoteVal } from '../web/search.js'

const items = paths => paths.map(p => {
  const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '', title = p.slice(p.lastIndexOf('/') + 1)
  return { title, parent, path: p, kind: 'note' }
})
const top = (q, list) => rank(q, items(list))[0]?.item.path

test('fold keeps one char per UTF-16 unit', () => {
  assert.equal(fold('Møte Å æ É ß'), 'mote a a e s')
  for (const s of ['Blåbær', 'naïve café', 'a😀b', 'İstanbul']) assert.equal(fold(s).length, s.length)
})

test('subsequence match, indices point at the original text', () => {
  const r = fuzzy('mtr', 'Møtereferat')
  assert.ok(r)
  assert.deepEqual(r.idx.map(i => 'Møtereferat'[i]).join('').toLowerCase(), 'mtr')
  assert.equal(fuzzy('xyz', 'Møtereferat'), null)
  assert.equal(fuzzy('', 'abc'), null)
  assert.equal(fuzzy('abcd', 'abc'), null)
  // spaces in the query are ignored
  assert.deepEqual(fuzzy('ro ad', 'Roadmap').idx, [0, 1, 2, 3])
  // diacritics fold both ways
  assert.ok(fuzzy('mote', 'Møte'))
  assert.ok(fuzzy('møte', 'Mote'))
})

test('contiguous runs and word starts beat scattered letters', () => {
  assert.ok(fuzzy('road', 'Roadmap').score > fuzzy('road', 'Rear old aardvark').score)
  assert.ok(fuzzy('ks', 'Keyboard shortcuts').score > fuzzy('ks', 'bookstore').score)
  assert.ok(fuzzy('bs', 'BurrowSearch').score > fuzzy('bs', 'absurd').score, 'camelCase hump')
  // the best alignment is chosen, not the first greedy one
  assert.deepEqual(fuzzy('plan', 'p l a Plan').idx, [6, 7, 8, 9])
})

test('ranking: exact > prefix > word > path, short paths win ties', () => {
  const list = ['Archive/Plans old', 'Projects/Website redesign/Plan', 'Projects/Burrow/Roadmap', 'Plan', 'Getting started/Keyboard shortcuts', 'Recipes/Shakshuka']
  assert.equal(top('plan', list), 'Plan')
  assert.equal(top('plan', list.filter(p => p !== 'Plan')), 'Projects/Website redesign/Plan')
  assert.equal(top('ks', list), 'Getting started/Keyboard shortcuts')
  assert.equal(top('burrow road', list), 'Projects/Burrow/Roadmap')
  assert.equal(rank('burrow road', items(list))[0].on, 'path')
  assert.equal(top('wr plan', list), 'Projects/Website redesign/Plan')
  assert.deepEqual(rank('zzz', items(list)), [])
  assert.deepEqual(rank('  ', items(list)), [])
  assert.equal(top('a', ['Deep/Deeper/a', 'a']), 'a')
})

test('notes before files and folders on equal names', () => {
  const list = [
    { title: 'Budget', parent: '', path: 'Budget', kind: 'dir' },
    { title: 'Budget.csv', parent: '', path: 'Budget.csv', kind: 'file' },
    { title: 'Budget', parent: 'Work', path: 'Work/Budget', kind: 'note' },
  ]
  assert.deepEqual(rank('budget', list).map(r => r.item.kind), ['note', 'dir', 'file'])
})

test('rank is fast enough for a big vault', () => {
  const list = items(Array.from({ length: 3000 }, (_, i) => `Folder ${i % 40}/Sub ${i % 7}/Note number ${i} about things`))
  const t = performance.now()
  rank('note 12 things', list)
  assert.ok(performance.now() - t < 200)
})

test('search query tokens', () => {
  const t = tokens('foo in:"Search demo" -bar tag:#x status:"in progress" owner: https://x.com "a b" -in:Archive')
  assert.deepEqual(t.map(x => x.kind), ['word', 'in', 'not', 'tag', 'prop', 'prop', 'word', 'word', 'in'])
  assert.equal(t[1].value, 'Search demo')
  assert.equal(t[3].value, 'x')
  assert.equal(t[4].value, 'in progress')
  assert.equal(t[5].value, '')
  assert.equal(t[8].neg, true)
  const q = 'a tag:x b'
  assert.equal(withoutToken(q, tokens(q)[1]), 'a b')
  assert.equal(withToken('a ', 'tag:y'), 'a tag:y ')
  assert.equal(withToken('', 'tag:y'), 'tag:y ')
  assert.equal(quoteVal('Search demo'), '"Search demo"')
  assert.equal(quoteVal('plain'), 'plain')
})
