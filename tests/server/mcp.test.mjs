// node tests/server/mcp.test.mjs: the tools as Claude calls them, over /mcp. Needs a built burrow (or BURROW_BIN).
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { computeUpdates, parseBase, runView, toNotes } from '../../web/bases.js'

const ROOT = path.join(import.meta.dirname, '../..')
const BIN = process.env.BURROW_BIN || path.join(process.env.CARGO_TARGET_DIR || path.join(ROOT, 'target'), 'debug/burrow')
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'burrow-mcp-'))
const put = (p, text, day) => {
  const abs = path.join(DIR, p)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text)
  if (day) fs.utimesSync(abs, new Date(day), new Date(day))
}
const read = p => fs.readFileSync(path.join(DIR, p), 'utf8')
const base = (folder, rest) => `filters:\n  and:\n    - file.inFolder("${folder}")\n${rest}`

let server, url, claude
async function login(body) {
  const r = await fetch(url + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.ok(r.ok, 'signed in')
  const cookie = r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  return async (method, u, body) => {
    const r = await fetch(url + u, { method, headers: { cookie, 'x-requested-with': 'burrow', 'content-type': 'application/json' }, body: body && JSON.stringify(body) }), t = await r.text()
    assert.ok(r.ok, `${method} ${u}: ${r.status} ${t}`)
    return t ? JSON.parse(t) : null
  }
}
/** a connection's tools: claude.query_database({...}) -> its text (.fails(name, args): the text of a failure) */
async function connect(me, body = {}) {
  const { token } = await me('POST', '/api/claude', { op: 'create', name: 'Test', write: true, ...body })
  const rpc = async (method, params) => {
    const r = await fetch(url + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    return r.json()
  }
  const run = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); return r.error ? { isError: true, text: r.error.message } : { ...r.result, text: r.result.content[0].text } }
  return new Proxy({ rpc, fails: async (name, args) => { const r = await run(name, args); assert.ok(r.isError, `${name} should fail: ${r.text}`); return r.text } }, {
    get: (o, name) => o[name] ?? (name === 'then' ? undefined : async (args = {}) => { const r = await run(name, args); assert.ok(!r.isError, `${name}: ${r.text}`); return r.text }),
  })
}
/** the names of a table's rows, in order */
const rows = text => [...text.matchAll(/^- (?:.*\/)?([^/\n]+?)\.md/gm)].map(m => m[1])

before(async () => {
  const port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)) }) })
  url = 'http://127.0.0.1:' + port
  server = spawn(BIN, { env: { PATH: process.env.PATH, BURROW_NOTES_DIR: DIR, BURROW_ADDR: '127.0.0.1:' + port, BURROW_PASSWORD: 'owner-pass-1', BURROW_BACKUP_DIR: 'off', TZ: 'UTC' }, stdio: ['ignore', 'ignore', 'inherit'] })
  for (let i = 0; i < 100; i++) { if (await fetch(url + '/healthz').then(r => r.ok, () => false)) break; await new Promise(r => setTimeout(r, 50)) }
  claude = await connect(await login({ password: 'owner-pass-1' }))
})
after(() => { server.kill(); fs.rmSync(DIR, { recursive: true, force: true }) })

test('a view sorted by a formula or a file date is in that order', async () => {
  const view = (name, property, direction) => `  - type: table\n    name: ${name}\n    order: [file.name, price, qty]\n    sort:\n      - property: ${property}\n        direction: ${direction}\n`
  put('Shop/Shop.base', base('Shop', `formulas:\n  total: price * qty\n  left: (due - today()).days\n  bad: nope(price)\nviews:\n${view('Total', 'formula.total', 'DESC')}${view('Due', 'formula.left', 'ASC')}${view('Changed', 'file.mtime', 'DESC')}${view('Bad', 'formula.bad', 'ASC')}`))
  put('Shop/A.md', '---\nprice: 10\nqty: 1\ndue: 2026-03-01\n---\n', '2026-01-02')
  put('Shop/B.md', '---\nprice: 2\nqty: 50\ndue: 2026-01-01\n---\n', '2026-01-03')
  put('Shop/C.md', '---\nprice: 4\nqty: 5\n---\n', '2026-01-01')
  const q = view => claude.query_database({ database: 'Shop', view })
  assert.deepEqual(rows(await q('Total')), ['B', 'C', 'A'])
  assert.deepEqual(rows(await q('Due')), ['B', 'A', 'C'], 'an empty one last')
  assert.deepEqual(rows(await q('Changed')), ['B', 'A', 'C'])
  assert.match(await q('Bad'), /Unknown function "nope\(\)"/)
  assert.doesNotMatch(await q('Total'), /nope/)
})

