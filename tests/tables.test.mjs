// node tests/tables.test.mjs: the table menu's edits (web/tables.js)
import test from 'node:test'
import assert from 'node:assert/strict'
import { editTable, fillCells, fillDownEnd, tableCan, widthOf } from '../web/tables.js'
import { parse, serialize } from '../web/md.js'

const SHOP = `# Shop

| Item | Qty | Price | Total |
| --- | --- | --- | --- |
| Milk | 2 | 21,90 | =B2*C2 |
| Bread | 1 | 42,50 | =B3*C3 |
| **Total** | =SUM(B2:B3) |  | =SUM(D2:D3) |

# Other

| x |
| --- |
| =Shop!D4 |
`
const page = (md = SHOP) => { const bs = [...parse(md)]; return { bs, t: bs.filter(b => b.type === 'table') } }
const col = (b, c) => b.rows.map(r => r[c])

test('insert row below: fill-down from the row above, totals grow', () => {
  const { bs, t: [a, o] } = page()
  assert.deepEqual(editTable(bs, a, 'rowBelow', { r: 2, c: 0 }), { r: 3, c: 0 })
  assert.deepEqual(col(a, 3), ['Total', '=B2*C2', '=B3*C3', '=B4*C4', '=SUM(D2:D4)'])
  assert.deepEqual(col(a, 1), ['Qty', '2', '1', '', '=SUM(B2:B4)'])
  assert.equal(o.rows[1][0], '=Shop!D5') // another table's reference follows the total
})

test('insert row above: from the row above too, so above a total row is the same as below the last item', () => {
  const { bs, t: [a] } = page()
  assert.deepEqual(editTable(bs, a, 'rowAbove', { r: 3, c: 1 }), { r: 3, c: 1 })
  assert.deepEqual(col(a, 3), ['Total', '=B2*C2', '=B3*C3', '=B4*C4', '=SUM(D2:D4)'])
  assert.deepEqual(col(a, 0), ['Item', 'Milk', 'Bread', '', '**Total**'])
})

test('a new first data row takes the formulas of the row below', () => {
  for (const [act, r] of [['rowAbove', 1], ['rowBelow', 0]]) {
    const { bs, t: [a] } = page()
    assert.deepEqual(editTable(bs, a, act, { r, c: 0 }), { r: 1, c: 0 })
    assert.deepEqual(col(a, 3), ['Total', '=B2*C2', '=B3*C3', '=B4*C4', '=SUM(D3:D4)'], act)
  }
  // a formula that would point above the table is left out
  const { bs, t: [a] } = page('| a | b |\n| - | - |\n| 1 | =A2-A1 |\n')
  editTable(bs, a, 'rowAbove', { r: 1, c: 1 })
  assert.deepEqual(col(a, 1), ['b', '', '=A3-A1'])
})

test('insert column left and right: references and formats shift', () => {
  const md = '<!-- burrow:format C=kr:0 D=num:2 -->\n| Item | Qty | Price | Total |\n| --- | --- | --- | --- |\n| Milk | 2 | 21,90 | =B2*C2 |\n'
  let { bs, t: [a] } = page(md)
  assert.deepEqual(editTable(bs, a, 'colLeft', { r: 1, c: 2 }), { r: 1, c: 2 })
  assert.deepEqual(a.rows[1], ['Milk', '2', '', '21,90', '=B2*D2'])
  assert.deepEqual(a.fmt, [null, null, null, 'kr:0', 'num:2'])
  ;({ bs, t: [a] } = page(md))
  assert.deepEqual(editTable(bs, a, 'colRight', { r: 1, c: 2 }), { r: 1, c: 3 })
  assert.deepEqual(a.rows[1], ['Milk', '2', '21,90', '', '=B2*C2'])
  assert.deepEqual(a.fmt, [null, null, 'kr:0', null, 'num:2'])
  assert.match(serialize(bs), /<!-- burrow:format C=kr:0 E=num:2 -->/)
})

test('move and delete columns, delete rows', () => {
  let { bs, t: [a] } = page()
  assert.deepEqual(editTable(bs, a, 'moveLeft', { r: 1, c: 2 }), { r: 1, c: 1 })
  assert.deepEqual(a.rows[1], ['Milk', '21,90', '2', '=C2*B2'])
  assert.deepEqual(editTable(bs, a, 'moveRight', { r: 1, c: 1 }), { r: 1, c: 2 })
  assert.deepEqual(a.rows[1], ['Milk', '2', '21,90', '=B2*C2'])
  assert.deepEqual(editTable(bs, a, 'delCol', { r: 0, c: 3 }), { r: 0, c: 2 })
  assert.equal(a.rows[0].length, 3)
  ;({ bs, t: [a] } = page())
  assert.deepEqual(editTable(bs, a, 'delRow', { r: 1, c: 0 }), { r: 1, c: 0 })
  assert.deepEqual(col(a, 3), ['Total', '=B2*C2', '=SUM(D2:D2)'])
})

