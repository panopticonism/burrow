// node tests/browser/editor.test.mjs: writing in a real browser, checked against the file on disk
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { open, sleep, until } from './app.mjs'

let app
before(async () => {
  app = await open({
    'Start.md': 'first line\n\nsecond line\n',
    'Sheet.md': '| Item | Qty | Price | Total |\n| --- | --- | --- | --- |\n| Milk | 2 | 10 | =B2*C2 |\n| Bread | 3 | 20 |  |\n| Eggs | 4 | 30 |  |\n',
  })
})
after(() => app?.close())

const saved = (p, want) => until(() => app.read(p) === want, `${p} is ${JSON.stringify(want)}`).catch(e => { throw new Error(`${e.message}\n  got ${JSON.stringify(app.read(p))}`) })
const cell = (r, c) => `.bw-cell[data-r="${r}"][data-c="${c}"]`

test('a new page by keyboard: the title names the file, block shortcuts make blocks', async () => {
  await app.ev(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'New page' && b.offsetParent).click()`)
  await app.see(`document.activeElement.matches('.title')`)
  await app.type('Trip plan\n')
  await app.see(`document.activeElement.matches('.bw-editor')`)
  await app.type('## To do\n- one\ntwo\n\n[] pack\n')
  await saved('Trip plan.md', '## To do\n\n- one\n- two\n- [ ] pack\n- [ ]\n')
})

test('typing saves by itself, and undo and redo reach the file', async () => {
  await app.go('Start.md')
  await app.caretAfter('first line')
  await app.type(' and more')
  await saved('Start.md', 'first line and more\n\nsecond line\n')
  await app.key('z', app.mod)
  await saved('Start.md', 'first line\n\nsecond line\n')
  await app.key('z', app.mod + ' shift')
  await saved('Start.md', 'first line and more\n\nsecond line\n')
})

test('inline Markdown turns into formatting as it’s typed, and typing goes on outside it', async () => {
  app.write('Marks.md', 'start\n\nlast\n')
  await app.go('Marks.md', { fresh: true })
  await app.caretAfter('start')
  await app.type(' **bold** *it*, `co*d*e` ~~gone~~ ==lit== [docs](https://a.example/x) 2*3*4 end')
  assert.deepEqual(await app.ev(`[...document.querySelectorAll('.bw-t strong, .bw-t em, .bw-t code, .bw-t s, .bw-t mark, .bw-t a')].map(x => x.nodeName + ':' + x.textContent)`),
    ['STRONG:bold', 'EM:it', 'CODE:co*d*e', 'S:gone', 'MARK:lit', 'A:docs'])
  await app.shot('marks')
  await until(() => app.read('Marks.md').startsWith('start **bold** *it*, `co*d*e` ~~gone~~ ==lit== [docs](https://a.example/x) 2'))
  assert.match(await app.text(), /2\*3\*4 end/)
  // at the very start of a block, straight on without a space, and undone
  await app.caretAfter('last')
  await app.type('\n**a**b')
  await until(() => app.read('Marks.md').endsWith('\n**a**b\n'))
  await app.type('\n**c**')
  await app.see(`[...document.querySelectorAll('.bw-t strong')].some(x => x.textContent === 'c')`)
  await app.key('z', app.mod)
  assert.match(await app.text(), /\*\*c\*\*/)
  await app.key('z', app.mod + ' shift')
  assert.doesNotMatch(await app.text(), /\*\*c\*\*/)
})

test('formatting typed in a list item, a table cell and with an input method', async () => {
  app.write('Marks 2.md', '- item\n\n| A | B |\n| --- | --- |\n| x | y |\n')
  await app.go('Marks 2.md', { fresh: true })
  await app.caretAfter('item')
  await app.type(' **b** c')
  await app.caretAfter('x')
  await app.type(' *i* j')
  await until(() => /- item \*\*b\*\* c\n/.test(app.read('Marks 2.md')) && app.read('Marks 2.md').includes('| x *i* j | y |'))
  await app.caretAfter('item b c')
    .catch(() => app.caretAfter(' c'))
  await app.type(' **d**')
  if (app.compose) await app.compose('ef'); else await app.type('ef')
  await until(() => /c \*\*d\*\*ef\n/.test(app.read('Marks 2.md')), 'the composed text is outside the bold').catch(e => { throw new Error(e.message + JSON.stringify(app.read('Marks 2.md'))) })
})

test('marks typed with dead keys (a Danish `), and the key that ends an input method', async () => {
  app.write('Dead.md', 'start\n\n| A | B |\n| --- | --- |\n| x | y |\n| z | w |\n')
  await app.go('Dead.md', { fresh: true })
  if (app.compose) {
    await app.caretAfter('start')
    await app.type(' '); await app.compose('`'); await app.type('code'); await app.compose('`'); await app.type(' after')
    await app.see(`document.querySelector('.bw-t code')?.textContent === 'code'`)
    await until(() => app.read('Dead.md').startsWith('start `code` after\n'))
    await app.key('z', app.mod); await app.key('z', app.mod)
    await app.see(`!document.querySelector('.bw-t code') && document.querySelector('.bw-t').textContent.trim() === 'start \`code\`'`)
  }
  // Safari sends it after the composition, with only its key code to tell
  await app.caretAfter('x')
  const enter = code => app.ev(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: ${code}, bubbles: true, cancelable: true })), document.activeElement.textContent`)
  assert.equal(await enter(229), 'x')
  assert.equal(await enter(13), 'z')
})

test('a click just above or below a line’s text puts the caret at that spot in it', async () => {
  app.write('Edges.md', 'one two\n\nthree four\n\nfive six\n')
  await app.go('Edges.md', { fresh: true })
  const at = () => app.ev(`getSelection().focusNode.textContent.slice(0, getSelection().focusOffset)`)
  const b = await app.ev(`(() => { const r = document.querySelectorAll('.bw-b')[1].getBoundingClientRect(); return { y: r.y, h: r.height, x: r.x, w: r.width } })()`)
  for (const [x, y, want] of [[b.w - 40, 1, 'three four'], [b.w - 40, b.h - 1, 'three four'], [4, b.h - 1, '']]) {
    for (const t of ['mousePressed', 'mouseReleased']) await app.mouse(t, b.x + x, b.y + y)
    await sleep(600)
    assert.equal(await at(), want, `${x},${y}`)
  }
})

test('the slash menu inserts a block', async () => {
  await app.go('Start.md')
  await app.caretAfter('second line')
  await app.type('\n/quote'); await sleep(150)
  await app.type('\nsaid')
  await until(() => app.read('Start.md').includes('> said'))
})

test('a formula: typed, a cell clicked into it, finished with Enter, filled down', async () => {
  await app.go('Sheet.md')
  assert.equal(await app.text(cell(1, 3)), '20')
  await app.click(cell(2, 3))
  await app.type('=')
  await app.click(cell(2, 1))
  await app.type('*')
  await app.click(cell(2, 2))
  await app.key('Enter')
  await app.see(`document.querySelector('${cell(2, 3)}').innerText === '60'`)
  await until(() => app.read('Sheet.md').includes('| =B3*C3 |'))
  await app.drag(cell(2, 3), cell(3, 3))
  await app.key('d', app.mod)
  await app.see(`document.querySelector('${cell(3, 3)}').innerText === '120'`)
  await until(() => app.read('Sheet.md').includes('| =B4*C4 |'))
})

test('cells selected from a formula cell: the next drag selects, and leaves the formula alone', async () => {
  const before = app.read('Sheet.md')
  await app.drag(cell(2, 3), cell(3, 3)); await sleep(250)
  assert.equal(await app.ev(`getSelection().toString() + document.querySelector('.fmtbar').hidden`), 'true', 'no text selected, no formatting bar')
  await app.drag(cell(1, 1), cell(3, 1))
  await app.see(`document.querySelectorAll('.bw-csel').length === 3`)
  await sleep(1000)
  assert.equal(app.read('Sheet.md'), before)
})

test('dragging over cells selects them and shows their sum; a click outside lets go', async () => {
  await app.click('.title')
  await app.drag(cell(1, 1), cell(3, 1))
  assert.equal(await app.ev(`document.querySelectorAll('.bw-csel').length`), 3)
  assert.match(await app.text('.bw-cstat'), /Sum\s*9/)
  await app.click('.title')
  assert.equal(await app.ev(`document.querySelectorAll('.bw-csel').length`), 0)
})

test('a column’s letter and a row’s number select it: filled, extended, emptied below the header', async () => {
  app.write('Labels.md', '| Item | Qty | Price | Total |\n| --- | --- | --- | --- |\n| Milk | 2 | 10 | =B2*C2 |\n| Bread | 3 | 20 |  |\n| Eggs | 4 | 30 |  |\n')
  await app.go('Labels.md')
  const col = c => `.bw-fx-col[data-c="${c}"]`, row = r => `.bw-fx-row[data-r="${r}"]`
  const picked = () => app.ev(`[...document.querySelectorAll('.bw-csel')].map(x => 'ABCD'[x.dataset.c] + (+x.dataset.r + 1)).join(' ')`)
  const y = () => app.ev(`document.querySelector('${cell(1, 0)}').getBoundingClientRect().top`)
  const still = await y()
  await app.click(cell(1, 0))
  await app.click(col(1))
  assert.equal(await picked(), 'B2 B3 B4')
  assert.match(await app.text('.bw-cstat'), /Sum\s*9/)
  await app.click(col(2), { shift: true })
  assert.equal(await picked(), 'B2 C2 B3 C3 B4 C4')
  await app.shot('labels')
  await app.see(`document.querySelector('.say').textContent.startsWith('B2 to C4 selected, Sum 69')`)
  await app.drag(row(1), row(2))
  assert.equal(await picked(), 'A2 B2 C2 D2 A3 B3 C3 D3')
  assert.equal(await y(), still, 'nothing moved')
  await app.click(col(3)); await app.key('d', app.mod)
  await until(() => app.read('Labels.md').includes('| Eggs | 4 | 30 | =B4*C4 |'))
  await app.click(col(2)); await app.key('Delete')
  await until(() => /\| Price \|[\s\S]*\| Milk \| 2 \| +\|/.test(app.read('Labels.md')))
  await app.click('.title')
  await app.see(`!document.querySelector('.bw-fx-guide') && !document.querySelector('.bw-csel')`)
})

test('writing a formula, a letter or number puts the column or row in, without the formula’s own cell', async () => {
  app.write('Refs.md', '| Item | Qty | Price | Total |\n| --- | --- | --- | --- |\n| Milk | 2 | 10 |  |\n| Bread | 3 | 20 |  |\n| Eggs | 4 | 30 |  |\n')
  await app.go('Refs.md')
  const put = async (r, label, ref, shows) => {
    await app.click(cell(r, 3)); await app.type('=SUM('); await app.click(label)
    await app.see(`document.querySelector('${cell(r, 3)}').textContent === '=SUM(${ref}'`)
    await app.type(')'); await app.key('Enter')
    await app.see(`document.querySelector('${cell(r, 3)}').innerText === '${shows}'`)
  }
  await put(1, '.bw-fx-col[data-c="1"]', 'B:B', '9')
  await put(2, '.bw-fx-row[data-r="2"]', 'A3:C3', '23')
  await put(3, '.bw-fx-col[data-c="3"]', 'D2:D3', '32')
})

test('numbers stand to the right in a table with formulas, once their cell is left; not in a plain table', async () => {
  app.write('Align.md', '| Item | Qty | Total |\n| --- | --- | --- |\n| Milk | 2 | =B2*2 |\n| Bread |  |  |\n\n| No | Name |\n| --- | --- |\n| 1 | Anna |\n')
  await app.go('Align.md', { fresh: true })
  const align = (t, r, c) => app.ev(`getComputedStyle(document.querySelectorAll('.bw-table')[${t}].querySelector('${cell(r, c)}')).textAlign`)
  assert.deepEqual([await align(0, 1, 0), await align(0, 1, 1), await align(0, 1, 2)], ['left', 'right', 'right'])
  assert.equal(await align(1, 1, 0), 'left')
  await app.click(cell(2, 1))
  await app.type('12')
  assert.equal(await align(0, 2, 1), 'left', 'still being typed')
  await app.key('Tab')
  assert.equal(await align(0, 2, 1), 'right')
  await app.shot('align')
  await until(() => app.read('Align.md').includes('| Bread | 12 |  |'))
})

test('the + under a table is clear of the next line, and showing it moves nothing', async () => {
  app.write('Plus.md', '| A | B |\n| --- | --- |\n| 1 | 2 |\n\nright below\n')
  await app.go('Plus.md')
  const at = () => app.ev(`(() => { const [p, n] = ['.bw-tadd-row', '.bw-table + .bw-p'].map(s => document.querySelector(s).getBoundingClientRect()); return [Math.round(p.bottom - n.top), n.top] })()`)
  const [over, top] = await at()
  assert.ok(over <= 0, `${over} px over the next line`)
  const b = await app.box(cell(1, 0)); await app.mouse('mouseMoved', b.x + 20, b.y + 10, { buttons: 0 })
  await app.see(`getComputedStyle(document.querySelector('.bw-tadd-row')).opacity === '1'`)
  assert.equal((await at())[1], top)
  await app.shot('plus')
})

test('keys for whole blocks: move with what’s nested, duplicate, turn into a heading and back', async () => {
  const turn = app.mod === 'meta' ? 'meta alt' : 'ctrl shift'
  app.write('Blocks.md', '- one\n  - inner\n- two\n- three\n\nlast\n')
  await app.go('Blocks.md', { fresh: true })
  await app.caretAfter('on')
  await app.key('ArrowDown', 'alt')
  await saved('Blocks.md', '- two\n- one\n  - inner\n- three\n\nlast\n')
  await app.type('X') // the caret moved along
  await saved('Blocks.md', '- two\n- onXe\n  - inner\n- three\n\nlast\n')
  await app.caretAfter('inner')
  await app.key('ArrowUp', 'alt') // out of the item it's in
  await saved('Blocks.md', '- two\n- inner\n- onXe\n- three\n\nlast\n')
  await app.key('z', app.mod)
  await saved('Blocks.md', '- two\n- onXe\n  - inner\n- three\n\nlast\n')
  await app.caretAfter('two')
  await app.key('ArrowUp', 'alt') // already first
  await app.caretAfter('last')
  await app.key('ArrowDown', 'alt') // already last
  await app.key('d', app.mod)
  await saved('Blocks.md', '- two\n- onXe\n  - inner\n- three\n\nlast\n\nlast\n')
  await app.key('2', turn)
  await saved('Blocks.md', '- two\n- onXe\n  - inner\n- three\n\nlast\n\n## last\n')
  await app.key('0', turn)
  await saved('Blocks.md', '- two\n- onXe\n  - inner\n- three\n\nlast\n\nlast\n')
})

test('block keys on a selection across blocks, in a table and in a code block', async () => {
  const turn = app.mod === 'meta' ? 'meta alt' : 'ctrl shift'
  app.write('Blocks 2.md', 'a1\n\nb1\n\nc1\n\n| A |\n| --- |\n| x |\n| y |\n\n```\ncode\n```\n')
  await app.go('Blocks 2.md', { fresh: true })
  await app.caretAfter('a1')
  await app.key('ArrowDown', 'shift')
  await app.key('ArrowDown', 'alt')
  const rest = '| A |\n| --- |\n| x |\n| y |\n\n```\ncode\n```\n'
  await saved('Blocks 2.md', 'c1\n\na1\n\nb1\n\n' + rest)
  await app.key('1', turn)
  await saved('Blocks 2.md', 'c1\n\n# a1\n\n# b1\n\n' + rest)
  await app.key('z', app.mod) // one step for both
  await saved('Blocks 2.md', 'c1\n\na1\n\nb1\n\n' + rest)
  await app.click(cell(2, 0))
  await app.key('d', app.mod)
  await saved('Blocks 2.md', 'c1\n\na1\n\nb1\n\n' + rest.replace('| y |', '| x |'))
  await app.ev(`document.querySelector('.bw-src').focus()`)
  await app.key('ArrowUp', 'alt')
  await saved('Blocks 2.md', 'c1\n\na1\n\nb1\n\n```\ncode\n```\n\n| A |\n| --- |\n| x |\n| x |\n')
})

test('nothing threw in the page', () => assert.deepEqual(app.errors, []))
