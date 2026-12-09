// burrow keyboard bar: on touch screens, a row of editing controls that rides on top of the on-screen keyboard
// while you edit a page. An iPhone has no Tab, no undo key and no way to put the keyboard away, so: outdent and
// indent (Shift+Tab / Tab), to-do, insert a block (the / menu), link, undo, redo and Done; and Comment while text
// is selected (the selection bar of fmtbar.js isn't shown on touch screens: it'd clash with the phone's own menu). Every button acts like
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
  comment: svg('<path d="M3.5 4.75c0-.7.55-1.25 1.25-1.25h10.5c.7 0 1.25.55 1.25 1.25v7.5c0 .7-.55 1.25-1.25 1.25H9l-4 3v-3h-.25c-.7 0-1.25-.55-1.25-1.25z"/>'),
  done: svg('<rect x="2.5" y="3.5" width="15" height="9" rx="1.5"/><path d="M6 6.5h.01M9 6.5h.01M12 6.5h.01M15 6.5h-.01M6 9.5h8M7.5 15.5 10 17.5l2.5-2"/>'),
}

// Which buttons apply where the caret is. `where`: 'text' (a text block), 'code' (a code or math source),
// 'cell' (a table cell), 'title' (a callout title), or null. `selected`: text is selected; `canComment`: the
// page's comments are available. Pure, tested.
export function barState(where, { canUndo = false, canRedo = false, selected = false, canComment = false } = {}) {
  const text = where === 'text'
  return {
    outdent: text || where === 'code', indent: text || where === 'code',
    todo: text, insert: text, link: text || where === 'cell' || where === 'title',
    undo: !!where && canUndo, redo: !!where && canRedo,
    comment: (text || where === 'cell' || where === 'title') && selected && canComment,
  }
}

