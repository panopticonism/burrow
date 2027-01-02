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
/** A module as the page loaded it (its address has a version in it) */
const loaded = name => `performance.getEntriesByType('resource').map(r => r.name).find(u => /\\/${name}\\.js/.test(u))`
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

test('on a shared page, New page starts there, search doesn’t change, and your notes stay yours', async () => {
  await bo.click('.row[data-space]', { text: 'Norway' })
  await bo.see(`location.pathname.startsWith('/r/') && !!document.querySelector('.row[data-space=""]') && document.querySelector('.bw-editor')?.innerText.includes('Four days')`)
  const all = () => anna.ev(`fetch('/api/tree?all=1').then(r => r.text())`), before = await all()
  // a file dropped on your own row, or beside the rows, doesn't go to hers
  await bo.ev(`for (const to of [document.querySelector('.row[data-space=""]'), document.querySelector('.tree')]) {
    const d = new DataTransfer(); d.items.add(new File(['secret'], 'secret.txt'))
    for (const k of ['dragover', 'drop']) to.dispatchEvent(new DragEvent(k, { dataTransfer: d, bubbles: true, cancelable: true })) }`)
  await new Promise(r => setTimeout(r, 300))
  assert.equal(await all(), before)
  // search: your notes, then theirs
  await bo.click('.search-btn'); await bo.type('mine')
  await bo.see(`[...document.querySelectorAll('.sx .sx-title')].some(n => n.textContent.includes('Mine')) && !document.querySelector('.sx-remote')`)
  await bo.ev(`document.querySelector('.sx input').select()`); await bo.type('boots')
  await bo.see(`document.querySelector('.sx-remote')?.innerText.includes('From Anna’s Burrow')`)
  await bo.key('Escape'); await bo.key('Escape')
  // New page and its shortcut: beside the open page
  await bo.click('.side-new')
  await bo.see(`location.pathname.startsWith('/r/') && document.querySelector('.title')?.dataset.path === 'Trips/Untitled.md'`)
  await bo.ev(`{ const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', keyCode: 78, altKey: true, metaKey: mac, bubbles: true, cancelable: true })) }`)
  await bo.see(`document.querySelector('.title')?.dataset.path === 'Trips/Untitled 2.md'`)
  // on a page that's only for reading: in your own notes
  await bo.click('.tree .row', { text: 'Album' })
  await bo.see(`document.querySelector('.bw-editor')?.innerText.includes('One page')`)
  await bo.click('.side-new')
  await bo.see(`location.pathname === '/' && document.querySelector('.title')?.dataset.path === 'Untitled.md'`)
})

