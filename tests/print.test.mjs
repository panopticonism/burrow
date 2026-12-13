// node tests/print.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { propPairs, linkText, printUrl, safeFileName, exportHref, planImages, fileRef, relPath, rootTokens, minifyCss, cssUrls, replaceCssUrls, htmlDoc, escHtml } from '../web/print.js'
import { fmParse } from '../web/fm.js'

test('properties print as key/value text', () => {
  const fm = '---\ntags: [guide, "[[Projects/Burrow|Burrow]]"]\ndone: true\nnext: "[[Roadmap]]"\nupdated: 2026-11-23\nscore: 4.5\nempty:\n---\n'
  assert.deepEqual(propPairs(fmParse(fm).props), [
    ['tags', 'guide, Burrow'], ['done', 'Yes'], ['next', 'Roadmap'], ['updated', 'Nov 23, 2026'], ['score', '4.5'], ['empty', '—'],
  ])
  assert.deepEqual(propPairs([]), [])
  assert.deepEqual(propPairs(null), [])
  assert.deepEqual(propPairs([{ key: 'off', type: 'bool', value: false }]), [['off', 'No']])
})

test('wikilink text', () => {
  assert.equal(linkText('[[Folder/Page]]'), 'Page')
  assert.equal(linkText('[[Page#Heading|Shown]]'), 'Shown')
  assert.equal(linkText('[[Page#Heading]]'), 'Page')
  assert.equal(linkText('plain'), 'plain')
  assert.equal(linkText(null), '')
})

test('external URLs printed after links', () => {
  assert.equal(printUrl('CommonMark spec', 'https://spec.commonmark.org/'), 'spec.commonmark.org')
  assert.equal(printUrl('https://spec.commonmark.org/', 'https://spec.commonmark.org/'), null, 'text is the URL')
  assert.equal(printUrl('spec.commonmark.org', 'https://spec.commonmark.org/0.31/'), null, 'text is the start of the URL')
  assert.equal(printUrl('www.example.com', 'http://example.com'), null)
  assert.equal(printUrl('Roadmap', 'Roadmap.md'), null, 'internal links print no URL')
  assert.equal(printUrl('mail', 'mailto:a@b.c'), null)
  assert.equal(printUrl('', 'https://x.org'), null)
  const long = printUrl('a page', 'https://example.com/' + 'x'.repeat(200))
  assert.ok(long.length <= 80 && long.includes('…'), long)
})

test('download file names', () => {
  assert.equal(safeFileName('Printing and export', 'md'), 'Printing and export.md')
  assert.equal(safeFileName('a/b\\c: d?*', 'html'), 'a b c d.html')
  assert.equal(safeFileName('  ..hidden. ', 'zip'), 'hidden.zip')
  assert.equal(safeFileName('', 'md'), 'Untitled.md')
  assert.equal(safeFileName('Café 日本', '.html'), 'Café 日本.html')
  assert.equal(safeFileName('x'.repeat(300)).length, 120)
  assert.equal(safeFileName('tab\there\n'), 'tab here')
})

test('links in a standalone file', () => {
  for (const h of ['https://x.org', 'http://x.org/a', 'mailto:a@b.c', 'tel:+1', '#heading']) assert.equal(exportHref(h), 'keep', h)
  for (const h of ['Roadmap.md', '../Other/Page.md', '', null, '#/Notes/x.md', 'wikilink:Page', 'javascript:alert(1)', '/api/file?path=x']) assert.equal(exportHref(h), 'text', String(h))
})

test('image budget', () => {
  const MB = 1024 * 1024
  const p = planImages([{ src: 'a', size: 4 * MB }, { src: 'b', size: 5 * MB }, { src: 'a', size: 4 * MB }, { src: 'c', size: 2 * MB }, { src: 'd', size: 1 * MB }, { src: 'e', size: Infinity }], 10 * MB)
  assert.deepEqual([...p.keep], ['a', 'b', 'd'])
  assert.deepEqual(p.over.map(o => o.src), ['c', 'e'])
  assert.equal(p.bytes, 10 * MB)
  assert.equal(planImages([], 10).keep.size, 0)
})

test('file references and relative paths', () => {
  assert.deepEqual(fileRef('/api/file?path=Attachments%2FMountain%20sunrise.jpg&s=tok'), { path: 'Attachments/Mountain sunrise.jpg' })
  assert.deepEqual(fileRef('/api/file?ref=pic.png&t=wiki&s=tok'), { raw: 'pic.png' })
  assert.equal(fileRef('blob:http://x/1'), null)
  assert.equal(relPath('Getting started/Printing and export.md', 'Attachments/Mountain sunrise.jpg'), '../Attachments/Mountain%20sunrise.jpg')
  assert.equal(relPath('Top.md', 'Attachments/a.png'), 'Attachments/a.png')
  assert.equal(relPath('A/B/n.md', 'A/B/img/x.png'), 'img/x.png')
  assert.equal(relPath('A/B/n.md', 'A/C/x.png'), '../C/x.png')
})

test('stylesheet helpers', () => {
  const app = '/* shell */\n:root {\n  --bg: #fff;\n  --fg: #000;\n}\n@media (prefers-color-scheme: dark) {\n  :root {\n    --bg: #111;\n  }\n}\nbody { color: red; }'
  const t = rootTokens(app)
  assert.equal(t.light, ':root {\n  --bg: #fff;\n  --fg: #000;\n}')
  assert.ok(t.dark.startsWith('@media (prefers-color-scheme: dark)') && t.dark.includes('--bg: #111;') && t.dark.trim().endsWith('}'))
  assert.equal(minifyCss('/* x */ a  >  b , c {\n  color : red ;\n  content: "  a  /* b */  ";\n}\n.x :is(.y) { margin: 0 auto }'),
    'a>b,c{color :red;content:"  a  /* b */  "}.x :is(.y){margin:0 auto}')
  assert.equal(minifyCss('a{width:calc(100% - 4px)}'), 'a{width:calc(100% - 4px)}')
  const k = '@font-face{src:url(KaTeX_Main.woff2) format("woff2")}@font-face{src:url("KaTeX_AMS.woff2")}b{background:url(data:image/png;base64,AA)}a{src:url(KaTeX_Main.woff2)}'
  assert.deepEqual(cssUrls(k), ['KaTeX_Main.woff2', 'KaTeX_AMS.woff2'])
  assert.equal(replaceCssUrls(k, new Map([['KaTeX_Main.woff2', 'data:font/woff2;base64,QQ']])).split('data:font/woff2;base64,QQ').length, 3)
})

test('the exported document', () => {
  const d = htmlDoc({ title: 'A <b>&</b> "page"', css: 'a{}</style><script>x</script>', body: '<p>hi</p><script>alert(1)</script><SCRIPT src=x></SCRIPT>' })
  assert.ok(d.startsWith('<!doctype html>'))
  assert.ok(d.includes('<meta charset="utf-8">'))
  assert.ok(d.includes('<title>A &lt;b&gt;&amp;&lt;/b&gt; &quot;page&quot;</title>'))
  assert.ok(!/<script/i.test(d.replace(/<style>[\s\S]*<\/style>/, '')), 'no scripts in the body')
  assert.ok(!d.includes('</style><script>'), 'css cannot close its style element')
  assert.equal(escHtml('<a & "b">'), '&lt;a &amp; &quot;b&quot;&gt;')
})
