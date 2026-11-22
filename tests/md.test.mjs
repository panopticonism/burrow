// node tests/md.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { parse, serialize, inlineToHtml, htmlToInline, runsToInline, sanitizeHref, escapeInline, mk } from '../web/md.js'

const strip = bs => bs.map(({ id, ...b }) => b)
const shape = md => strip(parse(md)).map(b => [b.type, b.indent, b.text])
function stable(md, exact = true) {
  const s1 = serialize(parse(md))
  if (exact) assert.equal(s1, md)
  assert.equal(serialize(parse(s1)), s1)
  assert.deepEqual(strip(parse(s1)), strip(parse(serialize(parse(s1)))))
  return s1
}

// --- tiny DOM shim: parses the HTML that inlineToHtml produces (plus a few browser-isms)
const decode = s => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: '\u00a0' })[e])
const txt = t => ({ nodeType: 3, nodeName: '#text', nodeValue: t })
const el = (name, attrs = {}, kids = []) => ({ nodeType: 1, nodeName: name.toUpperCase(), childNodes: kids, getAttribute: k => attrs[k] ?? null })
function dom(html) {
  const root = el('div'), stack = [root]
  const re = /<(\/?)([a-z]+)([^>]*)>|([^<]+)/gi
  let m
  while ((m = re.exec(html))) {
    if (m[4]) { stack.at(-1).childNodes.push(txt(decode(m[4]))); continue }
    if (m[1]) { stack.pop(); continue }
    const attrs = {}
    for (const a of m[3].matchAll(/([a-z-]+)="([^"]*)"/g)) attrs[a[1]] = decode(a[2])
    const node = el(m[2], attrs)
    stack.at(-1).childNodes.push(node)
    if (!/^(br|img)$/i.test(m[2])) stack.push(node)
  }
  return root
}
const viaDom = md => htmlToInline(dom(inlineToHtml(md)))

// ------------------------------------------------------------- blocks

test('every block type round-trips exactly', () => {
  stable(`# H1

## H2

### H3

Plain *paragraph* with **bold**, ~~strike~~, \`code\` and [a link](https://example.com).

- bullet
- another
- [ ] open task
- [x] done task
1. first
2. second
3. third

> a quote
> second line

<details>
<summary>Closed toggle</summary>

hidden child

</details>

<details open>
<summary>Open toggle</summary>

</details>

\`\`\`js
const a = 1
\`\`\`

\`\`\`mermaid
graph TD
  A-->B
\`\`\`

| Name | Qty | Note |
| :--- | ---: | :---: |
| apple | 3 | a \\| b |
| pear |  | x |

---

last
`)
})

test('ordered lists are numbered sequentially per run', () => {
  const bs = [mk('ol', 'a'), mk('ol', 'b'), mk('ol', 'x', 1), mk('ol', 'c'), mk('p', 'break'), mk('ol', 'd')]
  assert.equal(serialize(bs), '1. a\n2. b\n   1. x\n3. c\n\nbreak\n\n1. d\n')
  assert.deepEqual(shape('3. a\n7. b\n'), [['ol', 0, 'a'], ['ol', 0, 'b']])
})

test('children of numbered items nest at the marker width (GitHub-compatible)', () => {
  const md = '1. First\n   - child bullet\n   - [ ] child todo\n     1. grandchild\n        more\n2. Second\n'
  assert.equal(serialize(parse(md)), md)
  // old 2-space files still nest, and are rewritten at 3 spaces
  assert.equal(serialize(parse('1. a\n  - kid\n2. b\n')), '1. a\n   - kid\n2. b\n')
  // two-digit markers push children to 4 spaces
  const ten = Array.from({ length: 10 }, (_, i) => `${i + 1}. n`).join('\n') + '\n    - under ten\n'
  assert.equal(serialize(parse(ten)), ten)
})

test('nesting: lists and toggles inside toggles inside lists', () => {
  const md = `- top
  - child
    - grandchild
  <details open>
  <summary>toggle in list</summary>

  para in toggle

  - list in toggle
    <details>
    <summary>toggle in list in toggle</summary>

    - [ ] deep todo

    \`\`\`
    code deep
    \`\`\`

    </details>

  </details>
- back at top
`
  // ul→toggle gets a blank line, so normalise once and check exact stability afterwards
  const s = stable(md, false)
  assert.deepEqual(shape(s), [
    ['ul', 0, 'top'], ['ul', 1, 'child'], ['ul', 2, 'grandchild'], ['toggle', 1, 'toggle in list'],
    ['p', 2, 'para in toggle'], ['ul', 2, 'list in toggle'], ['toggle', 3, 'toggle in list in toggle'],
    ['todo', 4, 'deep todo'], ['code', 4, 'code deep'], ['ul', 0, 'back at top'],
  ])
  stable(s)
  const t = parse(s).find(b => b.text === 'toggle in list')
  assert.equal(t.open, true)
})

