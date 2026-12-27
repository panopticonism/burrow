// node tests/server/backup.test.mjs: a copy of the notes folder, taken while Burrow runs, is a whole backup.
// Needs a built burrow (or BURROW_BIN).
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.join(import.meta.dirname, '../..')
const BIN = process.env.BURROW_BIN || path.join(process.env.CARGO_TARGET_DIR || path.join(ROOT, 'target'), 'debug/burrow')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burrow-backup-'))
const sleep = ms => new Promise(r => setTimeout(r, ms))
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)) }) })
const running = []

async function serve(dir, env = {}) {
  const port = await freePort(), base = 'http://127.0.0.1:' + port
  // no BURROW_PASSWORD: the generated one has to come along in the backup
  const p = spawn(BIN, { env: { PATH: process.env.PATH, BURROW_NOTES_DIR: dir, BURROW_ADDR: '127.0.0.1:' + port, ...env }, stdio: ['ignore', 'ignore', 'inherit'] })
  running.push(p)
  for (let i = 0; i < 100; i++) { if (await fetch(base + '/healthz').then(r => r.ok, () => false)) break; await sleep(50) }
  return { base, stop: () => new Promise(r => { p.once('exit', r); p.kill() }) }
}
// one person's requests; their cookies outlive the server
function person(server) {
  const me = { server, cookies: new Map(), headers: { 'x-requested-with': 'burrow' } }
  me.raw = async (method, url, body) => {
    const r = await fetch(me.server.base + url, {
      method, headers: { ...me.headers, cookie: [...me.cookies].map(c => c.join('=')).join('; '), ...(body && !Buffer.isBuffer(body) && { 'content-type': 'application/json' }) },
      body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)),
    })
    for (const c of r.headers.getSetCookie()) me.cookies.set(...c.split(';')[0].split(/=(.*)/s, 2))
    return r
  }
  me.ask = async (...a) => { const r = await me.raw(...a), t = await r.text(); assert.ok(r.ok, `${a[0]} ${a[1]}: ${r.status} ${t}`); return JSON.parse(t) }
  me.get = url => me.ask('GET', url)
  me.post = (url, body) => me.ask('POST', url, body)
  me.write = async (p, content) => {
    if (!(await me.raw('GET', '/api/note?path=' + encodeURIComponent(p))).ok) await me.post('/api/note', { path: p })
    const { version } = await me.get('/api/note?path=' + encodeURIComponent(p))
    return me.ask('PUT', '/api/note', { path: p, content, version })
  }
  return me
}
const copy = (from, to) => { fs.mkdirSync(to); execFileSync('sh', ['-c', 'tar -cf - -C "$1" . | tar -xpf - -C "$2"', 'sh', from, to]) }

const A = path.join(tmp, 'notes'), B = path.join(tmp, 'restored'), PNG = Buffer.from('89504e470d0a1a0a0001020304ff', 'hex')
const OWNER = ['/api/tree', '/api/note?path=Trips%2FPlan.md', '/api/note?path=%C3%86bler%20og%20p%C3%A6rer.md', '/api/history?path=Trips%2FPlan.md', '/api/comments?path=Trips%2FPlan.md',
  '/api/trash', '/api/favorites', '/api/shares', '/api/users', '/api/settings', '/api/claude', '/api/props', '/api/search?q=text', '/api/inbox', '/api/fed', '/api/remote']
const MAJA = ['/api/me', '/api/tree', '/api/note?path=My%20notes%2FDiary.md', '/api/note?path=Trips%2FPlan.md', '/api/inbox', '/api/favorites']
// tar keeps whole seconds
const FILE_TIMES = /"mtime":(\d+)\d{3}/g
const answers = async (who, urls) => Object.fromEntries(await Promise.all(urls.map(async u => { const r = await who.raw('GET', u); return [u, [r.status, (await r.text()).replaceAll(who.server.base.slice(7), 'ADDRESS').replace(/burrow-backup-\w+\/\w+/g, 'FOLDER').replace(FILE_TIMES, '"mtime":$1').replace(/"tookMs":\d+/, '')]] })))

