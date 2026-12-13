// Where you were on a page, so the app can open the last page at the same spot. It's the first block in
// sight (its index, and how far it sits from the top of the view), which holds while images and tables
// above it load; without blocks (a viewer: an image, a PDF) it's the scroll offset.

let restoring = false

const blockEl = (editor, i) => { const b = editor?.blocks[i], e = b && editor.els.get(b.id); return e && e.isConnected ? e : null }

export function position(scroll, editor) {
  if (restoring) return null
  const st = scroll.getBoundingClientRect().top, p = { y: scroll.scrollTop }
  const i = editor ? editor.blocks.findIndex((_, i) => blockEl(editor, i)?.getBoundingClientRect().bottom > st + 1) : -1
  if (i >= 0) { p.i = i; p.off = Math.round(blockEl(editor, i).getBoundingClientRect().top - st) }
  return p
}

const INPUT = ['wheel', 'touchstart', 'pointerdown', 'keydown']

// Scroll back to `p`, and keep it there while what loads after the page moves things, for a few seconds
// or until you scroll or touch anything. `still()` says the same page is still open.
export function restore(scroll, editor, p, watch, still) {
  const apply = () => {
    if (!still()) return
    const e = p.i != null ? blockEl(editor, p.i) : null
    restoring = true
    if (e) scroll.scrollTop += e.getBoundingClientRect().top - scroll.getBoundingClientRect().top - p.off
    else scroll.scrollTop = p.y || 0
    requestAnimationFrame(() => { restoring = false })
  }
  apply()
  const ro = new ResizeObserver(apply), t = setTimeout(() => stop(), 4000)
  const stop = () => { ro.disconnect(); clearTimeout(t); for (const k of INPUT) removeEventListener(k, stop, true) }
  for (const el of watch) ro.observe(el)
  for (const k of INPUT) addEventListener(k, stop, { capture: true, passive: true })
}