test('toggle children are indented relative to the toggle line', () => {
  const bs = [mk('toggle', 'T', 0, { open: true }), mk('p', 'c', 1), mk('ul', 'l', 1), mk('ul', 'n', 2), mk('p', 'out', 0)]
  assert.equal(serialize(bs), '<details open>\n<summary>T</summary>\n\nc\n\n- l\n  - n\n\n</details>\n\nout\n')
  assert.deepEqual(shape(serialize(bs)), [['toggle', 0, 'T'], ['p', 1, 'c'], ['ul', 1, 'l'], ['ul', 2, 'n'], ['p', 0, 'out']])
})

test('empty paragraphs map to extra blank lines', () => {
  const E = () => mk('p', '')
  const cases = [
    [[], ''],
    [[E()], '\n'],
    [[E(), E()], '\n\n'],
    [[mk('p', 'a'), mk('p', 'b')], 'a\n\nb\n'],
    [[mk('p', 'a'), E(), mk('p', 'b')], 'a\n\n\nb\n'],
    [[mk('p', 'a'), E(), E(), mk('p', 'b')], 'a\n\n\n\nb\n'],
    [[E(), mk('p', 'a')], '\na\n'],
    [[mk('p', 'a'), E()], 'a\n\n'],
    [[mk('ul', 'a'), mk('ul', 'b')], '- a\n- b\n'],
    [[mk('ul', 'a'), E(), mk('ul', 'b')], '- a\n\n\n- b\n'],
    [[mk('toggle', 't'), E(), E()], '<details>\n<summary>t</summary>\n\n</details>\n\n\n'],
  ]
  for (const [bs, md] of cases) {
    assert.equal(serialize(bs), md)
    assert.deepEqual(strip(parse(md)).map(b => [b.type, b.text]), bs.map(b => [b.type, b.text]), JSON.stringify(md))
  }
  // empty paragraphs inside a toggle
  const tg = [mk('toggle', 't', 0, { open: true }), mk('p', '', 1), mk('p', 'x', 1), mk('p', '', 1)]
  assert.deepEqual(shape(serialize(tg)), [['toggle', 0, 't'], ['p', 1, ''], ['p', 1, 'x'], ['p', 1, '']])
  // a loose third-party list imports without phantom paragraphs
  assert.deepEqual(shape('- a\n\n- b\n'), [['ul', 0, 'a'], ['ul', 0, 'b']])
})

test('paragraph text that looks like a block marker is escaped', () => {
  const texts = ['# not a heading', '- not a list', '* star', '+ plus', '1. not ordered', '2) paren', '> not a quote',
    '---', '***', '```js', '~~~', '| not | table |', '<details>', '</details>', '<summary>x</summary>', '===', '-', '#']
  for (const t of texts) {
    const md = serialize([mk('p', t)])
    const back = parse(md)
    assert.equal(back.length, 1, md)
    assert.equal(back[0].type, 'p', md)
    assert.equal(serialize(back), md)
    assert.equal(inlineToHtml(back[0].text).replace(/&gt;/g, '>').replace(/&lt;/g, '<'), t, md)
  }
  assert.equal(serialize([mk('p', '# a\n- b')]), '\\# a\n\\- b\n')
  assert.equal(serialize([mk('ul', '[ ] not a todo')]), '- \\[ ] not a todo\n')
  assert.equal(parse(serialize([mk('ul', '[ ] not a todo')]))[0].type, 'ul')
})

test('multi-line text: soft line breaks survive', () => {
  stable('line one\nline two\n')
  stable('- item\n  continued\n- next\n')
  stable('> q1\n>\n> q2\n')
  assert.deepEqual(shape('Setext\n======\n\nSub\n---\n'), [['h1', 0, 'Setext'], ['h2', 0, 'Sub']])
})

