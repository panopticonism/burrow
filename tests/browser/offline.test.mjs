// node tests/browser/offline.test.mjs: edits made while the server is away are never lost
import test, { after, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { open, sleep, until } from './app.mjs'

let app
const TEXT = 'original\n'
before(async () => { app = await open({ 'Other.md': 'other page\n' }) })
after(() => app?.close())
beforeEach(() => app.gateway(false))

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
  await app.see(`document.querySelector('.status').textContent === 'Saved on this device'`)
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

test('nothing threw in the page', () => assert.deepEqual(app.errors, []))