// How far to scroll so a caret spanning [top, bottom] shows inside [bandTop, bandBottom]: 0 when it already
// does, else the smallest move (positive = scroll down). Pure, tested.
export function needScroll(top, bottom, bandTop, bandBottom) {
  if (bottom > bandBottom) return bottom - bandBottom
  if (top < bandTop) return top - bandTop
  return 0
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
    btn('comment', 'Comment on the selected text', () => editor.linkOpts.comment?.(), ' kbar-comment'),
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
    const s = barState(w, { canUndo: editor.undoStack.length > 0 || !!editor.pending, canRedo: editor.redoStack.length > 0,
      selected: !getSelection().isCollapsed, canComment: !!editor.linkOpts?.comment && (editor.linkOpts.canComment?.() ?? true) })
    for (const k in s) B[k].disabled = !s[k]
    B.comment.hidden = !s.comment // only there while text is selected
    if (!on) { on = true; bar.hidden = false; document.documentElement.classList.add('kbar-on') }
  }
  function later() { if (!raf) raf = requestAnimationFrame(update) }
  const onFocus = () => setTimeout(later)
  // Typing doesn't scroll, unless the caret would be hidden: for a moment after every edit (a key, Enter, a
  // toolbar button) the note and the page are held where they were, whatever tries to move them (iOS reveals
  // the caret after Enter even when it's in view; a re-render can nudge the scroll position). If the caret is
  // hidden under the keyboard bar, `fit` moves the held position by just enough. A finger on the screen lets go
  // at once, so the user's own scrolling is never fought.
  let guard = null
  const scroller = () => { let sc = root.parentElement; while (sc && sc !== document.body && !/(auto|scroll)/.test(getComputedStyle(sc).overflowY)) sc = sc.parentElement; return sc && sc !== document.body ? sc : null }
  // The one scroll typing may cause: when the caret (a new line after Enter, say) is hidden under the keyboard
  // bar or above the top, the held position moves by just enough to show it.
  const fit = g => {
    const r = editor.caretRect()
    if (!r || (!r.height && !r.top)) return
    const vv = window.visualViewport, sr = g.sc.getBoundingClientRect(), off = g.sc.scrollTop - g.top
    const top = r.top + off, bottom = r.bottom + off // where the caret is with the note at the held position
    const bandTop = Math.max(sr.top, vv ? vv.offsetTop : 0) + 8
    const bandBottom = Math.min(sr.bottom, vv ? vv.offsetTop + vv.height : innerHeight) - (on ? bar.offsetHeight : 0) - 12
    const d = needScroll(top, bottom, bandTop, bandBottom)
    if (!d) return
    // iOS may already have scrolled the same way, by enough to show the caret: keep that (pulling it back to an
    // exact amount would be a visible jiggle)
    const cur = g.sc.scrollTop
    if (Math.sign(cur - g.top) === Math.sign(d) && !needScroll(r.top, r.bottom, bandTop, bandBottom)) { g.top = cur; return }
    g.top = Math.max(0, Math.min(g.sc.scrollHeight - g.sc.clientHeight, g.top + d))
  }
  const pin = () => {
    const g = guard
    if (!g) return
    // in a code or math source (a textarea) the caret isn't measurable here: iOS keeps it in view itself
    if (document.activeElement?.tagName !== 'TEXTAREA') {
      fit(g)
      if (g.sc.scrollTop !== g.top) g.sc.scrollTop = g.top
    }
    const vv = window.visualViewport
    if (scrollY || (vv && vv.offsetTop)) scrollTo(0, 0)
  }
  const release = () => {
    if (!guard) return
    const g = guard
    guard = null
    clearTimeout(g.t)
    g.sc.removeEventListener('scroll', pin)
    removeEventListener('scroll', pin)
    window.visualViewport?.removeEventListener('scroll', pin)
  }
  const hold = () => {
    if (!on || !coarse()) return
    if (guard) { clearTimeout(guard.t); guard.t = setTimeout(release, 700); return }
    const sc = scroller()
    if (!sc) return
    guard = { sc, top: sc.scrollTop, t: setTimeout(release, 700) }
    sc.addEventListener('scroll', pin)
    addEventListener('scroll', pin)
    window.visualViewport?.addEventListener('scroll', pin)
    const tick = () => { if (guard) { pin(); requestAnimationFrame(tick) } }
    requestAnimationFrame(tick)
  }
  const onEditKey = e => { if (coarse() && (e.type === 'beforeinput' || e.type === 'input' || e.key === 'Enter' || e.key === 'Backspace')) hold() }
  const onTouch = () => release() // the user scrolls: never fight it
  editor.onBeforeRender = () => hold() // every edit the editor makes, a tap in a menu or the bar included
  // A field the editor moves focus to (a new code block's source, a table cell, a callout title) shows its
  // first line: when it's hidden under the keyboard bar the note scrolls by just enough, else nothing moves.
  const showField = t => {
    if (!coarse() || !t || !root.contains(t) || !t.matches('textarea, .bw-cell, .bw-co-title')) return
    requestAnimationFrame(() => {
      const sc = scroller(), vv = window.visualViewport
      if (!sc || !t.isConnected) return
      const r = t.getBoundingClientRect(), line = Math.min(r.height, 28), sr = sc.getBoundingClientRect()
      const d = needScroll(r.top, r.top + line, Math.max(sr.top, vv ? vv.offsetTop : 0) + 8,
        Math.min(sr.bottom, vv ? vv.offsetTop + vv.height : innerHeight) - (bar.isConnected && !bar.hidden ? bar.offsetHeight : 0) - 12)
      if (d) sc.scrollTop += d
    })
  }
  const onFieldFocus = e => showField(e.target)
  // When the keyboard comes up, the caret may be under it (iOS would pan the whole page, which touch.js stops):
  // scroll the note by just enough to show it. Nothing moves when it's already in view.
  let kbWas = 0
  const onKeyboard = e => {
    const kb = e.detail || 0, opened = kb > 80 && kbWas <= 80
    kbWas = kb
    if (!opened || !coarse()) return
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const sc = scroller(), r = editor.caretRect(), vv = window.visualViewport
      if (!sc || !r || (!r.height && !r.top)) return
      const sr = sc.getBoundingClientRect()
      const d = needScroll(r.top, r.bottom, Math.max(sr.top, vv ? vv.offsetTop : 0) + 8,
        Math.min(sr.bottom, vv ? vv.offsetTop + vv.height : innerHeight) - (bar.isConnected && !bar.hidden ? bar.offsetHeight : 0) - 12)
      if (d) sc.scrollTop += d
    }))
  }
  const L = [[document, 'focusin', onFocus], [document, 'focusout', onFocus], [document, 'selectionchange', later], [root, 'input', later], [window, 'burrow:keyboard', later], [root, 'beforeinput', onEditKey, true], [root, 'keydown', onEditKey, true], [root, 'input', onEditKey, true], [document, 'touchstart', onTouch, true], [window, 'burrow:keyboard', onKeyboard], [root, 'focusin', onFieldFocus]]
  // (capture: the snapshot is taken before the editor handles the key)
  for (const [t, n, f, c] of L) t.addEventListener(n, f, !!c)
  return {
    update: later,
    destroy() { for (const [t, n, f, c] of L) t.removeEventListener(n, f, !!c); release(); if (editor.onBeforeRender) editor.onBeforeRender = null; cancelAnimationFrame(raf); bar.remove(); document.documentElement.classList.remove('kbar-on') },
  }
}