test('code fences containing backticks and indentation', () => {
  const code = mk('code', 'before\n```\ninside\n````\nafter', 0, { lang: 'md' })
  const md = serialize([code])
  assert.ok(md.startsWith('`````md\n'))
  assert.equal(parse(md)[0].text, code.text)
  stable(md)
  const ind = [mk('ul', 'x'), mk('code', '  indented\n\nblank above', 1, { lang: 'py' })]
  const s = serialize(ind)
  assert.equal(s, '- x\n\n  ```py\n    indented\n\n  blank above\n  ```\n')
  assert.deepEqual(strip(parse(s))[1], { type: 'code', text: '  indented\n\nblank above', indent: 1, lang: 'py' })
  assert.equal(parse('```\n```\n')[0].text, '')
  assert.equal(parse('~~~\na\n~~~\n')[0].text, 'a')
  assert.equal(parse('```\nunclosed\n')[0].text, 'unclosed')
})

test('mermaid fences', () => {
  const md = '```mermaid\nsequenceDiagram\n  A->>B: hi\n```\n'
  const [b] = parse(md)
  assert.equal(b.type, 'code')
  assert.equal(b.lang, 'mermaid')
  stable(md)
})

test('tables: alignment, escaped pipes, ragged rows', () => {
  const [t] = parse('| a | b | c | d |\n|---|:--|--:|:-:|\n| 1 | x \\| y |\n')
  assert.deepEqual(t.align, [null, 'left', 'right', 'center'])
  assert.deepEqual(t.rows, [['a', 'b', 'c', 'd'], ['1', 'x | y', '', '']])
  const s = serialize([t])
  assert.equal(s, '| a | b | c | d |\n| --- | :--- | ---: | :---: |\n| 1 | x \\| y |  |  |\n')
  stable(s)
  // no leading/trailing pipes (GFM)
  assert.deepEqual(parse('a | b\n--|--\n1 | 2\n')[0].rows, [['a', 'b'], ['1', '2']])
  // a pipe in prose is not a table
  assert.equal(parse('a | b\n')[0].type, 'p')
})

test('toggle titles with markup and odd html', () => {
  stable('<details>\n<summary>**Bold** title</summary>\n\nx\n\n</details>\n')
  assert.deepEqual(shape('<details><summary>One line</summary>\nbody\n</details>\n'), [['toggle', 0, 'One line'], ['p', 1, 'body']])
  const s = serialize([mk('toggle', 'a </summary> b')])
  assert.equal(parse(s)[0].text, 'a \\</summary> b')
})

test('serialize clamps impossible indentation', () => {
  const s = serialize([mk('p', 'a', 3), mk('p', 'b', 5)])
  assert.equal(s, 'a\n\n  b\n')
  stable(s)
})

test('imports typical README markdown sensibly', () => {
  const readme = `<!-- comment -->
# Project   #

[![CI](https://img.shields.io/badge/ci-passing-green.svg)](https://ci.example.com)

A *short* intro that is
hard-wrapped across lines. See https://example.com/docs.

Install
-------

\`\`\`bash
$ npm install --save thing
\`\`\`

* one
* two
    * nested four spaces
        * deeper

1) first
2) second
   continuation

- [X] shipped
- [ ] todo

> **Note**
> This is important.

Column | Value
:----- | ----:
a      | 1

#### Deep heading

***

Some __bold__ and _em_ and snake_case_name.
`
  const s = serialize(parse(readme))
  assert.deepEqual(shape(readme).map(x => x.slice(0, 2)), [
    ['p', 0], ['h1', 0], ['p', 0], ['p', 0], ['h2', 0], ['code', 0], ['ul', 0], ['ul', 0], ['ul', 1], ['ul', 2],
    ['ol', 0], ['ol', 0], ['todo', 0], ['todo', 0], ['quote', 0], ['table', 0], ['h3', 0], ['hr', 0], ['p', 0],
  ])
  const bs = parse(readme)
  assert.equal(bs[1].text, 'Project')
  assert.equal(bs[11].text, 'second\ncontinuation')
  assert.equal(bs[12].checked, true)
  assert.equal(bs[14].text, '**Note**\nThis is important.')
  assert.ok(inlineToHtml(bs[2].text).includes('<img src="https://img.shields.io/badge/ci-passing-green.svg" alt="CI">'))
  assert.ok(inlineToHtml(bs[3].text).includes('<a href="https://example.com/docs"'))
  assert.equal(inlineToHtml(bs.at(-1).text), 'Some <strong>bold</strong> and <em>em</em> and snake_case_name.')
  assert.equal(serialize(parse(s)), s)
})

