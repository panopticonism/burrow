// node tests/share.test.mjs: the Share dialog's pure helpers in web/share.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { notFound } from '../web/share.js'

test('a username isn’t called wrong when a connected Burrow couldn’t be asked', () => {
  assert.match(notFound('bo', [], []), /^No account with that username/)
  assert.equal(notFound('bo', ['Bo’s Burrow'], []), 'No @bo here, and Bo’s Burrow can’t be reached right now. Try again later if they’re there.')
  assert.equal(notFound('kim', [], ['Bo’s Burrow']), 'No @kim here. If they’re on Bo’s Burrow, send them a link.')
})
