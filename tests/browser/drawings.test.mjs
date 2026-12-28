// node tests/browser/drawings.test.mjs: Excalidraw drawings shown in a page, the viewer, an export and a shared link
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { open } from './app.mjs'

const box = { type: 'rectangle', x: 0, y: 0, width: 1500, height: 700, strokeColor: '#1e1e1e', backgroundColor: '#b2f2bb', strokeWidth: 2, seed: 1 }
const file = elements => JSON.stringify({ type: 'excalidraw', version: 2, elements })
const drawing = process.env.DRAWING ? fs.readFileSync(process.env.DRAWING, 'utf8') : file([box, { type: 'text', x: 40, y: 40, width: 200, height: 25, text: 'Lake', fontSize: 20, fontFamily: 5 }])

let app
before(async () => {
  app = await open({
    'Trip.md': 'Our plan\n\n![[Trip.excalidraw]]\n\n![[Trip.excalidraw|200]]\n\n![[Empty.excalidraw]]\n\n![[Broken.excalidraw]]\n\nlast\n',
    'Trip.excalidraw': drawing, 'Empty.excalidraw': file([]), 'Broken.excalidraw': 'oops',
  })
})
after(() => app?.close())

const pics = `[...document.querySelectorAll('.bw-emb img.drawing')]`
const ready = `${pics}.length === 2 && ${pics}.every(i => i.complete && i.naturalWidth > 500)`

test('a drawing shows in its page, at the width asked for, and the file isn’t touched', async () => {
  await app.go('Trip.md')
  await app.see(ready)
  const [w, small, fits] = await app.ev(`[...${pics}.map(i => i.offsetWidth), ${pics}[0].offsetWidth <= document.querySelector('.bw-editor').offsetWidth]`)
  assert.ok(w > 400 && fits, `${w} wide`)
  assert.equal(small, 200)
  assert.match(await app.text(), /Empty drawing/)
  assert.match(await app.text(), /couldn’t be read/)
  await app.shot('drawing')
  await app.scheme('dark')
  assert.match(await app.ev(`getComputedStyle(${pics}[0]).filter`), /invert/)
  await app.shot('drawing-dark')
  await app.caretAfter('last')
  await app.type(' line')
  await app.see(ready)
  assert.equal(app.read('Trip.excalidraw'), drawing)
})

test('a click opens it in the viewer, where it can be enlarged', async () => {
  await app.click('.bw-emb img.drawing')
  await app.see(`location.hash.endsWith('/Trip.excalidraw') && document.querySelector('.fv-img img').naturalWidth > 500`)
  assert.match(await app.text('.fv-meta'), /Excalidraw drawing/)
  const before = await app.ev(`document.querySelector('.fv-img img').offsetWidth`)
  assert.ok(await app.ev(`(() => { const i = document.querySelector('.fv-img img'); return Math.abs(i.offsetWidth / i.offsetHeight - i.naturalWidth / i.naturalHeight) < .02 })()`), 'in proportion')
  await app.shot('drawing-viewer')
  await app.click('.fv-img img')
  await app.see(`document.querySelector('.fv-img').classList.contains('zoomed')`)
  assert.ok(await app.ev(`document.querySelector('.fv-img img').offsetWidth`) > before)
  assert.ok(await app.ev(`document.querySelector('.fv-img').scrollLeft`) > 50, 'where it was clicked')
  assert.equal(await app.ev(`document.querySelector('.fv-img').scrollWidth`), 1540, 'all of it can be scrolled to')
  await app.shot('drawing-zoomed')
  // dragged with the mouse it moves along, and stays enlarged
  const at = () => app.ev(`(() => { const b = document.querySelector('.fv-img'); return [b.scrollLeft, b.scrollTop] })()`)
  const r = await app.box('.fv-img'), x = r.x + r.w / 2, y = r.y + r.h / 2, [left, top] = await at()
  await app.mouse('mouseMoved', x, y, { buttons: 0 }); await app.mouse('mousePressed', x, y)
  for (const i of [10, 30, 60]) await app.mouse('mouseMoved', x + i, y + i / 3)
  await app.mouse('mouseReleased', x + 60, y + 20)
  assert.deepEqual(await at(), [left - 60, Math.max(0, top - 20)])
  await app.mouse('mouseMoved', x + 100, y, { buttons: 0 })
  assert.deepEqual(await at(), [left - 60, Math.max(0, top - 20)], 'let go')
  assert.ok(await app.ev(`document.querySelector('.fv-img').classList.contains('zoomed')`))
  await app.click('.fv-img')
  await app.see(`!document.querySelector('.fv-img').classList.contains('zoomed')`)
})

test('an HTML export holds the picture itself', async () => {
  await app.go('Trip.md')
  await app.see(ready)
  await app.ev(`(() => { const make = URL.createObjectURL; URL.createObjectURL = b => { b.text().then(t => { window.__html = t }); return make.call(URL, b) } })()`)
  await app.click('.page-btn')
  await app.click('.menu-item', { text: 'Export' })
  await app.click('.menu-item', { text: 'HTML' })
  await app.see(`(window.__html || '').split('src="data:image/svg+xml').length === 3`)
})

test('someone with a link to the page sees it too', async () => {
  await app.go('Trip.md')
  await app.click('.share-btn')
  await app.click('dialog[open] .new-link')
  await app.click('dialog[open] .share-form button[type=submit]')
  await app.see(`fetch('/api/shares').then(r => r.json()).then(l => l.length === 1)`)
  const link = await app.ev(`fetch('/api/shares').then(r => r.json()).then(l => l[0].token)`)
  await app.ev(`fetch('/api/logout', { method: 'POST' }).then(r => r.status)`)
  await app.nav(app.base + 's/' + link)
  await app.see(ready)
  await app.click('.bw-emb img.drawing')
  await app.see(`document.querySelector('.fv-img img')?.naturalWidth > 500`)
  await app.shot('drawing-visitor')
})

test('nothing threw in the page', () => assert.deepEqual(app.errors, []))