test('CRLF, BOM, tabs', () => {
  assert.deepEqual(shape('\uFEFF# a\r\n\r\n-\tb\r\n\t- c\r\n'), [['h1', 0, 'a'], ['ul', 0, 'b'], ['ul', 1, 'c']])
})

// ------------------------------------------------------------- inline

test('inline formatting renders', () => {
  const cases = [
    ['**b** *i* _i_ __b__ ~~s~~ `c`', '<strong>b</strong> <em>i</em> <em>i</em> <strong>b</strong> <s>s</s> <code>c</code>'],
    ['***both***', '<strong><em>both</em></strong>'],
    ['***a** b*', '<em><strong>a</strong> b</em>'],
    ['***a* b**', '<strong><em>a</em> b</strong>'],
    ['**a *b* c**', '<strong>a <em>b</em> c</strong>'],
    ['a**b**c', 'a<strong>b</strong>c'],
    ['snake_case_word', 'snake_case_word'],
    ['2 * 3 * 4', '2 * 3 * 4'],
    ['**unclosed', '**unclosed'],
    ['`` a ` b ``', '<code>a ` b</code>'],
    ['`**not bold**`', '<code>**not bold**</code>'],
    ['\\*lit\\* \\_x\\_ \\` \\\\', '*lit* _x_ ` \\'],
    ['[t](https://x.com/a_(b)) after', '<a href="https://x.com/a_(b)" target="_blank" rel="noopener noreferrer">t</a> after'],
    ['[t](<a b.md> "title")', '<a href="a b.md" target="_blank" rel="noopener noreferrer">t</a>'],
    ['[**b** t](#x)', '<a href="#x" target="_blank" rel="noopener noreferrer"><strong>b</strong> t</a>'],
    ['go to https://a.com/x?y=1, then.', 'go to <a href="https://a.com/x?y=1" target="_blank" rel="noopener noreferrer">https://a.com/x?y=1</a>, then.'],
    ['(see https://a.com/w_(x))', '(see <a href="https://a.com/w_(x)" target="_blank" rel="noopener noreferrer">https://a.com/w_(x)</a>)'],
    ['<https://a.com>', '<a href="https://a.com" target="_blank" rel="noopener noreferrer">https://a.com</a>'],
    ['line\nbreak', 'line<br>break'],
    ['end\n', 'end<br><br>'],
  ]
  for (const [md, html] of cases) assert.equal(inlineToHtml(md), html, md)
})

test('html is always escaped and hrefs sanitized', () => {
  assert.equal(inlineToHtml('<script>alert(1)</script> & "q"'), '&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;q&quot;')
  assert.equal(inlineToHtml('[x](javascript:alert(1))'), 'x')
  assert.equal(inlineToHtml('[x](JaVa\tScRiPt:alert(1))'), '[x](JaVa\tScRiPt:alert(1))') // whitespace breaks the link syntax
  assert.equal(inlineToHtml('[x]( java\u0000script:alert(1))'), 'x')
  assert.equal(inlineToHtml('[x](data:text/html,hi)'), 'x')
  assert.equal(inlineToHtml('![i](javascript:x)'), 'i')
  assert.equal(inlineToHtml('![i](mailto:a@b)'), 'i')
  assert.equal(inlineToHtml('[x](" onmouseover="a)'), '[x](&quot; onmouseover=&quot;a)')
  assert.equal(inlineToHtml('[x](a"b)'), '<a href="a&quot;b" target="_blank" rel="noopener noreferrer">x</a>')
  assert.equal(inlineToHtml('`<b>`'), '<code>&lt;b&gt;</code>')
  for (const ok of ['https://a', 'http://a', 'mailto:a@b', '/rel', 'rel/x.md', '#frag', '?q', './x']) assert.ok(sanitizeHref(ok), ok)
  for (const bad of ['javascript:x', 'vbscript:x', 'data:x', 'file:///etc', ' javascript:x', 'java\nscript:x']) assert.equal(sanitizeHref(bad), null, bad)
})

