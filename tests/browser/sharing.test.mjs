// node tests/browser/sharing.test.mjs: a synced block, a shared link, and an invite taken up by someone new
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { open, until } from './app.mjs'

let app
before(async () => {
  app = await open({
    'Home.md': 'Before\n\n![[Contacts#^ann]]\n',
    'Contacts.md': 'Ann 123 ^ann\n\nother\n',
    'Plans/Summer.md': 'Go to the *lake*\n',
    'Secret.md': 'nobody sees this\n',
  })
})
after(() => app?.close())

test('a synced block edited on one page changes its original, and only that block', async () => {
  await app.go('Home.md')
  await app.see(`document.querySelector('.bw-emb-sync')?.innerText.includes('Ann 123')`)
  await app.caretAfter('Ann 123')
  await app.type('4')
  await until(() => app.read('Contacts.md') === 'Ann 1234 ^ann\n\nother\n')
  assert.equal(app.read('Home.md'), 'Before\n\n![[Contacts#^ann]]\n')
})

let link
test('a link made in the Share dialog', async () => {
  await app.go('Plans/Summer.md')
  await app.click('.share-btn')
  await app.click('dialog[open] .new-link')
  await app.shot('share-dialog')
  await app.click('dialog[open] .share-form button[type=submit]')
  await app.see(`fetch('/api/shares').then(r => r.json()).then(l => l.length === 1)`)
  link = await app.ev(`fetch('/api/shares').then(r => r.json()).then(l => l[0].token)`)
  assert.ok(link)
})

test('a visitor sees that page, can’t edit it, and nothing else is there', async () => {
  await app.ev(`fetch('/api/logout', { method: 'POST' }).then(r => r.status)`)
  await app.nav(app.base + 's/' + link)
  await app.see(`document.querySelector('.bw-editor')?.innerText.includes('Go to the lake')`)
  await app.shot('share-visitor')
  assert.equal(await app.ev(`document.querySelector('.bw-editor').querySelectorAll('[contenteditable=true]').length`), 0)
  assert.equal(await app.ev(`fetch('/api/note?path=Secret.md', { headers: { 'X-Burrow-Share': '${link}' } }).then(r => r.ok)`), false)
  assert.doesNotMatch(await app.ev(`document.body.innerText`), /Secret|Contacts/)
})

test('an invite: the person makes an account with it and finds the page in their own space', async () => {
  const press = async text => {
    const find = `[...document.querySelectorAll('dialog[open] button, .card button')].find(n => n.checkVisibility() && n.textContent.trim() === ${JSON.stringify(text)})`
    await app.see(`!!${find}`)
    await app.ev(`${find}.click()`)
  }
  await app.load(); await app.login(); await app.load('#/Plans/Summer.md')
  await app.see(`!!document.querySelector('.bw-editor') && !document.querySelector('.share-btn').disabled`)
  await app.click('.share-btn')
  await press('Invite someone'); await press('New invite')
  await app.see(`document.activeElement.getAttribute('aria-label') === 'Name'`)
  await app.type('Maja Novak'); await press('Create invite')
  await app.see(`fetch('/api/shares').then(r => r.json()).then(l => l.length === 2)`)
  const token = await app.ev(`fetch('/api/shares').then(r => r.json()).then(l => l.find(s => s.name === 'Maja Novak').token)`)
  await app.ev(`fetch('/api/logout', { method: 'POST' }).then(r => r.status)`)

  await app.nav(app.base + 's/' + token)
  await press('Create account')
  await app.see(`document.activeElement.autocomplete === 'name'`)
  await app.type('Maja Novak')
  assert.equal(await app.ev(`document.querySelector('dialog[open] [autocomplete=username]').value`), 'maja.novak')
  for (const i of [0, 1]) { await app.click(`dialog[open] .fld:nth-of-type(${3 + i}) input`); await app.type('long-enough-1') }
  await app.shot('signup')
  await app.key('Enter')
  await app.see(`location.pathname === '/' && document.querySelector('.tree')?.innerText.includes('Summer')`, 12000)
  await app.shot('signup-space')
  assert.doesNotMatch(await app.ev(`document.body.innerText`), /Secret|Contacts/)
})

test('the bar saying who shared a page can be hidden, and brought back in Settings', async () => {
  const bar = `document.querySelector('.sharebar').checkVisibility()`
  await app.go('Summer.md')
  await app.see(bar)
  assert.match(await app.text('.sharebar'), /Shared by\s+Owner\s+·\s+View only/)
  await app.shot('sharebar')
  await app.click('.sb-close')
  await app.see('!' + bar)
  await app.go('Summer.md', { fresh: true })
  assert.equal(await app.ev(bar), false, 'still hidden')
  await app.ev(`document.querySelector('.acct-btn').click()`)
  await app.see(`document.querySelector('[aria-labelledby=set-bar-l]')?.checkVisibility()`)
  await app.shot('sharebar-setting')
  await app.click('[aria-labelledby=set-bar-l]')
  await app.go('Summer.md')
  await app.see(bar)
})

test('nothing threw in the page', () => assert.deepEqual(app.errors, []))
