// node tests/server/private.test.mjs: what isn't shared stays unseen: through links, accounts, connected Burrows
// and Claude's tools. Each private thing holds a word of its own (zebra-…) that no answer may contain.
// Needs a built burrow (or BURROW_BIN).
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.join(import.meta.dirname, '../..')
const BIN = process.env.BURROW_BIN || path.join(process.env.CARGO_TARGET_DIR || path.join(ROOT, 'target'), 'debug/burrow')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burrow-private-'))
const running = [], PW = 'a-long-password'
const enc = encodeURIComponent
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)) }) })
const until = async (f, what) => { for (let i = 0; i < 100; i++) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 30)) } assert.fail('waited for ' + what) }

async function burrow(name, files) {
  const dir = path.join(tmp, name), port = await freePort(), url = 'http://127.0.0.1:' + port
  const put = (p, text) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text) }
  fs.mkdirSync(dir)
  for (const [p, text] of Object.entries(files)) put(p, text)
  const server = spawn(BIN, { env: { PATH: process.env.PATH, BURROW_NOTES_DIR: dir, BURROW_ADDR: '127.0.0.1:' + port, BURROW_PASSWORD: PW, BURROW_BACKUP_DIR: 'off', BURROW_FED_LOOPBACK: '1', TZ: 'UTC' }, stdio: ['ignore', 'ignore', 'inherit'] })
  running.push(server)
  await until(() => fetch(url + '/healthz').then(r => r.ok, () => false), name)
  const visitor = (cookie = '', headers = {}) => {
    const raw = async (method, u, body) => {
      const r = await fetch(url + u, { method, headers: { cookie, 'x-requested-with': 'burrow', ...(body && { 'content-type': 'application/json' }), ...headers }, body: body && JSON.stringify(body) })
      return { status: r.status, text: await r.text(), cookies: r.headers.getSetCookie().map(c => c.split(';')[0]) }
    }
    const ask = async (method, u, body) => { const r = await raw(method, u, body); assert.ok(r.status < 300, `${method} ${u}: ${r.status} ${r.text}`); return r.text ? JSON.parse(r.text) : null }
    return { cookie, raw, ask, get: u => ask('GET', u), post: (u, b) => ask('POST', u, b), also: c => visitor([cookie, ...c].join('; '), headers),
      edit: async (p, content) => ask('PUT', '/api/note', { path: p, content, version: (await ask('GET', '/api/note?path=' + enc(p))).version }) }
  }
  const login = async username => { const r = await visitor().raw('POST', '/api/login', { username, password: PW }); assert.equal(r.status, 200, r.text); return visitor(r.cookies.join('; ')) }
  const owner = await login('')
  await owner.post('/api/me', { name, username: name.toLowerCase(), current_password: PW })
  return { url, dir, put, stop: () => server.kill(), owner, login, link: token => visitor('', { 'x-burrow-share': token }),
    user: async username => { await owner.post('/api/users', { username, name: username, password: PW }); return login(username) } }
}
/** Claude, connected to an account: claude(tool, args) -> its whole answer */
async function claude(server, me, write = true) {
  const { token } = await me.post('/api/claude', { op: 'create', name: 'Test', write })
  return async (name, args = {}) => (await fetch(server.url + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).text()
}
const lock = (me, p) => me.post('/api/lock', { path: p, password: 'open-sesame' })
const remotes = me => me.get('/api/remote')

let anna, bo
before(async () => {
  anna = await burrow('Anna', { 'Welcome.md': 'hi' })
  bo = await burrow('Bo', { 'Mine.md': 'mine' })
  const { invite } = await anna.owner.post('/api/fed', { op: 'invite', url: anna.url })
  await bo.owner.post('/api/fed', { op: 'join', invite, url: bo.url })
})
after(() => { for (const p of running) p.kill(); fs.rmSync(tmp, { recursive: true, force: true }) })

test('a link one person on a connected Burrow added is theirs alone there', async () => {
  anna.put('Trip/Rome.md', 'rome')
  anna.put('Later.md', 'zebra-later')
  const cleo = await bo.user('cleo'), dan = await bo.user('dan')
  const { token } = await anna.owner.post('/api/shares', { path: 'Trip', perm: 'edit' }), url = `${anna.url}/s/${token}`
  await cleo.post('/api/remote', { op: 'add', url })
  assert.equal((await dan.raw('POST', '/api/remote', { op: 'add', url })).status, 409)
  // what Anna shares with Cleo later goes to her
  const peer = (await anna.owner.get('/api/fed')).peers[0].id
  await anna.owner.post('/api/shares', { to_remote: { peer, username: 'cleo' }, perm: 'read', items: [{ path: 'Later.md' }] })
  const [r] = await remotes(cleo)
  assert.match((await cleo.raw('GET', `/api/remote/${r.id}/note?path=Later.md`)).text, /zebra-later/)
  assert.deepEqual(await remotes(dan), [])
})

test('a share with someone on a connected Burrow follows the account, not the username', async () => {
  anna.put('Old.md', 'zebra-old')
  anna.put('New.md', 'for the new one')
  const peer = (await anna.owner.get('/api/fed')).peers[0].id
  const share = p => anna.owner.post('/api/shares', { to_remote: { peer, username: 'eve' }, name: 'Eve', perm: 'read', items: [{ path: p }] })
  const eve = await bo.user('eve')
  await share('Old.md')
  await eve.post('/api/me', { username: 'eve2', current_password: PW })
  const second = await bo.user('eve')
  await share('New.md')
  const read = async (me, p) => { const l = await remotes(me); assert.equal(l.length, 1); return (await me.raw('GET', `/api/remote/${l[0].id}/note?path=${p}`)).status }
  assert.equal(await read(second, 'New.md'), 200)
  assert.equal(await read(second, 'Old.md'), 404)
  assert.equal(await read(eve, 'Old.md'), 200)
  assert.equal(await read(eve, 'New.md'), 404)
})

test('sharing more with someone whose Burrow is away shares nothing more', async () => {
  anna.put('First.md', 'first')
  anna.put('Second.md', 'zebra-second')
  const away = await burrow('Away', {}), una = await away.user('una')
  const { invite } = await anna.owner.post('/api/fed', { op: 'invite', url: anna.url })
  await away.owner.post('/api/fed', { op: 'join', invite, url: away.url })
  const peer = (await anna.owner.get('/api/fed')).peers.find(p => p.name === 'Away').id
  const share = p => anna.owner.raw('POST', '/api/shares', { to_remote: { peer, username: 'una' }, perm: 'read', items: [{ path: p }] })
  assert.equal((await share('First.md')).status, 200)
  const [r] = await remotes(una)
  assert.equal((await una.raw('GET', `/api/remote/${r.id}/note?path=First.md`)).status, 200)
  away.stop()
  assert.equal((await share('Second.md')).status, 502)
  const mine = (await anna.owner.get('/api/shares')).filter(s => s.to?.username === 'una')
  assert.deepEqual(mine.map(s => s.items.map(i => i.path)), [['First.md']])
})

test('a deleted account takes its shares from other Burrows with it', async () => {
  const vic = await bo.user('vic'), peer = (await anna.owner.get('/api/fed')).peers[0].id
  anna.put('Vic.md', 'zebra-vic')
  const share = p => anna.owner.post('/api/shares', { to_remote: { peer, username: 'vic' }, perm: 'read', items: [{ path: p }] })
  await share('Vic.md')
  const { users } = await bo.owner.get('/api/users').then(u => ({ users: Array.isArray(u) ? u : u.users }))
  await bo.owner.post('/api/users/delete', { id: users.find(u => u.username === 'vic').id })
  const next = await bo.user('vic')
  assert.deepEqual(await remotes(next), [])
  await share('Welcome.md')
  const [r] = await remotes(next)
  assert.equal((await next.raw('GET', `/api/remote/${r.id}/note?path=Welcome.md`)).status, 200)
  assert.equal((await next.raw('GET', `/api/remote/${r.id}/note?path=Vic.md`)).status, 404)
  assert.equal((await vic.raw('GET', '/api/remote')).status, 401)
})

test('pictures on a single page shared from another Burrow show, and are sent once', async () => {
  anna.put('Pics/dot.png', 'not really a picture')
  anna.put('Pics/Album.md', '![[dot.png]]')
  const wes = await bo.user('wes'), { token } = await anna.owner.post('/api/shares', { path: 'Pics/Album.md', perm: 'read' })
  const { id } = await wes.post('/api/remote', { op: 'add', url: `${anna.url}/s/${token}` })
  const u = `${bo.url}/api/remote/${id}/file?ref=dot.png&t=wiki&page=Album.md`
  const r = await fetch(u, { headers: { cookie: wes.cookie } })
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('content-type'), 'image/png')
  assert.match(r.headers.get('content-disposition'), /^inline/)
  const again = await fetch(u, { headers: { cookie: wes.cookie, 'if-none-match': r.headers.get('etag') } })
  assert.equal(again.status, 304)
  assert.equal(again.headers.get('content-type'), 'image/png')
})