test('htmlToInline: DOM -> markdown details', () => {
  const D = (...k) => el('div', {}, k), T = txt
  // whitespace moved outside emphasis
  assert.equal(htmlToInline(D(T('a'), el('b', {}, [T(' bold ')]), T('c'))), 'a **bold** c')
  assert.equal(htmlToInline(D(el('i', {}, [T(' x')]))), ' *x*')
  // nbsp -> space
  assert.equal(htmlToInline(D(T('a\u00a0b\u00a0'))), 'a b ')
  // escapes
  assert.equal(htmlToInline(D(T('a*b `c` [d] \\ ~~e~~ ~f'))), 'a\\*b \\`c\\` \\[d\\] \\\\ \\~\\~e\\~\\~ ~f')
  // underscore only escaped next to non-alphanumerics
  assert.equal(htmlToInline(D(T('snake_case _lead trail_ a_'))), 'snake_case \\_lead trail\\_ a\\_')
  // link whose text equals its href -> bare url
  assert.equal(htmlToInline(D(el('a', { href: 'https://a.com/x' }, [T('https://a.com/x')]), T(' next'))), 'https://a.com/x next')
  assert.equal(htmlToInline(D(el('a', { href: 'https://a.com/x' }, [T('https://a.com/x')]), T('. end'))), 'https://a.com/x. end')
  assert.equal(htmlToInline(D(el('a', { href: 'https://a.com' }, [T('https://a.com')]), T('abc'))), '[https://a.com](https://a.com)abc')
  assert.equal(htmlToInline(D(el('a', { href: 'https://a.com/x' }, [T('site')]))), '[site](https://a.com/x)')
  assert.equal(htmlToInline(D(el('a', { href: 'a b(c).md' }, [T('f')]))), '[f](a%20b%28c%29.md)')
  // ! before a link must not become an image
  assert.equal(htmlToInline(D(T('wow!'), el('a', { href: '#x' }, [T('x')]))), 'wow\\![x](#x)')
  // nested marks + code innermost
  assert.equal(htmlToInline(D(el('b', {}, [T('a '), el('code', {}, [T('x`y')]), T(' b')]))), '**a ``x`y`` b**')
  assert.equal(htmlToInline(D(el('code', {}, [T('`tick')]))), '`` `tick ``')
  assert.equal(htmlToInline(D(el('strong', {}, [el('em', {}, [T('a')]), T(' b')]))), '***a* b**')
  assert.equal(htmlToInline(D(el('em', {}, [el('strong', {}, [T('a')]), T(' b')]))), '***a** b*')
  // adjacent same marks merge, browser tags and styles map
  assert.equal(htmlToInline(D(el('b', {}, [T('a')]), el('strong', {}, [T('b')]))), '**ab**')
  assert.equal(htmlToInline(D(el('strike', {}, [T('s')]), el('span', { style: 'font-weight: 700' }, [T('w')]))), '~~s~~**w**')
  // <br>, trailing placeholder <br>, empty marks dropped
  assert.equal(htmlToInline(D(T('a'), el('br'), T('b'), el('br'))), 'a\nb')
  assert.equal(htmlToInline(D(el('b', {}, [T(' ')]), el('br'))), ' ')
  assert.equal(htmlToInline(D(el('img', { src: 'https://x/i.png', alt: 'a]' }))), '![a\\]](https://x/i.png)')
  assert.equal(runsToInline([{ t: 'x', m: { b: 1, i: 1 } }]), '***x***')
  assert.equal(escapeInline('*a* [b]'), '\\*a\\* \\[b\\]')
})

test('inline round-trips through the DOM', () => {
  const samples = [
    'plain text', '**bold** and *italic* and ~~strike~~', '***both*** and **bold *nested* bold**',
    '`code` with `` ` `` backtick', '[link **bold**](https://a.com/x) tail', 'https://bare.example.com/path',
    'see https://a.com.', 'snake_case and \\_x\\_', 'a\\*b\\*c', 'escaped \\[brackets\\] \\` \\\\',
    'line one\nline two', '![img](https://i.example/x.png) and [![b](https://i/x.svg)](https://ci)',
    '**a**b**c**', '*a*b', 'x ~~y~~z', '[a](https://a.com)[b](https://b.com)', 'wow\\![x](#y)',
    'mixed *it **bo*** end', '**~~s b~~**', '[**l**](#a)', '**[l](#a) x**', 'text with < & > "q"',
  ]
  for (const md of samples) {
    const once = viaDom(md)
    assert.equal(inlineToHtml(once), inlineToHtml(md), `render changed: ${md} -> ${once}`)
    assert.equal(viaDom(once), once, `not stable: ${md}`)
  }
})

