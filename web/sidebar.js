// The sidebar on a wide screen: hidden with its button or ⌘\ (Ctrl+\), and resized by dragging its edge.
// Both are kept on this device. On a phone it's a drawer (touch.js swipeDrawer), and none of this applies.
import { h } from './util.js'

const MIN = 200, MAX = 480, STEP = 16
export const clampWidth = w => Math.round(Math.min(MAX, Math.max(MIN, w)))
export const isToggleKey = (e, mac) => (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.shiftKey && !e.altKey && (e.key === '\\' || e.code === 'Backslash')

/** store: {get(key, default), set(key, value)} -> { toggle(), show() } */
export function attachSidebar(shell, side, store) {
  const wide = matchMedia('(min-width: 760px)')
  const moved = () => dispatchEvent(new Event('resize')) // tables and popovers lay out again
  const hide = v => {
    shell.classList.toggle('side-hidden', v)
    store.set('sideHidden', v)
    moved()
  }
  const grip = h('div', 'side-grip')
  grip.tabIndex = 0
  for (const [k, v] of [['role', 'separator'], ['aria-orientation', 'vertical'], ['aria-label', 'Sidebar width'], ['aria-valuemin', MIN], ['aria-valuemax', MAX]]) grip.setAttribute(k, v)
  let width = null
  const size = (w, keep = true) => {
    width = w == null ? null : clampWidth(w)
    if (width == null) shell.style.removeProperty('--side-w'); else shell.style.setProperty('--side-w', width + 'px')
    grip.setAttribute('aria-valuenow', width ?? Math.round(side.getBoundingClientRect().width))
    if (keep) { store.set('sideWidth', width); moved() }
  }
  grip.onpointerdown = e => {
    if (e.button !== 0) return
    e.preventDefault()
    const from = side.getBoundingClientRect().width - e.clientX
    grip.setPointerCapture(e.pointerId)
    shell.classList.add('side-sizing')
    grip.onpointermove = ev => size(from + ev.clientX, false)
    grip.onpointerup = grip.onpointercancel = () => {
      grip.onpointermove = grip.onpointerup = grip.onpointercancel = null
      shell.classList.remove('side-sizing')
      size(width)
    }
  }
  grip.ondblclick = () => size(null)
  grip.onkeydown = e => {
    const d = { ArrowLeft: -STEP, ArrowRight: STEP }[e.key]
    if (d) { e.preventDefault(); size(side.getBoundingClientRect().width + d) }
  }
  side.append(grip)
  shell.classList.toggle('side-hidden', store.get('sideHidden', false) === true)
  size(store.get('sideWidth', null), false)
  return {
    toggle() { if (wide.matches) hide(!shell.classList.contains('side-hidden')); else shell.classList.toggle('side-open') },
    show() { if (shell.classList.contains('side-hidden')) hide(false) },
  }
}
