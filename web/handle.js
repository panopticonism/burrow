// burrow block handle: hover a block and a ⋮⋮ shows at its left. Drag it to move the block, with
// whatever is nested under it; click it for Turn into, Duplicate, Copy as synced block and Delete.
// A block inside a selection across blocks moves, duplicates and deletes the whole selection. Pointers with hover only:
// a touch screen has no hover to show it. Talks to the editor through its block list and render.
import { mk, TEXT, ID_TYPES, ID_AFTER, HEADINGS, inlineToText } from './md.js'
import { filterItems } from './slash.js'
import { coarse } from './touch.js'
import { svgIcon } from './icons.js'

const GRIP = svgIcon('<circle cx="5.75" cy="3.5" r="1.15"/><circle cx="10.25" cy="3.5" r="1.15"/><circle cx="5.75" cy="8" r="1.15"/><circle cx="10.25" cy="8" r="1.15"/><circle cx="5.75" cy="12.5" r="1.15"/><circle cx="10.25" cy="12.5" r="1.15"/>', { size: 16, solid: true })
const CHEV = svgIcon('<path d="M6 4l4 4-4 4"/>', { size: 12, stroke: 1.6 })
const NO_TURN = new Set(['table', 'hr'])

// the block (and its nested lines) as a slice of the editor's flat block list
// (or the selected blocks, when it's one of them)
function blockSpan(ed, id) {
  const b = ed.get(id), i = b ? ed.blocks.indexOf(b) : -1
  if (i < 0) return null
  const R = ed.selRange?.()
  if (!R?.cross || R.native || i < R.s.i || i > R.e.i) return { i, end: ed.subtreeEnd(i) }
  let end = R.e.i + 1
  for (let k = R.s.i; k <= R.e.i; k++) end = Math.max(end, ed.subtreeEnd(k))
  return { i: R.s.i, end }
}
function moveBlocks(ed, s, to, want = ed.blocks[to]?.indent ?? 0) {
  const B = ed.blocks, root = ed.root
  if (to >= s.i && to <= s.end) return
  // a move isn't an edit of the text: the caret and selection stay where they were (or nowhere)
  const had = root.contains(document.activeElement) ? ed.selState?.() : null
  ed.record()
  const seg = B.splice(s.i, s.end - s.i), at = to > s.i ? to - seg.length : to
  const prev = B[at - 1]
  want = Math.max(0, Math.min(want, prev ? prev.indent + 1 : 0))
  const d = want - seg[0].indent
  for (const x of seg) x.indent = Math.max(0, x.indent + d)
  B.splice(at, 0, ...seg)
  ed.openAncestors?.(at)
  ed.render()
  if (had) ed.restoreSel?.(had)
  else { document.activeElement?.blur?.(); getSelection()?.removeAllRanges() }
  ed.changed()
}
// one place up (-1) or down (1): past the whole block next to it, or out of the one it's nested in
export function stepBlocks(ed, id, d) {
  const B = ed.blocks, s = blockSpan(ed, id)
  if (!s || (d < 0 ? s.i === 0 : s.end >= B.length)) return
  const ind = B[s.i].indent
  let to = d < 0 ? s.i - 1 : s.end
  if (d < 0) while (to > 0 && B[to].indent > ind) to--
  const want = Math.min(ind, B[to].indent)
  moveBlocks(ed, s, d < 0 ? to : ed.subtreeEnd(to), want)
  ed.els.get(id)?.scrollIntoView({ block: 'nearest' })
}
export function duplicateBlocks(ed, id) {
  const s = blockSpan(ed, id); if (!s) return
  ed.record()
  const seg = ed.blocks.slice(s.i, s.end).map(x => ({ ...structuredClone(x), id: mk().id }))
  ed.blocks.splice(s.end, 0, ...seg)
  ed.render({ id: seg[0].id, at: 'end' })
  ed.changed()
}

