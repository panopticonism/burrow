// node tests/browser/connected.test.mjs: a folder and a page from another Burrow, opened in this one
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { open, until } from './app.mjs'

const DOT = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const ENV = { BURROW_FED_LOOPBACK: '1' }
const send = (app, url, body) => app.ev(`fetch(${JSON.stringify(url)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }).then(async r => { if (!r.ok) throw new Error(await r.text()); return r.json() })`)

let anna, bo
/** Anna shares `path`, Bo adds it and opens `page` there */
async function shared(path, page, perm) {
  const { token } = await send(anna, '/api/shares', { path, perm })
  const { id } = await send(bo, '/api/remote', { op: 'add', url: `${anna.base}s/${token}` })
  await bo.nav(`${bo.base}r/${id}#/${encodeURI(page)}`)
}
const pictures = `[...document.querySelectorAll('.bw-editor img')].map(i => i.naturalWidth)`

before(async () => {
  anna = await open({
    'Trips/Norway.md': 'Four days\n\n![[dot.png]] ![a](pics/other.png)\n\n![[Trips.base]]\n\n[[Party]]\n', 'Trips/dot.png': DOT, 'Trips/pics/other.png': DOT,
    'Trips/Trips.base': 'views:\n  - type: table\n    name: All\n', 'Trips/Boots.md': 'Boots\n', 'Private/Party.md': 'surprise\n', 'Solo/Album.md': 'One page\n\n![[far.png]]\n', 'Private/far.png': DOT,
  })
  bo = await open({ 'Mine.md': 'mine\n' })
  for (const a of [anna, bo]) { await a.stop(); await a.start(ENV); await a.load() }
  await send(anna, '/api/me', { name: 'Anna' })
  const { invite } = await send(anna, '/api/fed', { op: 'invite', url: anna.base })
  await send(bo, '/api/fed', { op: 'join', invite, url: bo.base })
})
after(() => Promise.all([anna?.close(), bo?.close()]))

test('a folder: its page with the pictures and table on it, and nothing that isn’t shared', async () => {
  await shared('Trips', 'Trips/Norway.md', 'edit')
  await bo.see(`document.querySelector('.bw-editor')?.innerText.includes('Four days')`)
  await bo.see(`${pictures}.join() === '1,1'`)
  await bo.see(`document.querySelector('.bv-embed')?.innerText.includes('Boots')`)
  assert.doesNotMatch(await bo.ev(`document.querySelector('.bw-editor img').src`), /[?&]s=/)
  assert.doesNotMatch(await bo.ev(`document.querySelector('.tree').innerText`), /Private|Party|Solo/)
  await bo.shot('connected-folder')
})

test('typing there changes the page on the other Burrow', async () => {
  await bo.caretAfter('Four days')
  await bo.type(' in May')
  await until(() => anna.read('Trips/Norway.md').startsWith('Four days in May\n'))
})

test('a single page: the picture on it shows, wherever it’s kept', async () => {
  await shared('Solo/Album.md', 'Album.md', 'read')
  await bo.see(`document.querySelector('.bw-editor')?.innerText.includes('One page')`)
  await bo.see(`${pictures}.join() === '1'`)
  await bo.shot('connected-page')
})

test('one sidebar: your notes and theirs, from either side', async () => {
  const names = `[...document.querySelectorAll('.tree .row .name')].map(n => n.textContent).join()`
  await bo.load()
  await bo.see(`${names} === 'Mine,Trips,pics,Boots,dot.png,Norway,Album'`)
  const home = await bo.ev(names)
  assert.match(home, /Norway/)
  assert.match(await bo.ev(`document.querySelector('.tree').innerText`), /From other Burrows\s+Anna’s Burrow/)
  await bo.click('.row[data-space]', { text: 'Norway' })
  await bo.see(`location.pathname.startsWith('/r/') && document.querySelector('.bw-editor')?.innerText.includes('Four days')`)
  await bo.see(`document.querySelector('.row.active .name')?.textContent === 'Norway' && document.querySelector('.acct-name')?.textContent`)
  await bo.see(`${names} === ${JSON.stringify(home)}`)
  await bo.click('.side-btn', { text: 'Inbox' })
  await bo.see(`!!document.querySelector('.ib')`)
  await bo.key('Escape')
  await bo.shot('one-sidebar')
  await bo.click('.row[data-space=""]', { text: 'Mine' })
  await bo.see(`location.pathname === '/' && document.querySelector('.bw-editor')?.innerText.includes('mine')`)
  await bo.see(`${names} === ${JSON.stringify(home)}`)
})

