// Tables in the editor: drawing them, the + to add rows and columns, cell keys, the table menu and its
// Format submenu. Their methods join the Editor's (installTables); `this` is the editor.
import { asSheet, coarse } from './touch.js'
import { colName, formatAs, isFormula, pageStyle, pageTables, renameTable, sheetText } from './formulas.js'
import { editTable, fillCells, fillDownEnd, tableCan, widthOf } from './tables.js'
import { fmtSpec, htmlToInline, inlineToHtml, inlineToText, mk, normFmt, tableNameOk } from './md.js'
import { h, scrollParent } from './util.js'

let capEmbed, onEdgeLine

// A to-do in a cell: `[ ]` or `[x]` at its start shows a checkbox, then the rest of the cell. The text is
// kept as written ("[X]" stays capital until it's toggled).
const CELL_CHECK = /^\[([ xX])\](?: |$)/
export const cellCheck = raw => { const m = CELL_CHECK.exec(String(raw ?? '')); return m && { on: m[1] !== ' ', mark: m[1], rest: String(raw).slice(m[0].length) } }
// typed at the start of a cell: "[] ", "[ ] " or "[x] " (the space may be a no-break one)
const TYPED_CHECK = /^\[([ xX]?)\][ \u00a0]/

const CHECK = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>'
// the table menu's icons (16px, one stroke) and its row shortcuts
const tmSvg = d => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
export const TM_IC = {
  more: '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>',
  plus: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg>',
  name: tmSvg('<path d="M2.5 3.5h6.75l4.25 4.5-4.25 4.5H2.5z"/><circle cx="5.5" cy="8" r=".9"/>'),
  fill: tmSvg('<rect x="3" y="2.5" width="10" height="4" rx="1"/><path d="M8 8.5v5M5.75 11.25 8 13.5l2.25-2.25"/>'),
  rowAbove: tmSvg('<rect x="2.5" y="8.5" width="11" height="5" rx="1"/><path d="M8 2.25v4.5M5.75 4.5h4.5"/>'),
  rowBelow: tmSvg('<rect x="2.5" y="2.5" width="11" height="5" rx="1"/><path d="M8 9.25v4.5M5.75 11.5h4.5"/>'),
  delRow: tmSvg('<rect x="2.5" y="5.5" width="11" height="5" rx="1"/><path d="M6.75 6.75l2.5 2.5M9.25 6.75l-2.5 2.5"/>'),
  colLeft: tmSvg('<rect x="8.5" y="2.5" width="5" height="11" rx="1"/><path d="M2.25 8h4.5M4.5 5.75v4.5"/>'),
  colRight: tmSvg('<rect x="2.5" y="2.5" width="5" height="11" rx="1"/><path d="M9.25 8h4.5M11.5 5.75v4.5"/>'),
  moveLeft: tmSvg('<path d="M12.5 8h-9M7 4.5L3.5 8 7 11.5"/>'),
  moveRight: tmSvg('<path d="M3.5 8h9M9 4.5l3.5 3.5L9 11.5"/>'),
  delCol: tmSvg('<rect x="5.5" y="2.5" width="5" height="11" rx="1"/><path d="M6.75 6.75l2.5 2.5M9.25 6.75l-2.5 2.5"/>'),
  format: tmSvg('<path d="M6.25 2.5l-1 11M10.75 2.5l-1 11M3 5.75h10.5M2.5 10.25h10.5"/>'),
  fit: tmSvg('<path d="M8 3v10M2 8h3.5M3.75 6L5.75 8l-2 2M14 8h-3.5M12.25 6l-2 2 2 2"/>'),
  full: tmSvg('<path d="M2.75 3.5v9M13.25 3.5v9M5.5 8h5"/>'),
  extra: tmSvg('<path d="M2 3v10M14 3v10M4.5 8h7M6.5 6l-2 2 2 2M9.5 6l2 2-2 2"/>'),
  trash: tmSvg('<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>'),
  next: tmSvg('<path d="M6.25 4.5L9.75 8l-3.5 3.5"/>'),
  back: tmSvg('<path d="M10 3.5L5.5 8l4.5 4.5"/>'),
}
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const MOD_K = IS_MAC ? '⌘' : 'Ctrl+'
const ROW_KEYS = IS_MAC ? { up: ['⌘⇧↑', 'Meta+Shift+ArrowUp'], down: ['⌘⇧↓', 'Meta+Shift+ArrowDown'] }
  : { up: ['Ctrl+Shift+↑', 'Control+Shift+ArrowUp'], down: ['Ctrl+Shift+↓', 'Control+Shift+ArrowDown'] }
// a fixed menu under a button's rect (right-aligned to it) or at a point {x, y}; flips up when there is no
// room below and stays inside the visual viewport
function placeMenu(menu, a) {
  if (asSheet(menu)) return // a phone: a bottom sheet
  const vv = window.visualViewport, vh = vv ? vv.height + vv.offsetTop : innerHeight, vw = innerWidth
  menu.style.maxHeight = Math.max(160, vh - 16) + 'px'
  const mw = menu.offsetWidth, mh = menu.offsetHeight, pt = a.right == null
  const below = pt ? a.y : a.bottom + 4, above = (pt ? a.y : a.top - 4) - mh
  const top = below + mh > vh - 8 && above > 8 ? above : Math.max(8, Math.min(below, vh - mh - 8))
  menu.style.top = Math.round(top) + 'px'
  menu.style.left = Math.round(Math.max(8, Math.min(pt ? a.x : a.right - mw, vw - mw - 8))) + 'px'
}
// a submenu beside its parent menu `pm`, its top level with the item `ir`: right if there's room, else
// left, else over the parent (narrow screens). Returns false when it had to overlay the parent.
function placeSide(menu, pm, ir) {
  if (asSheet(menu)) return false // a phone: a sheet over the parent one (with its ← back)
  const vv = window.visualViewport, vh = vv ? vv.height + vv.offsetTop : innerHeight, vw = innerWidth
  menu.style.maxHeight = Math.max(160, vh - 16) + 'px'
  const mw = menu.offsetWidth, mh = menu.offsetHeight
  const right = pm.right + 4, left = pm.left - 4 - mw
  const side = right + mw <= vw - 8 ? right : left >= 8 ? left : null
  menu.style.top = Math.round(Math.max(8, Math.min(ir.top - 5, vh - mh - 8))) + 'px'
  menu.style.left = Math.round(side ?? Math.max(8, Math.min(pm.left, vw - mw - 8))) + 'px'
  return side != null
}

