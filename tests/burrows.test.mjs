// Settings → Connected Burrows: the pure helpers in web/settings.js.
import test from 'node:test'
import assert from 'node:assert/strict'
import { burrowName, expiresIn } from '../web/settings.js'

test('a connected Burrow is named for its owner', () => {
  assert.equal(burrowName('Anna'), 'Anna’s Burrow')
  for (const n of ['', null, 'Burrow']) assert.equal(burrowName(n), 'Burrow')
})

test('an invite says when it ends', () => {
  const now = 1_800_000_000_000
  assert.equal(expiresIn(now / 1000 + 24 * 3600, now), 'in 24 h')
  assert.equal(expiresIn(now / 1000 + 40 * 60, now), 'in 40 min')
  assert.equal(expiresIn(now / 1000 - 5, now), 'in 1 min')
})