test('a row’s menu is the same wherever you are, and works', async () => {
  const menu = async sel => {
    await bo.ev(`{ const r = ${sel}; r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 200 })) }`)
    await bo.see(`!!document.querySelector('.menu-item')`)
    return bo.ev(`[...document.querySelectorAll('.menu-item')].map(n => n.textContent).join()`)
  }
  const row = name => `[...document.querySelectorAll('.tree .row')].find(n => n.querySelector('.name')?.textContent === '${name}')`
  const from = {}
  for (const n of ['Mine', 'Trips', 'Norway', 'Album']) { from[n] = await menu(row(n)); await bo.key('Escape') }
  await bo.click('.row[data-space]', { text: 'Norway' })
  await bo.see(`location.pathname.startsWith('/r/') && !!document.querySelector('.row[data-space=""]') && document.querySelector('.bw-editor')?.innerText.includes('Four days')`)
  for (const n in from) { assert.equal(await menu(row(n)), from[n], n); await bo.key('Escape') }
  assert.match(from.Mine, /Rename.*Share.*Move to trash/)
  // delete one of your own from here: it stays where you are
  await menu(row('Untitled')); await bo.click('.menu-item', { text: 'Move to trash' }); await bo.click('.dlg-confirm .danger-solid')
  await until(() => bo.read('Untitled.md') == null)
  assert.match(await bo.ev('location.pathname'), /^\/r\//)
  // rename one: your notes open with the name ready to type
  await menu(row('Mine')); await bo.click('.menu-item', { text: 'Rename' })
  await bo.see(`location.pathname === '/' && document.activeElement?.matches('.rename')`)
  await bo.key('Escape')
})

test('the Shared banner closes, and the Trash has theirs beside yours', async () => {
  const there = () => anna.read('Trips/Boots.md') != null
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

test('the password of your own folder is never asked for on a shared page', async () => {
  await bo.click('.row[data-space]', { text: 'Norway' })
  await bo.see(`location.pathname.startsWith('/r/') && document.querySelector('.bw-editor')?.innerText.includes('Four days')`)
  // (left over when your notes didn't load and you went back)
  await bo.ev(`sessionStorage.setItem('burrow:act', '["","unlock","Diary"]')`)
  await bo.ev('location.reload()')
  await bo.see(`document.querySelector('.bw-editor')?.innerText.includes('Four days') && sessionStorage.getItem('burrow:act') === null`)
  await new Promise(r => setTimeout(r, 300))
  assert.equal(await bo.ev(`!!document.querySelector('dialog[open]')`), false)
  await bo.load()
})

test('a broken answer from another Burrow leaves your own sidebar working', async () => {
  for (const [info, tree] of [[{ kind: 'person', items: { a: 1 } }, [{ path: 'Trips', dir: true }]], [{ kind: 'person', items: [null, {}] }, [null, { dir: true }, { path: 7 }, { path: 'Odd', dir: true, children: 'x' }]], [{ kind: 'person', name: {} }, [{ path: 'Strange.md', title: { toString: 1 } }]]]) {
    await bo.ev(`{ const f = window.realFetch ??= window.fetch; window.fetch = async (u, o) => { const r = await f(u, o); if (!String(u).startsWith('/api/remote-pages')) return r
      const l = await r.json(); Object.assign(l[0], ${JSON.stringify({ info, tree })}); return new Response(JSON.stringify(l), { headers: { 'content-type': 'application/json' } }) }
      dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })) }`)
    await bo.see(`[...document.querySelectorAll('.row[data-space] .name')].map(n => n.textContent).join() === '${tree.at(-1).path.replace('.md', '')}'`)
  }
  await bo.click('.side-new')
  await bo.see(`[...document.querySelectorAll('.tree .row.active .name')].some(n => n.textContent.startsWith('Untitled'))`)
  await bo.load()
})

test('odd results from one Burrow don’t hide another’s, in search and the switcher', async () => {
  const good = { id: 'b', from: 'Liv’s Burrow', results: [{ path: 'Fine.md', matches: [] }], tree: [{ path: 'Fine.md' }] }
  const bad = [[null], [{ path: 5 }], [{ path: 'a.md', titleRanges: 5 }], [{ path: 'a.md', titleRanges: [null] }], [{ path: 'a.md', titleRanges: [[{ toString: 1 }, 5]] }], [{ path: 'a.md', matches: [{ text: 'a', ranges: {} }] }]]
  const answer = JSON.stringify([...bad.map(results => ({ id: 'a', from: 'Odd', results, tree: results })), good])
  await bo.load()
  await bo.see(`!!document.querySelector('.row[data-space]')`)
  await bo.ev(`{ const f = window.realFetch ??= window.fetch; window.fetch = async (u, o) => /^\\/api\\/remote-(search|pages)/.test(u) ? new Response(${JSON.stringify(answer)}) : f(u, o) }`)
  await bo.click('.search-btn'); await bo.type('fine')
  await bo.see(`[...document.querySelectorAll('.sx .sx-title')].some(n => n.textContent.includes('Fine'))`)
  await bo.key('Escape'); await bo.key('Escape')
  await bo.key('p', bo.mod); await bo.type('fine')
  await bo.see(`document.querySelector('.sw')?.innerText.includes('Liv’s Burrow')`)
  await bo.load()
})

test('a share that wants its password again asks for that, and only while it’s open', async () => {
  await bo.load()
  await bo.see(`!!document.querySelector('.row[data-space]')`)
  const id = await bo.ev(`[...document.querySelectorAll('.row[data-space]')].find(r => r.textContent.includes('Norway')).dataset.space`)
  const locked = `{ const f = window.realFetch ??= window.fetch; window.fetch = async (u, o) => String(u).startsWith('/api/remote/${id}/') ? new Response('{"error":"This share is locked.","unlock":true}', { status: 401 }) : f(u, o) }`
  const ask = `import(${loaded('api')}).then(m => m.api('GET', '/api/remote/${id}/people', undefined, { noShare: true })).catch(() => 'no')`
  await bo.ev(locked); assert.equal(await bo.ev(ask), 'no')
  assert.equal(await bo.ev(`import(${loaded('state')}).then(m => m.S.started)`), true)
  await bo.click('.row[data-space]', { text: 'Norway' })
  await bo.see(`document.querySelector('.bw-editor')?.innerText.includes('Four days')`)
  await bo.ev(locked); await bo.ev(ask)
  await bo.see(`document.querySelector('.card .btn')?.textContent === 'Unlock'`)
  await bo.load()
})

test('logging out leaves nothing of it for the next account', async () => {
  await send(bo, '/api/users', { username: 'kim', name: 'Kim', password: 'longpassword1' })
  await bo.load()
  await bo.see(`!!document.querySelector('.row[data-space]')`)
  await bo.ev(`{ const f = window.realFetch ??= window.fetch; window.fetch = async (u, o) => { const r = await f(u, o), ms = { '/api/remote': 1500, '/api/remote-pages': 4000 }[u]; if (ms) await new Promise(r => setTimeout(r, ms)); return r } }`)
  // (one is still on its way when he logs out)
  await bo.ev(`dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`)
  await new Promise(r => setTimeout(r, 2000))
  await bo.click('.acct-btn'); await bo.click('button', { text: 'Log out' })
  await bo.see(`!!document.querySelector('.card form')`)
  await bo.ev(`{ const [u, p] = document.querySelectorAll('.card input'); u.value = 'kim'; p.value = 'longpassword1'; u.form.requestSubmit() }`)
  await bo.see(`document.querySelector('.acct-name')?.textContent === 'Kim'`)
  assert.doesNotMatch(await bo.ev(`document.querySelector('.tree').innerText`), /From other Burrows|Norway|Trips/)
  await new Promise(r => setTimeout(r, 4500))
  assert.equal(await bo.ev(`import(${loaded('state')}).then(m => m.S.pages.size + m.S.remotes.length)`), 0)
  await bo.ev(`fetch('/api/logout', { method: 'POST' })`); await bo.login()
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
