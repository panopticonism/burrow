// burrow keyboard bar: on touch screens, a row of editing controls that rides on top of the on-screen keyboard
// while you edit a page. An iPhone has no Tab, no undo key and no way to put the keyboard away, so: outdent and
// indent (Shift+Tab / Tab), to-do, insert a block (the / menu), link, undo, redo and Done. Every button acts like
// the key it stands for, through the editor's own handlers. Talks to the editor through its public API.
import { coarse } from './touch.js'

const svg = d => `<svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const IC = {
  outdent: svg('<path d="M9 5h8M9 10h8M9 15h8M6 7.5 3.5 10 6 12.5"/>'),
  indent: svg('<path d="M9 5h8M9 10h8M9 15h8M3.5 7.5 6 10l-2.5 2.5"/>'),
  todo: svg('<rect x="3.5" y="3.5" width="13" height="13" rx="2.5"/><path d="m7 10.2 2.2 2.2L13.2 8"/>'),
  insert: svg('<rect x="3.5" y="3.5" width="13" height="13" rx="2.5"/><path d="M10 7v6M7 10h6"/>'),
  link: svg('<path d="M8.6 11.4a3.2 3.2 0 0 0 4.6 0l2.6-2.6a3.2 3.2 0 0 0-4.6-4.6l-.9.9M11.4 8.6a3.2 3.2 0 0 0-4.6 0l-2.6 2.6a3.2 3.2 0 0 0 4.6 4.6l.9-.9"/>'),
  undo: svg('<path d="M7.5 5 4 8.5 7.5 12"/><path d="M4 8.5h8a4 4 0 0 1 0 8H9"/>'),
  redo: svg('<path d="M12.5 5 16 8.5 12.5 12"/><path d="M16 8.5H8a4 4 0 0 0 0 8h3"/>'),
  done: svg('<rect x="2.5" y="3.5" width="15" height="9" rx="1.5"/><path d="M6 6.5h.01M9 6.5h.01M12 6.5h.01M15 6.5h-.01M6 9.5h8M7.5 15.5 10 17.5l2.5-2"/>'),
}

// Which buttons apply where the caret is. `where`: 'text' (a text block), 'code' (a code or math source),
// 'cell' (a table cell), 'title' (a callout title), or null. Pure, tested.
export function barState(where, { canUndo = false, canRedo = false } = {}) {
  const text = where === 'text'
  return {
    outdent: text || where === 'code', indent: text || where === 'code',
    todo: text, insert: text, link: text || where === 'cell' || where === 'title',
    undo: !!where && canUndo, redo: !!where && canRedo,
  }
}

// After an edit, should a scroll of the note be undone? Only when the caret would still be in view at the old
// position: iOS scrolls the caret to the bottom edge after Enter even when it was plainly visible. `caretTop` /
// `caretBottom` are where the caret is now, `moved` how far the note scrolled (new − old scrollTop), and
// [bandTop, bandBottom] the visible band (under the top bar, above the keyboard bar). Pure, tested.
export function undoScroll({ caretTop, caretBottom, moved, bandTop, bandBottom }) {
  if (!moved) return false
  const top = caretTop + moved, bottom = caretBottom + moved // where the caret would sit without the scroll
  return top >= bandTop && bottom <= bandBottom
}

export function attachKeyBar(editor) {
  const root = editor.root
  if (editor.readOnly || typeof matchMedia !== 'function') return { destroy() {} }
  const bar = document.createElement('div')
  bar.className = 'kbar'
  bar.setAttribute('role', 'toolbar')
  bar.setAttribute('aria-label', 'Editing')
  bar.hidden = true
  const B = {}
  const btn = (k, label, run, cls = '') => {
    const b = document.createElement('button')
    b.type = 'button'; b.className = 'kbar-btn' + cls; b.innerHTML = IC[k]
    b.title = label; b.setAttribute('aria-label', label)
    // never take the focus (that would close the keyboard): act on the press's click
    b.addEventListener('pointerdown', e => e.preventDefault())
    b.addEventListener('mousedown', e => e.preventDefault())
    b.addEventListener('click', e => { e.preventDefault(); if (!b.disabled) { hold(); run(); later() } })
    B[k] = b
    return b
  }
  const sep = () => { const s = document.createElement('span'); s.className = 'kbar-sep'; return s }
  const key = (k, shift) => {
    const t = document.activeElement
    if (!t || !root.contains(t)) return
    t.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: k, shiftKey: !!shift, bubbles: true, cancelable: true }))
  }
  const textBlock = () => { const c = editor.caret(); return c && editor.getBlock(c.id) }
  const grow = document.createElement('span'); grow.className = 'kbar-grow'
  bar.append(
    btn('outdent', 'Outdent', () => key('Tab', true)),
    btn('indent', 'Indent', () => key('Tab')),
    sep(),
    btn('todo', 'To-do', () => { const c = editor.caret(), b = c && editor.getBlock(c.id); if (b) editor.replaceBlock(b.id, { type: b.type === 'todo' ? 'p' : 'todo' }) }),
    btn('insert', 'Insert a block', () => {
      const b = textBlock(); if (!b) return
      // an empty block becomes the new one; otherwise a new line below it
      if ((b.text || '').trim()) editor.insertAfter(b.id, { type: 'p', text: '' })
      document.execCommand('insertText', false, '/')
    }),
    btn('link', 'Link', () => editor.links?.openPicker?.()),
    sep(),
    btn('undo', 'Undo', () => editor.undo()),
    btn('redo', 'Redo', () => editor.redo()),
    grow,
    btn('done', 'Done: hide the keyboard', () => { document.activeElement?.blur(); getSelection().removeAllRanges() }, ' kbar-done'))

  const where = () => {
    const a = document.activeElement
    if (!a || !root.contains(a)) return null
    if (a === root) return editor.caret() || !getSelection().isCollapsed ? 'text' : null
    if (a.classList.contains('bw-cell')) return 'cell'
    if (a.classList.contains('bw-co-title')) return 'title'
    if (a.classList.contains('bw-src')) return 'code'
    return null
  }
  let on = false, raf = 0
  function update() {
    raf = 0
    const w = coarse() && !editor.readOnly && root.isConnected ? where() : null
    if (!w) { if (on) { on = false; bar.hidden = true; document.documentElement.classList.remove('kbar-on') } return }
    if (!bar.isConnected) document.body.append(bar)
    const s = barState(w, { canUndo: editor.undoStack.length > 0 || !!editor.pending, canRedo: editor.redoStack.length > 0 })
    for (const k in s) B[k].disabled = !s[k]
    if (!on) { on = true; bar.hidden = false; document.documentElement.classList.add('kbar-on') }
    reveal()
  }
  function later() { if (!raf) raf = requestAnimationFrame(update) }
  // keep the caret above the bar (iOS scrolls it above the keyboard, but doesn't know about the bar)
  function reveal() {
    const r = editor.caretRect(), vv = window.visualViewport
    if (!r || !vv || (!r.height && !r.top)) return
    const limit = vv.offsetTop + vv.height - bar.offsetHeight - 12
    if (r.bottom <= limit) return
    let sc = root.parentElement
    while (sc && sc !== document.body && !/(auto|scroll)/.test(getComputedStyle(sc).overflowY)) sc = sc.parentElement
    if (sc && sc !== document.body) sc.scrollTop += r.bottom - limit
  }
  const onFocus = () => setTimeout(later)
  // Hold the note still for a moment after an edit: undo any scroll (iOS's own, after Enter or a toolbar action)
  // that the caret didn't need. A scroll it did need (the caret went under the keyboard) stays.
  let guard = null
  const scroller = () => { let sc = root.parentElement; while (sc && sc !== document.body && !/(auto|scroll)/.test(getComputedStyle(sc).overflowY)) sc = sc.parentElement; return sc && sc !== document.body ? sc : null }
  const hold = () => {
    if (!on) return
    const sc = scroller()
    if (!sc) return
    if (guard) { guard.until = performance.now() + 450; return }
    guard = { sc, top: sc.scrollTop, until: performance.now() + 450 }
    const tick = () => {
      if (!guard) return
      const g = guard, now = performance.now()
      const moved = g.sc.scrollTop - g.top, r = moved && editor.caretRect(), vv = window.visualViewport
      if (r && vv && (r.height || r.top)) {
        const sr = g.sc.getBoundingClientRect()
        const band = { bandTop: Math.max(sr.top, vv.offsetTop), bandBottom: Math.min(sr.bottom, vv.offsetTop + vv.height - bar.offsetHeight - 12) }
        if (undoScroll({ caretTop: r.top, caretBottom: r.bottom, moved, ...band })) g.sc.scrollTop = g.top
        else g.top = g.sc.scrollTop // a needed scroll: keep it, and hold from there
      }
      if (now < g.until) requestAnimationFrame(tick); else guard = null
    }
    requestAnimationFrame(tick)
  }
  const onEditKey = e => { if (coarse() && (e.type === 'beforeinput' || e.key === 'Enter' || e.key === 'Backspace')) hold() }
  const L = [[document, 'focusin', onFocus], [document, 'focusout', onFocus], [document, 'selectionchange', later], [root, 'input', later], [window, 'burrow:keyboard', later], [root, 'beforeinput', onEditKey, true], [root, 'keydown', onEditKey, true]]
  // (capture: the snapshot is taken before the editor handles the key)
  for (const [t, n, f, c] of L) t.addEventListener(n, f, !!c)
  return {
    update: later,
    destroy() { for (const [t, n, f, c] of L) t.removeEventListener(n, f, !!c); guard = null; cancelAnimationFrame(raf); bar.remove(); document.documentElement.classList.remove('kbar-on') },
  }
}