test('what’s yours never goes to the other Burrow while its page is open', async () => {
  await bo.click('.row[data-space]', { text: 'Norway' })
  await bo.see(`location.pathname.startsWith('/r/') && !!document.querySelector('.row[data-space=""]') && document.querySelector('.bw-editor')?.innerText.includes('Four days')`)
  const all = () => anna.ev(`fetch('/api/tree?all=1').then(r => r.text())`), before = await all()
  // a file dropped on your own row, or beside the rows
  await bo.ev(`for (const to of [document.querySelector('.row[data-space=""]'), document.querySelector('.tree')]) {
    const d = new DataTransfer(); d.items.add(new File(['secret'], 'secret.txt'))
    for (const k of ['dragover', 'drop']) to.dispatchEvent(new DragEvent(k, { dataTransfer: d, bubbles: true, cancelable: true })) }`)
  // the sidebar's search, switcher and inbox ask your own Burrow
  await bo.ev(`performance.clearResourceTimings()`)
  await bo.click('.search-btn'); await bo.type('mine')
  await bo.see(`[...document.querySelectorAll('.sx mark')].some(m => /mine/i.test(m.textContent))`)
  const asked = await bo.ev(`performance.getEntriesByType('resource').map(r => r.name).filter(u => u.includes('q=mine'))`)
  assert.ok(asked.some(u => u.includes('/api/search?')) && !asked.some(u => /\/api\/remote\/.*search/.test(u)), asked.join())
  await bo.key('Escape'); await bo.key('Escape')
  // New page makes it in your notes
  await bo.click('.side-new')
  await bo.see(`location.pathname === '/' && document.querySelector('.title')?.dataset.path === 'Untitled.md'`)
  // and so does its shortcut
  await bo.click('.row[data-space]', { text: 'Norway' })
  await bo.see(`location.pathname.startsWith('/r/') && document.querySelector('.bw-editor')?.innerText.includes('Four days')`)
  await bo.ev(`{ const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', keyCode: 78, altKey: true, metaKey: mac, bubbles: true, cancelable: true })) }`)
  await bo.see(`location.pathname === '/' && document.querySelector('.title')?.dataset.path?.startsWith('Untitled') && document.querySelector('.title').dataset.path !== 'Untitled.md'`)
  assert.equal(await all(), before)
})

test('the Shared banner closes, and the Trash has theirs beside yours', async () => {
  const there = () => { try { return !!anna.read('Trips/Boots.md') } catch { return false } }
  await bo.click('.row[data-space]', { text: 'Boots' })
  await bo.see(`location.pathname.startsWith('/r/') && document.querySelector('.bw-editor')?.innerText.includes('Boots')`)
  await bo.click('.sharebar .sb-close')
  await bo.see(`document.querySelector('.sharebar').hidden`)
  await bo.click('.row.active .more'); await bo.click('.menu-item', { text: 'Move to trash' })
  await bo.see(`document.querySelector('.dlg-confirm')?.innerText.includes('Trash in the sidebar, under Anna’s Burrow')`)
  await bo.click('.dlg-confirm .danger-solid')
  await until(() => !there())
  await bo.click('.side-btn', { text: 'Trash' })
  await bo.see(`location.pathname === '/' && document.querySelector('.tr-places [aria-pressed=true]')?.textContent === 'Your notes'`)
  assert.doesNotMatch(await bo.ev(`document.querySelector('.tr-list').innerText`), /Boots/)
  await bo.click('.tr-places button', { text: 'Anna’s Burrow' })
  await bo.see(`location.pathname.startsWith('/r/') && document.querySelector('.tr-list')?.innerText.includes('Boots')`)
  await bo.shot('trash')
  await bo.click('.tr-row'); await bo.click('.tr-prev .btn', { text: 'Restore' })
  await until(() => there())
  // still closed on the next page
  await bo.click('.tree .row', { text: 'Norway' })
  await bo.see(`document.querySelector('.bw-editor')?.innerText.includes('Four days') && document.querySelector('.sharebar').hidden`)
  await bo.load()
})

test('a folder folds and unfolds the same on both sides, and Remove takes the share out', async () => {
  const norway = `[...document.querySelectorAll('.tree .name')].some(n => n.textContent === 'Norway')`
  await bo.see(norway)
  await bo.click('.row[data-space].dir .twisty')
  await bo.see(`!${norway}`)
  await bo.click('.row[data-space]', { text: 'Album' })
  await bo.see(`location.pathname.startsWith('/r/') && document.querySelector('.bw-editor')?.innerText.includes('One page')`)
  assert.equal(await bo.ev(norway), false)
  await bo.click('.side-sub .more'); await bo.click('.menu-item', { text: 'Remove' }); await bo.click('.dlg-confirm .danger-solid')
  await bo.see(`location.pathname === '/' && !document.querySelector('.side-sub') && !!document.querySelector('.row')`)
})

test('nothing threw in either', () => assert.deepEqual([anna.errors, bo.errors], [[], []]))
