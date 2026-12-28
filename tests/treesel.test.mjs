// node tests/treesel.test.mjs: which rows a selection covers
import test from 'node:test'
import assert from 'node:assert/strict'
import { between, outermost } from '../web/util.js'

test('from one row to another, either way round', () => {
  const all = ['a', 'b', 'c', 'd']
  assert.deepEqual(between(all, 'b', 'd'), ['b', 'c', 'd'])
  assert.deepEqual(between(all, 'c', 'a'), ['a', 'b', 'c'])
  assert.deepEqual(between(all, 'gone', 'c'), ['c'])
  assert.deepEqual(between(all, 'a', 'gone'), [])
})
test('what is inside a selected folder goes with it', () => {
  assert.deepEqual(outermost(['A', 'A/x.md', 'A/B/y.md', 'Ab.md']), ['A', 'Ab.md'])
})
