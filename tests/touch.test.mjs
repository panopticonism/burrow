// node tests/touch.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { keyboardInset, drawerSwipe } from '../web/touch.js'
import { barState, needScroll } from '../web/kbbar.js'

test('keyboard inset: what the keyboard covers of the layout viewport', () => {
  assert.equal(keyboardInset(852, 852, 0), 0) // no keyboard
  assert.equal(keyboardInset(852, 516, 0), 336) // keyboard up
  assert.equal(keyboardInset(852, 516, 120), 216) // iOS panned the page up to show the caret
  assert.equal(keyboardInset(852, 860, 0), 0) // never negative (rubber-banding)
  assert.equal(keyboardInset(852, 515.6, 0.2), 336) // rounded
  assert.equal(keyboardInset(0, 500, 0), 0)
  assert.equal(keyboardInset(852, 0, 0), 0)
  assert.equal(keyboardInset(852, undefined, 0), 0)
})

test('drawer swipe: closing the open drawer', () => {
  assert.equal(drawerSwipe({ dx: -120, dy: 10, open: true, startX: 200, width: 260 }), 'close')
  assert.equal(drawerSwipe({ dx: -40, dy: 0, open: true, startX: 200, width: 260 }), null) // too short
  assert.equal(drawerSwipe({ dx: -40, dy: 0, open: true, startX: 200, width: 260, vx: -0.9 }), 'close') // a flick
  assert.equal(drawerSwipe({ dx: 150, dy: 0, open: true, startX: 20, width: 260 }), null) // wrong way
  assert.equal(drawerSwipe({ dx: -120, dy: 140, open: true, startX: 200, width: 260 }), null) // mostly vertical: a scroll
})

test('drawer swipe: opening from the left edge only, and only when allowed', () => {
  assert.equal(drawerSwipe({ dx: 140, dy: 4, open: false, startX: 8, edge: 20, width: 260 }), 'open')
  assert.equal(drawerSwipe({ dx: 140, dy: 4, open: false, startX: 60, edge: 20, width: 260 }), null) // not at the edge
  assert.equal(drawerSwipe({ dx: 140, dy: 4, open: false, startX: 8, edge: 0, width: 260 }), null) // edge swipes off (Safari's back gesture)
  assert.equal(drawerSwipe({ dx: 5, dy: 0, open: false, startX: 2, edge: 20, width: 260 }), null)
  assert.equal(drawerSwipe({ dx: -140, dy: 0, open: false, startX: 8, edge: 20, width: 260 }), null)
})

test('keyboard bar: which buttons apply where the caret is', () => {
  const t = barState('text', { canUndo: true, canRedo: false })
  assert.deepEqual(t, { outdent: true, indent: true, todo: true, insert: true, link: true, undo: true, redo: false, comment: false })
  assert.equal(barState('text', { selected: true, canComment: true }).comment, true)
  assert.equal(barState('text', { selected: true, canComment: false }).comment, false)
  assert.equal(barState('code', { selected: true, canComment: true }).comment, false)
  const c = barState('cell', { canUndo: true, canRedo: true })
  assert.equal(c.indent, false); assert.equal(c.todo, false); assert.equal(c.insert, false); assert.equal(c.link, true); assert.equal(c.redo, true)
  const code = barState('code')
  assert.equal(code.indent, true); assert.equal(code.outdent, true); assert.equal(code.todo, false); assert.equal(code.link, false); assert.equal(code.undo, false)
  const title = barState('title', { canUndo: true })
  assert.equal(title.link, true); assert.equal(title.indent, false)
  const none = barState(null, { canUndo: true, canRedo: true })
  assert.ok(Object.values(none).every(v => v === false))
})

test('needScroll: only a hidden caret scrolls, by just enough', () => {
  assert.equal(needScroll(200, 224, 60, 400), 0) // in view: no scroll
  assert.equal(needScroll(390, 414, 60, 400), 14) // under the keyboard bar: down by the overlap
  assert.equal(needScroll(40, 64, 60, 400), -20) // above the top: up by the overlap
})