test('a sorted column may hold any text', async () => {
  put('Words/Words.base', base('Words', 'views:\n  - type: table\n    name: A\n    sort:\n      - property: word\n        direction: ASC\n'))
  Object.entries({ 1: 'Zebra', 2: 'ærø', 3: 'Apple', 4: 'item 10', 5: 'item 9', 6: '"#1: (best)"', 7: 'Århus' }).forEach(([n, w]) => put(`Words/${n}.md`, `---\nword: ${w}\n---\n`))
  assert.deepEqual(rows(await claude.query_database({ database: 'Words' })), ['6', '3', '5', '4', '1', '2', '7'])
})

test('formulas show as columns and work in filters, also over a relation', async () => {
  put('Work/Work.base', base('Work', `formulas:\n  late: if(due < today(), "late", "on time")\n  hours: list(tasks).map(value.asFile().properties.hours).reduce(acc + value, 0)\nviews:\n  - type: table\n    name: All\n    order: [file.name, client, formula.late, formula.hours, file.mtime]\n  - type: table\n    name: Late\n    filters: formula.late == "late"\n  - type: table\n    name: Broken\n    filters: 'client == '\n`))
  put('Work/One.md', '---\nclient: Ann\ndue: 2020-01-01\ntasks: ["[[Dig]]", "[[Fill]]"]\n---\n')
  put('Work/Two.md', '---\nclient: Bo\ndue: 2999-01-01\n---\n')
  put('Tasks/Dig.md', '---\nhours: 2\n---\n')
  put('Tasks/Fill.md', '---\nhours: 1.5\n---\n')
  const all = await claude.query_database({ database: 'Work' })
  assert.match(all, /Columns: client, formula\.late, formula\.hours, file\.mtime\./)
  assert.match(all, /One\.md — client: Ann; .*formula\.late: late; formula\.hours: 3\.5; file\.mtime: \d{4}-\d\d-\d\d \d\d:\d\d/)
  assert.match(all, /Two\.md — .*formula\.late: on time/)
  assert.deepEqual(rows(await claude.query_database({ database: 'Work', view: 'Late' })), ['One'])
  assert.match(await claude.query_database({ database: 'Work', view: 'Broken' }), /problems[^]*filter "client == "/)
})

test("a view's row limit holds, and an unknown view is an error", async () => {
  put('Top/Top.base', base('Top', 'views:\n  - type: table\n    name: All\n  - type: table\n    name: Best two\n    limit: 2\n    sort:\n      - property: score\n        direction: DESC\n'))
  for (const n of [1, 2, 3, 4]) put(`Top/N${n}.md`, `---\nscore: ${n}\n---\n`)
  const best = await claude.query_database({ database: 'Top', view: 'best two' })
  assert.deepEqual(rows(best), ['N4', 'N3'])
  assert.match(best, /4 rows\. The view shows only the first 2\./)
  assert.equal(rows(await claude.query_database({ database: 'Top' })).length, 4)
  assert.match(await claude.fails('query_database', { database: 'Top', view: 'Best 2' }), /no view "Best 2"\. Its views: All, Best two\./)
})

