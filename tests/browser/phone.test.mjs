// node tests/browser/phone.test.mjs: a phone-sized touch screen (Chrome's, so not iOS keyboard or scroll bugs)
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { open, sleep, until } from './app.mjs'

let app
before(async () => {
  app = await open({
    'Projects/Projects.base': 'filters:\n  and:\n    - file.inFolder("Projects")\n    - file.ext == "md"\nviews:\n  - type: table\n    name: All\n    order:\n      - file.name\n      - status\n',
    'Projects/Short.md': '---\nstatus: Done\n---\n',
    'Projects/Quarterly report.md': '---\nstatus: Done\n---\n',
    'Projects/Website redesign for the spring launch.md': '---\nstatus: Planned\n---\n',
    'Page.md': 'hello\n',
    'Wide.md': '| Item | Qty | Price |\n| - | - | - |\n| Milk | 2 | 10 |\n| Bread | 3 | 20 |\n\nafter\n',
    'Table.md': '| a | b |\n| - | - |\n| 1 | 2 |\n',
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

test('the top bar stays on the screen, with the save status readable', async () => {
  await app.go('Projects/Website redesign for the spring launch.md')
  for (const t of ['Saved offline', 'Something longer than fits here']) {
    const r = await app.ev(`(() => { const s = document.querySelector('.status'); s.textContent = ${JSON.stringify(t)}; return { right: document.querySelector('.help').getBoundingClientRect().right, cut: s.scrollWidth > s.clientWidth } })()`)
    assert.ok(r.right <= 390, t + JSON.stringify(r))
    assert.equal(r.cut, t !== 'Saved offline', t)
    await app.shot('phone-status')
  }
})

test('a long page title wraps, and stays one line of text', async () => {
  await app.go('Projects/Website redesign for the spring launch.md')
  const h = () => app.ev(`(() => { const t = document.querySelector('.title'); return { h: t.clientHeight, all: t.scrollHeight <= t.clientHeight + 1 && t.scrollWidth <= t.clientWidth, line: parseFloat(getComputedStyle(t).lineHeight) } })()`)
  const long = await h()
  assert.ok(long.all && long.h > 1.8 * long.line, JSON.stringify(long))
  await app.shot('phone-title')
  await app.go('Page.md')
  const short = await h()
  assert.ok(short.h < 1.8 * short.line, JSON.stringify(short))
  await app.click('.title'); await app.key('End')
  await app.type(' that grows and grows while you type')
  assert.ok((await h()).h > 1.8 * short.line)
  await app.key('Enter')
  await until(() => app.has('Page that grows and grows while you type.md'))
  await app.ev(`document.activeElement.blur()`)
  await app.write('Page.md', 'hello\n')
})

test('opening another page puts the keyboard away', async () => {
  await app.go('Page.md'); await app.caretAfter('hello')
  await app.ev(`location.hash = '#/Table.md'`); await app.see(`!!document.querySelector('.bw-table')`); await sleep(300)
  assert.equal(await app.ev(`!!document.activeElement.closest('.bw-editor')`), false)
})

test('a column is picked by its letter', async () => {
  await app.go('Wide.md')
  await app.click('.bw-cell[data-r="1"][data-c="1"]')
  await app.click('.bw-fx-col[data-c="1"]')
  assert.match(await app.text('.bw-cstat'), /Sum\s*5/)
  await app.shot('phone-column')
  await app.go('Table.md') // the next test looks at a table nobody is in
})

test('the settings tabs are one line, and the last one can be reached', async () => {
  await app.ev(`location.hash = '#/.settings'`)
  const tabs = () => app.ev(`(() => { const b = document.querySelector('.set-tabs'), t = [...b.children].map(x => x.getBoundingClientRect()); return { h: b.offsetHeight, tops: new Set(t.map(r => r.top)).size, wide: document.scrollingElement.scrollWidth, last: Math.round(t.at(-1).right) } })()`)
  await app.see(`!!document.querySelector('.set-tabs')`)
  const a = await tabs()
  assert.ok(a.h <= 46 && a.tops === 1 && a.wide <= 390, JSON.stringify(a))
  await app.ev(`document.querySelector('.set-tab:last-child').click()`)
  assert.ok((await tabs()).last <= 390, JSON.stringify(await tabs()))
  await app.shot('phone-settings')
  await app.go('Table.md')
})

// iOS makes the first tap a hover when hovering reveals something
test('nothing appears over a table by hovering', async () => {
  const c = await app.box('.bw-cell')
  await app.mouse('mouseMoved', c.x + 5, c.y + 5, { buttons: 0 }); await sleep(250)
  assert.deepEqual(await app.ev(`[...document.querySelectorAll('.bw-tadd')].map(x => getComputedStyle(x).display === 'none' ? '0' : getComputedStyle(x).opacity)`), ['0', '0', '0', '0'])
})

test('the + under a table is clear of the next line, and showing it moves nothing', async () => {
  app.write('Plus.md', '| A | B |\n| --- | --- |\n| 1 | 2 |\n\nright below\n')
  await app.go('Plus.md')
  const at = () => app.ev(`(() => { const [p, n] = ['.bw-tadd-row', '.bw-table + .bw-p'].map(s => document.querySelector(s).getBoundingClientRect()); return [Math.round(p.bottom - n.top), n.top] })()`)
  const [over, top] = await at()
  assert.ok(over <= 0, `${over} px over the next line`)
  await app.ev(`document.querySelector('.bw-cell[data-r="1"]').focus()`)
  await app.see(`getComputedStyle(document.querySelector('.bw-tadd-row')).opacity === '1'`)
  assert.equal((await at())[1], top)
  await app.shot('phone-plus')
})

test('nothing threw in the page', () => assert.deepEqual(app.errors, []))
