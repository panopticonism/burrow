// Page-table edits behind the table menu (editor.js tableAct): rows and columns inserted, deleted and
// moved, and the table's width. Pure: works on the editor's blocks, no DOM. Every formula on the page keeps
// pointing at the same cells (formulas.js adjustPage) and a column's number format moves with it.
import { pageTables, hasFormulas, adjustPage, shiftFormula, isFormula } from './formulas.js'
import { normFmt } from './md.js'

export const WIDTHS = ['fit', 'full', 'extra']
export const widthOf = b => !b.wide ? 'fit' : b.wide === 'extra' ? 'extra' : 'full'

/** whether `act` applies at cell {r, c} of table b (the menu disables the rest) */
export function tableCan(b, act, { r, c }) {
  const nr = b.rows.length, nc = b.rows[0]?.length || 0
  switch (act) {
    case 'rowAbove': return r > 0 // above the header would make an empty header
    case 'delRow': return nr > 1 // the last row goes with Delete table
    case 'delCol': return nc > 1
    case 'moveLeft': return c > 0
    case 'moveRight': return c < nc - 1
    case 'fillDown': return fillDownEnd(b, { r, c }) > r
    default: return true
  }
}

// A new row takes the formulas of its neighbouring data row, their relative references moved onto it:
// the row above (fill-down), or for a new first data row the row below. A formula that would then point
// above the table (#REF!) is left out.
function fillRow(rows, at) {
  const src = at - 1 >= 1 ? at - 1 : at + 1 < rows.length ? at + 1 : -1
  if (src < 0) return
  rows[src].forEach((v, k) => {
    if (!isFormula(v)) return
    const f = shiftFormula(v, at - src, 0)
    if (!f.includes('#REF!')) rows[at][k] = f
  })
}

const blank = v => !String(v ?? '').trim()
/** Fill down from data cell {r, c}: the last row of the empty cells right below it (r when there are none) */
export function fillDownEnd(b, { r, c }) {
  if (r < 1 || blank(b.rows[r]?.[c])) return r
  let k = r
  while (k + 1 < b.rows.length && blank(b.rows[k + 1][c])) k++
  return k
}

/**
 * The fill handle: data cell `from` is copied over the cells up to `to`, along its column (never into
 * the header row) or along its row, as a spreadsheet does. A formula's relative references move with
 * each cell (=B2*C2 is =B3*C3 a row down; $ parts stay); other text is copied as it is. In place.
 * -> how many cells it filled.
 */
export function fillCells(b, from, to) {
  const src = b.rows[from.r]?.[from.c]
  if (src == null || from.r < 1) return 0
  const put = (r, c) => { b.rows[r][c] = isFormula(src) ? shiftFormula(src, r - from.r, c - from.c) : src; return 1 }
  let n = 0
  if (to.c === from.c) {
    const lo = Math.max(1, Math.min(from.r, to.r)), hi = Math.min(b.rows.length - 1, Math.max(from.r, to.r))
    for (let r = lo; r <= hi; r++) if (r !== from.r) n += put(r, from.c)
  } else if (to.r === from.r) {
    const nc = b.rows[0].length, lo = Math.max(0, Math.min(from.c, to.c)), hi = Math.min(nc - 1, Math.max(from.c, to.c))
    for (let c = lo; c <= hi; c++) if (c !== from.c) n += put(from.r, c)
  }
  return n
}

/**
 * Applies `act` to table block `b` (one of `blocks`) at cell {r, c}, in place.
 * acts: rowAbove, rowBelow, delRow, colLeft, colRight, moveLeft, moveRight, delCol, and the widths fit,
 * full, extra. -> the cell {r, c} to put the caret in afterwards, or null when nothing changed.
 */
export function editTable(blocks, b, act, at) {
  if (!b?.rows?.length || !tableCan(b, act, at)) return null
  const nc = b.rows[0].length
  let r = Math.min(at.r, b.rows.length - 1), c = Math.min(at.c, nc - 1)
  b.align = Array.from({ length: nc }, (_, k) => b.align?.[k] || null)
  // a copy: the parsed format array is shared with the source's marker line, which is rewritten only when it differs
  if (b.fmt) b.fmt = [...b.fmt]
  const fx = (axis, map, insert) => {
    const ts = pageTables(blocks)
    if (hasFormulas(ts)) adjustPage(ts, ts.findIndex(t => t.id === b.id), axis, map, insert)
  }
  const insRow = i => {
    b.rows.splice(i, 0, Array(nc).fill(''))
    fx('row', k => k < i ? k : k + 1, i)
    fillRow(b.rows, i)
    return i
  }
  const insCol = i => {
    for (const row of b.rows) row.splice(i, 0, '')
    b.align.splice(i, 0, null)
    if (b.fmt) { while (b.fmt.length < i) b.fmt.push(null); b.fmt.splice(i, 0, null) }
    fx('col', k => k < i ? k : k + 1)
    return i
  }
  switch (act) {
    case 'rowAbove': r = insRow(r); break
    case 'rowBelow': r = insRow(r + 1); break
    case 'colLeft': c = insCol(c); break
    case 'colRight': c = insCol(c + 1); break
    case 'delRow': { const d = r; b.rows.splice(d, 1); fx('row', k => k < d ? k : k === d ? -1 : k - 1); r = Math.min(d, b.rows.length - 1); break }
    case 'delCol': {
      const d = c
      for (const row of b.rows) row.splice(d, 1)
      b.align.splice(d, 1)
      b.fmt?.splice(d, 1)
      fx('col', k => k < d ? k : k === d ? -1 : k - 1)
      c = Math.min(d, nc - 2)
      break
    }
    case 'moveLeft': case 'moveRight': {
      // swap the column (cells, alignment, format) with its neighbour; the caret goes with it
      const d = act === 'moveLeft' ? c - 1 : c + 1, c0 = c
      for (const row of b.rows) [row[c0], row[d]] = [row[d], row[c0]]
      ;[b.align[c0], b.align[d]] = [b.align[d], b.align[c0]]
      if (b.fmt) [b.fmt[c0], b.fmt[d]] = [b.fmt[d] ?? null, b.fmt[c0] ?? null]
      fx('col', k => k === c0 ? d : k === d ? c0 : k)
      c = d
      break
    }
    case 'fillDown': fillCells(b, { r, c }, { r: fillDownEnd(b, { r, c }), c }); break
    case 'fit': case 'full': case 'extra': {
      if (widthOf(b) === act) return null
      if (act === 'fit') { delete b.wide; delete b.wideSep } else b.wide = act === 'full' ? true : 'extra'
      break
    }
    default: return null
  }
  if (b.fmt) { const f = normFmt(b.fmt); if (f) b.fmt = f; else delete b.fmt }
  return { r, c }
}