test("a member's own database and links work as the owner's do", async () => {
  const owner = await login({ password: 'owner-pass-1' })
  await owner('POST', '/api/users', { username: 'maja', name: 'Maja', password: 'maja-pass-1' })
  put('Private/Log.md', 'the owner saw [[Alien]]\n')
  const me = await login({ username: 'maja', password: 'maja-pass-1' }), maja = await connect(me)
  await maja.create_database({ folder: 'My notes/Films', columns: ['year'] })
  await maja.create_note({ path: 'My notes/Films/Alien.md', content: '---\nyear: 1979\nby: "[[Scott]]"\n---\n' })
  await maja.create_note({ path: 'My notes/Scott.md', content: 'A director.' })
  await maja.create_note({ path: 'My notes/Log.md', content: 'saw [[Alien]]' })
  assert.match(await maja.query_database({ database: 'My notes/Films' }), /1 row[^]*- My notes\/Films\/Alien\.md — year: 1979; by: Scott/)
  assert.match(await maja.backlinks({ path: 'My notes/Films/Alien.md' }), /^1 page links to [^]*- My notes\/Log\.md$/)
  assert.match(await maja.backlinks({ path: 'My notes/Scott.md' }), /- My notes\/Films\/Alien\.md/)
  // a page they share shows its table to visitors
  await maja.create_note({ path: 'My notes/Page.md', content: '![[Films.base]]' })
  const { token } = await me('POST', '/api/shares', { path: 'My notes/Page.md', perm: 'read' })
  const shared = await (await fetch(`${url}/api/base-rows?ref=Films.base&s=${token}`)).json()
  assert.deepEqual(shared.rows.map(r => [r.name, r.fm]), [['Alien.md', 'year: 1979\n']])
  // nothing of a member's own shows for the owner
  assert.doesNotMatch(await claude.search_notes({ query: 'saw' }), /My notes|spaces/)
})

test('nothing in a password-locked folder shows, not even as a row or a link', async () => {
  const owner = await login({ password: 'owner-pass-1' })
  put('People.base', 'filters:\n  and:\n    - file.hasTag("person")\nviews:\n  - type: table\n    name: All\n')
  put('Open/Ann.md', '---\ntags: [person]\n---\nknows [[Eve]]\n')
  put('Vault/Eve.md', '---\ntags: [person]\n---\nknows [[Ann]]\n')
  assert.deepEqual(rows(await claude.query_database({ database: 'People.base' })).sort(), ['Ann', 'Eve'])
  await owner('POST', '/api/lock', { path: 'Vault', password: 'vault-pass-1' })
  assert.deepEqual(rows(await claude.query_database({ database: 'People.base' })), ['Ann'])
  assert.match(await claude.backlinks({ path: 'Open/Ann.md' }), /No page links/)
  assert.match(await claude.fails('read_note', { path: 'Vault/Eve.md' }), /password-locked/)
})