test('what can apply where', () => {
  const { bs, t: [a] } = page('| a | b |\n| - | - |\n| 1 | 2 |\n')
  assert.equal(tableCan(a, 'rowAbove', { r: 0, c: 0 }), false) // nothing above the header
  assert.equal(tableCan(a, 'rowAbove', { r: 1, c: 0 }), true)
  assert.equal(tableCan(a, 'moveLeft', { r: 1, c: 0 }), false)
  assert.equal(tableCan(a, 'moveRight', { r: 1, c: 1 }), false)
  assert.equal(editTable(bs, a, 'moveLeft', { r: 1, c: 0 }), null)
  const { t: [one] } = page('| a |\n| - |\n')
  assert.equal(tableCan(one, 'delRow', { r: 0, c: 0 }), false)
  assert.equal(tableCan(one, 'delCol', { r: 0, c: 0 }), false)
})

test('width: fit, full, extra and back', () => {
  const { bs, t: [a] } = page('| a |\n| - |\n| 1 |\n')
  assert.equal(widthOf(a), 'fit')
  assert.ok(editTable(bs, a, 'extra', { r: 0, c: 0 }))
  assert.match(serialize(bs), /^<!-- burrow:extra-wide -->\n/)
  assert.ok(editTable(bs, a, 'full', { r: 0, c: 0 }))
  assert.match(serialize(bs), /^<!-- burrow:wide -->\n/)
  assert.equal(editTable(bs, a, 'full', { r: 0, c: 0 }), null) // already
  assert.ok(editTable(bs, a, 'fit', { r: 0, c: 0 }))
  assert.equal(serialize(bs), '| a |\n| - |\n| 1 |\n')
})

test('the fill handle copies a cell down, up or along its row, formulas shifted', () => {
  const md = '| a | b | c |\n| - | - | - |\n| 1 | 2 | =A2*B2 |\n| 3 | 4 | |\n| 5 | 6 | old |\n| x | | =SUM(C2:C4) |\n'
  let { t: [a] } = page(md)
  assert.equal(fillCells(a, { r: 1, c: 2 }, { r: 3, c: 2 }), 2)
  assert.deepEqual(col(a, 2), ['c', '=A2*B2', '=A3*B3', '=A4*B4', '=SUM(C2:C4)'])
  ;({ t: [a] } = page(md))
  assert.equal(fillCells(a, { r: 3, c: 2 }, { r: 0, c: 2 }), 2) // up: never into the header
  assert.deepEqual(col(a, 2), ['c', 'old', 'old', 'old', '=SUM(C2:C4)'])
  ;({ t: [a] } = page(md))
  assert.equal(fillCells(a, { r: 1, c: 2 }, { r: 1, c: 0 }), 2) // along the row
  assert.deepEqual(a.rows[1], ['=#REF!*#REF!', '=#REF!*A2', '=A2*B2']) // as a spreadsheet: off the left edge is #REF!
  ;({ t: [a] } = page(md))
  assert.equal(fillCells(a, { r: 3, c: 0 }, { r: 3, c: 2 }), 2) // plain text is copied as it is
  assert.deepEqual(a.rows[3], ['5', '5', '5'])
  assert.equal(fillCells(a, { r: 0, c: 0 }, { r: 2, c: 0 }), 0) // the header isn't filled from
})

test('Fill down fills the empty cells below, up to the next one that holds something', () => {
  const md = '| a | b |\n| - | - |\n| 1 | =A2*2 |\n| 2 | |\n| 3 | |\n| **Total** | =SUM(B2:B4) |\n'
  const { bs, t: [a] } = page(md)
  assert.equal(fillDownEnd(a, { r: 1, c: 1 }), 3)
  assert.equal(tableCan(a, 'fillDown', { r: 1, c: 1 }), true)
  assert.equal(tableCan(a, 'fillDown', { r: 4, c: 1 }), false)
  assert.equal(tableCan(a, 'fillDown', { r: 2, c: 1 }), false) // an empty cell has nothing to fill with
  editTable(bs, a, 'fillDown', { r: 1, c: 1 })
  assert.deepEqual(col(a, 1), ['b', '=A2*2', '=A3*2', '=A4*2', '=SUM(B2:B4)'])
})
