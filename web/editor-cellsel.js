// Cell selection in page tables, as in a spreadsheet: drag across cells, Shift+click or Shift+arrows for
// a rectangle of them, or press a column's letter or a row's number. Copy gives tab-separated values (what the cells show) that paste into Excel or
// Numbers; a pasted block fills cells from the selection's corner; ⌘D / ⌘R fill down / right; Delete
// clears; a bar above the table shows the sum, average and count. The caret stays in the cell the
// selection started from. Its methods join the Editor's (installCellSel); `this` is the editor.
import { colName, evaluate, formatCell, isFormula, numInfo, pageTables } from './formulas.js'
import { inlineToText } from './md.js'
import { fillCells } from './tables.js'
import { h, say } from './util.js'

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const cellOf = n => (n?.nodeType === 1 ? n : n?.parentElement)?.closest?.('.bw-cell') || null
const at = td => ({ r: +td.dataset.r, c: +td.dataset.c })

class CellSelMethods {
  // the selection's rectangle: rows r1..r2, columns c1..c2
  csBox(s = this.cs) {
    return s && { r1: Math.min(s.a.r, s.b.r), r2: Math.max(s.a.r, s.b.r), c1: Math.min(s.a.c, s.b.c), c2: Math.max(s.a.c, s.b.c) }
  }
  csSet(id, a, b) {
    this.cs = a.r === b.r && a.c === b.c ? null : { id, a, b }
    if (this.cs) { const s = getSelection(), td = this.cellEl(id, a); if (td && s.rangeCount && !td.contains(s.anchorNode)) s.collapse(td, 0); else s.collapseToStart?.() }
    this.csPaint()
  }
  csClear() { if (this.cs) { this.cs = null; this.csPaint() } }
  // while cells are selected: a press anywhere outside their table clears them (inside, csDown decides)
  csWatch(on) {
    if (on && !this.csOut) {
      this.csOut = e => { const el = this.cs && this.els.get(this.cs.id); if (!el?.contains(e.target) && !this.fxG?.contains(e.target)) this.csClear() }
      document.addEventListener('pointerdown', this.csOut, true)
    } else if (!on && this.csOut) {
      document.removeEventListener('pointerdown', this.csOut, true)
      this.csOut = null
    }
  }
  cellEl(id, { r, c }) { return this.els.get(id)?.querySelector(`.bw-cell[data-r="${r}"][data-c="${c}"]`) || null }

  csPaint() {
    if (this.fxG) this.fxGuide()
    for (const x of this.root.querySelectorAll('.bw-csel')) x.classList.remove('bw-csel')
    for (const x of this.root.querySelectorAll('.bw-csel-on')) x.classList.remove('bw-csel-on')
    this.root.querySelectorAll('.bw-cstat').forEach(x => x.remove())
    const s = this.cs, el = s && this.els.get(s.id), b = s && this.get(s.id)
    if (!el || b?.type !== 'table') { this.cs = null; return this.csWatch(false) }
    this.csWatch(true)
    const { r1, r2, c1, c2 } = this.csBox()
    el.classList.add('bw-csel-on')
    for (const x of el.querySelectorAll('.bw-cell')) {
      const r = +x.dataset.r, c = +x.dataset.c
      if (r >= r1 && r <= r2 && c >= c1 && c <= c2) x.classList.add('bw-csel')
    }
    const st = this.csStats(b)
    say([colName(c1) + (r1 + 1) + ' to ' + colName(c2) + (r2 + 1) + ' selected', ...(st || []).map(x => x.join(' '))].join(', '))
    if (!st) return
    const bar = h('div', 'bw-cstat')
    bar.contentEditable = 'false'
    for (const [k, v] of st) { const p = h('span', 'bw-cstat-i'); p.append(h('span', 'bw-cstat-k', k), ' ', h('b', null, v)); bar.append(p) }
    el.querySelector('.bw-table-box')?.append(bar)
  }