class TableMethods {
  renderTable(w, b) {
    const ncol = Math.max(1, b.align?.length || 0, ...b.rows.map(r => r.length))
    b.align = Array.from({ length: ncol }, (_, c) => b.align?.[c] || null)
    const fmt = b.fmt?.some(fmtSpec)
    const wrap = h('div', 'bw-table-wrap'), t = h('table')
    b.rows.forEach((r, ri) => {
      const tr = h('tr')
      for (let c = 0; c < ncol; c++) {
        r[c] ??= ''
        const td = h(ri ? 'td' : 'th', 'bw-cell')
        td.dataset.r = ri
        td.dataset.c = c
        if (b.align[c]) td.style.textAlign = b.align[c]
        if (isFormula(r[c])) this.fxShow(td, b)
        else if (!(fmt && ri && this.nfShow(td, b))) this.cellShow(td, r[c])
        if (!this.ro) td.contentEditable = 'true'
        tr.append(td)
      }
      t.append(tr)
    })
    wrap.append(t)
    // .bw-table-in sizes and centres the table (see the width modes in editor.css); .bw-table-box is
    // exactly as wide as the table, so the menu handle sits on its top-right corner in every mode
    const inner = h('div', 'bw-table-in'), box = h('div', 'bw-table-box')
    box.append(wrap)
    inner.append(box)
    w.append(inner)
    this.numShow(b, w)
    w.classList.toggle('bw-wide', b.wide === true)
    w.classList.toggle('bw-xwide', b.wide === 'extra')
    if (!this.ro) {
      // the table menu (rows, columns, format, width, delete); also on right-click and the context menu key
      const mb = h('button', 'bw-tmenu-btn')
      mb.type = 'button'
      mb.tabIndex = -1
      mb.title = 'Table options'
      mb.setAttribute('aria-label', 'Table options')
      mb.setAttribute('aria-haspopup', 'menu')
      mb.setAttribute('aria-expanded', String(this.tmenu?.id === b.id || this.fmenu?.id === b.id))
      mb.innerHTML = TM_IC.more
      box.append(mb)
      // + to add rows and columns: strips below and right of the table add one at the end; on hover, a
      // small + on the nearest row or column boundary inserts one there
      const plus = (cls, act, label) => {
        const x = h('button', 'bw-tadd ' + cls)
        x.type = 'button'
        x.tabIndex = -1
        x.contentEditable = 'false'
        x.dataset.act = act
        x.title = label
        x.setAttribute('aria-label', label)
        x.innerHTML = TM_IC.plus
        return x
      }
      const insR = plus('bw-tins bw-tins-row', 'ins-row', 'Insert a row here'), insC = plus('bw-tins bw-tins-col', 'ins-col', 'Insert a column here')
      box.append(plus('bw-tadd-row', 'end-row', 'Add a row'), plus('bw-tadd-col', 'end-col', 'Add a column'), insR, insC)
      // the fill handle: a square on the corner of the cell with the caret, dragged over the cells to fill
      if (!coarse()) {
        const fh = h('button', 'bw-fill')
        fh.type = 'button'
        fh.tabIndex = -1
        fh.contentEditable = 'false'
        fh.title = 'Drag to fill'
        fh.setAttribute('aria-hidden', 'true')
        fh.addEventListener('pointerdown', e => this.fillDrag(e, fh))
        box.append(fh)
        wrap.addEventListener('scroll', () => this.fillAt(this.fillTd), { passive: true })
      }
      box.addEventListener('mousemove', e => this.tableHover(box, t, insR, insC, e))
      if (this.cs?.id === b.id) queueMicrotask(() => this.csPaint())
      box.addEventListener('mouseleave', () => box.classList.remove('bw-tins-r', 'bw-tins-c'))
    }
  }

  tableHover(box, t, insR, insC, e) {
    if (e.target.closest?.('.bw-tins')) return
    const td = e.target.closest?.('.bw-cell')
    if (!td || !t.contains(td)) return box.classList.remove('bw-tins-r', 'bw-tins-c')
    const br = box.getBoundingClientRect(), cr = td.getBoundingClientRect(), r = +td.dataset.r, c = +td.dataset.c
    const nr = t.rows.length, head = t.rows[0].cells, nc = head.length
    // a new row goes at index ri (never above the header row), a new column at ci
    const ri = Math.max(1, e.clientY > cr.top + cr.height / 2 ? r + 1 : r)
    const ci = e.clientX > cr.left + cr.width / 2 ? c + 1 : c
    box.style.setProperty('--tw', t.getBoundingClientRect().width + 'px')
    box.style.setProperty('--th', t.getBoundingClientRect().height + 'px')
    // the end of the table has its own strips
    box.classList.toggle('bw-tins-r', ri < nr)
    box.classList.toggle('bw-tins-c', ci < nc)
    insR.dataset.at = ri
    insR.dataset.c = c
    insR.style.top = (t.rows[ri - 1].getBoundingClientRect().bottom - br.top) + 'px'
    insC.dataset.at = ci
    insC.dataset.r = r
    insC.style.left = ((ci < nc ? head[ci].getBoundingClientRect().left : head[nc - 1].getBoundingClientRect().right) - br.left) + 'px'
  }