export function attachHandle(ed) {
  const root = ed.root
  const hd = document.createElement('button')
  hd.type = 'button'; hd.className = 'bw-handle'; hd.innerHTML = GRIP; hd.tabIndex = -1; hd.hidden = true
  hd.title = 'Drag to move · click for options'; hd.setAttribute('aria-label', 'Block options'); hd.setAttribute('aria-haspopup', 'menu')
  document.body.append(hd)
  let cur = null, busy = false, menu = null, raf = 0

  const off = () => ed.ro || coarse() || !root.isConnected
  const hide = () => { if (!busy && !menu) { hd.hidden = true; cur = null } }
  // the page's scrolling area: wide tables and databases reach past the text column into it
  const area = () => (root.closest('.scroll') || root).getBoundingClientRect()
  const own = hit => {
    // inside a synced block: its own editor's handle, not this one's
    if (hit?.closest?.('.bw-editor') && hit.closest('.bw-editor') !== root) return null
    const el = hit?.closest?.('.bw-b')
    return el && root.contains(el) && !el.hidden ? el : null
  }
  const blockAt = (x, y) => {
    const r = root.getBoundingClientRect(), a = area()
    if (y < r.top || y > r.bottom || x < a.left || x > a.right) return null
    // what's under the pointer, else the same height inside the editor (the margins count too)
    return own(document.elementFromPoint(x, y)) || own(document.elementFromPoint(r.left + 4, y))
  }
  // the handle sits level with the top of what the block shows first: its first line of text, a
  // callout's title, a table's header row, a diagram or image's top edge. Parts that only show on hover
  // (a code block's header, the room kept above a table for its ⋯) don't count.
  const FIRST = '.bw-co-head, .bw-code-head, .bw-cell, .bw-t, .bw-emb, .bw-mathb, .bw-math, .bw-dashboard, .bw-mermaid, .bw-code-body, pre, img, .bv'
  const place = el => {
    const cs = getComputedStyle(el), r = el.getBoundingClientRect()
    const a = [...el.querySelectorAll(FIRST)].find(x => { const b = x.getBoundingClientRect(); return b.height > 0 && getComputedStyle(x).visibility !== 'hidden' && getComputedStyle(x).opacity !== '0' })
    let left = r.left + (parseFloat(cs.paddingLeft) || 0), top
    if (a) {
      const ar = a.getBoundingClientRect(), lh = parseFloat(getComputedStyle(a).lineHeight) || 24
      // text: centred on its first line; anything else: level with its top edge
      top = a.classList.contains('bw-t') || a.classList.contains('bw-co-head') ? ar.top + Math.min(lh, ar.height) / 2 - 12 : ar.top + (a.classList.contains('bw-cell') ? Math.max(0, (ar.height - 24) / 2) : 2)
      // a table or database: next to it, whether it's centred in the column or wider than it
      const box = a.classList.contains('bw-cell') ? a.closest('.bw-table-box') : el.querySelector('.bv')
      if (box) left = box.getBoundingClientRect().left
      // clear of the row numbers beside the table with the caret
      if (document.querySelector('.bw-fx-guide') && el.contains(document.activeElement)) left -= 24
    } else top = r.top + (parseFloat(cs.paddingTop) || 0)
    // its spot is scrolled away, under the top bar or below the window: nothing to show
    const view = root.closest('.scroll')?.getBoundingClientRect()
    if (view && (top < view.top || top + 24 > view.bottom)) return hide()
    hd.style.left = Math.round(Math.max(area().left + 2, left - 26)) + 'px'
    hd.style.top = Math.round(top) + 'px'
    hd.hidden = false
  }
  const onMove = e => {
    if (busy || menu) return
    cancelAnimationFrame(raf)
    raf = requestAnimationFrame(() => {
      if (off()) return hide()
      if (e.target === hd || hd.contains(e.target)) return
      const el = blockAt(e.clientX, e.clientY)
      if (!el) return hide()
      cur = el.dataset.id
      place(el)
    })
  }
  const onKey = e => { if (root.contains(e.target) && !e.metaKey && !e.ctrlKey) hide() }
  const onScroll = () => { if (!busy) { closeMenu(); hide() } }
  document.addEventListener('mousemove', onMove, { passive: true })
  document.addEventListener('keydown', onKey, true)
  addEventListener('scroll', onScroll, true)

  const span = id => blockSpan(ed, id)

  // ---- drag: a line shows where it lands; dropping takes the indent of the line it lands above
  let line = null
  function gapAt(s, y) {
    const B = ed.blocks
    let last = null
    for (let k = 0; k < B.length; k++) {
      const el = ed.els.get(B[k].id)
      if (!el || el.hidden) continue
      const r = el.getBoundingClientRect()
      if (y < r.top + r.height / 2) return { to: k, el, y: r.top }
      last = { el, y: r.bottom }
    }
    return { to: B.length, el: last?.el, y: last?.y ?? 0 }
  }
  function showLine(g, s) {
    if (!line) { line = document.createElement('div'); line.className = 'bw-drop-line'; document.body.append(line) }
    const noop = g.to >= s.i && g.to <= s.end
    line.hidden = noop || !g.el
    if (line.hidden) return
    const r = g.el.getBoundingClientRect(), left = r.left + (parseFloat(getComputedStyle(g.el).paddingLeft) || 0), rr = root.getBoundingClientRect()
    Object.assign(line.style, { left: Math.round(left) + 'px', width: Math.max(40, Math.round(rr.right - left)) + 'px', top: Math.round(g.y - 1) + 'px' })
  }
  // pressing the handle never starts a text selection or takes the focus (Safari needs mousedown too)
  hd.addEventListener('mousedown', e => e.preventDefault())
  hd.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !cur || off()) return
    e.preventDefault()
    const id = cur, x0 = e.clientX, y0 = e.clientY
    let drag = false, g = null, s = null, faded = []
    hd.setPointerCapture?.(e.pointerId)
    const move = ev => {
      if (!drag && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return
      if (!drag) {
        s = span(id); if (!s) return
        drag = busy = true
        document.body.classList.add('bw-dragging-block')
        faded = ed.blocks.slice(s.i, s.end).map(b => ed.els.get(b.id)).filter(Boolean)
        faded.forEach(el => el.classList.add('bw-drag-src'))
      }
      g = gapAt(s, ev.clientY)
      showLine(g, s)
    }
    const end = ev => {
      hd.removeEventListener('pointermove', move); hd.removeEventListener('pointerup', end); hd.removeEventListener('pointercancel', end)
      faded.forEach(el => el.classList.remove('bw-drag-src'))
      document.body.classList.remove('bw-dragging-block')
      line?.remove(); line = null
      busy = false
      if (drag) { hd.hidden = true; if (ev.type === 'pointerup' && g && s) moveBlocks(ed, s, g.to) }
      else if (ev.type === 'pointerup') openMenu(id)
    }
    hd.addEventListener('pointermove', move); hd.addEventListener('pointerup', end); hd.addEventListener('pointercancel', end)
  })

  // ---- the menu: Turn into (text blocks), Duplicate, Delete
  function closeMenu(refocus) {
    if (!menu) return
    const { el, id } = menu
    el.remove(); menu = null
    document.removeEventListener('pointerdown', outside, true)
    hd.classList.remove('pressed')
    if (refocus) ed.focus(id, 'start')
    hide()
  }
  const outside = e => { if (menu && !menu.el.contains(e.target) && e.target !== hd && !hd.contains(e.target)) closeMenu() }
  function openMenu(id) {
    closeMenu()
    const b = ed.get(id)
    if (!b) return
    const el = document.createElement('div')
    el.className = 'menu bw-hmenu'; el.setAttribute('role', 'menu'); el.setAttribute('aria-label', 'Block')
    const button = (label, run, cls, icon, extra) => {
      const x = document.createElement('button')
      x.type = 'button'; x.className = 'menu-item' + (cls ? ' ' + cls : ''); x.setAttribute('role', 'menuitem')
      if (icon) { const ic = document.createElement('span'); ic.className = 'bw-hm-ic'; ic.innerHTML = icon; x.append(ic) }
      const t = document.createElement('span'); t.className = 'bw-hm-l'; t.textContent = label; x.append(t)
      if (extra) x.append(extra)
      x.onclick = run
      return x
    }
    const hr = () => document.createElement('hr')
    const main = () => {
      el.replaceChildren()
      if (TEXT.has(b.type)) {
        const sub = document.createElement('span'); sub.className = 'bw-hm-sub'; sub.innerHTML = CHEV
        el.append(button('Turn into', turnInto, 'has-sub', null, sub))
      }
      el.append(button('Duplicate', () => { closeMenu(); duplicateBlocks(ed, id) }))
      // a synced copy of this block (with what's nested under a list item, or a heading's section), to paste on other pages
      if (ed.linkOpts?.syncRef && (ID_TYPES.has(b.type) || ID_AFTER.has(b.type) || (HEADINGS.includes(b.type) && !(b.indent > 0) && inlineToText(b.text).trim()))) {
        el.append(button('Copy as synced block', async e => {
          const x = e.currentTarget
          const md = await ed.syncBlock(ed.idx(b))
          if (!md) return closeMenu()
          x.querySelector('.bw-hm-l').textContent = 'Copied: paste it on another page'
          setTimeout(() => closeMenu(), 1100)
        }))
      }
      el.append(hr(), button('Delete', () => { closeMenu(); remove(id) }, 'danger'))
      el.querySelector('button')?.focus({ preventScroll: true })
    }
    const turnInto = () => {
      el.replaceChildren(button('Back', main, 'bw-hm-back'), hr())
      for (const it of filterItems('')) {
        const p = it.props
        if (p.action || !p.type || NO_TURN.has(p.type)) continue
        const same = p.type === b.type && (p.type !== 'callout' || p.kind === b.kind) && (p.type !== 'code' || (p.lang || '') === (b.lang || ''))
        const { text: _t, rows: _r, ...props } = p
        const x = button(it.name, () => { closeMenu(); ed.replaceBlock(id, props) }, same ? 'is-current' : '', it.icon)
        el.append(x)
      }
      el.querySelector('button')?.focus({ preventScroll: true })
    }
    el.addEventListener('keydown', e => {
      const bs = [...el.querySelectorAll('button')], i = bs.indexOf(document.activeElement)
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); bs[(i + (e.key === 'ArrowDown' ? 1 : -1) + bs.length) % bs.length]?.focus() }
      else if (e.key === 'ArrowRight' && document.activeElement?.classList.contains('has-sub')) { e.preventDefault(); turnInto() }
      else if (e.key === 'ArrowLeft' && el.querySelector('.bw-hm-back')) { e.preventDefault(); main() }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true) }
      else if (e.key === 'Tab') { e.preventDefault(); closeMenu(true) }
    })
    menu = { el, id }
    hd.classList.add('pressed')
    document.body.append(el)
    main()
    const r = hd.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight
    el.style.left = Math.round(Math.max(8, Math.min(r.left, innerWidth - w - 8))) + 'px'
    el.style.top = Math.round(r.bottom + h + 8 > innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4) + 'px'
    document.addEventListener('pointerdown', outside, true)
  }
  function remove(id) {
    const s = span(id); if (!s) return
    ed.record()
    ed.blocks.splice(s.i, s.end - s.i)
    if (!ed.blocks.length) ed.blocks.push(mk('p'))
    const next = ed.blocks[Math.min(s.i, ed.blocks.length - 1)]
    ed.render({ id: next.id, at: 'start' })
    ed.changed()
  }

  return {
    destroy() {
      closeMenu(); cancelAnimationFrame(raf)
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('keydown', onKey, true)
      removeEventListener('scroll', onScroll, true)
      hd.remove(); line?.remove()
    },
  }
}