let owner, maja, link, claude, was, one
before(async () => {
  fs.mkdirSync(A)
  one = await serve(A)
  owner = person(one)
  await owner.post('/api/login', { password: fs.readFileSync(path.join(A, '.burrow/password'), 'utf8') })
  await owner.post('/api/users', { username: 'maja', name: 'Maja Novak', password: 'maja-pass-1' })
  for (const p of ['Trips', 'Empty folder', 'Locked']) await owner.post('/api/folder', { path: p })
  await owner.write('Trips/Plan.md', 'First text\n')
  await owner.write('Trips/Plan.md', '---\nstatus: planned\n---\nSecond text, see [[Æbler og pærer]]\n')
  await owner.write('Æbler og pærer.md', 'frugt 🍐\n')
  fs.utimesSync(path.join(A, 'Æbler og pærer.md'), new Date('2024-02-03'), new Date('2024-02-03'))
  await owner.ask('PUT', '/api/text', { path: 'Trips/Trips.base', content: 'views:\n  - type: table\n    name: All\n', version: null })
  await owner.post('/api/upload?dir=Trips&name=map.png', PNG)
  await owner.write('Gone.md', 'thrown away\n'); await owner.post('/api/delete', { path: 'Gone.md' })
  await owner.write('Locked/Secret.md', 'hidden\n'); await owner.post('/api/lock', { path: 'Locked', password: 'folder-pass' })
  await owner.ask('PUT', '/api/favorites', { paths: ['Trips/Plan.md'] })
  await owner.post('/api/shares', { to_username: 'maja', perm: 'edit', items: [{ path: 'Trips', perm: 'edit' }] })
  link = (await owner.post('/api/shares', { path: 'Trips/Plan.md', perm: 'read', password: 'link-pass' })).token
  claude = (await owner.post('/api/claude', { op: 'create', name: 'Laptop', write: true })).token
  maja = person(one)
  await maja.post('/api/login', { username: 'maja', password: 'maja-pass-1' })
  await maja.write('My notes/Diary.md', 'only for me\n')
  await maja.post('/api/comments', { path: 'Trips/Plan.md', op: 'new', quote: 'Second', text: 'Which week?' })
})
after(() => { running.forEach(p => p.kill()); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })

test('a copy taken while Burrow runs answers just as the original did', async () => {
  was = { owner: await answers(owner, OWNER), maja: await answers(maja, MAJA) }
  for (const [u, [status]] of [...Object.entries(was.owner), ...Object.entries(was.maja)]) assert.equal(status, 200, u)
  copy(A, B)
  await one.stop()
  const two = await serve(B)
  for (const who of [owner, maja]) who.server = two // the same cookies: nobody has to log in again
  assert.deepEqual(await answers(owner, OWNER), was.owner)
  assert.deepEqual(await answers(maja, MAJA), was.maja)
  assert.equal(fs.statSync(path.join(B, 'Æbler og pærer.md')).mtime.getUTCFullYear(), 2024)
})