  // the fill handle on the corner of data cell td (none: hide it)
  fillAt(td) {
    if (this.fillTd && this.fillTd !== td) this.fillTd.closest('.bw-table-box')?.querySelector(':scope > .bw-fill')?.classList.remove('bw-on')
    this.fillTd = null
    const box = td?.isConnected && +td.dataset.r > 0 && td.closest('.bw-table-box'), fh = box && box.querySelector(':scope > .bw-fill')
    if (!fh) return
    const br = box.getBoundingClientRect(), wr = box.querySelector('.bw-table-wrap').getBoundingClientRect()
    const q = td.getBoundingClientRect(), dx = parseFloat(td.style.left) || 0 // moved left over its neighbours while edited
    const r = { right: q.right - dx, bottom: q.bottom }
    // scrolled out of the table's frame: no handle
    if (r.right < wr.left + 4 || r.right > wr.right + 1) return fh.classList.remove('bw-on')
    this.fillTd = td
    fh.style.left = r.right - br.left + 'px'
    fh.style.top = r.bottom - br.top + 'px'
    fh.classList.add('bw-on')
  }
  fillDrag(e, fh) {
    const td = this.fillTd
    if (e.button !== 0 || !td?.isConnected || this.ro) return
    e.preventDefault()
    const w = td.closest('.bw-b'), id = w.dataset.id, t = w.querySelector('table')
    const from = { r: +td.dataset.r, c: +td.dataset.c }
    let to = from
    fh.setPointerCapture?.(e.pointerId)
    document.body.classList.add('bw-filling')
    // the cell nearest the pointer, then the longer way from the start: down/up its column, or along its row
    const near = (els, v, side) => { let k = 0; els.forEach((x, j) => { const q = x.getBoundingClientRect(); if (v >= q[side[0]]) k = j }); return k }
    const mark = () => {
      for (const x of t.querySelectorAll('.bw-fill-tgt')) x.classList.remove('bw-fill-tgt')
      for (const x of t.querySelectorAll('.bw-cell')) {
        const r = +x.dataset.r, c = +x.dataset.c
        const on = to.c === from.c ? c === from.c && r >= Math.min(from.r, to.r) && r <= Math.max(from.r, to.r) : r === from.r && c >= Math.min(from.c, to.c) && c <= Math.max(from.c, to.c)
        if (on && (r !== from.r || c !== from.c)) x.classList.add('bw-fill-tgt')
      }
    }
    const move = ev => {
      const r = Math.max(1, near([...t.rows], ev.clientY, ['top'])), c = near([...t.rows[0].cells], ev.clientX, ['left'])
      const tall = Math.abs(ev.clientY - td.getBoundingClientRect().top) / td.offsetHeight, wide = Math.abs(ev.clientX - td.getBoundingClientRect().left) / td.offsetWidth
      to = tall >= wide ? { r, c: from.c } : { r: from.r, c }
      mark()
    }
    const end = ev => {
      fh.removeEventListener('pointermove', move); fh.removeEventListener('pointerup', end); fh.removeEventListener('pointercancel', end)
      document.body.classList.remove('bw-filling')
      for (const x of t.querySelectorAll('.bw-fill-tgt')) x.classList.remove('bw-fill-tgt')
      const b = this.get(id)
      if (ev.type !== 'pointerup' || !b || (to.r === from.r && to.c === from.c)) return
      this.record()
      if (!fillCells(b, from, to)) { this.pending = null; return }
      this.render({ id, at: from })
      this.changed()
    }
    fh.addEventListener('pointermove', move); fh.addEventListener('pointerup', end); fh.addEventListener('pointercancel', end)
  }

  tableAdd(b, btn) {
    const nr = b.rows.length, nc = b.rows[0]?.length || 1, at = +btn.dataset.at
    switch (btn.dataset.act) {
      case 'end-row': return this.tableAct(b, 'rowBelow', { r: nr - 1, c: 0 })
      case 'end-col': return this.tableAct(b, 'colRight', { r: 0, c: nc - 1 })
      case 'ins-row': return this.tableAct(b, 'rowBelow', { r: Math.min(Math.max(at - 1, 0), nr - 1), c: Math.min(+btn.dataset.c || 0, nc - 1) })
      case 'ins-col': return at < nc ? this.tableAct(b, 'colLeft', { r: +btn.dataset.r || 0, c: at }) : this.tableAct(b, 'colRight', { r: +btn.dataset.r || 0, c: nc - 1 })
    }
  }

  // the cell's markdown from its DOM. A formula is kept as typed (no markdown escapes); a typed \= is a literal =.
  /** a cell's text drawn in it: inline markdown, after a checkbox when it starts with one */
  cellShow(td, raw) {
    const k = cellCheck(raw)
    td.classList.toggle('bw-ccell', !!k)
    td.classList.toggle('bw-cdone', !!k?.on)
    td.innerHTML = inlineToHtml(k ? k.rest : raw)
    capEmbed(td)
    if (!k) return
    const w = h('span', 'bw-ccw'), x = h('input', 'bw-ccheck')
    w.contentEditable = 'false'
    x.type = 'checkbox'
    x.checked = k.on
    x.dataset.mark = k.mark
    x.disabled = this.ro
    x.setAttribute('aria-label', 'Done')
    w.append(x)
    td.prepend(w)
  }

  // "[] " typed at the start of a cell: it becomes a checkbox, the caret after it
  cellCheckTyped(td, b, v) {
    const m = !td.querySelector(':scope > .bw-ccw') && TYPED_CHECK.exec(v)
    if (!m) return false
    const raw = b.rows[+td.dataset.r][+td.dataset.c] = '[' + (m[1] || ' ') + '] ' + v.slice(m[0].length)
    this.cellShow(td, raw)
    const r = document.createRange()
    r.setStartAfter(td.querySelector(':scope > .bw-ccw'))
    r.collapse(true)
    getSelection().removeAllRanges()
    getSelection().addRange(r)
    return true
  }

  // its checkbox toggled: one undo step
  cellCheckToggled(x) {
    const td = x.closest('.bw-cell'), b = td && this.get(td.closest('.bw-b').dataset.id)
    if (!b || this.ro) return
    this.record()
    b.rows[+td.dataset.r][+td.dataset.c] = this.cellText(td)
    td.classList.toggle('bw-cdone', x.checked)
    this.changed()
  }

  cellText(td) {
    const b = this.get(td.closest('.bw-b').dataset.id), r = +td.dataset.r, c = +td.dataset.c
    if ((td.classList.contains('bw-fx') && !td.classList.contains('bw-fx-edit')) || td.classList.contains('bw-nf')) return b.rows[r][c]
    const box = td.querySelector(':scope > .bw-ccw .bw-ccheck')
    if (box) {
      const rest = td.cloneNode(true)
      rest.querySelector(':scope > .bw-ccw').remove()
      const mark = box.checked ? (/[xX]/.test(box.dataset.mark) ? box.dataset.mark : 'x') : ' '
      return ('[' + mark + '] ' + htmlToInline(rest).replace(/\n/g, ' ').trim()).trimEnd()
    }
    const v = htmlToInline(td).replace(/\n/g, ' ')
    if (isFormula(v)) return td.textContent.replace(/[\n ]/g, ' ')
    return v.startsWith('\\\\=') ? v.slice(1) : v
  }

