// node tests/browser/databases.test.mjs: a database's table, used with the mouse and keyboard, and the files it leaves
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { open, until } from './app.mjs'

let app
const BASE = 'Trips/Trips.base'
before(async () => {
  app = await open({
    [BASE]: 'filters:\n  and:\n    - file.inFolder("Trips")\n    - file.ext == "md"\nproperties:\n  note.status:\n    type: select\nviews:\n  - type: table\n    name: All\n    order:\n      - file.name\n      - status\n      - days\n  - type: cards\n    name: Cards\n',
    'Trips/Rome.md': '---\nstatus: planned\ndays: 4\n---\nPasta\n',
    'Trips/Oslo.md': '---\nstatus: done\ndays: 2\n---\n',
    'Trips/Lima.md': '---\nstatus: planned\ndays: 12\n---\n',
  })
  await app.go(BASE)
})
after(() => app?.close())

const names = () => app.ev(`[...document.querySelectorAll('.bv-title')].map(n => n.textContent)`)
const cell = (row, col) => `.bv-table tr[data-path="Trips/${row}.md"] td:nth-child(${col})`
// click what reads `text` among `sel`
const press = (sel, text) => app.click(sel, { text })
const file = (p, re) => until(() => re.test(app.read(p) || ''), `${p} has ${re}`)

test('a number typed in a cell is saved in the row’s page', async () => {
  await app.click(cell('Rome', 3))
  await app.key('a', app.mod); await app.type('5'); await app.key('Enter')
  await file('Trips/Rome.md', /^days: 5$/m)
  assert.match(app.read('Trips/Rome.md'), /\nPasta\n$/)
})

test('a select offers the options in use', async () => {
  await app.click(cell('Oslo', 2))
  await press('.bv-pop button, .bv-pop [role=option]', 'planned')
  await file('Trips/Oslo.md', /^status: planned$/m)
})

test('Sort in a column’s menu: the rows follow, and Save sort keeps it in the base', async () => {
  await press('.bv-th', 'days')
  await press('.bv-pop button', 'Sort descending')
  await until(async () => (await names()).join() === 'Lima,Rome,Oslo')
  assert.doesNotMatch(app.read(BASE), /DESC/)
  await press('.bv button', 'Save sort')
  await file(BASE, /direction: DESC/)
})

test('a new row is named in place, and is a page in the folder', async () => {
  await app.click('.bv-new:not(.bv-new-more)')
  await app.see(`document.activeElement.value === 'Untitled'`)
  await app.type('Bern'); await app.key('Enter')
  await until(() => app.has('Trips/Bern.md') && !app.has('Trips/Untitled.md'))
  await until(async () => (await names()).join() === 'Lima,Rome,Oslo,Bern')
})

test('a formula column, typed the spreadsheet way, is worked out for each row', async () => {
  await press('.bv-th', 'days')
  await press('.bv-pop button', 'Insert column right')
  await press('.bv-pop button', 'Formula')
  await app.see(`document.activeElement.placeholder === 'Formula'`)
  await app.type('Double'); await app.key('Enter')
  await app.type('=days * 2'); await app.key('Enter')
  await file('Trips/Lima.md', /^Double: 24$/m)
  await app.shot('db-formula')
  await app.see(`document.querySelector('.bv-table').innerText.includes('24')`)
})

test('the other view shows the same rows as cards', async () => {
  await press('.bv-tab', 'Cards')
  await app.shot('db-cards')
  await app.see(`document.querySelectorAll('.bv-cardi').length === 4`)
})

test('nothing threw in the page', () => assert.deepEqual(app.errors, []))

