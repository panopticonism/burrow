// node tests/touch.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { keyboardInset, drawerSwipe } from '../web/touch.js'
import { barState, undoScroll } from '../web/kbbar.js'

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
  assert.deepEqual(t, { outdent: true, indent: true, todo: true, insert: true, link: true, undo: true, redo: false })
  const c = barState('cell', { canUndo: true, canRedo: true })
  assert.equal(c.indent, false); assert.equal(c.todo, false); assert.equal(c.insert, false); assert.equal(c.link, true); assert.equal(c.redo, true)
  const code = barState('code')
  assert.equal(code.indent, true); assert.equal(code.outdent, true); assert.equal(code.todo, false); assert.equal(code.link, false); assert.equal(code.undo, false)
  const title = barState('title', { canUndo: true })
  assert.equal(title.link, true); assert.equal(title.indent, false)
  const none = barState(null, { canUndo: true, canRedo: true })
  assert.ok(Object.values(none).every(v => v === false))
})

test('undoScroll: a scroll the caret did not need is undone, a needed one is kept', () => {
  const band = { bandTop: 60, bandBottom: 400 }
  // scrollTop grew by 200, so the content (and caret) moved up 200px: now at 180, without the scroll at 380
  assert.equal(undoScroll({ caretTop: 180, caretBottom: 204, moved: 200, ...band }), false) // 380..404 would be hidden: keep
  assert.equal(undoScroll({ caretTop: 150, caretBottom: 174, moved: 200, ...band }), true) // 350..374 was in view: undo
  assert.equal(undoScroll({ caretTop: 150, caretBottom: 174, moved: 0, ...band }), false) // nothing moved
  assert.equal(undoScroll({ caretTop: 200, caretBottom: 224, moved: -180, ...band }), false) // 20..44 above the band: keep
})