test('a share with a person on a connected Burrow never becomes an open link', async () => {
  anna.put('Only.md', 'zebra-only')
  const peer = (await anna.owner.get('/api/fed')).peers[0].id
  await bo.user('finn')
  const { token } = await anna.owner.post('/api/shares', { to_remote: { peer, username: 'finn' }, perm: 'read', items: [{ path: 'Only.md' }] })
  await anna.owner.raw('POST', '/api/shares/update', { token, release: true })
  assert.doesNotMatch((await anna.link(token).raw('GET', '/api/note?path=Only.md')).text, /zebra/)
})

test('a shared page shows nothing from a password-locked folder', async () => {
  anna.put('Safe/scan.txt', 'zebra-scan')
  anna.put('Safe/Safe.base', 'views:\n  - type: table\n    name: zebra-view\n')
  anna.put('Letter.md', '![[scan.txt]] ![[Safe.base]]')
  await lock(anna.owner, 'Safe')
  const { token } = await anna.owner.post('/api/shares', { path: 'Letter.md', perm: 'read' }), v = anna.link(token)
  for (const u of ['/api/file?ref=scan.txt&t=wiki', '/api/base-rows?ref=Safe.base&view=0']) {
    const r = await v.raw('GET', u)
    assert.equal(r.status, 404, u)
  }
  for (const r of await v.get('/api/refs?path=Letter.md')) assert.deepEqual([r.kind, r.url, r.size], ['missing', null, null])
})

