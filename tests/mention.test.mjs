// node --test tests/mention.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mentionItems } from '../web/mention.js'

const people = [{ username: 'sam', name: 'Sam Lee', access: false }, { username: 'ana', name: 'Ana Berg', access: true }]
const now = new Date(2026, 11, 9, 14, 0)

test('@ menu: people first (those who can see the page on top), then dates and a reminder', () => {
  const all = mentionItems('', people, now)
  assert.deepEqual(all.map(x => x.md), ['@ana', '@sam', '📅 2026-12-09', '📅 2026-12-10', '⏰ 2026-12-10 09:00'])
  assert.deepEqual(mentionItems('le', people, now).map(x => x.md), ['@sam'])
  assert.deepEqual(mentionItems('ber', people, now).map(x => x.md), ['@ana'])
})

test('@ menu: what is typed is read as a date or a reminder', () => {
  assert.deepEqual(mentionItems('tomorrow', people, now).map(x => x.md), ['📅 2026-12-10', '⏰ 2026-12-10 09:00'])
  assert.deepEqual(mentionItems('fri 3pm', people, now).map(x => x.md), ['⏰ 2026-12-11 15:00'])
  assert.deepEqual(mentionItems('remind me dec 24', people, now).map(x => x.md), ['⏰ 2026-12-24 09:00'])
  assert.deepEqual(mentionItems('remind', people, now).map(x => x.md), ['⏰ 2026-12-10 09:00'])
  assert.deepEqual(mentionItems('xyz', people, now), [])
})
