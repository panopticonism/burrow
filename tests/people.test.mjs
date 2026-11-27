// node tests/people.test.mjs
// Per-person sharing: the visitor's per-item rules and the owner's "who has access" lookup.
// They live in a marked pure section of web/app.js (the app itself needs a DOM).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
const a = src.indexOf('// ---------- share items (pure'), b = src.indexOf('// ---------- end share items ----------')
assert.ok(a > 0 && b > a, 'pure section markers in app.js')
const names = ['itemIn', 'itemEditable', 'itemManage', 'itemAlter', 'itemMove', 'itemPage', 'sharesItems', 'grantFor']
const P = new Function(src.slice(a, b) + `\nreturn { ${names.join(', ')} }`)()

const items = [
  { label: 'Recipes', is_dir: true, perm: 'edit' },
  { label: 'Projects', is_dir: true, perm: 'read' },
  { label: 'Shakshuka.md', is_dir: false, perm: 'edit' },
  { label: 'Roadmap.md', is_dir: false, perm: 'read' },
  { label: 'Lemon cake.pdf', is_dir: false, perm: 'edit' },
  { label: 'Recipes (2)', is_dir: true, perm: 'read' },
]

test('items are found by their top-level segment', () => {
  assert.equal(P.itemIn(items, 'Recipes/Pancakes.md').label, 'Recipes')
  assert.equal(P.itemIn(items, 'Recipes').label, 'Recipes')
  assert.equal(P.itemIn(items, 'Recipes (2)/x.md').label, 'Recipes (2)')
  assert.equal(P.itemIn(items, 'Shakshuka.md').label, 'Shakshuka.md')
  assert.equal(P.itemIn(items, ''), null, 'the virtual root is no item')
  assert.equal(P.itemIn(items, 'Elsewhere/x.md'), null)
  assert.equal(P.itemIn([], 'Recipes'), null, 'an empty share')
})

test('editing text follows the item', () => {
  const ed = p => P.itemEditable(P.itemIn(items, p))
  assert.equal(ed('Recipes/Pancakes.md'), true)
  assert.equal(ed('Projects/Plan.md'), false, 'read folder')
  assert.equal(ed('Shakshuka.md'), true, 'edit page')
  assert.equal(ed('Roadmap.md'), false, 'read page')
  assert.equal(ed('Lemon cake.pdf'), false, 'a file item is view-only even with edit')
  assert.equal(ed('Recipes (2)/x.md'), false, 'a clash-renamed read item keeps its own perm')
})

test('create and upload only inside edit folder items, never at the root', () => {
  assert.equal(P.itemManage(items, ''), false)
  assert.equal(P.itemManage(items, 'Recipes'), true, 'directly in the item')
  assert.equal(P.itemManage(items, 'Recipes/Breakfast'), true)
  assert.equal(P.itemManage(items, 'Projects'), false)
  assert.equal(P.itemManage(items, 'Shakshuka.md'), false, 'a page item holds nothing')
})

test('rename, delete and move: inside edit folders, never an item itself', () => {
  assert.equal(P.itemAlter(items, 'Recipes'), false, 'the item itself')
  assert.equal(P.itemAlter(items, 'Recipes/Pancakes.md'), true)
  assert.equal(P.itemAlter(items, 'Projects/Plan.md'), false)
  assert.equal(P.itemAlter(items, 'Shakshuka.md'), false, 'an edit page item can’t be renamed')
  assert.equal(P.itemMove(items, 'Recipes/Pancakes.md', 'Recipes/Breakfast'), true)
  assert.equal(P.itemMove(items, 'Recipes/Pancakes.md', 'Recipes (2)'), false, 'not into another item')
  assert.equal(P.itemMove(items, 'Recipes/Pancakes.md', ''), false, 'not to the root')
})

test('page items are top-level pages only', () => {
  assert.equal(P.itemPage(items, 'Shakshuka.md'), true)
  assert.equal(P.itemPage(items, 'Recipes/Pancakes.md'), false)
  assert.equal(P.itemPage(items, 'Recipes'), false)
})

test('who has access: the item itself, else the deepest shared folder above it', () => {
  const maja = { token: 'm', name: 'Maja', items: [
    { path: 'Recipes', is_dir: true, perm: 'read' },
    { path: 'Recipes/Breakfast', is_dir: true, perm: 'edit' },
    { path: 'Journal/2026-11-20.md', is_dir: false, perm: 'edit' },
  ] }
  assert.equal(P.grantFor(maja, 'Recipes/Breakfast/Pancakes.md').path, 'Recipes/Breakfast')
  assert.equal(P.grantFor(maja, 'Recipes/Shakshuka.md').path, 'Recipes')
  assert.equal(P.grantFor(maja, 'Recipes').path, 'Recipes')
  assert.equal(P.grantFor(maja, 'Recipes2/x.md'), null, 'a sibling with the same prefix')
  assert.equal(P.grantFor(maja, 'Journal/2026-11-20.md').perm, 'edit')
  assert.equal(P.grantFor(maja, 'Journal/2026-11-20.md/x'), null, 'a page covers nothing below it')
  assert.equal(P.grantFor(maja, 'Journal'), null)
  const all = { token: 'a', name: 'Ana', items: [{ path: '', is_dir: true, perm: 'read' }] }
  assert.equal(P.grantFor(all, 'Anything/at/all.md').path, '', 'the whole vault')
  assert.equal(P.grantFor({ token: 'e', name: 'Empty', items: [] }, 'x'), null)
})

test('legacy shares read as one item', () => {
  const old = { token: 'o', name: null, path: 'Projects', is_dir: true, perm: 'edit' }
  assert.deepEqual(P.sharesItems(old), [{ path: 'Projects', is_dir: true, perm: 'edit' }])
  assert.equal(P.grantFor(old, 'Projects/Burrow/Roadmap.md').path, 'Projects')
  // the server's ShareOut lists legacy shares with their single item too
  assert.equal(P.sharesItems({ ...old, items: [{ path: 'Projects', is_dir: true, perm: 'edit', label: 'Projects' }] }).length, 1)
})