  keyCell(e, { b, i, t }) {
    if (t.classList.contains('bw-fx-edit') ? this.fxKey(e, t) : this.keyFormat(e, t)) return
    if (this.csKey(e, b, t)) return
    const r = +t.dataset.r, c = +t.dataset.c, nr = b.rows.length, nc = b.rows[0].length
    // the table menu, and its row shortcuts (⌘⇧↑ / ⌘⇧↓, Ctrl+Shift elsewhere: insert a row above / below)
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey)) {
      e.preventDefault()
      this.tmKey = Date.now()
      return this.openTableMenu(b, { at: { r, c }, kb: true })
    }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.shiftKey && !e.altKey && (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) {
      const act = e.key === 'ArrowUp' ? 'rowAbove' : 'rowBelow'
      e.preventDefault()
      if (tableCan(b, act, { r, c })) this.tableAct(b, act, { r, c })
      return
    }
    const go = (rr, cc) => this.focus(b.id, { r: rr, c: cc })
    const addRow = () => { this.record(); b.rows.push(Array(nc).fill('')); this.render(); this.changed() }
    if (e.key === 'Tab') {
      e.preventDefault()
      if (e.shiftKey) {
        if (c > 0) go(r, c - 1); else if (r > 0) go(r - 1, nc - 1); else this.focusIdx(this.prevVisible(i), 'end')
      } else if (c < nc - 1) go(r, c + 1)
      else { if (r === nr - 1) addRow(); go(r + 1, 0) }
    } else if (e.key === 'Escape' && t.classList.contains('bw-fx-edit')) {
      e.preventDefault()
      t.blur(); getSelection().removeAllRanges()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (e.shiftKey || e.metaKey || e.ctrlKey) return
      // a formula: Enter finishes it, showing its result, and the caret stays out of the cells below
      if (isFormula(b.rows[r][c])) { t.blur(); getSelection().removeAllRanges(); return }
      if (r === nr - 1) addRow()
      go(r + 1, c)
    } else if (e.key === 'ArrowUp' && !e.shiftKey && onEdgeLine(t, true)) {
      e.preventDefault()
      if (r > 0) go(r - 1, c); else this.focusIdx(this.prevVisible(i), 'end')
    } else if (e.key === 'ArrowDown' && !e.shiftKey && onEdgeLine(t, false)) {
      e.preventDefault()
      if (r < nr - 1) go(r + 1, c)
      else {
        const n = this.nextVisible(i)
        if (n >= 0) this.focusIdx(n, 'start')
        else { this.record(); const j = this.after(i); this.render({ id: this.blocks[j].id, at: 'start' }); this.changed() }
      }
    }
  }

  tableAct(b, act, at = this.tableCol(b)) {
    if (act === 'delTable') return this.deleteTable(b)
    const sc = scrollParent(this.root), top0 = this.els.get(b.id)?.getBoundingClientRect().top
    this.record()
    const to = editTable(this.blocks, b, act, at)
    if (!to) { this.pending = null; return }
    this.lastCell = { id: b.id, ...to }
    this.render(this.softFocus({ id: b.id, at: to }))
    const t = this.els.get(b.id)
    if (sc && t && top0 != null) sc.scrollTop += t.getBoundingClientRect().top - top0
    this.changed()
  }

  // Delete table: asks first (opts.confirm, the app's dialog), then removes the block; undo brings it back.
  async deleteTable(b) {
    const st = this.selState(), sc = scrollParent(this.root)
    if (this.confirm) {
      const nr = b.rows.length - 1, nc = b.rows[0]?.length || 0
      const size = `${nr} row${nr === 1 ? '' : 's'} and ${nc} column${nc === 1 ? '' : 's'}`
      const ok = await this.confirm({ title: 'Delete this table?', body: `The table and its ${size} are removed from the page. You can undo this with ${MOD_K}Z.`, ok: 'Delete table', danger: true })
      if (!ok) return this.restoreSel(st)
    }
    const i = this.idx(b)
    if (this.ro || i < 0 || this.blocks[i].type !== 'table') return
    const top = sc?.scrollTop, p = this.prevVisible(i), n = this.nextVisible(i)
    const target = p >= 0 ? [this.blocks[p].id, 'end'] : n >= 0 ? [this.blocks[n].id, 'start'] : null
    this.record()
    this.blocks.splice(i, 1)
    if (!this.blocks.length) this.blocks.push(mk('p'))
    if (this.lastCell?.id === b.id) this.lastCell = null
    this.render(this.softFocus(target ? { id: target[0], at: target[1] } : { id: this.blocks[0].id }))
    if (sc && top != null) sc.scrollTop = top
    this.changed()
  }

  // ---- the table menu: the ⋯ handle above the table's top-right corner, a right-click on a cell, or the
  // context menu key / Shift+F10 in a cell. Like the Format menu, the caret stays where it is and keys are
  // read while the menu is open (arrows, Home/End, Enter, → into Format, Esc). Rows and columns act on
  // `at`: the clicked cell, else the caret's, else the last focused one. `point` opens it at the pointer.
  openTableMenu(b, { point = null, at = null, kb = false, active: want = null } = {}) {
    const open = this.tmenu || this.fmenu
    if (open) { open.close(); if (open.id === b.id && !point && !kb && !want) return }
    const id = b.id
    at = at || this.tableCol(b)
    this.lastCell = { id, r: at.r, c: at.c }
    const anchor = point ? () => point : () => this.els.get(id)?.querySelector('.bw-tmenu-btn')?.getBoundingClientRect()
    const menu = h('div', 'menu bw-tmenu')
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', 'Table')
    let items = [], active = -1, naming = false
    const inTable = !!this.els.get(id)?.contains(document.activeElement)
    const cellEl = () => this.els.get(id)?.querySelector(`.bw-cell[data-r="${at.r}"][data-c="${at.c}"]`)
    const fill = () => {
      const t = this.get(id)
      if (!t || t.type !== 'table') return close()
      at = { r: Math.min(at.r, t.rows.length - 1), c: Math.min(at.c, t.rows[0].length - 1) }
      const { r, c } = at, head = String(inlineToText(t.rows[0]?.[c] ?? '')).trim()
      const lab = h('div', 'bw-tm-head')
      lab.append(h('b', null, 'Column ' + colName(c)), document.createTextNode((head ? ' · ' + head : '') + (r ? ', row ' + (r + 1) : ', header row')))
      lab.title = lab.textContent
      menu.textContent = ''
      menu.append(lab)
      items = []
      const sp = fmtSpec(t.fmt?.[c]), wd = widthOf(t)
      const item = ({ label, icon, act, key, why, role = 'menuitem', on, cls, sub, run }) => {
        const x = h('div', 'menu-item bw-tm-i' + (cls ? ' ' + cls : ''))
        x.setAttribute('role', role)
        if (on != null) x.setAttribute('aria-checked', String(on))
        const ok = !act || tableCan(t, act, at)
        if (!ok) { x.setAttribute('aria-disabled', 'true'); if (why) x.title = why }
        x.append(Object.assign(h('span', 'bw-tm-ic'), { innerHTML: icon || '' }), h('span', 'bw-tm-l', label))
        if (sub) { x.setAttribute('aria-haspopup', 'menu'); x.append(h('span', 'bw-tm-v', sub), Object.assign(h('span', 'bw-tm-ic bw-tm-sub'), { innerHTML: TM_IC.next })) }
        if (key) { x.append(h('kbd', 'bw-tm-k', key[0])); x.setAttribute('aria-keyshortcuts', key[1]) }
        if (on != null) x.append(Object.assign(h('span', 'dd-check'), { innerHTML: on ? CHECK : '' }))
        x.bwAct = act || null
        x.bwRun = ok ? run || (() => { close(); this.tableAct(this.get(id), act, at) }) : null
        items.push(x)
        menu.append(x)
        return x
      }
      const hr = () => menu.append(h('hr'))
      if (r) { const end = fillDownEnd(t, at); item({ label: end > r ? 'Fill down to row ' + (end + 1) : 'Fill down', icon: TM_IC.fill, act: 'fillDown', why: 'Fills the empty cells below this one' }); hr() }
      item({ label: 'Insert row above', icon: TM_IC.rowAbove, act: 'rowAbove', key: ROW_KEYS.up, why: 'The header stays the first row' })
      item({ label: 'Insert row below', icon: TM_IC.rowBelow, act: 'rowBelow', key: ROW_KEYS.down })
      item({ label: r ? 'Delete row ' + (r + 1) : 'Delete header row', icon: TM_IC.delRow, act: 'delRow', why: 'A table keeps at least one row. Use Delete table.' })
      hr()
      item({ label: 'Insert column left', icon: TM_IC.colLeft, act: 'colLeft' })
      item({ label: 'Insert column right', icon: TM_IC.colRight, act: 'colRight' })
      item({ label: 'Move column left', icon: TM_IC.moveLeft, act: 'moveLeft', why: 'Already the first column' })
      item({ label: 'Move column right', icon: TM_IC.moveRight, act: 'moveRight', why: 'Already the last column' })
      item({ label: 'Delete column ' + colName(c) + (head ? ' · ' + head : ''), icon: TM_IC.delCol, act: 'delCol', why: 'A table keeps at least one column. Use Delete table.' })
      hr()
      const fmtName = !sp ? 'Auto' : sp.kind === 'num' ? 'Number' : sp.kind === 'pct' ? 'Percent' : sp.cur
      item({ label: 'Format', icon: TM_IC.format, sub: fmtName, cls: 'bw-tm-fmt', run: () => toFormat() })
      if (!this.ro) item({ label: 'Name', icon: TM_IC.name, sub: t.name || 'None', run: () => toName() })
      hr()
      menu.append(h('div', 'bw-tm-label', 'Width'))
      for (const [w, label, icon] of [['fit', 'Fit to content', TM_IC.fit], ['full', 'Full width', TM_IC.full], ['extra', 'Extra wide', TM_IC.extra]])
        item({ label, icon, act: w, role: 'menuitemradio', on: wd === w, run: wd === w ? () => close(true) : null })
      hr()
      item({ label: 'Delete table', icon: TM_IC.trash, act: 'delTable', cls: 'danger' })
      if (active >= items.length) active = -1
      setActive(active)
    }
    const enabled = x => x.getAttribute('aria-disabled') !== 'true'
    // an active delete item (hover or keys) tints the cells it would remove
    const doomed = act => {
      const box = this.els.get(id)
      box?.querySelectorAll('.bw-cell-doomed').forEach(x => x.classList.remove('bw-cell-doomed'))
      const q = act === 'delRow' ? `.bw-cell[data-r="${at.r}"]` : act === 'delCol' ? `.bw-cell[data-c="${at.c}"]` : act === 'delTable' ? '.bw-cell' : null
      if (q) box?.querySelectorAll(q).forEach(x => x.classList.add('bw-cell-doomed'))
    }
    const setActive = n => {
      active = n; items.forEach((x, j) => x.classList.toggle('bw-active', j === n))
      doomed(items[n] && enabled(items[n]) ? items[n].bwAct : null)
    }
    const step = d => {
      for (let k = 1; k <= items.length; k++) {
        const j = ((active < 0 ? (d > 0 ? -1 : 0) : active) + d * k + items.length * 2) % items.length
        if (enabled(items[j])) return setActive(j)
      }
    }
    const run = x => { if (x?.bwRun && enabled(x)) x.bwRun() }
    // Format opens beside the menu: on hover (after a short pause), on click, or with → / Enter. `kb`
    // moves the keys into it; hover leaves them here until the pointer enters the submenu.
    let hoverT = 0
    const fmtItem = () => items.find(x => x.classList.contains('bw-tm-fmt'))
    const toFormat = (kb = true) => {
      clearTimeout(hoverT)
      const t = this.get(id)
      if (!t) return
      if (this.fmenu?.sub === menu) { if (kb) this.fmenu.takeKeys(); return }
      this.openFmtMenu(t, {
        parent: menu, c: at.c, kb,
        item: () => fmtItem()?.getBoundingClientRect(),
        back: () => setActive(items.indexOf(fmtItem())),
        changed: () => { const a = active; fill(); setActive(a) },
      })
    }
    // Name: the menu turns into a text field; Enter saves (formulas naming the table follow), Esc leaves
    const toName = () => {
      subClose()
      const t = this.get(id)
      if (!t) return
      const ts = pageTables(this.blocks), me = ts.find(x => x.id === id)
      const taken = new Set(ts.filter(x => x.id !== id && x.own).map(x => x.name.toLowerCase()))
      let n = 1
      while (taken.has('table' + n) || ts.some(x => x.name.toLowerCase() === 'table' + n && x.id !== id)) n++
      naming = true; items = []; active = -1
      doomed(null)
      const inp = h('input', 'bw-tm-name'), hint = h('div', 'bw-tm-hint')
      Object.assign(inp, { type: 'text', value: t.name || me?.name || 'Table' + n, maxLength: 40, spellcheck: false, autocomplete: 'off' })
      inp.setAttribute('aria-label', 'Table name')
      const problem = v => !v ? '' : !tableNameOk(v) ? 'Up to 40 characters, without ! [ ] | < > or --' : taken.has(v.toLowerCase()) ? 'Another table on this page has that name' : ''
      const show = () => {
        const v = inp.value.trim(), bad = problem(v)
        hint.textContent = bad || (v ? 'In formulas: ' + sheetText(v) + 'B2' : 'No name: the heading above names it')
        hint.classList.toggle('bw-err', !!bad)
        inp.setAttribute('aria-invalid', String(!!bad))
      }
      inp.addEventListener('input', show)
      inp.addEventListener('keydown', e => {
        if (e.isComposing) return
        if (e.key === 'Enter') {
          const v = inp.value.trim()
          if (problem(v)) return e.preventDefault()
          close(inTable)
          this.setTableName(this.get(id), v, inTable)
        } else if (e.key === 'Escape') close(inTable)
        else return
        e.preventDefault(); e.stopPropagation()
      })
      menu.textContent = ''
      menu.append(h('div', 'bw-tm-label', 'Table name'), inp, hint)
      show()
      place()
      inp.focus(); inp.select()
    }
    const subClose = () => { clearTimeout(hoverT); if (this.fmenu?.sub === menu) this.fmenu.close() }
    const onKey = e => {
      if (e.isComposing || naming) return
      if (this.fmenu?.sub === menu && this.fmenu.hasKeys()) return // the open Format submenu reads them
      const k = e.key
      if (k === 'Shift' || k === 'Control' || k === 'Alt' || k === 'Meta') return
      if (k === 'ArrowDown' || k === 'ArrowUp') { subClose(); step(k === 'ArrowDown' ? 1 : -1) }
      else if (k === 'Home' || k === 'End') { setActive(-1); step(k === 'Home' ? 1 : -1) }
      else if ((k === 'Enter' || k === ' ') && active >= 0) run(items[active])
      else if (k === 'ArrowRight' && items[active]?.classList.contains('bw-tm-fmt')) run(items[active])
      else if (k === 'Escape' || k === 'ContextMenu' || (k === 'F10' && e.shiftKey)) { if (k !== 'Escape') this.tmKey = Date.now(); close(true) }
      else return close()
      e.preventDefault(); e.stopPropagation()
    }
    const onDown = e => { if (!menu.contains(e.target) && !e.target.closest?.('.bw-tmenu-btn, .bw-fmt-menu')) close() }
    const onView = e => { if (menu.contains(e.target) || this.fmenu?.menu.contains(e.target)) return; if (point && !menu.classList.contains('as-sheet')) close(); else place() }
    const onResize = () => { if (!menu.classList.contains('as-sheet')) close() }
    const place = () => {
      const a = anchor()
      if (!a) return close()
      placeMenu(menu, a)
    }
    menu.addEventListener('mousedown', e => { if (e.target.tagName !== 'INPUT') e.preventDefault() })
    menu.addEventListener('pointermove', e => {
      const x = e.target.closest('.bw-tm-i')
      if (!x || !enabled(x) || items.indexOf(x) === active) return
      setActive(items.indexOf(x))
      clearTimeout(hoverT)
      // hovering Format opens it; hovering another item closes it (a pause, so a diagonal move to it survives)
      if (x.classList.contains('bw-tm-fmt')) hoverT = setTimeout(() => toFormat(false), 120)
      else if (this.fmenu?.sub === menu) hoverT = setTimeout(() => { if (!this.fmenu?.menu.matches(':hover')) subClose() }, 200)
    })
    menu.addEventListener('pointerleave', () => { clearTimeout(hoverT); if (this.fmenu?.sub !== menu) setActive(-1) })
    menu.addEventListener('click', e => { const x = e.target.closest('.bw-tm-i'); if (x?.classList.contains('bw-tm-fmt')) toFormat(true); else run(x) })
    const L = [[document, 'keydown', onKey, true], [document, 'mousedown', onDown, true], [window, 'resize', onResize], [window, 'scroll', onView, true]]
    for (const [t, n, f, cap] of L) t.addEventListener(n, f, !!cap)
    // without the caret in the table, the cell the menu acts on is outlined while it is open
    const mark = () => { const x = cellEl(); if (x && x !== document.activeElement) x.classList.add('bw-cell-target') }
    const close = (refocus = false) => {
      if (this.tmenu?.menu !== menu) return
      this.tmenu = null
      subClose()
      menu.remove()
      for (const [t, n, f, cap] of L) t.removeEventListener(n, f, !!cap)
      this.els.get(id)?.querySelectorAll('.bw-cell-target, .bw-cell-doomed').forEach(x => x.classList.remove('bw-cell-target', 'bw-cell-doomed'))
      if (!this.fmenu) this.els.get(id)?.querySelector('.bw-tmenu-btn')?.setAttribute('aria-expanded', 'false')
      // Esc goes back to the cell the menu was about
      if (refocus) { const x = cellEl(); if (x && !this.els.get(id)?.contains(document.activeElement)) this.focus(id, at) }
    }
    this.tmenu = { id, menu, close }
    document.body.append(menu)
    fill()
    if (want === 'fmt' || kb) setActive(Math.max(0, items.findIndex(x => want === 'fmt' ? x.classList.contains('bw-tm-fmt') : enabled(x))))
    place()
    this.els.get(id)?.querySelector('.bw-tmenu-btn')?.setAttribute('aria-expanded', 'true')
    mark()
  }

  // the column the table actions apply to: the caret's, else the last
  tableCol(b) {
    const nc = b.rows[0].length, cur = this.lastCell?.id === b.id ? this.lastCell : null
    return { r: cur ? Math.min(cur.r, b.rows.length - 1) : b.rows.length - 1, c: cur ? Math.min(cur.c, nc - 1) : nc - 1 }
  }

  // set column c's number format (an entry value like 'kr:0', or null for Auto); undoable
  setColFormat(b, c, v) {
    const f = [...(b.fmt || [])]
    f[c] = v
    const n = normFmt(f)
    if (JSON.stringify(n) === JSON.stringify(normFmt(b.fmt))) return
    const sc = scrollParent(this.root), top0 = this.els.get(b.id)?.getBoundingClientRect().top
    this.record()
    if (n) b.fmt = n; else delete b.fmt
    const { r } = this.tableCol(b)
    this.lastCell = { id: b.id, r, c }
    this.render({ id: b.id, at: { r, c } })
    const t = this.els.get(b.id)
    if (sc && t && top0 != null) sc.scrollTop += t.getBoundingClientRect().top - top0
    this.changed()
  }

  // name the table for formulas (<!-- burrow:name … -->); '' drops the name. Formulas that name the table
  // follow: to the new name, or to the heading above when the name is dropped. Undoable. `focus`: the
  // caret goes back to the table's cell (it was there when the menu opened).
  setTableName(b, name, focus = true) {
    if (!b || (b.name || '') === name) return
    const ts = pageTables(this.blocks), ti = ts.findIndex(x => x.id === b.id), hid = ts[ti]?.hid ?? -1
    const to = name || (hid >= 0 ? inlineToText(this.blocks[hid].text || '').trim() : '')
    this.record()
    if (ti >= 0 && to) renameTable(ts, ti, to)
    if (name) b.name = name; else delete b.name
    const { r, c } = this.tableCol(b)
    this.render(focus ? { id: b.id, at: { r, c } } : undefined)
    this.changed()
  }

  // The Format menu (table menu → Format): Auto, Number, Currency (kr), Currency (other…), Percent, and
  // Decimals. The caret stays in its cell (keys are read while the menu is open); a pick applies at once
  // and the menu stays open so a kind and its decimals can be chosen in one go. It opens where the table
  // menu was (`anchor` -> the handle's rect or a point); `back` (the back button, ← or Esc) reopens that.
  // With `parent` (the table menu) it is a submenu beside it, level with the Format item (`item()`): keys stay
  // with the table menu until the pointer enters it or `kb`/takeKeys() hands them over; ← and Esc give them back.
  openFmtMenu(b, { anchor, back = null, parent = null, item: itemRect = null, c: col = null, kb = false, changed = null } = {}) {
    this.fmenu?.close()
    const c = col ?? this.tableCol(b).c, id = b.id
    let keys = !parent || kb, over = false
    const menu = h('div', 'menu bw-fmt-menu')
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', 'Number format')
    let items = [], active = -1, other = false
    const btnOf = () => this.els.get(id)?.querySelector('.bw-tmenu-btn')
    const cur = () => { const t = this.get(id); return t ? fmtSpec(t.fmt?.[c]) : null }
    const entry = (kind, dp, x) => (kind === 'pct' ? '%' : kind === 'num' ? 'num' : x) + (dp == null ? '' : ':' + dp)
    const place = () => {
      if (parent) {
        const ir = itemRect?.()
        if (!ir || !parent.isConnected) return close()
        const was = over
        over = !placeSide(menu, parent.getBoundingClientRect(), ir)
        if (over !== was) { fill(); placeSide(menu, parent.getBoundingClientRect(), ir) } // overlaying: show ←
        return
      }
      const a = anchor?.()
      if (!a) return close()
      placeMenu(menu, a)
      btnOf()?.setAttribute('aria-expanded', 'true')
    }
    const apply = v => {
      const t = this.get(id)
      if (!t || t.type !== 'table') return close()
      this.setColFormat(t, c, v)
      changed?.()
      fill()
      place()
    }
    const fill = () => {
      const t = this.get(id)
      if (!t || t.type !== 'table') return close()
      const sp = cur(), page = this.fxPage || pageStyle(this.fxT || []), dp = sp?.dp ?? null
      const head = String(inlineToText(t.rows[0]?.[c] ?? '')).trim()
      menu.textContent = ''
      const lab = h('div', 'bw-fmt-col')
      if (back && (!parent || over)) {
        const bk = h('button', 'bw-fmt-back')
        bk.type = 'button'
        bk.tabIndex = -1
        bk.title = 'Back to the table menu'
        bk.setAttribute('aria-label', 'Back to the table menu')
        bk.innerHTML = TM_IC.back
        bk.onclick = goBack
        lab.append(bk)
      }
      const lt = h('span', 'bw-fmt-colt')
      lt.append(h('b', null, 'Format'), document.createTextNode(' · Column ' + colName(c) + (head ? ' · ' + head : '')))
      lab.append(lt)
      lab.title = lt.textContent
      menu.append(lab)
      items = []
      const item = (label, on, run, eg, cls) => {
        const x = h('div', 'menu-item dd-item bw-fmt-i' + (cls ? ' ' + cls : ''))
        x.setAttribute('role', 'menuitemradio')
        x.setAttribute('aria-checked', String(on))
        const l = h('span', 'bw-fmt-l', label)
        x.append(l)
        if (eg) x.append(h('span', 'bw-fmt-eg', eg))
        const k = h('span', 'dd-check')
        if (on) k.innerHTML = CHECK
        x.append(k)
        x.bwRun = run
        items.push(x)
        return x
      }
      const kinds = h('div', 'bw-fmt-kinds')
      const kr = sp?.kind === 'cur' && sp.cur === 'kr' && !sp.pre
      kinds.append(
        item('Auto', !sp, () => apply(null), 'as written'),
        item('Number', sp?.kind === 'num', () => apply(entry('num', dp)), formatAs(1234.5, { kind: 'num', dp }, page)),
        item('Currency (kr)', kr, () => apply(entry('cur', dp, 'kr')), formatAs(1234, { kind: 'cur', cur: 'kr', pre: false, dp }, page)))
      if (sp?.kind === 'cur' && !kr) kinds.append(item(`Currency (${sp.cur})`, true, () => {}, formatAs(1234, sp, page)))
      if (other) {
        const row = h('div', 'bw-fmt-other'), inp = h('input', 'bw-fmt-cur'), ok = h('button', 'bw-fmt-ok', 'Apply'), hint = h('div', 'bw-fmt-hint', 'A symbol ($, €) goes before the number, letters (NOK, USD) after.')
        inp.type = 'text'
        inp.placeholder = '$, €, NOK…'
        inp.maxLength = 8
        inp.spellcheck = false
        inp.setAttribute('autocomplete', 'off')
        inp.setAttribute('autocapitalize', 'off')
        inp.setAttribute('aria-label', 'Currency symbol or code')
        if (sp?.kind === 'cur' && !kr) inp.value = sp.cur
        ok.type = 'button'
        const go = () => {
          const v = inp.value.trim()
          if (!fmtSpec(v) || /[:]/.test(v)) { inp.setAttribute('aria-invalid', 'true'); hint.textContent = 'Use 1–8 characters without spaces that don’t start with a digit, like $, € or NOK.'; hint.classList.add('bw-fmt-bad'); return inp.focus() }
          other = false
          apply(entry('cur', dp, v))
          this.els.get(id)?.querySelector(`.bw-cell[data-r="${this.tableCol(this.get(id)).r}"][data-c="${c}"]`)?.focus({ preventScroll: true })
        }
        inp.addEventListener('keydown', e => {
          if (e.isComposing) return
          if (e.key === 'Enter') { e.preventDefault(); go() }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); other = false; fill(); place() }
          else { inp.removeAttribute('aria-invalid') }
        })
        ok.addEventListener('click', go)
        row.append(inp, ok)
        kinds.append(row, hint)
        requestAnimationFrame(() => { if (inp.isConnected) { inp.focus({ preventScroll: true }); inp.select() } })
      } else kinds.append(item('Currency (other…)', false, () => { other = true; fill(); place() }))
      kinds.append(item('Percent', sp?.kind === 'pct', () => apply(entry('pct', dp)), formatAs(0.125, { kind: 'pct', dp }, page)))
      menu.append(kinds, h('div', 'bw-fmt-sep'))
      const drow = h('div', 'bw-fmt-dec'), seg = h('div', 'bw-fmt-seg')
      drow.append(h('span', 'bw-fmt-dl', 'Decimals'), seg)
      seg.setAttribute('role', 'group')
      seg.setAttribute('aria-label', 'Decimals')
      for (const d of [null, 0, 1, 2, 3, 4]) {
        const x = h('div', 'bw-fmt-d', d == null ? 'Auto' : String(d))
        x.setAttribute('role', 'menuitemradio')
        x.setAttribute('aria-checked', String(!!sp && dp === d))
        x.setAttribute('aria-label', d == null ? 'Decimals: as needed' : `${d} decimal${d === 1 ? '' : 's'}`)
        if (!sp) { x.setAttribute('aria-disabled', 'true'); x.title = 'Pick a format first' }
        x.bwRun = sp ? () => apply(sp.kind === 'cur' ? entry('cur', d, sp.cur) + (sp.pre !== !/\p{L}/u.test(sp.cur) ? (sp.pre ? ':pre' : ':suf') : '') : entry(sp.kind, d)) : null
        seg.append(x)
        items.push(x)
      }
      menu.append(drow)
      if (active >= items.length) active = items.length - 1
      setActive(active)
    }
    const setActive = n => { active = n; items.forEach((x, j) => x.classList.toggle('bw-active', j === n)) }
    const run = x => { if (x?.bwRun && x.getAttribute('aria-disabled') !== 'true') x.bwRun() }
    const onKey = e => {
      if (!keys || e.target.closest?.('.bw-fmt-other')) return
      const k = e.key
      if (k === 'ArrowDown' || k === 'ArrowUp' || ((k === 'ArrowLeft' || k === 'ArrowRight') && items[active]?.classList.contains('bw-fmt-d'))) {
        const step = k === 'ArrowDown' || k === 'ArrowRight' ? 1 : -1
        setActive(((active < 0 && step < 0 ? 0 : active) + step + items.length) % items.length)
      } else if ((k === 'Enter' || k === ' ') && active >= 0) run(items[active])
      else if (k === 'Escape' || (k === 'ArrowLeft' && back)) goBack()
      else if (k === 'Shift' || k === 'Control' || k === 'Alt' || k === 'Meta') return
      else { close(); if (parent) this.tmenu?.close(); return }
      e.preventDefault(); e.stopPropagation()
    }
    const onDown = e => { if (!menu.contains(e.target) && !parent?.contains(e.target) && !e.target.closest?.('.bw-tmenu-btn')) close() }
    const onView = e => { if (!menu.contains(e.target)) place() }
    const onResize = () => { if (!menu.classList.contains('as-sheet')) close() }
    menu.addEventListener('mousedown', e => { if (!e.target.closest('input')) e.preventDefault() })
    menu.addEventListener('pointerenter', () => { keys = true })
    menu.addEventListener('pointermove', e => { const x = e.target.closest('.bw-fmt-i, .bw-fmt-d'); if (x) setActive(items.indexOf(x)) })
    menu.addEventListener('click', e => run(e.target.closest('.bw-fmt-i, .bw-fmt-d')))
    const L = [[document, 'keydown', onKey, true], [document, 'mousedown', onDown, true], [window, 'resize', onResize], [window, 'scroll', onView, true]]
    for (const [t, n, f, cap] of L) t.addEventListener(n, f, !!cap)
    const close = () => {
      if (this.fmenu?.menu !== menu) return
      this.fmenu = null
      menu.remove()
      for (const [t, n, f, cap] of L) t.removeEventListener(n, f, !!cap)
      if (!this.tmenu) btnOf()?.setAttribute('aria-expanded', 'false')
    }
    // back to the table menu (Esc without one: close, the caret is still in its cell)
    const goBack = () => { close(); if (back) back() }
    const takeKeys = () => { keys = true; if (active < 0) setActive(Math.max(0, items.findIndex(x => x.getAttribute('aria-checked') === 'true'))) }
    this.fmenu = { id, menu, close, sub: parent, hasKeys: () => keys, takeKeys }
    document.body.append(menu)
    fill()
    place()
    if (parent && kb) takeKeys()
  }
}

export function installTables(Editor, d) {
  ({ capEmbed, onEdgeLine } = d)
  for (const [k, p] of Object.entries(Object.getOwnPropertyDescriptors(TableMethods.prototype))) if (k !== 'constructor') Object.defineProperty(Editor.prototype, k, p)
}
