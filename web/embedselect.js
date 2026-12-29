// Dragging a selection over a database or synced block (one that fills its line) takes it whole, also when the
// drag ends on it or starts in the empty space around it. The browser's own drag would stop at its edge, or
// pick up text inside it.
import { coarse } from './touch.js'

const FILL = '.bw-emb-basev, .bw-emb-sync'

export function attachEmbedSelect(ed) {
  const root = ed.root
  let d = null
  const blockAt = y => {
    const v = ed.visible()
    return v.find(i => ed.els.get(ed.blocks[i].id)?.getBoundingClientRect().bottom >= y) ?? v.at(-1) ?? -1
  }
  const edge = (i, after) => ed.domPoint({ id: ed.blocks[i].id, off: after ? 1 : 0 })
  const select = (a, f) => {
    const s = getSelection()
    if (!a || !f || !a[0].isConnected || (s.anchorNode === a[0] && s.anchorOffset === a[1] && s.focusNode === f[0] && s.focusOffset === f[1])) return
    if (document.activeElement !== root) root.focus({ preventScroll: true })
    s.setBaseAndExtent(a[0], a[1], f[0], f[1])
  }
  const down = e => {
    d = null
    const t = e.target
    if (e.button || e.detail > 1 || e.shiftKey || ed.ro || coarse() || !root.contains(t) || (t !== root && !ed.own(t))) return
    if (t.closest(FILL + ', .bw-cell, .bw-props, input, textarea, button')) return
    const i = blockAt(e.clientY)
    d = { x: e.clientX, y: e.clientY, i, from: null, to: null, on: false }
    if (!t.matches('.bw-editor, .bw-b, .bw-t') || !ed.fills(i)) return
    // nothing here for the browser to start a selection from
    const r = ed.els.get(ed.blocks[i].id).getBoundingClientRect()
    d.after = e.clientY > (r.top + r.bottom) / 2
    d.from = edge(i, d.after)
    e.preventDefault()
    getSelection().removeAllRanges()
  }
  const move = e => {
    if (!d) return
    if (!(e.buttons & 1)) { d = null; return }
    if (!d.on && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return
    d.on = true
    const j = blockAt(e.clientY), full = ed.fills(j)
    if (d.from) {
      if (full) {
        const r = ed.els.get(ed.blocks[j].id).getBoundingClientRect()
        const reached = j !== d.i || (d.after ? e.clientY < r.bottom : e.clientY > r.top)
        return select(d.from, edge(j, reached ? (j === d.i ? !d.after : j > d.i) : d.after))
      }
      const b = root.getBoundingClientRect(), p = ed.caretAt(Math.min(Math.max(e.clientX, b.left + 3), b.right - 3), e.clientY)
      if (p) select(d.from, p)
      return
    }
    d.to = full && j !== d.i ? edge(j, j > d.i) : null
    if (d.to) requestAnimationFrame(settle)
  }
  // the browser goes on extending its own selection: put the end back at the block's edge
  const settle = () => {
    const s = getSelection()
    if (d?.to && root.contains(s.anchorNode)) select([s.anchorNode, s.anchorOffset], d.to)
  }
  const up = () => {
    if (!d?.to) { d = null; return }
    settle()
    setTimeout(() => { settle(); d = null })
  }
  root.addEventListener('mousedown', down)
  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', up)
  return {
    destroy() {
      root.removeEventListener('mousedown', down)
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
    },
  }
}