test('under a database on a page is an ordinary paragraph, before anything is typed', async () => {
  app.write('Inline.md', 'Top\n\n![[Trips.base]]\n')
  await app.go('Inline.md')
  await app.see(`!!document.querySelector('.bw-emb-basev .bv-table')`)
  const blocks = () => app.ev(`document.querySelectorAll('.bw-b').length`)
  const line = () => app.ev(`(() => { const b = document.querySelector('.bw-b.bw-cur'), t = b.querySelector('.bw-t'); return [b.querySelector('.md-embed') ? 'embed' : t.className.replace(/ ?bw-empty/, ''), Math.round(t.getBoundingClientRect().top)].join() })()`)
  const click = async dy => { const b = await app.box('.bw-emb-basev'), at = [b.x + 100, b.y + b.h + dy]; await app.mouse('mousePressed', ...at); await app.mouse('mouseReleased', ...at); await app.see(`!!document.querySelector('.bw-b.bw-cur')`) }
  await click(3)
  assert.equal(await blocks(), 3)
  const was = await line()
  assert.match(was, /^bw-t,/)
  await app.type('under it')
  assert.equal(await line(), was) // it stays where it was
  await file('Inline.md', /^Top\n\n!\[\[Trips\.base\]\]\n\nunder it\n$/)
  // the arrows go past the database, and Backspace doesn't pull the text into its line
  await app.caretAfter('Top'); await app.key('ArrowDown'); await app.type('1 ')
  await app.key('ArrowUp'); await app.key('End'); await app.type(' 2')
  await file('Inline.md', /^Top 2\n\n!\[\[Trips\.base\]\]\n\n1 under it\n$/)
  await app.key('ArrowRight')
  // Backspace selects the database first, then deletes it
  const picked = () => app.ev(`document.querySelectorAll('.bw-emb-sel').length`)
  await app.key('Backspace')
  await until(async () => await picked() === 1)
  await app.key('ArrowDown'); await app.type('x')
  await file('Inline.md', /^Top 2\n\n!\[\[Trips\.base\]\]\n\nx1 under it\n$/)
  await app.key('ArrowLeft'); await app.key('Backspace')
  await until(async () => await picked() === 1)
  await app.key('Backspace')
  await file('Inline.md', /^Top 2\n+x1 under it\n$/)
})

test('a new database on a page has a paragraph under it, with the caret', async () => {
  app.write('Fresh.md', 'Top\n')
  await app.go('Fresh.md')
  await app.caretAfter('Top'); await app.key('Enter'); await app.type('/database')
  // its place is kept while it's made: no "missing" card, and nothing under it moves
  await app.ev(`window.__seen = new Set(); (function look() { const x = document.querySelector('.md-embed'); if (x) __seen.add(x.querySelector('.bw-emb-card') ? 'card' : Math.round(x.offsetHeight / 4)); requestAnimationFrame(look) })()`)
  await app.key('Enter')
  await until(() => app.has('Fresh/Untitled database/Untitled database.base'))
  await app.see(`location.hash.endsWith('/Fresh/Fresh.md') && !!document.querySelector('.bw-emb-basev .bv')`)
  await app.see(`document.querySelectorAll('.bw-b').length === 3 && !!document.querySelector('.bw-b.bw-cur > .bw-t.bw-empty')`)
  const seen = await app.ev(`[...__seen]`)
  assert.ok(!seen.includes('card') && Math.max(...seen) - Math.min(...seen) <= 1, seen.join())
  await app.type('after')
  await file('Fresh/Fresh.md', /^Top\n\n!\[\[Untitled database\.base\]\]\n\nafter\n$/)
})

test('a drag that ends on a database, or starts under it, selects all of it', async () => {
  const body = 'One\n\n![[Trips.base]]\n'
  const drag = async (from, to) => {
    await app.mouse('mouseMoved', ...from, { buttons: 0 }); await app.mouse('mousePressed', ...from)
    for (let i = 1; i <= 8; i++) { await app.mouse('mouseMoved', from[0] + (to[0] - from[0]) * i / 8, from[1] + (to[1] - from[1]) * i / 8); await new Promise(r => setTimeout(r, 20)) }
    await app.mouse('mouseReleased', ...to)
    await until(async () => await app.ev(`document.querySelectorAll('.bw-emb-sel').length`) === 1)
  }
  for (const [i, down] of [true, false].entries()) {
    const p = `Drag${i}.md`
    app.write(p, body)
    await app.go(p)
    await app.see(`!!document.querySelector('.bw-emb-basev .bv-table')`)
    const db = await app.box('.bw-emb-basev'), one = await app.box('.bw-t', 'One')
    const start = [one.x + 1, one.y + one.h / 2]
    if (down) await drag(start, [db.x + 200, db.y + db.h / 2]); else await drag([db.x + 300, db.y + db.h + 60], start)
    await app.key('Backspace'); await app.type('gone')
    await file(p, /^gone\n$/)
  }
})

const undo = async re => { for (let i = 0; i < 6 && !re.test(await app.ev(`document.querySelector('.bw-embonly .md-embed')?.dataset.t || ''`)); i++) await app.key('z', app.mod) }