test('block round-trip through the DOM (editor path)', () => {
  const md = '# T *i*\n\n- **a** b\n- [ ] `c`\n\nx https://a.com y\n'
  const bs = parse(md).map(b => ({ ...b, text: viaDom(b.text) }))
  assert.equal(serialize(bs), md)
})

// ------------------------------------------------------------- callouts

const co = md => strip(parse(md)).map(({ type, kind, kindRaw, fold, title, text }) => ({ type, kind, kindRaw, fold, title, text }))

test('callouts: every GitHub kind round-trips', () => {
  for (const K of ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']) {
    const md = `> [!${K}]\n> Body *text*\n`
    stable(md)
    assert.deepEqual(co(md), [{ type: 'callout', kind: K.toLowerCase(), kindRaw: K, fold: '', title: '', text: 'Body *text*' }])
  }
})

test('callouts: multi-line text, blank lines and lists kept literally', () => {
  const md = '> [!WARNING]\n> line one\n> line two\n>\n> - item\n> - item 2\n> 1. num\n> > nested\n\nafter\n'
  stable(md)
  const [b, p] = co(md)
  assert.equal(b.text, 'line one\nline two\n\n- item\n- item 2\n1. num\n> nested')
  assert.equal(p.text, 'after')
  assert.deepEqual(shape('> [!TIP]\n'), [['callout', 0, '']])
  stable('> [!TIP]\n')
  stable('- list\n\n  > [!NOTE]\n  > nested callout\n')
})

test('callouts: Obsidian case, titles and fold markers are preserved', () => {
  stable('> [!note]+ Custom title\n> line one\n> line two\n')
  stable('> [!note]+ Custom title\n> - a\n> - b\n\n- outside\n')
  stable('> [!tip]- Folded **bold** title\n> hidden\n')
  stable('> [!Warning] Mixed case\n')
  stable('> [!note]\n> lower\n')
  assert.deepEqual(co('> [!note]+ Custom title\n> body\n'), [{ type: 'callout', kind: 'note', kindRaw: 'note', fold: '+', title: 'Custom title', text: 'body' }])
  assert.deepEqual(co('> [!tip]-\n> x\n')[0].fold, '-')
  // trailing spaces after the marker are tolerated
  assert.deepEqual(co('> [!NOTE]   \n> x\n')[0].text, 'x')
})

test('callouts: Obsidian aliases map to the five styles; unknown kinds round-trip as note', () => {
  const map = { info: 'note', todo: 'note', abstract: 'note', summary: 'note', tldr: 'note', example: 'note', quote: 'note', cite: 'note',
    success: 'tip', check: 'tip', done: 'tip', hint: 'tip', question: 'tip', help: 'tip', faq: 'tip', attention: 'important',
    warning: 'warning', bug: 'warning', failure: 'warning', fail: 'warning', missing: 'warning', danger: 'caution', error: 'caution', foo: 'note' }
  for (const [raw, kind] of Object.entries(map)) {
    for (const r of [raw, raw.toUpperCase()]) {
      const md = `> [!${r}] T\n> body\n`
      stable(md)
      assert.equal(co(md)[0].kind, kind, r)
      assert.equal(co(md)[0].kindRaw, r)
    }
  }
})

test('callouts: never confused with plain quotes', () => {
  // not a header: text glued to the marker, or no kind
  for (const md of ['> [!NOTE]text\n> x\n', '> [!] x\n', '> [x] y\n', '> plain\n> [!NOTE]\n']) {
    stable(md)
    assert.equal(parse(md)[0].type, 'quote', md)
  }
  // a quote whose text is literally a header is escaped on save, and stays a quote
  const q = [{ ...mk('quote', '[!NOTE]\nbody'), id: 'x' }]
  const s = serialize(q)
  assert.equal(s, '> \\[!NOTE]\nbody'.replace('\nbody', '\n> body') + '\n')
  assert.equal(parse(s)[0].type, 'quote')
  assert.equal(inlineToHtml(parse(s)[0].text.split('\n')[0]), '[!NOTE]')
  // new callouts get the uppercase GitHub style
  assert.equal(serialize([mk('callout', 'hi', 0, { kind: 'tip' })]), '> [!TIP]\nhi'.replace('\nhi', '\n> hi') + '\n')
  assert.equal(serialize([mk('callout', '', 0, { kind: 'caution', title: 'Careful', fold: '-' })]), '> [!CAUTION]- Careful\n')
  // a callout directly followed by a quote stays two blocks
  stable('> [!NOTE]\n> a\n\n> quote\n')
  assert.deepEqual(shape('> [!NOTE]\n> a\n\n> quote\n').map(x => x[0]), ['callout', 'quote'])
})