  // Sum, Average and Count of the selection, worked out as =SUM(…) of it would be on the page (so units and
  // separators are the page's). Count is of the cells that hold something.
  csStats(b) {
    const { r1, r2, c1, c2 } = this.csBox()
    let filled = 0, nums = 0
    const R = this.csValues(b)
    R.forEach(row => row.forEach(v => { if (v.text !== '') filled++; if (v.num) nums++ }))
    if (filled < 2) return null
    const out = []
    if (nums) {
      const tables = pageTables(this.blocks).map(t => ({ ...t, rows: t.rows.map(r => [...r]) }))
      const ti = tables.findIndex(t => t.id === b.id)
      const range = colName(c1) + (r1 + 1) + ':' + colName(c2) + (r2 + 1), row = tables[ti].rows.length
      tables[ti].rows.push(['=SUM(' + range + ')', '=AVERAGE(' + range + ')'])
      const E = evaluate(tables, { today: new Date() }), sum = E.get(ti, row, 0), avg = E.get(ti, row, 1)
      if (!sum.err) out.push(['Sum', sum.text])
      if (!avg.err && nums > 1) out.push(['Average', avg.text])
    }
    out.push(['Count', String(filled)])
    return out
  }

  // what each selected cell shows: {text, num}
  csValues(b) {
    const { r1, r2, c1, c2 } = this.csBox()
    if (!this.fxT) this.fxCalc()
    const out = []
    for (let r = r1; r <= r2; r++) {
      const row = []
      for (let c = c1; c <= c2; c++) {
        const raw = b.rows[r]?.[c] ?? ''
        if (isFormula(raw)) {
          const res = this.fxRes(b, r, c), text = (r && b.fmt ? formatCell(raw, res, b.fmt[c], this.fxPage) : null) ?? res?.text ?? ''
          row.push({ text, num: !!res?.numeric })
        } else {
          const text = (r && b.fmt?.[c] ? formatCell(raw, null, b.fmt[c], this.fxPage) : null) ?? inlineToText(raw).trim()
          row.push({ text, num: r > 0 && !!numInfo(inlineToText(raw)) })
        }
      }
      out.push(row)
    }
    return out
  }

  // ---- the pointer: a drag from one cell into another selects; Shift+click extends from the caret's cell
  csDown(e, td) {
    const w = td.closest('.bw-b'), id = w.dataset.id, a0 = this.cs?.id === id ? this.cs.a : null
    if (e.shiftKey) {
      const cur = cellOf(document.activeElement)
      const from = a0 || (cur && cur.closest('.bw-b') === w ? at(cur) : null)
      if (!from) return false
      e.preventDefault()
      this.csSet(id, from, at(td))
      return true
    }
    this.csClear()
    const start = at(td)
    const caret = () => { if (this.cs?.id === id) getSelection().collapse(this.cellEl(id, start) || td, 0) }
    const move = ev => {
      if (!(ev.buttons & 1)) return up()
      const x = cellOf(document.elementFromPoint(ev.clientX, ev.clientY))
      if (!x || x.closest('.bw-b') !== w) return
      const p = at(x)
      if (!this.cs && p.r === start.r && p.c === start.c) return
      ev.preventDefault()
      if (!this.cs || this.cs.b.r !== p.r || this.cs.b.c !== p.c) this.csSet(id, start, p)
      caret()
    }
    const up = () => {
      document.removeEventListener('mousemove', move, true)
      document.removeEventListener('mouseup', up, true)
      setTimeout(caret) // Safari goes on selecting the first cell's text until the button is up
    }
    document.addEventListener('mousemove', move, true)
    document.addEventListener('mouseup', up, true)
    return false
  }

