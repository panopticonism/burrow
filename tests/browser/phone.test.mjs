// node tests/browser/phone.test.mjs: a phone-sized touch screen (Chrome's, so not iOS keyboard or scroll bugs)
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { open } from './app.mjs'

let app
before(async () => {
  app = await open({
    'Projects/Projects.base': 'filters:\n  and:\n    - file.inFolder("Projects")\n    - file.ext == "md"\nviews:\n  - type: table\n    name: All\n    order:\n      - file.name\n      - status\n',
    'Projects/Short.md': '---\nstatus: Done\n---\n',
    'Projects/Quarterly report.md': '---\nstatus: Done\n---\n',
    'Projects/Website redesign for the spring launch.md': '---\nstatus: Planned\n---\n',
    'Page.md': 'hello\n',
  }, { mobile: true })
})
after(() => app?.close())

test('database rows: the ⋯ is beside the name and doesn’t make the row taller', async () => {
  await app.go('Projects/Projects.base', { fresh: true })
  await app.see(`document.querySelectorAll('.bv-table tbody tr[data-path]').length === 3`)
  await app.shot('phone-rows')
  const rows = await app.ev(`[...document.querySelectorAll('.bv-table tbody tr[data-path]')].map(tr => {
    const t = tr.querySelector('.bv-title').getBoundingClientRect(), m = tr.querySelector('.bv-row-more').getBoundingClientRect()
    return { lines: Math.round(t.height / 21), beside: m.left >= t.right - 1 && m.top < t.top + 21, h: tr.offsetHeight, w: m.width }
  })`)
  assert.ok(rows.every(r => r.beside), JSON.stringify(rows))
  assert.ok(rows.every(r => r.w >= 32))
  const one = rows.filter(r => r.lines === 1).map(r => r.h)
  assert.ok(one.length >= 2 && one.every(h => h === one[0]), 'one-line rows are equally tall: ' + JSON.stringify(rows))
})

test('the drawer opens from the menu button and closes on opening a page', async () => {
  await app.click('.menu-btn')
  await app.see(`document.querySelector('.shell').classList.contains('side-open')`)
  await app.ev(`[...document.querySelectorAll('.side .row')].find(r => r.textContent.includes('Page')).click()`)
  await app.see(`location.hash === '#/Page.md' && !document.querySelector('.shell').classList.contains('side-open')`)
})

test('nothing threw in the page', () => assert.deepEqual(app.errors, []))