// ------------------------------------------------------- wide tables

test('wide tables: marker before the table', () => {
  const md = 'intro\n\n<!-- burrow:wide -->\n| a | b |\n| --- | ---: |\n| 1 | 2 |\n\nafter\n'
  stable(md)
  const t = parse(md).find(b => b.type === 'table')
  assert.equal(t.wide, true)
  assert.deepEqual(shape(md).map(x => x[0]), ['p', 'table', 'p'])
  stable('- list\n\n  <!-- burrow:wide -->\n  | x |\n  | --- |\n')
  assert.equal(parse('- list\n\n  <!-- burrow:wide -->\n  | x |\n  | --- |\n')[1].wide, true)
  // turning it off drops the marker; a plain table has none
  assert.equal(serialize([{ ...t, wide: false }]), '| a | b |\n| --- | ---: |\n| 1 | 2 |\n')
  assert.equal(parse('| a |\n| --- |\n')[0].wide, undefined)
})

test('wide tables: a blank line between marker and table is tolerated', () => {
  const md = '<!-- burrow:wide -->\n\n| a |\n| --- |\n'
  stable(md)
  assert.equal(parse(md).length, 1)
  assert.equal(parse(md)[0].wide, true)
  // two blank lines: not attached
  const md2 = '<!-- burrow:wide -->\n\n\n| a |\n| --- |\n'
  stable(md2)
  assert.deepEqual(shape(md2).map(x => x[0]), ['p', 'p', 'table'])
})

test('wide tables: a stray marker stays a paragraph', () => {
  for (const md of ['<!-- burrow:wide -->\n', '<!-- burrow:wide -->\n\ntext\n', 'a\n\n<!-- burrow:wide -->\n\n- list\n',
    '<!-- burrow:wide -->\n\n- a | b\n- \\| -\n', '<!-- burrow:wide -->\n\n\n| a |\n| --- |\n']) {
    stable(md)
    assert.equal(parse(md)[0].type === 'table', false, md)
  }
  // a paragraph that reads as the marker, followed by a plain table, is escaped so the table stays narrow
  const bs = [mk('p', '<!-- burrow:wide -->'), mk('table', '', 0, { rows: [['a']], align: [null] })]
  const s = serialize(bs)
  assert.equal(s, '\\<!-- burrow:wide -->\n\n| a |\n| --- |\n')
  assert.equal(parse(s)[1].wide, undefined)
  assert.equal(inlineToHtml(parse(s)[0].text), '&lt;!-- burrow:wide --&gt;')
  stable(s)
})

// ------------------------------------------------------ relative links

test('relative links survive sanitisation and round-trip', () => {
  for (const href of ['Other%20page.md', '../Folder/Page.md', 'Page.md#heading', './a/b.md', '/abs/Page.md', '#local', 'Folder/Sub%20dir/N%C3%A9e.md?x=1']) {
    assert.equal(sanitizeHref(href), href)
    const md = `see [the page](${href}) here`
    assert.ok(inlineToHtml(md).includes(`href="${href.replace(/&/g, '&amp;')}"`), href)
    assert.equal(viaDom(md), md, href)
    stable(md + '\n')
    stable(`| [p](${href}) |\n| --- |\n`)
  }
  // a link with a space in angle brackets is re-encoded, and still resolves the same
  assert.equal(viaDom('[x](<Other page.md>)'), '[x](Other%20page.md)')
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:x', 'data:text/html,x', 'vbscript:x']) assert.equal(sanitizeHref(bad), null)
})

test('htmlToInline drops the browser placeholder line break typed at the end', () => {
  assert.equal(htmlToInline(dom('hello')), 'hello')
  const d = dom('hello'); d.childNodes[0].nodeValue = 'hello\n\n'
  assert.equal(htmlToInline(d), 'hello\n')
  d.childNodes[0].nodeValue = 'a\nb'
  assert.equal(htmlToInline(d), 'a\nb')
})