test('an empty database deleted from a page is gone, and undo brings it back', async () => {
  app.write('Undo.md', 'Top\n')
  await app.go('Undo.md')
  await app.caretAfter('Top'); await app.key('Enter'); await app.type('/database'); await app.key('Enter')
  const BASE = /^Untitled database/, dir = 'Undo'
  await until(() => app.has(dir) && fs.readdirSync(path.join(app.notes, dir)).some(n => BASE.test(n)))
  await app.see(`!!document.querySelector('.bw-emb-basev .bv') && !document.querySelector('.bw-emb-coming')`)
  const name = fs.readdirSync(path.join(app.notes, dir)).find(n => BASE.test(n)), made = app.read(`Undo/${name}/${name}.base`)
  await app.key('Backspace'); await app.key('Backspace')
  await until(() => app.has('Undo.md') && !app.has('Undo'))
  assert.doesNotMatch(await app.ev(`fetch('/api/trash').then(r => r.text())`), /Untitled database/)
  await undo(BASE)
  await until(() => app.has(`Undo/${name}/${name}.base`) && app.has('Undo/Undo.md'))
  assert.equal(app.read(`Undo/${name}/${name}.base`), made)
  await app.see(`!!document.querySelector('.bw-emb-basev .bv') && !document.querySelector('.bw-emb-missing')`)
})

test('a database added where one was just deleted is made once, and the sidebar changes in one step', async () => {
  app.write('Again.md', 'Top\n')
  await app.load(); await app.go('Again.md')
  await app.ev(`window.__rows = new Set(); window.__said = new Set(); (function look() {
    const rows = [...document.querySelectorAll('.row')].filter(r => /^Again(\\.md)?$/.test(r.dataset.path)); __rows.add(rows.length + (rows.some(r => r.classList.contains('active')) ? '' : ' not marked'))
    const t = document.querySelector('.toasts')?.innerText; if (t) __said.add(t); requestAnimationFrame(look) })()`)
  await app.caretAfter('Top'); await app.key('Enter')
  for (const again of [false, true]) {
    await app.type('/database'); await app.key('Enter')
    await until(() => app.has('Again/Again.md') && fs.readdirSync(app.notes + '/Again').length === 2)
    await app.see(`!!document.querySelector('.bw-emb-basev .bv') && !document.querySelector('.bw-emb-coming')`)
    if (again) break
    await app.key('Backspace'); await app.key('Backspace')
    await until(() => app.has('Again.md') && !app.has('Again'))
  }
  await new Promise(r => setTimeout(r, 300))
  assert.deepEqual(await app.ev(`[...__rows]`), ['1'])
  assert.doesNotMatch(await app.ev(`[...__said].join()`), /exists/)
})

test('a database added while the one before is still being deleted waits for it', async () => {
  app.write('Quick.md', 'Top\n')
  await app.load(); await app.go('Quick.md')
  await app.caretAfter('Top'); await app.key('Enter')
  await app.type('/database'); await app.key('Enter')
  await app.see(`!!document.querySelector('.bw-emb-basev .bv') && !document.querySelector('.bw-emb-coming')`)
  await app.ev(`{ const f = window.fetch; window.fetch = async (...a) => { const r = await f(...a); if (/\\/api\\/(tree|move|delete)/.test(a[0]?.url || a[0])) await new Promise(k => setTimeout(k, 400)); return r } }`)
  await app.key('Backspace'); await app.key('Backspace')
  await until(() => app.has('Quick.md') && !app.has('Quick'))
  await app.type('/database'); await app.key('Enter')
  await until(() => app.has('Quick/Quick.md') && fs.readdirSync(app.notes + '/Quick').length === 2)
  await app.see(`!!document.querySelector('.bw-emb-basev .bv') && !document.querySelector('.bw-emb-coming, .bw-emb-missing')`)
})

test('a database picked with Backspace stays picked when the browser drops the selection, as iOS does', async () => {
  app.write('Phone.md', 'Top\n')
  await app.load(); await app.go('Phone.md')
  await app.caretAfter('Top'); await app.key('Enter')
  await app.type('/database'); await app.key('Enter')
  await app.see(`!!document.querySelector('.bw-emb-basev .bv') && !document.querySelector('.bw-emb-coming')`)
  const collapse = () => app.ev(`(() => { const t = document.querySelector('.bw-embonly'); getSelection().setBaseAndExtent(t, 0, t, 0); return new Promise(r => setTimeout(r, 50)) })()`)
  await app.key('Backspace'); await collapse()
  await app.see(`!!document.querySelector('.bw-emb-basev.bw-emb-sel')`)
  await app.key('ArrowUp')
  await app.see(`!document.querySelector('.bw-emb-sel')`)
  await app.type('!')
  await until(() => /^Top!\n/.test(app.read('Phone/Phone.md') || ''))
  await app.caretAfter('Top!'); await app.key('Delete'); await collapse(); await app.key('Backspace')
  await until(() => app.has('Phone.md') && !app.has('Phone'))
  assert.equal(app.read('Phone.md').trim(), 'Top!')
})

