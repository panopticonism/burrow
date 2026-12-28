// node tests/browser/sidebar.test.mjs: selecting several rows, and moving them by drag, by the picker and into a shared folder
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { open, until } from './app.mjs'

let app
before(async () => {
  app = await open({
    'Apple.md': 'a\n', 'Banana.md': 'b\n', 'Cherry.md': 'c\n', 'Date.md': '[[Apple]]\n', 'data.csv': 'x\n', 'Box/In.md': 'in\n', 'Box/Deep/Low.md': 'low\n', 'Work/Plan.md': 'plan\n', 'Work/Apple.md': 'theirs\n',
  })
})
after(() => app?.close())

const row = p => `.tree .row:not(.in-fav)[data-path="${p}"]`
const add = p => app.ev(`document.querySelector(${JSON.stringify(row(p))}).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true, detail: 1 }))`)
const picked = () => app.ev(`[...document.querySelectorAll('.row.sel')].map(r => r.dataset.path)`)
const press = text => app.click('dialog[open] button', { text })
const post = (url, body) => app.ev(`fetch(${JSON.stringify(url)}, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'burrow' }, body: ${JSON.stringify(JSON.stringify(body))} }).then(r => r.status)`)

test('⌘ or Shift and a click select rows without opening them, and a plain click or Esc lets go', async () => {
  await app.go('Date.md')
  await add('Apple.md'); await add('Cherry.md')
  assert.deepEqual(await picked(), ['Apple.md', 'Cherry.md'])
  assert.match(await app.ev('location.hash'), /Date\.md$/)
  await app.shot('selected')
  await add('Apple.md')
  assert.deepEqual(await picked(), ['Cherry.md'])
  await app.click(row('Apple.md'), { shift: true })
  assert.deepEqual(await picked(), ['Apple.md', 'Banana.md', 'Cherry.md'])
  await app.click(row('Banana.md'))
  assert.deepEqual(await picked(), [])
  await app.see(`location.hash.endsWith('/Banana.md')`)
  await add('Apple.md'); await app.ev(`document.querySelector(${JSON.stringify(row('Apple.md'))}).focus()`)
  await app.key('ArrowDown', 'shift')
  assert.deepEqual(await picked(), ['Apple.md', 'Banana.md'])
  await app.key('Escape')
  assert.deepEqual(await picked(), [])
  assert.equal(await app.ev(`!!document.querySelector('.sel-bar')`), false)
})

test('dragging one of them moves them all, links included', async () => {
  await app.go('Apple.md')
  await add('Apple.md'); await add('Cherry.md'); await add('data.csv')
  await app.drag(row('Cherry.md'), row('Box'), 200)
  await until(() => app.has('Box/Apple.md') && app.has('Box/Cherry.md') && app.has('Box/data.csv'))
  assert.deepEqual([app.has('Apple.md'), app.has('Cherry.md'), app.has('data.csv'), app.has('Banana.md')], [false, false, false, true])
  await app.see(`location.hash.endsWith('/Box/Apple.md')`)
  await app.see(`document.querySelectorAll('.row.sel').length === 0`)
  // one that isn't selected goes alone
  await add('Banana.md')
  await app.drag(row('Date.md'), row('Box/Deep'), 200)
  await until(() => app.has('Box/Deep/Date.md'))
  assert.ok(app.has('Banana.md'))
})

test('Move to: a search over folders, and a name that is taken stays put', async () => {
  await app.ev(`document.querySelector(${JSON.stringify(row('Box/Apple.md'))}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 200 }))`)
  await app.click('.menu-item', { text: 'Move to' })
  await app.see(`document.activeElement.matches('.mv-find')`)
  await app.shot('move-to')
  assert.deepEqual(await app.ev(`[...document.querySelectorAll('.mv-name')].map(x => x.textContent)`), ['All notes', 'Deep', 'Work'])
  await app.type('dee')
  assert.match(await app.text('.mv-list'), /^Deep\s+Box$/)
  await app.key('Enter')
  await until(() => app.has('Box/Deep/Apple.md'))
  await add('Box/Deep/Apple.md'); await add('Box/Cherry.md')
  await app.click('.sel-bar button', { text: 'Move' })
  await app.see(`document.activeElement.matches('.mv-find')`)
  await app.type('work'); await app.key('Enter')
  await until(() => app.has('Work/Cherry.md'))
  await app.see(`document.body.innerText.includes('“Apple” wasn’t moved. Something with that name already exists there.')`)
  assert.deepEqual([app.read('Work/Apple.md'), app.read('Box/Deep/Apple.md')], ['theirs\n', 'a\n'])
})

test('several go to the trash together', async () => {
  app.write('T1.md', '1\n'); app.write('T2.md', '2\n')
  await app.load()
  await add('T1.md'); await add('T2.md')
  await app.click('.sel-bar button', { text: 'Trash' })
  assert.match(await app.text('dialog[open]'), /Move 2 items to the trash\?/)
  await press('Move to trash')
  await until(() => !app.has('T1.md') && !app.has('T2.md'))
})

