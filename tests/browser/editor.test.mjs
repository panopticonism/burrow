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
  await app.drag(cell(2, 3), cell(3, 3))
  await app.drag(cell(1, 1), cell(3, 1))
  assert.equal(await app.ev(`document.querySelectorAll('.bw-csel').length`), 3)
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

test('nothing threw in the page', () => assert.deepEqual(app.errors, []))