test('a link to a page outside the share looks like a link to nothing', async () => {
  anna.put('Secret plans/Merger.md', 'zebra-merger')
  anna.put('Club/Notes.md', '[[Merger]] [[Nothing]] [x](../Secret%20plans/Merger.md) [y](../Secret%20plans/None.md)')
  await anna.user('gus')
  await anna.owner.post('/api/shares', { to_username: 'gus', perm: 'edit', items: [{ path: 'Club' }] })
  const gus = await anna.login('gus')
  const refs = (await gus.get('/api/refs?path=Club%2FNotes.md')).map(({ raw, name, ...r }) => r)
  assert.deepEqual(refs[0], refs[1])
  assert.deepEqual(refs[2], refs[3])
})

test('a table someone else can change lists only what they can see', async () => {
  anna.put('Board/Agenda.md', '![[All.base]]')
  anna.put('Pay/Raise.md', '---\namount: zebra-raise\n---\n')
  const { token } = await anna.owner.post('/api/shares', { name: 'Hal', perm: 'edit', items: [{ path: 'Board' }, { path: 'Board/Agenda.md' }] })
  const hal = await anna.user('hal')
  await hal.post('/api/links/claim', { token })
  await hal.ask('PUT', '/api/text', { path: 'Board/All.base', content: 'views:\n  - type: table\n    order: [file.name, amount]\n' })
  const r = await hal.raw('GET', '/api/base-rows?ref=All.base&view=0&page=Agenda.md')
  assert.equal(r.status, 200, r.text)
  assert.match(r.text, /Agenda\.md/)
  assert.doesNotMatch(r.text, /zebra|Raise/)
})