  // A press on a column's letter or a row's number (editor.js fxGuidePlace) selects it, a drag several,
  // Shift+click up to it. A column is its cells below the header, so filling down or deleting leaves its
  // name alone. Writing a formula, it puts the range in, as pressing a cell does.
  csLabel(e) {
    const lab = e.target.closest('[data-c], [data-r]'), cell = this.guideCell(), w = cell?.closest('.bw-b'), b = w && this.get(w.dataset.id)
    if (!lab || !b || e.button !== 0) return
    const col = lab.dataset.c != null, k = col ? 'c' : 'r', n = +lab.dataset[k], nr = b.rows.length - 1, nc = b.rows[0].length - 1
    const fx = !this.cs && this.fxCell?.classList.contains('bw-fx-edit') ? this.fxCell : null
    const write = fx && this.fxPut(fx, b), own = fx && at(fx)
    if (fx && !write) return
    const from = !fx && e.shiftKey ? (this.cs ? this.cs.a : at(cell))[k] : n
    let last = null
    const to = m => {
      if (m === last) return
      last = m
      const lo = Math.min(from, m), hi = Math.max(from, m)
      if (write) {
        // the formula's own row or column: the cells before it, or it would count itself
        const inside = own[k] >= lo && own[k] <= hi
        const r1 = col ? 1 : lo, c1 = col ? lo : 0, r2 = col ? (inside ? own.r - 1 : nr) : hi, c2 = col ? hi : inside ? own.c - 1 : nc
        if (r2 >= r1 && c2 >= c1) write(col && !inside ? colName(lo) + ':' + colName(hi) : colName(c1) + (r1 + 1) + ':' + colName(c2) + (r2 + 1))
        return
      }
      const a = col ? { r: Math.min(1, nr), c: from } : { r: from, c: 0 }, td = this.cellEl(b.id, a)
      if (document.activeElement !== td) td?.focus({ preventScroll: true })
      this.csSet(b.id, a, col ? { r: nr, c: m } : { r: m, c: nc })
    }
    to(n)
    const g = this.fxG
    try { g.setPointerCapture(e.pointerId) } catch { /* already up */ }
    const move = ev => {
      const t = this.els.get(b.id)?.querySelector('table')
      if (!t) return
      let m = 0
      const line = col ? t.rows[0].cells : t.rows
      for (let i = 0; i < line.length; i++) { const q = line[i].getBoundingClientRect(); if ((col ? ev.clientX - q.left : ev.clientY - q.top) >= 0) m = i }
      to(m)
    }
    const up = () => {
      for (const [t, f] of [['pointermove', move], ['pointerup', up], ['pointercancel', up]]) g.removeEventListener(t, f)
      if (write) this.changed()
    }
    for (const [t, f] of [['pointermove', move], ['pointerup', up], ['pointercancel', up]]) g.addEventListener(t, f)
  }