test('the restored passwords, links and connections work', async () => {
  const two = owner.server, again = person(two)
  await again.post('/api/login', { password: fs.readFileSync(path.join(B, '.burrow/password'), 'utf8') })
  assert.equal((await person(two).raw('POST', '/api/login', { password: 'wrong' })).status, 401)
  await person(two).post('/api/login', { username: 'maja', password: 'maja-pass-1' })

  const visitor = person(two); visitor.headers['x-burrow-share'] = link
  assert.equal((await visitor.raw('GET', '/api/note?path=Trips%2FPlan.md')).ok, false, 'still asks for the password')
  await visitor.post('/api/share-unlock', { password: 'link-pass' })
  assert.match((await visitor.get('/api/tree')).map(n => n.name).join(), /Plan/)

  assert.equal((await owner.raw('GET', '/api/note?path=Locked%2FSecret.md')).ok, false, 'still locked')
  await owner.post('/api/unlock', { path: 'Locked', password: 'folder-pass' })
  assert.equal((await owner.get('/api/note?path=Locked%2FSecret.md')).content, 'hidden\n')

  const mcp = person(two); mcp.headers = { authorization: 'Bearer ' + claude, accept: 'application/json, text/event-stream' }
  assert.equal((await mcp.raw('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 200)
})

test('history, trash, files and saving work on the restored server', async () => {
  const [v] = await owner.get('/api/history?path=Trips%2FPlan.md')
  const { version } = await owner.get('/api/note?path=Trips%2FPlan.md')
  await owner.post('/api/history/restore', { path: 'Trips/Plan.md', id: v.id, version })
  assert.equal(fs.readFileSync(path.join(B, 'Trips/Plan.md'), 'utf8'), 'First text\n')
  await owner.post('/api/trash/restore', { id: (await owner.get('/api/trash')).items[0].id })
  assert.equal(fs.readFileSync(path.join(B, 'Gone.md'), 'utf8'), 'thrown away\n')
  assert.deepEqual(Buffer.from(await (await owner.raw('GET', '/api/file?path=Trips%2Fmap.png')).arrayBuffer()), PNG)
  await maja.write('My notes/Diary.md', 'still mine\n')
  assert.equal(fs.readFileSync(path.join(A, 'Trips/Plan.md'), 'utf8').includes('Second'), true, 'the first folder is left alone')
})

test('copied in the middle of saving, every page is whole', async () => {
  const text = n => `start ${n}\n` + `${n} `.repeat(20000) + `\nend ${n}\n`, C = path.join(tmp, 'busy')
  for (let i = 0; i < 6; i++) await owner.write(`Busy ${i}.md`, text(0))
  let saving = true, n = 0
  const saves = (async () => { while (saving) { n++; await Promise.all([0, 1, 2, 3, 4, 5].map(i => owner.write(`Busy ${i}.md`, text(n)))) } })()
  fs.mkdirSync(C)
  await sleep(100)
  await new Promise(r => execFile('sh', ['-c', 'tar -cf - -C "$1" . 2>/dev/null | tar -xpf - -C "$2"', 'sh', B, C], r))
  saving = false; await saves
  assert.ok(n > 1)
  owner.server = await serve(C)
  for (let i = 0; i < 6; i++) {
    const { content } = await owner.get(`/api/note?path=Busy%20${i}.md`)
    assert.equal(content, text(/^start (\d+)/.exec(content)?.[1]), `Busy ${i}.md`)
  }
  assert.equal((await owner.get('/api/users')).users.length, 1)
})

test('the copy Burrow makes itself, restored with tar, answers just as the original did', async () => {
  const from = path.join(tmp, 'busy'), dir = path.join(tmp, 'copies'), to = path.join(tmp, 'unpacked'), env = { BURROW_BACKUP_DIR: dir }
  await owner.server.stop()
  owner.server = maja.server = await serve(from, env)
  const last = async () => { for (;;) { const b = await owner.get('/api/backup'); if (!b.running) return b; await sleep(50) } }
  // the folder isn't there yet: Settings says so, and the inbox
  for (let i = 0; i < 100 && !(await last()).error; i++) await sleep(50)
  assert.match((await last()).error, /doesn’t exist/)
  assert.deepEqual((await owner.get('/api/inbox')).items.filter(n => n.kind === 'backup').length, 1)
  assert.equal((await maja.raw('GET', '/api/backup')).status, 403)
  assert.equal((await maja.raw('POST', '/api/backup')).status, 403)

  fs.mkdirSync(dir)
  was = { owner: await answers(owner, OWNER), maja: await answers(maja, MAJA) }
  await owner.post('/api/backup')
  const b = await last()
  assert.deepEqual([b.error, b.count], [null, 1])
  const [file] = fs.readdirSync(dir)
  assert.equal(fs.statSync(path.join(dir, file)).size, b.last.size)
  await owner.server.stop()
  fs.mkdirSync(to); execFileSync('tar', ['-xzpf', path.join(dir, file), '-C', to])
  owner.server = maja.server = await serve(path.join(to, 'notes'), env)
  await sleep(300)
  assert.equal(fs.readdirSync(dir).length, 1, 'a restart makes no second one the same day')
  const same = a => JSON.parse(JSON.stringify(a).replaceAll('FOLDER/notes', 'FOLDER'))
  assert.deepEqual(same(await answers(owner, OWNER)), same(was.owner))
  assert.deepEqual(same(await answers(maja, MAJA)), same(was.maja))
})