test('a mention inside a password-locked folder tells nobody what it says', async () => {
  anna.put('Crew/Locker/Plan.md', 'x')
  anna.put('Crew/Open.md', 'x')
  const ivy = await anna.user('ivy'), jon = await bo.user('jon'), peer = (await anna.owner.get('/api/fed')).peers[0].id
  await anna.owner.post('/api/shares', { to_username: 'ivy', perm: 'read', items: [{ path: 'Crew' }] })
  await anna.owner.post('/api/shares', { to_remote: { peer, username: 'jon' }, perm: 'read', items: [{ path: 'Crew' }] })
  await lock(anna.owner, 'Crew/Locker')
  const opened = anna.owner.also((await anna.owner.raw('POST', '/api/unlock', { path: 'Crew/Locker', password: 'open-sesame' })).cookies)
  await opened.edit('Crew/Locker/Plan.md', 'x\n\n@ivy @jon zebra-mention')
  await opened.post('/api/comments', { path: 'Crew/Locker/Plan.md', op: 'new', quote: 'x', text: '@ivy @jon zebra-comment' })
  await opened.edit('Crew/Open.md', 'x\n\n@ivy @jon hello')
  const inbox = me => until(async () => { const t = JSON.stringify(await me.get('/api/inbox')); return /hello/.test(t) && t }, 'the open mention')
  assert.doesNotMatch(await inbox(ivy), /zebra/)
  assert.doesNotMatch(await inbox(jon), /zebra/)
})

test('changing pages names nothing locked, and nobody’s username', async () => {
  anna.put('Team/A.md', '# Head')
  anna.put('Team/Shut/Zebra.md', '[[A]] [[A#Head]]')
  await anna.owner.post('/api/shares', { to_username: 'ivy', perm: 'edit', items: [{ path: 'Team' }] })
  await lock(anna.owner, 'Team/Shut')
  const ivy = await anna.login('ivy')
  assert.doesNotMatch((await ivy.raw('POST', '/api/heading-renamed', { path: 'Team/A.md', from: 'Head', to: 'Top' })).text, /Zebra/)
  assert.doesNotMatch((await ivy.raw('POST', '/api/move', { from: 'Team/A.md', to: 'Team/B.md' })).text, /Zebra/)
  const say = username => ivy.raw('POST', '/api/mention', { path: 'Team/B.md', username }).then(r => [r.status, r.text])
  assert.deepEqual(await say('gus'), await say('nobody-here'))
})