  // ---- keys in a cell. -> whether it was handled
  csKey(e, b, t) {
    const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
    const here = at(t), nr = b.rows.length, nc = b.rows[0].length
    const s = this.cs?.id === b.id ? this.cs : null
    const arrow = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key]
    if (arrow && e.shiftKey && !mod && !e.altKey) {
      // Shift+←/→ select text inside the cell until the caret reaches its edge
      const sl = getSelection(), len = t.textContent.length
      const edge = arrow[0] || s || (sl.isCollapsed && (arrow[1] < 0 ? caretAt(t) === 0 : caretAt(t) >= len))
      if (!edge) return false
      e.preventDefault()
      const from = s ? s.b : here
      const to = { r: Math.max(0, Math.min(nr - 1, from.r + arrow[0])), c: Math.max(0, Math.min(nc - 1, from.c + arrow[1])) }
      this.csSet(b.id, s ? s.a : here, to)
      return true
    }
    if (mod && !e.shiftKey && !e.altKey && (e.key === 'd' || e.key === 'r')) {
      e.preventDefault()
      return this.csFill(b, t, e.key === 'd' ? 'down' : 'right'), true
    }
    if (!s) return false
    if (e.key === 'Escape') { e.preventDefault(); this.csClear(); return true }
    if ((e.key === 'Backspace' || e.key === 'Delete') && !mod) { e.preventDefault(); this.csErase(b); return true }
    if (arrow || e.key === 'Tab' || e.key === 'Enter') { this.csClear(); return false }
    // typing goes into the caret's cell, as it does without a selection
    if (e.key.length === 1 && !mod) this.csClear()
    return false
  }

  // ⌘D: the selection's top row copied down it (no selection: the cell above into this one); ⌘R likewise
  // rightwards. Formulas shift as they do with the fill handle. One undo step.
  csFill(b, t, way) {
    const s = this.cs?.id === b.id ? this.csBox() : null, here = at(t)
    this.record()
    let n = 0
    if (s) {
      if (way === 'down') for (let c = s.c1; c <= s.c2; c++) n += fillCells(b, { r: s.r1, c }, { r: s.r2, c })
      else for (let r = s.r1; r <= s.r2; r++) n += fillCells(b, { r, c: s.c1 }, { r, c: s.c2 })
    } else if (way === 'down' && here.r > 1) n = fillCells(b, { r: here.r - 1, c: here.c }, here)
    else if (way === 'right' && here.c > 0 && here.r > 0) n = fillCells(b, { r: here.r, c: here.c - 1 }, here)
    if (!n) { this.pending = null; return }
    const keep = this.cs
    this.render({ id: b.id, at: here })
    this.cs = keep
    this.csPaint()
    this.changed()
  }

  // Delete or Backspace: the selected cells emptied (the header's too). One undo step.
  csErase(b) {
    const { r1, r2, c1, c2 } = this.csBox(), here = this.cs.a, keep = this.cs
    this.record()
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) if (b.rows[r]) b.rows[r][c] = ''
    this.render({ id: b.id, at: here })
    this.cs = keep
    this.csPaint()
    this.changed()
  }

  // ---- the clipboard. -> whether it handled the event
  csCopy(e, cut) {
    const s = this.cs, b = s && this.get(s.id)
    if (!b || !this.els.get(s.id)?.contains(document.activeElement)) return false
    e.preventDefault()
    const vals = this.csValues(b)
    const tsv = vals.map(row => row.map(v => /[\t\n"]/.test(v.text) ? '"' + v.text.replace(/"/g, '""') + '"' : v.text).join('\t')).join('\n')
    const esc = x => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    e.clipboardData.setData('text/plain', tsv)
    e.clipboardData.setData('text/html', '<table>' + vals.map(row => '<tr>' + row.map(v => '<td>' + esc(v.text) + '</td>').join('') + '</tr>').join('') + '</table>')
    if (cut && !this.ro) this.csErase(b)
    return true
  }

  // A pasted block (tabs between cells, lines between rows: what Excel, Numbers and Sheets copy) fills
  // cells from the selection's top-left corner, or the caret's cell, adding rows and columns it needs.
  // One value pasted over a selection goes into every selected cell. -> whether it handled the paste
  csPaste(text, cell) {
    const b = this.get(cell.closest('.bw-b').dataset.id), s = this.cs?.id === b.id ? this.csBox() : null
    let rows = text.replace(/\n+$/, '').split('\n').map(l => l.split('\t'))
    const single = rows.length === 1 && rows[0].length === 1
    if (single && !s) return false
    const top = s ? { r: s.r1, c: s.c1 } : at(cell)
    if (single) rows = Array.from({ length: s.r2 - s.r1 + 1 }, () => Array(s.c2 - s.c1 + 1).fill(rows[0][0]))
    this.record()
    const clean = v => v.replace(/^"(.*)"$/s, (_, x) => x.replace(/""/g, '"')).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim()
    rows.forEach((row, i) => {
      const r = top.r + i
      while (b.rows.length <= r) b.rows.push(Array(b.rows[0].length).fill(''))
      row.forEach((v, j) => {
        const c = top.c + j
        if (c >= b.rows[0].length) { for (const x of b.rows) while (x.length <= c) x.push(''); while (b.align.length <= c) b.align.push(null) }
        b.rows[r][c] = clean(v)
      })
    })
    const end = { r: top.r + rows.length - 1, c: top.c + Math.max(...rows.map(x => x.length)) - 1 }
    this.render({ id: b.id, at: top })
    if (end.r !== top.r || end.c !== top.c) { this.cs = { id: b.id, a: top, b: end }; this.csPaint() }
    this.changed()
    return true
  }
}

function caretAt(td) {
  const s = getSelection()
  if (!s.rangeCount) return 0
  const r = document.createRange()
  r.selectNodeContents(td)
  r.setEnd(s.focusNode, s.focusOffset)
  return r.toString().length
}

export function installCellSel(Editor) {
  for (const [k, p] of Object.entries(Object.getOwnPropertyDescriptors(CellSelMethods.prototype))) if (k !== 'constructor') Object.defineProperty(Editor.prototype, k, p)
}