test('a page from a template takes properties given with its text', async () => {
  put('Books/Books.base', base('Books', 'views:\n  - type: table\n    name: All\n'))
  put('Books/Templates/Book.md', '---\nstatus: To read\nrating:\nadded: {{date}}\n---\n## Notes\n')
  await claude.create_note({ path: 'Books/Solaris.md', template: 'Book', content: '---\nstatus: Reading\nauthor: Lem\n---\nStrange ocean.' })
  assert.match(read('Books/Solaris.md'), /^---\nstatus: Reading\nrating:\nadded: \d{4}-\d\d-\d\d\nauthor: Lem\n---\n## Notes\n\nStrange ocean\.\n$/)
  await claude.create_note({ path: 'Books/Dune.md', template: 'Book', content: '---\nstatus: Done\n---' })
  assert.match(read('Books/Dune.md'), /^---\nstatus: Done\nrating:\nadded: [\d-]+\n---\n## Notes\n$/)
})

test('an argument a tool does not have, or of the wrong kind, is refused', async () => {
  put('Args.md', 'text\n')
  assert.match(await claude.fails('append_to_note', { path: 'Args.md', text: 'more', section: 'Notes' }), /no argument "section".*Its arguments: .*heading/)
  assert.match(await claude.fails('query_database', { database: 'Top', limit: 'ten' }), /limit must be a whole number/)
  assert.equal(read('Args.md'), 'text\n')
  assert.equal(await claude.read_note({ path: 'Args.md' }), 'text\n')
  await claude.search_notes({ query: 'text', limit: null })
})

test('Claude asks a database with its own filter and sort, a part at a time', async () => {
  put('Films/Films.base', base('Films', 'formulas:\n  age: today().year - year\nviews:\n  - type: table\n    name: Unseen\n    filters: seen == false\n    limit: 1\n'))
  const F = [['Alien', 1979, true, 'Scott', 5], ['Brazil', 1985, false, 'Gilliam', 4], ['Contact', 1997, true, 'Zemeckis', 3], ['Dune', 2021, false, 'Villeneuve', 4]]
  for (const [n, year, seen, by, rating] of F) put(`Films/${n}.md`, `---\nyear: ${year}\nseen: ${seen}\nmade by: ${by}\nrating: ${rating}\n---\n`)
  const q = args => claude.query_database({ database: 'Films', ...args })
  // no view: every row, not the first view's
  const seen = await q({ filter: 'seen && rating > 2', sort: ['rating desc'] })
  assert.deepEqual(rows(seen), ['Alien', 'Contact'])
  assert.match(seen, /every row, filtered: 2 rows\.[^\n]*Columns: formula\.age, rating/)
  assert.deepEqual(rows(await q({ filter: 'rating >= 4', view: 'Unseen', sort: ['year desc'] })), ['Dune', 'Brazil'])
  assert.deepEqual(rows(await q({ filter: 'note["made by"] == "Scott" || formula.age < today().year - 2020' })), ['Alien', 'Dune'])
  assert.deepEqual(rows(await q({ filter: 'true', sort: ['made by', 'year'] })), ['Brazil', 'Alien', 'Dune', 'Contact'])
  const part = await q({ filter: 'true', sort: ['year'], limit: 2, offset: 1 })
  assert.deepEqual(rows(part), ['Brazil', 'Contact'])
  assert.match(part, /1 more: pass offset 3/)
  assert.match(await q({ filter: 'ratings > 3' }), /0 rows\.[^\n]*No row has a property called ratings/)
  assert.match(await claude.fails('query_database', { database: 'Films', filter: 'rating = 3' }), /That filter can't be read/)
  assert.match(await q({ filter: 'rating.nope()' }), /problems[^]*Unknown method "nope\(\)" on number/)
})

test("a saved formula's value is today's, not the one last written to the page", async () => {
  put('Bills/Bills.base', base('Bills', 'properties:\n  left:\n    computed: (due - today()).days\n  sum:\n    computed: price * qty\nviews:\n  - type: table\n    name: All\n    order: [file.name, left, sum]\n    sort:\n      - property: sum\n        direction: DESC\n'))
  const inDays = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10)
  put('Bills/A.md', `---\nprice: 2\nqty: 3\ndue: ${inDays(5)}\nleft: 99\nsum: 100\n---\n`)
  put('Bills/B.md', `---\nprice: 4\nqty: 5\ndue: ${inDays(9)}\n---\n`)
  const t = await claude.query_database({ database: 'Bills' })
  assert.deepEqual(rows(t), ['B', 'A'])
  assert.match(t, /A\.md — .*left: 5; sum: 6/)
  assert.deepEqual(rows(await claude.query_database({ database: 'Bills', filter: 'left > 6' })), ['B'])
  assert.match(read('Bills/A.md'), /left: 99/, 'reading changes nothing')
})

test("Claude sets a page's properties, with or without any before", async () => {
  await claude.set_properties({ path: 'Bills/A', properties: { price: 10, paid: true, note: 'two: parts', tags: ['x', 'y'], due: null } })
  assert.equal(read('Bills/A.md'), '---\nprice: 10\nqty: 3\ndue:\nleft:\nsum: 30\nnote: "two: parts"\npaid: true\ntags:\n  - x\n  - y\n---\n', 'and its saved formulas follow')
  put('Plain.md', '# Hello\n\nText\n')
  await claude.set_properties({ path: 'Plain.md', properties: { status: 'Draft' } })
  assert.equal(read('Plain.md'), '---\nstatus: Draft\n---\n# Hello\n\nText\n')
  assert.match(await claude.fails('set_properties', { path: 'Bills/A.md', properties: { Sum: 1 } }), /worked out by a formula/)
  assert.match(await claude.fails('set_properties', { path: 'Plain.md', properties: { a: { b: 1 } } }), /must be text, a number/)
  assert.match(await claude.fails('set_properties', { path: 'Nope.md', properties: { a: 1 } }), /doesn't exist/)
})

test('Claude adds properties to a database, and changes and adds views', async () => {
  put('Trips/Trips.base', base('Trips', 'views:\n  - type: table\n    name: All\n'))
  put('Trips/Templates/Trip.md', '---\ndays:\n---\n')
  put('Trips/Oslo.md', '---\ndays: 3\nprice: 100\n---\nText\n')
  put('Trips/Rome.md', 'No properties\n')
  await claude.add_property({ database: 'Trips', property: 'status', type: 'select', options: ['Idea', 'Booked'] })
  assert.equal(read('Trips/Oslo.md'), '---\ndays: 3\nprice: 100\nstatus:\n---\nText\n')
  assert.equal(read('Trips/Rome.md'), '---\nstatus:\n---\nNo properties\n')
  assert.equal(read('Trips/Templates/Trip.md'), '---\ndays:\nstatus:\n---\n')
  assert.match(await claude.add_property({ database: 'Trips', property: 'total', formula: 'days * price' }), /Added "total"/)
  assert.equal(read('Trips/Oslo.md'), '---\ndays: 3\nprice: 100\nstatus:\ntotal: 300\n---\nText\n')
  assert.match(read('Trips/Trips.base'), /properties:\n  status:\n    type: select\n    options:\n      - value: Idea\n      - value: Booked\n  total:\n    computed: "days \* price"\nviews:\n  - type: table\n    name: All\n    order:\n      - file.name\n      - status\n      - total\n$/)
  assert.match(await claude.fails('add_property', { database: 'Trips', property: 'Days' }), /already has/)

  await claude.set_properties({ path: 'Trips/Rome.md', properties: { status: 'Booked', days: 5, price: 200 } })
  await claude.change_view({ database: 'Trips', view: 'Booked', create: true, filter: 'status == "Booked" || days > 2', sort: ['total desc'], columns: ['file.name', 'total'], group_by: 'status' })
  assert.deepEqual(rows(await claude.query_database({ database: 'Trips', view: 'Booked' })), ['Rome', 'Oslo'])
  // the app reads the same table from the files, and finds the saved formulas right
  const { config, errors } = parseBase(read('Trips/Trips.base'))
  const notes = toNotes(['Oslo', 'Rome'].map(n => ({ path: `Trips/${n}.md`, fm: /^---\n([^]*?\n)---/.exec(read(`Trips/${n}.md`))[1] })))
  const { groups } = runView(config, notes, { viewName: 'Booked', basePath: 'Trips/Trips.base' }).view
  assert.deepEqual([errors, groups.map(g => [g.label, g.rows.map(r => r.path)])], [[], [['Booked', ['Trips/Rome.md']], ['', ['Trips/Oslo.md']]]])
  assert.deepEqual(computeUpdates(config, notes), [])
  await claude.change_view({ database: 'Trips', view: 'booked', rename_to: 'Big', sort: ['days'], limit: 1 })
  assert.deepEqual(rows(await claude.query_database({ database: 'Trips', view: 'Big' })), ['Oslo'])
  assert.match(await claude.fails('change_view', { database: 'Trips', view: 'Big', columns: ['prise'] }), /no property "prise"\. It has: days, price, status, total/)
  assert.match(await claude.fails('change_view', { database: 'Trips', view: 'Nope', limit: 2 }), /Its views: All, Big/)
  assert.match(await claude.fails('change_view', { database: 'Trips', view: 'All', create: true }), /already has a view/)
  assert.match(await claude.fails('change_view', { database: 'Trips', view: 'All', filter: 'a = 1' }), /can't be read/)
  assert.match(await claude.fails('edit_note', { path: 'Trips/Trips.base', old_text: 'All', new_text: 'x' }), /change_view/)
  assert.match(await claude.list_versions({ path: 'Trips/Trips.base' }), /by the user \(\d+ bytes\)/, 'and it can be put back')
})

test('a long page is read in parts', async () => {
  put('Long.md', '# Start\n' + Array.from({ length: 5000 }, (_, i) => `Line ${i} of a page with some words in it`).join('\n') + '\n# End\nThe last word\n')
  const first = await claude.read_note({ path: 'Long.md' })
  assert.ok(first.length < 41000, `${first.length} characters`)
  const [, to, next] = /^\[Lines 1-(\d+) of 5003\. Read on with offset (\d+)\. Headings, with their lines: Start \(1\); End \(5002\)\.\]/.exec(first)
  assert.equal(+next, +to + 1)
  const more = await claude.read_note({ path: 'Long.md', offset: +next, limit: 2 })
  assert.equal(more.split('\n')[2], `Line ${to - 1} of a page with some words in it`)
  assert.equal(await claude.read_note({ path: 'Long.md', heading: 'End' }), '[Lines 5002-5003 of 5003.]\n\n# End\nThe last word\n')
  put('data.csv', 'a,b\n1,2\n3,4\n')
  assert.equal(await claude.read_file({ path: 'data.csv', offset: 2, limit: 1 }), '[Lines 2-2 of 3. Read on with offset 3.]\n\n1,2\n')
  put('Plan.excalidraw', '{"elements":[]}')
  assert.equal(await claude.read_file({ path: 'Plan.excalidraw' }), '{"elements":[]}')
})

test('recently changed pages, and tasks from every page', async () => {
  put('Home/Old.md', '- [ ] Paint the fence\n- [x] Mow 📅 2026-01-01\n', '2026-01-01')
  put('Home/New.md', '# Todo\n- [ ] Call Ann 📅 2026-03-02\n- [ ] Pay ⏰ 2026-02-01 09:00\n')
  put('Home/Templates/List.md', '- [ ] a template’s\n')
  const recent = await claude.recent_notes({ folder: 'Home', days: 2 })
  assert.match(recent, /- \d{4}-\d\d-\d\d \d\d:\d\d: Home\/New\.md/)
  assert.doesNotMatch(recent, /Old\.md/)
  assert.equal((await claude.recent_notes({ limit: 3 })).match(/^- /gm).length, 3)
  const list = async args => (await claude.list_tasks({ folder: 'Home', ...args })).split('\n').slice(2)
  assert.deepEqual(await list(), ['- Home/New.md, line 3: Pay ⏰ 2026-02-01 09:00', '- Home/New.md, line 2: Call Ann 📅 2026-03-02', '- Home/Old.md, line 1: Paint the fence'])
  assert.deepEqual(await list({ due_by: '2026-02-28' }), ['- Home/New.md, line 3: Pay ⏰ 2026-02-01 09:00'])
  assert.deepEqual(await list({ done: true }), ['- Home/Old.md, line 2: Mow 📅 2026-01-01'])
  assert.match(await claude.fails('list_tasks', { due_by: 'tomorrow' }), /must be a date/)
  assert.match(await claude.fails('list_tasks', { folder: 'Nowhere' }), /doesn't exist/)
})

test('Claude knows a journal and how its days are named', async () => {
  put('Diary/Diary.base', 'journal: true\n' + base('Diary', 'views:\n  - type: table\n    name: Days\n'))
  put('Diary/2026-12-26.md', 'Yesterday\n')
  assert.match(await claude.list_notes(), /^Diary\/ \(journal\)$/m)
  assert.match(await claude.list_notes(), /^Films\/ \(database\)$/m)
  assert.match(await claude.create_note({ path: 'Diary/27 December.md', content: 'Today' }), /is a journal: a day's page is named by its date/)
  assert.doesNotMatch(await claude.create_note({ path: 'Diary/2026-12-28.md', content: 'x' }), /is a journal/)
  // clients cut what's longer
  const { result } = await claude.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.ok(result.instructions.length <= 4096, `${result.instructions.length} characters of instructions`)
})

test('an account with shared folders: where it can write is said, and its pages can move there', async () => {
  const owner = await login({ password: 'owner-pass-1' })
  put('Work/Plan.md', 'plan\n'); put('Read/Rules.md', 'rules\n')
  await owner('POST', '/api/shares', { to_username: 'maja', perm: 'read', items: [{ path: 'Work', perm: 'edit' }, { path: 'Read', perm: 'read' }] })
  const maja = await connect(await login({ username: 'maja', password: 'maja-pass-1' }))
  assert.match(await maja.list_notes(), /^This connection can create and change pages in: My notes\/, Work\/\./)
  for (const path of ['Top.md', 'Nowhere/Top.md']) assert.match(await maja.fails('create_note', { path, content: 'x' }), /can create pages in: My notes\/, Work\/\./)
  assert.match(await maja.fails('create_note', { path: 'Read/New.md', content: 'x' }), /view only/)
  await maja.create_note({ path: 'My notes/Pension.md', content: 'private draft' })
  await maja.edit_note({ path: 'My notes/Pension.md', old_text: 'private draft', new_text: 'final' })
  await maja.move_page({ from: 'My notes/Pension.md', to: 'My notes/Money/Pension.md' })
  assert.match(await maja.move_page({ from: 'My notes/Money/Pension.md', to: 'Work/Money/Pension.md' }), /Moved .* in the user's trash/)
  assert.equal(read('Work/Money/Pension.md'), 'final')
  assert.match(await maja.fails('trash_page', { path: 'Work/Money/Pension.md' }), /only a page this connection created/)
  assert.match(await maja.fails('read_note', { path: 'My notes/Money/Pension.md' }), /doesn't exist/)
  assert.doesNotMatch(await claude.list_versions({ path: 'Work/Money/Pension.md' }), /\n- \d+/, 'its earlier text stays private')
  await maja.add_file({ path: 'My notes/Files/list.csv', text: 'a,b\n' })
  assert.match(await maja.move_page({ from: 'My notes/Files/list.csv', to: 'Work/New/list.csv' }), /^Moved My notes\/Files\/list\.csv to Work\/New\/list\.csv/)
  assert.equal(read('Work/New/list.csv'), 'a,b\n')
  assert.match(await maja.fails('move_page', { from: 'My notes/Files', to: 'Work/Files' }), /only single pages and files/)
  assert.match(await maja.fails('move_page', { from: 'Work/Plan.md', to: 'My notes/Plan.md' }), /stays in the folder it's shared from/)
  assert.match(await maja.fails('move_page', { from: 'Read/Rules.md', to: 'Work/Rules.md' }), /can only read it/)
  assert.equal(read('Work/Plan.md'), 'plan\n')
})

test('a folder made a database gives its pages the columns, keeping what they have', async () => {
  put('Review/One.md', '\nstarts with an empty line\n')
  put('Review/Two.md', '---\nStage: Done\n---\ntext\n')
  assert.match(await claude.create_database({ folder: 'Review', columns: ['Stage', 'With'] }), /Added the columns, empty, to the properties of 2 pages/)
  assert.equal(read('Review/One.md'), '---\nStage:\nWith:\n---\n\nstarts with an empty line\n')
  assert.equal(read('Review/Two.md'), '---\nStage: Done\nWith:\n---\ntext\n')
  await claude.set_properties({ path: 'Review/One.md', properties: { Stage: 'Draft' } })
  assert.match(read('Review/One.md'), /^---\nStage: Draft\n/)
  assert.equal(await claude.change_property_type({ database: 'Review', property: 'Stage', type: 'select' }), '"Stage" in Review is now select. No page had a value to convert.')
})

test('several pages at once, text added exactly, and a copy checked', async () => {
  const pages = ['A', 'B', 'C'].map(n => ({ path: `Import/Sub/${n}.md`, content: `page\u00a0${n}\n` }))
  put('Import/Sub/B.md', 'here already')
  const out = await claude.create_notes({ pages })
  assert.match(out, /^Created 2 pages\. 1 page couldn't be created:\n- Import\/Sub\/B\.md: .*already exists/)
  assert.equal(read('Import/Sub/C.md'), 'page\u00a0C\n')
  assert.match(await claude.fails('create_notes', { pages: [{ path: 'x' }] }), /path and content/)
  const big = 'long line of text\n'.repeat(50000)
  await claude.create_note({ path: 'Import/Big.md', content: big })
  assert.equal(read('Import/Big.md'), big)

  const path = 'Import/Sub/A.md'
  await claude.append_to_note({ path, text: 'mid', separator: 'none' })
  await claude.append_to_note({ path, text: 'dle  ', separator: 'none' })
  assert.equal(read(path), 'page\u00a0A\nmiddle  ')
  await claude.append_to_note({ path, text: 'next', separator: 'new line' })
  assert.equal(read(path), 'page\u00a0A\nmiddle  \nnext\n')
  const sha = createHash('sha256').update(read(path)).digest('hex')
  assert.equal((await claude.read_note({ path, exact: true })).split('\n')[0], `[The whole file: ${Buffer.byteLength(read(path))} bytes, SHA-256 ${sha}. Ends with a new line. Invisible characters: U+00A0 1× (line 1).]`)
})

test('an attachment, in the call or sent to an address that takes one file once', async () => {
  assert.match(await claude.add_file({ path: 'Files/data.csv', text: 'a,b\n1,2\n' }), /^Added Files\/data\.csv\. Show it in a page with !\[\[data\.csv\]\]/)
  assert.equal(await claude.read_file({ path: 'Files/data.csv' }), 'a,b\n1,2\n')
  assert.match(await claude.fails('add_file', { path: 'Files/data.csv', text: 'x' }), /already exists/)
  for (const path of ['Files/x.md', 'Files/none', '../x.png', 'Files/.hidden.png']) await claude.fails('add_file', { path, text: 'x' })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  await claude.add_file({ path: 'Files/dot.png', base64: png.toString('base64') })
  assert.deepEqual(fs.readFileSync(path.join(DIR, 'Files/dot.png')), png)

  const said = await claude.add_file({ path: 'Files/New/Screenshot at 09.03.png' })
  const [, address] = /curl -T "[^"]+" (http:\/\/127\.0\.0\.1:\d+\/mcp\/file\/\w+)/.exec(said)
  const send = u => fetch(u, { method: 'PUT', body: png })
  const r = await send(address)
  assert.equal(r.status, 200); assert.match(await r.text(), /Saved as Files\/New\/Screenshot at 09\.03\.png/)
  assert.deepEqual(fs.readFileSync(path.join(DIR, 'Files/New/Screenshot at 09.03.png')), png)
  assert.equal((await send(address)).status, 404, 'only once')
  assert.equal((await send(url + '/mcp/file/abc')).status, 404)

  // and back again: any file, once, also for a connection that only reads
  const reader = await connect(await login({ password: 'owner-pass-1' }), { name: 'Reader', write: false })
  const from = async a => /curl -f -o "[^"]+" (http\S+\/mcp\/file\/\w+)/.exec(await reader.read_file(a))[1]
  put('Files/song.mp3', 'la la'); put('Vault/key.bin', 'x')
  const song = await from({ path: 'Files/song.mp3' })
  assert.equal((await send(song)).status, 404, 'not for sending')
  const got = await fetch(song)
  assert.equal(await got.text(), 'la la'); assert.match(got.headers.get('content-disposition'), /^attachment/)
  assert.equal((await fetch(song)).status, 404, 'only once')
  assert.deepEqual(Buffer.from(await (await fetch(await from({ path: 'Files/dot.png', download: true }))).arrayBuffer()), png)
  assert.equal((await fetch(await (async () => { const u = await from({ path: 'Files/song.mp3' }); fs.rmSync(path.join(DIR, 'Files/song.mp3')); return u })())).status, 404, 'gone since')
  assert.ok(await reader.fails('read_file', { path: 'Vault/key.bin', download: true }))
  assert.ok(await reader.fails('read_file', { path: '../../etc/hosts', download: true }))

  // a connection revoked before the file comes
  const me = await login({ password: 'owner-pass-1' }), gone = await connect(me, { name: 'Gone' })
  const late = /http\S+\/mcp\/file\/\w+/.exec(await gone.add_file({ path: 'Files/late.png' }))[0]
  const { conns } = await me('GET', '/api/claude')
  await me('POST', '/api/claude', { op: 'revoke', id: conns.find(c => c.name === 'Gone').id })
  assert.equal((await send(late)).status, 404)
  assert.ok(!fs.existsSync(path.join(DIR, 'Files/late.png')))
})

test('Claude can trash a page it made, and no other', async () => {
  const no = async (path, who = claude) => assert.match(await who.fails('trash_page', { path }), /only a page this connection created/)
  put('Bin/Yours.md', 'yours\n')
  await no('Bin/Yours.md')
  await claude.append_to_note({ path: 'Bin/Yours.md', text: 'more' })
  await no('Bin/Yours.md')
  await claude.create_note({ path: 'Bin/Twice.md', content: 'x' })
  await claude.edit_note({ path: 'Bin/Twice.md', old_text: 'x', new_text: 'y' })
  await claude.move_page({ from: 'Bin/Twice.md', to: 'Bin/Moved.md' })
  await no('Bin/Moved.md', await connect(await login({ password: 'owner-pass-1' }), { name: 'Other' }))
  assert.match(await claude.trash_page({ path: 'Bin/Moved.md' }), /to the trash/)
  assert.ok(!fs.existsSync(path.join(DIR, 'Bin/Moved.md')))
  const { items } = await (await login({ password: 'owner-pass-1' }))('GET', '/api/trash')
  assert.ok(items.some(i => JSON.stringify(i).includes('Bin/Moved.md')), 'the user can put it back')
  await claude.create_note({ path: 'Bin/Edited.md', content: 'mine' })
  put('Bin/Edited.md', 'mine, and the user’s\n')
  await no('Bin/Edited.md')
})