test('from My notes to a folder someone shares, after a question', async () => {
  assert.equal(await post('/api/users', { username: 'maja', name: 'Maja', password: 'maja-pass-1' }), 200)
  assert.equal(await post('/api/shares', { to_username: 'maja', perm: 'read', items: [{ path: 'Work', perm: 'edit' }, { path: 'Box', perm: 'read' }] }), 200)
  await post('/api/logout', {})
  assert.equal(await post('/api/login', { username: 'maja', password: 'maja-pass-1' }), 200)
  for (const p of ['One', 'Two', 'Three']) assert.equal(await post('/api/note', { path: `My notes/${p}.md` }), 200)
  await app.load()
  await app.go('My notes/One.md')
  await app.click('.bw-editor'); await app.type('mine')
  await app.see(`fetch('/api/note?path=My%20notes%2FOne.md').then(r => r.json()).then(j => j.content.startsWith('mine'))`)
  await add('My notes/One.md'); await add('My notes/Two.md')
  await app.drag(row('My notes/Two.md'), row('Work'), 200)
  await app.see(`!!document.querySelector('dialog[open]')`)
  assert.match(await app.text('dialog[open]'), /Move 2 items to “Work”\?[^]*Everyone who can open “Work”/)
  await app.shot('hand-over')
  await press('Cancel')
  assert.equal(app.has('Work/One.md'), false)
  await app.drag(row('My notes/Two.md'), row('Work'), 200)
  await press('Move')
  await until(() => app.has('Work/One.md') && app.has('Work/Two.md'))
  await app.see(`location.hash.endsWith('/Work/One.md') && document.querySelector('.bw-editor').innerText.includes('mine')`)
  await app.see(`document.querySelector('.sharebar')?.checkVisibility()`)
  // it can be written on there; and the picker offers only where it may go
  await app.caretAfter('mine'); await app.type(' and ours')
  await until(() => app.read('Work/One.md').startsWith('mine and ours'))
  await app.ev(`document.querySelector(${JSON.stringify(row('My notes/Three.md'))}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 200 }))`)
  await app.click('.menu-item', { text: 'Move to' })
  assert.match(await app.text('.mv-list'), /^Work\s+from Owner$/)
  await app.key('Escape')
})

const del = async p => {
  await app.ev(`document.querySelector(${JSON.stringify(row(p))}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 200 }))`)
  await app.click('.menu-item', { text: 'Move to trash' })
  await app.see(`!!document.querySelector('dialog[open]')`)
  const said = await app.text('dialog[open]')
  await press('Move to trash')
  await until(() => !app.has(p))
  return said
}
const trashed = () => app.ev(`[...document.querySelectorAll('.tr-row')].map(r => r.querySelector('.tr-name').textContent + ' | ' + r.querySelector('.tr-meta').textContent)`)
const menuOf = async name => {
  await app.ev(`[...document.querySelectorAll('.tr-row')].find(r => r.querySelector('.tr-name').textContent === ${JSON.stringify(name)}).querySelector('.tr-more').click()`)
  const items = await app.ev(`[...document.querySelectorAll('.menu-item')].map(x => x.textContent)`)
  await app.key('Escape')
  return items
}

test('an account restores what was deleted, its own and in a shared folder', async () => {
  await app.go('Work/Two.md')
  assert.match(await del('Work/One.md'), /You can restore it from Trash in the sidebar, until Owner deletes it for good/)
  assert.equal(await post('/api/delete', { path: 'My notes/Three.md' }), 200)
  await app.click('.side-foot .side-btn', { text: 'Trash' })
  await app.see(`[...document.querySelectorAll('.tr-row')].length >= 2`)
  await app.shot('trash-member')
  assert.equal(await app.ev(`document.querySelector('.sharebar').checkVisibility()`), false)
  const list = await trashed()
  assert.ok(list.includes('One | Work') && list.includes('Three | My notes'), list.join('\n'))
  assert.deepEqual(await menuOf('One'), ['Preview', 'Restore'])
  assert.deepEqual(await menuOf('Three'), ['Preview', 'Restore', 'Delete forever'])
  await app.click('.tr-row .tr-name', { text: 'One' })
  await app.see(`document.querySelector('.tr-doc')?.innerText.includes('mine and ours')`)
  await app.shot('trash-preview')
  await app.click('.tr-pacts .btn', { text: 'Restore' })
  await until(() => app.has('Work/One.md'))
  await app.see(`!!document.querySelector(${JSON.stringify(row('Work/One.md'))})`)
})

test('so does whoever has a link that may edit', async () => {
  await post('/api/logout', {})
  await app.login()
  const token = await app.ev(`fetch('/api/shares', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'Work', perm: 'edit' }) }).then(r => r.json()).then(j => j.token)`)
  await app.nav(`${app.base}s/${token}`)
  await app.see(`!!document.querySelector(${JSON.stringify(row('Plan.md'))})`)
  await app.ev(`document.querySelector(${JSON.stringify(row('Plan.md'))}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 200 }))`)
  await app.click('.menu-item', { text: 'Move to trash' }); await press('Move to trash')
  await until(() => !app.has('Work/Plan.md'))
  await app.click('.side-foot .side-btn', { text: 'Trash' })
  await app.see(`document.querySelectorAll('.tr-row').length === 1`)
  await app.shot('trash-link')
  assert.doesNotMatch(await app.text('.trash'), /Empty trash/)
  assert.deepEqual(await trashed(), ['Plan | All notes'])
  await app.click('.tr-restore')
  await until(() => app.has('Work/Plan.md'))
})

test('nothing threw in the page', () => assert.deepEqual(app.errors, []))
