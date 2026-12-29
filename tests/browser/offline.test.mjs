// node tests/browser/offline.test.mjs: edits made while the server is away are never lost
import test, { after, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { open, sleep, until } from './app.mjs'

let app
const TEXT = 'original\n'
before(async () => { app = await open({ 'Other.md': 'other page\n' }) })
after(() => app?.close())
beforeEach(async () => { app.gateway(false); await app.start() }) // a failed test may have left it stopped

const queue = () => app.ev(`JSON.parse(localStorage.getItem('burrow:off:q') || '{}')`)
const saved = (p, want) => until(() => app.read(p) === want, `${p} is ${JSON.stringify(want)}`).catch(e => { throw new Error(`${e.message}\n  got ${JSON.stringify(app.read(p))}`) })
const edit = async (after, more) => { await app.caretAfter(after); await app.type(more) }
const back = () => app.ev(`dispatchEvent(new Event('online'))`)
// open `page` online, then edit it with the server stopped
async function editOffline(page, more = ' offline') {
  app.write(page, TEXT)
  await app.go(page, { fresh: true })
  await app.stop()
  await edit('original', more)
  await app.see(`document.querySelector('.status').textContent === 'Saved offline'`)
  assert.equal(app.read(page), TEXT)
}

test('app closed offline, opened again online: the page shows the edit, and typing on adds to it', async () => {
  await editOffline('A.md')
  await app.ev(`location.href = 'about:blank'`); await sleep(300)
  await app.start()
  await app.load(); await app.login()
  await app.go('A.md', { fresh: true })
  assert.match(await app.text(), /original offline/)
  await edit('original offline', ' and later')
  await saved('A.md', 'original offline and later\n')
  await until(async () => !Object.keys(await queue()).length, 'nothing left waiting')
})

test('edited offline, left and opened again still offline: the edit is there, and is sent later', async () => {
  await editOffline('B.md')
  await app.go('Other.md'); await app.go('B.md')
  assert.match(await app.text(), /original offline/)
  assert.ok((await queue())['B.md'], 'still waiting')
  await app.go('Other.md')
  await app.start(); await app.login(); await back()
  await saved('B.md', 'original offline\n')
})

// answers to `what` (a test on the method and the address) take `ms` to arrive
const slow = (what, ms) => app.ev(`window.realFetch ??= fetch; window.fetch = async (u, o) => { const r = await realFetch(u, o); if ((${what})(o?.method || 'GET', String(u))) { window.held = true; await new Promise(ok => setTimeout(ok, ${ms})) } return r }`)
const unslow = () => app.ev(`window.fetch = realFetch; delete window.held`)
const asks = () => app.ev(`!!document.querySelector('.banner:not([hidden])')`)

test('typing while the offline edit is being sent: all of it is saved', async () => {
  await editOffline('Sending.md')
  await app.start(); await app.login()
  await slow(`(m, u) => m === 'PUT' && u.includes('/api/note')`, 2500)
  await back()
  await app.see('window.held')
  await edit('original offline', ' and later')
  await saved('Sending.md', 'original offline and later\n')
  assert.equal(await asks(), false)
  await unslow()
  await until(async () => !Object.keys(await queue()).length, 'nothing left waiting')
  assert.deepEqual(app.list().filter(n => n.includes('offline copy')), [])
})

test('the edit arrived but its answer was lost: typing on is no conflict', async () => {
  await editOffline('Lost.md')
  app.write('Lost.md', 'original offline\n')
  await app.start(); await app.login()
  await edit('original offline', ' and later')
  await saved('Lost.md', 'original offline and later\n')
  assert.equal(await asks(), false)
})

test('typing as the page refreshes from the server: what was typed stays', async () => {
  app.write('Fresh.md', TEXT)
  await app.go('Fresh.md', { fresh: true })
  app.write('Fresh.md', 'original, from the phone\n')
  await slow(`(m, u) => /api\\/note\\?/.test(u)`, 1500)
  await app.ev(`document.activeElement?.blur(); document.dispatchEvent(new Event('visibilitychange'))`)
  await app.see('window.held')
  await edit('original', ' typed')
  await app.see(`!!document.querySelector('.banner:not([hidden])')`)
  await sleep(1500)
  assert.match(await app.text(), /original typed/)
  await unslow()
  await app.ev(`[...document.querySelectorAll('.banner button')].find(b => b.textContent.startsWith('Keep mine')).click()`)
  await saved('Fresh.md', 'original typed\n')
})

test('changed on the server meanwhile: opening the page asks, and Keep mine keeps the edit', async () => {
  await editOffline('C.md')
  app.write('C.md', 'from the phone\n')
  await app.ev(`location.href = 'about:blank'`); await sleep(300)
  await app.start(); await app.load(); await app.login()
  await app.go('C.md', { fresh: true })
  await app.see(`document.querySelector('.banner:not([hidden])')?.textContent.includes('changed somewhere else')`)
  assert.match(await app.text(), /original offline/)
  assert.equal(app.read('C.md'), 'from the phone\n')
  await app.ev(`[...document.querySelectorAll('.banner button')].find(b => b.textContent.startsWith('Keep mine')).click()`)
  await saved('C.md', 'original offline\n')
})

test('changed on the server meanwhile, page not open: both versions are kept', async () => {
  await editOffline('D.md')
  await app.go('Other.md')
  app.write('D.md', 'from the phone\n')
  await app.start(); await app.login(); await back()
  await saved('D (offline copy).md', 'original offline\n')
  assert.equal(app.read('D.md'), 'from the phone\n')
})

test('the server answers with an error as edits are sent: they wait, and go through later', async () => {
  await editOffline('E.md')
  await app.go('Other.md')
  await app.start(); await app.login()
  await app.ev(`window.realFetch = fetch; window.fetch = (u, o) => o?.method === 'PUT' ? Promise.resolve(new Response('{"error":"internal error"}', { status: 500 })) : realFetch(u, o)`)
  await back(); await sleep(800)
  assert.ok((await queue())['E.md'], 'still waiting')
  await app.ev(`window.fetch = realFetch`)
  await back()
  await saved('E.md', 'original offline\n')
})

test('a restart doesn’t log anyone out', async () => {
  await app.stop(); await app.start()
  await app.load()
  assert.equal(await app.ev(`!!document.querySelector('input[type=password]')`), false)
})

test('logged out meanwhile: the edit waits for the next login', async () => {
  await editOffline('F.md')
  await app.go('Other.md')
  await app.clearCookies()
  await app.start(); await back()
  await app.see(`!!document.querySelector('input[type=password]')`)
  assert.ok((await queue())['F.md'], 'still waiting')
  await app.ev(`document.querySelector('input[type=password]').focus()`)
  await app.type('test-pass-1\n')
  await saved('F.md', 'original offline\n')
})

test('the login ends while typing, and the tab is closed at the login screen: the edit is kept', async () => {
  app.write('G.md', TEXT)
  await app.go('G.md', { fresh: true })
  await app.clearCookies()
  await edit('original', ' typed')
  await app.see(`!!document.querySelector('input[type=password]')`)
  await app.load(); await app.login()
  await app.go('G.md', { fresh: true })
  await saved('G.md', 'original typed\n')
})

test('Settings opens offline without asking the server or the stored app for it', async () => {
  await app.go('Other.md', { fresh: true })
  await app.see(`['settings.js', 'settings.css'].every(f => performance.getEntriesByType('resource').some(r => r.name.endsWith(f) && r.responseEnd))`)
  await app.ev(`(async () => { for (const k of await caches.keys()) { const c = await caches.open(k); for (const r of await c.keys()) if (/settings/.test(r.url)) await c.delete(r) } })()`)
  await app.stop()
  await app.ev(`document.querySelector('button[title=Settings]').click()`)
  await app.see(`[...document.querySelectorAll('button')].some(b => b.textContent === 'Log out')`)
  // the stored app is whole again for the tests after this
  await app.start()
  await app.ev(`(async () => { const c = await caches.open((await caches.keys())[0]); for (const f of ['settings.js', 'settings.css']) await c.add([...document.querySelectorAll('link')].map(l => l.href).find(h => h.endsWith('settings.css')).replace('settings.css', f)) })()`)
})

test('logging out with edits that can’t be sent asks first', async () => {
  await editOffline('H.md')
  await app.go('Other.md')
  await app.ev(`document.querySelector('.side-foot button[title=Settings], button[title=Settings]').click()`)
  await app.see(`[...document.querySelectorAll('button')].some(b => b.textContent === 'Log out')`)
  await app.ev(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Log out').click()`)
  await app.see(`!!document.querySelector('dialog[open]')`)
  await app.shot('logout-ask')
  await app.key('Escape'); await sleep(200)
  assert.ok((await queue())['H.md'], 'still waiting')
  await app.start(); await app.login(); await back()
  await saved('H.md', 'original offline\n')
})

test('a reverse proxy answers 502 while Burrow is away: the same as offline', async () => {
  app.write('I.md', TEXT)
  await app.go('Other.md', { fresh: true }); await app.go('I.md')
  app.gateway(true)
  await edit('original', ' behind a proxy')
  await app.see(`document.querySelector('.status').textContent === 'Saved offline'`)
  await app.see(`document.querySelector('.offline-pill')?.textContent.includes('Can’t reach the server')`)
  await app.go('Other.md')
  assert.match(await app.text(), /other page/, 'pages opened before still open')
  await app.load('#/I.md')
  assert.match(await app.text(), /behind a proxy/, 'the app itself opens too')
  app.gateway(false)
  await back()
  await saved('I.md', 'original behind a proxy\n')
  await app.see(`!document.querySelector('.cm-btn').hidden`, 15000) // comments too, which it couldn't load meanwhile
})

test('nothing threw in the page', () => assert.deepEqual(app.errors, []))