test('undo brings a deleted database with pages back from the trash', async () => {
  app.write('Full/Full.md', 'Top\n\n![[Log.base]]\n\nend\n')
  app.write('Full/Log/Log.base', 'filters:\n  and:\n    - file.inFolder("Full/Log")\nviews:\n  - type: table\n    name: T\n')
  app.write('Full/Log/Day.md', 'kept\n')
  await app.load(); await app.go('Full/Full.md')
  await app.see(`!!document.querySelector('.bw-emb-basev .bv-table')`)
  await app.caretAfter('end'); for (let i = 0; i < 3; i++) await app.key('ArrowLeft')
  await app.key('Backspace'); await app.key('Backspace')
  await app.click('.dlg button', { text: 'Move to trash' })
  await until(() => !app.has('Full/Log') && app.has('Full.md'))
  await undo(/^Log/)
  await until(() => app.read('Full/Log/Day.md') === 'kept\n' && app.has('Full/Full.md'))
  await app.see(`!!document.querySelector('.bw-emb-basev .bv-table') && !document.querySelector('.bw-emb-missing')`)
})

test('a page keeps its place in the sidebar when it gets a database', async () => {
  for (const n of ['Place a', 'Place b', 'Place c']) app.write(n + '.md', 'Text\n')
  await app.load(); await app.go('Place b.md')
  const order = () => app.ev(`[...document.querySelectorAll('.row')].map(n => n.dataset.path || '').filter(p => /^Place [abc](\\.md)?$/.test(p)).map(p => p.slice(6, 7)).join('')`)
  await until(async () => await order() === 'abc')
  await app.caretAfter('Text'); await app.key('Enter'); await app.type('/database'); await app.key('Enter')
  await until(() => app.has('Place b/Place b.md'))
  await app.see(`!!document.querySelector('.bw-emb-basev .bv')`)
  assert.equal(await order(), 'abc')
})

test('a database cut from one page and pasted on another moves there', async () => {
  const clip = type => app.ev(`(() => { const d = window.__clip ||= new DataTransfer(); document.querySelector('.bw-editor').dispatchEvent(new ClipboardEvent('${type}', { clipboardData: d, bubbles: true, cancelable: true })); return d.getData('text/plain') })()`)
  const rows = n => ({ [`${n}/${n}.md`]: `Top\n\n![[${n} log.base]]\n\nend\n`, [`${n}/${n} log/${n} log.base`]: `filters:\n  and:\n    - file.inFolder("${n}/${n} log")\nviews:\n  - type: table\n    name: Mine\n`, [`To ${n}.md`]: 'Here\n' })
  for (const [n, full] of [['Bare', false], ['Kept', true]]) {
    for (const [p, text] of Object.entries(rows(n))) app.write(p, text)
    if (full) app.write(`${n}/${n} log/Row.md`, 'row\n')
    await app.load(); await app.go(`${n}/${n}.md`)
    await app.see(`!!document.querySelector('.bw-emb-basev .bv')`)
    await app.caretAfter('end'); for (let i = 0; i < 3; i++) await app.key('ArrowLeft')
    await app.key('Backspace')
    assert.equal(await clip('cut'), `![[${n} log.base]]`)
    if (full) await app.click('.dlg button', { text: 'Move to trash' })
    await until(() => app.has(n + '.md') && !app.has(n))
    await app.go(`To ${n}.md`)
    await app.caretAfter('Here'); await app.key('Enter')
    await clip('paste')
    const base = `To ${n}/${n} log/${n} log.base`
    await until(() => app.has(base) && /Kept|Bare/.test(app.read(`To ${n}/To ${n}.md`) || ''))
    await until(() => app.read(base).includes(`file.inFolder("To ${n}/${n} log")`) && app.read(base).includes('Mine'), 'its filter follows')
    if (full) assert.equal(app.read(`To ${n}/${n} log/Row.md`), 'row\n')
    await until(() => !app.has(n), "nothing is left where it was")
    await app.see(`!!document.querySelector('.bw-emb-basev .bv') && !document.querySelector('.bw-emb-missing, .bw-emb-coming')`)
    if (full) await app.see(`!!document.querySelector('.bw-emb-basev tr[data-path$="Row.md"]')`)
  }
})