test('versions from before a folder was shared stay with its owner', async () => {
  const [mia, ned] = [await anna.user('mia'), await bo.user('ned')], peer = (await anna.owner.get('/api/fed')).peers[0].id
  const versions = async (me, p, at = '/api') => Promise.all((await me.get(`${at}/history?path=${enc(p)}`)).map(async v => [v.id, (await me.get(`${at}/history/version?path=${enc(p)}&id=${v.id}`)).content]))
  const texts = async (...a) => (await versions(...a)).map(v => v[1])
  anna.put('Shop/Plan.md', 'zebra-first')
  await anna.owner.edit('Shop/Plan.md', 'as shared')
  await anna.owner.post('/api/shares', { to_username: 'mia', perm: 'edit', items: [{ path: 'Shop' }] })
  await anna.owner.post('/api/shares', { to_remote: { peer, username: 'ned' }, perm: 'edit', items: [{ path: 'Shop' }] })
  const [r] = await remotes(ned), there = '/api/remote/' + r.id
  assert.deepEqual([await texts(mia, 'Shop/Plan.md'), await texts(ned, 'Shop/Plan.md', there)], [[], []])
  await mia.edit('Shop/Plan.md', 'by mia')
  await anna.owner.edit('Shop/Plan.md', 'by anna')
  for (const l of [await texts(mia, 'Shop/Plan.md'), await texts(ned, 'Shop/Plan.md', there)]) assert.deepEqual(l, ['by mia', 'as shared'])
  const all = await versions(anna.owner, 'Shop/Plan.md'), old = all.at(-1)[0]
  assert.equal(all.length, 3)
  // nor by its id, to read or restore, or through Claude
  const ask = await claude(anna, mia), { version } = await mia.get('/api/note?path=Shop%2FPlan.md')
  assert.equal((await mia.raw('GET', `/api/history/version?path=Shop%2FPlan.md&id=${old}`)).status, 404)
  assert.equal((await mia.raw('POST', '/api/history/restore', { path: 'Shop/Plan.md', id: old, version })).status, 404)
  assert.doesNotMatch(await ask('list_versions', { path: 'Shop/Plan.md' }), new RegExp(old))
  for (const t of ['read_version', 'restore_version']) assert.match(await ask(t, { path: 'Shop/Plan.md', version: old }), /has no version/)
  // a page, or a folder of them, that moves in later: from then on
  for (const p of ['Own/Idea.md', 'Own/Sub/Deep.md']) { anna.put(p, 'zebra-own'); await anna.owner.edit(p, 'moved') }
  await anna.owner.post('/api/move', { from: 'Own/Idea.md', to: 'Shop/Idea.md' })
  await anna.owner.post('/api/move', { from: 'Own/Sub', to: 'Shop/Sub' })
  await anna.owner.post('/api/move', { from: 'Shop/Sub/Deep.md', to: 'Shop/Deep.md' })
  for (const p of ['Shop/Idea.md', 'Shop/Deep.md']) {
    assert.deepEqual(await texts(mia, p), [])
    await mia.edit(p, 'more')
    assert.deepEqual(await texts(mia, p), ['moved'])
    assert.deepEqual(await texts(anna.owner, p), ['moved', 'zebra-own'])
  }
})

