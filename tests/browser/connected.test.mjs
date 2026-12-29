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

test('nothing threw in either', () => assert.deepEqual([anna.errors, bo.errors], [[], []]))