test('Claude sees what its account sees, and nothing locked', async () => {
  anna.put('Boss/Pay.md', '---\nstatus: zebra-status\n---\n- [ ] zebra-task 📅 2026-01-01\n\n[[Shared]] #zebra-tag')
  anna.put('Boss/scan.txt', 'zebra-file')
  anna.put('Work/Shared.md', '[[Pay]] [[Vault note]]')
  anna.put('Work/Work.base', 'views:\n  - type: table\n    name: All\n    order: [file.name, status]\n')
  anna.put('Work/Vault/Vault note.md', '---\nstatus: zebra-locked\n---\n- [ ] zebra-task 📅 2026-01-01\n\n[[Shared]]')
  anna.put('Work/Vault/Vault.base', 'views:\n  - type: table\n    name: zebra-view\n')
  anna.put('Work/Vault/pic.txt', 'zebra-pic')
  await anna.owner.edit('Work/Vault/Vault note.md', '---\nstatus: zebra-locked\n---\n- [ ] zebra-task 📅 2026-01-01\n\n[[Shared]] zebra-second')
  await lock(anna.owner, 'Work/Vault')
  const kay = await anna.user('kay'), leo = await anna.user('leo')
  await leo.post('/api/note', { path: 'My notes/Diary.md' })
  await leo.edit('My notes/Diary.md', 'zebra-diary')
  await anna.owner.post('/api/shares', { to_username: 'kay', perm: 'edit', items: [{ path: 'Work' }] })
  const everything = async (ask, paths) => {
    const out = []
    const say = async (...a) => out.push([JSON.stringify(a), await ask(...a)])
    for (const [t, a] of [['search_notes', { query: 'zebra' }], ['search_notes', { query: 'tag:zebra-tag' }], ['list_notes'], ['recent_notes', { limit: 200 }], ['list_tasks'], ['query_database', { database: 'Work' }], ['query_database', { database: 'Work', filter: 'true' }], ['query_database', { database: 'Work', filter: 'status.contains("zebra-l")' }], ['backlinks', { path: 'Work/Shared.md' }]]) await say(t, a)
    for (const p of paths) {
      const dir = path.dirname(p)
      for (const t of ['read_note', 'read_comments', 'list_versions', 'backlinks', 'read_file']) await say(t, { path: p })
      await say('read_file', { path: p, download: true })
      for (const t of ['list_notes', 'recent_notes', 'list_tasks']) await say(t, { folder: dir })
      await say('query_database', { database: dir })
      await say('append_to_note', { path: p, text: 'x' })
      await say('edit_note', { path: p, old_text: 'status', new_text: 'x' })
      await say('set_properties', { path: p, properties: { a: 1 } })
      await say('move_page', { from: p, to: 'Work/Taken.md' })
      await say('move_page', { from: dir, to: 'Work/Taken' })
      await say('create_note', { path: 'Work/T.md', template: p })
      await say('trash_page', { path: p })
      await say('add_comment', { path: p, quote: 'zebra', text: 'x' })
      await say('rename_property', { database: dir, from: 'status', to: 'x' })
    }
    // the calls themselves say zebra: only what comes back counts
    for (const [call, answer] of out) assert.doesNotMatch(answer.replaceAll('Nothing matches \\"zebra\\"', '').replaceAll('Nothing matches \\"tag:zebra-tag\\"', ''), /zebra|curl/, call)
  }
  const locked = ['Work/Vault/Vault note.md', 'Work/Vault/pic.txt', 'Work/Vault/Vault.base']
  await everything(await claude(anna, kay), [...locked, 'Boss/Pay.md', 'Boss/scan.txt', '../Boss/Pay.md', 'Work/../Boss/Pay.md', '.burrow/spaces/x/Diary.md', '.burrow/shares.json', 'My notes/../../Boss/Pay.md'])
  const mine = await claude(anna, anna.owner)
  for (const p of locked) for (const t of ['read_note', 'read_file', 'list_versions', 'backlinks']) assert.doesNotMatch(await mine(t, { path: p }), /zebra|curl/, `${t} ${p}`)
  assert.doesNotMatch(await mine('query_database', { database: 'Work', filter: 'true' }), /zebra-locked/)
  assert.doesNotMatch(await mine('search_notes', { query: 'zebra-second' }), /Vault/)
  assert.doesNotMatch(await mine('search_notes', { query: 'zebra-diary' }), /Diary/)
  assert.equal(fs.readFileSync(path.join(anna.dir, 'Boss/Pay.md'), 'utf8').includes('zebra-status'), true)
  assert.match(fs.readFileSync(path.join(anna.dir, 'Work/Vault/Vault note.md'), 'utf8'), /zebra-second$/)
})

test('a Claude connection stops with its token, and reads only when told to', async () => {
  const kim = await anna.user('kim'), reader = await claude(anna, kim, false)
  for (const t of ['create_note', 'append_to_note', 'add_file', 'move_page', 'trash_page', 'create_notes']) assert.match(await reader(t, { path: 'My notes/A.md' }), /Unknown tool/)
  const { conns: [c] } = await kim.get('/api/claude')
  await kim.post('/api/claude', { op: 'revoke', id: c.id })
  assert.match(await reader('list_notes'), /wrong or was revoked/)
})
