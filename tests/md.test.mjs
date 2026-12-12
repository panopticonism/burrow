// node tests/md.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { parse, serialize, inlineToHtml, inlineToText, htmlToInline, runsToInline, sanitizeHref, escapeInline, mk,
  fmParse, fmSet, fmAdd, fmRemove, fmRename, fmInner, fmWithInner, wikilinkMd, embedInfo, fmtSpec, parseFormatLine, formatLine } from '../web/md.js'

const strip = bs => bs.map(({ id, src, ...b }) => b)
// the blocks as if every one had been edited (no source to keep)
const fresh = bs => bs.map(({ src, ...b }) => b)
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
// rendered HTML without the source-style hints
const bare = h => h.replace(/ data-md[\w-]*="[^"]*"/g, '').replace(/<span class="md-esc">([^<]*)<\/span>/g, '$1')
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
  // old 2-space files still nest, and are kept as written
  assert.equal(serialize(parse('1. a\n  - kid\n2. b\n')), '1. a\n  - kid\n2. b\n')
  // new children of numbered items in a space-indented file go at the marker width
  const bs = parse('1. a\n2. b\n'); bs.splice(1, 0, mk('ul', 'kid', 1))
  assert.equal(serialize(bs), '1. a\n   - kid\n2. b\n')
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
    assert.equal(inlineToText(back[0].text), t, md)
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
  assert.equal(serialize([t]), '| a | b | c | d |\n|---|:--|--:|:-:|\n| 1 | x \\| y |\n')
  const s = serialize(fresh([t]))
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
    ['ol', 0], ['ol', 0], ['todo', 0], ['todo', 0], ['quote', 0], ['table', 0], ['h4', 0], ['hr', 0], ['p', 0],
  ])
  const bs = parse(readme)
  assert.equal(bs[1].text, 'Project')
  assert.equal(bs[11].text, 'second\ncontinuation')
  assert.equal(bs[12].checked, true)
  assert.equal(bs[14].text, '**Note**\nThis is important.')
  assert.ok(bare(inlineToHtml(bs[2].text)).includes('<img src="https://img.shields.io/badge/ci-passing-green.svg" alt="CI">'))
  assert.ok(bare(inlineToHtml(bs[3].text)).includes('<a href="https://example.com/docs"'))
  assert.equal(bare(inlineToHtml(bs.at(-1).text)), 'Some <strong>bold</strong> and <em>em</em> and snake_case_name.')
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
  for (const [md, html] of cases) assert.equal(bare(inlineToHtml(md)), html, md)
})

test('html is always escaped and hrefs sanitized', () => {
  assert.equal(inlineToHtml('<script>alert(1)</script> & "q"'), '&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;q&quot;')
  assert.equal(inlineToHtml('[x](javascript:alert(1))'), '[x](javascript:alert(1))') // unsafe links stay literal text
  assert.equal(inlineToHtml('[x](JaVa\tScRiPt:alert(1))'), '[x](JaVa\tScRiPt:alert(1))') // whitespace breaks the link syntax
  assert.equal(inlineToHtml('[x]( java\u0000script:alert(1))'), '[x]( java\u0000script:alert(1))')
  assert.equal(inlineToHtml('[x](data:text/html,hi)'), '[x](data:text/html,hi)')
  assert.equal(inlineToHtml('![i](javascript:x)'), '![i](javascript:x)')
  assert.equal(inlineToHtml('![i](mailto:a@b)'), '![i](mailto:a@b)')
  assert.equal(inlineToHtml('[x](" onmouseover="a)'), '[x](&quot; onmouseover=&quot;a)')
  assert.equal(bare(inlineToHtml('[x](a"b)')), '<a href="a&quot;b" target="_blank" rel="noopener noreferrer">x</a>')
  assert.equal(inlineToHtml('`<b>`'), '<code>&lt;b&gt;</code>')
  for (const ok of ['https://a', 'http://a', 'mailto:a@b', '/rel', 'rel/x.md', '#frag', '?q', './x']) assert.ok(sanitizeHref(ok), ok)
  for (const bad of ['javascript:x', 'vbscript:x', 'data:x', 'file:///etc', ' javascript:x', 'java\nscript:x']) assert.equal(sanitizeHref(bad), null, bad)
})

test('htmlToInline: DOM -> markdown details', () => {
  const D = (...k) => el('div', {}, k), T = txt
  // whitespace moved outside emphasis
  assert.equal(htmlToInline(D(T('a'), el('b', {}, [T(' bold ')]), T('c'))), 'a **bold** c')
  assert.equal(htmlToInline(D(el('i', {}, [T(' x')]))), ' *x*')
  // non-breaking spaces are content (notes use them); they are kept
  assert.equal(htmlToInline(D(T('a\u00a0b\u00a0'))), 'a\u00a0b\u00a0')
  // only the escapes that are needed for the text to read back the same
  assert.equal(htmlToInline(D(T('a*b `c` [d] \\ ~~e~~ ~f'))), 'a*b \\`c` [d] \\ ~~e~\\~ ~f')
  assert.equal(htmlToInline(D(T('*a* [b] [[c]] <u>x</u>'))), '*a\\* [b] [[c]\\] \\<u>x</u>')
  assert.equal(htmlToInline(D(T('snake_case _lead trail_ a_'))), 'snake_case _lead trail\\_ a\\_')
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
  assert.equal(inlineToText(parse(s)[0].text.split('\n')[0]), '[!NOTE]')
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
  assert.equal(inlineToText(parse(s)[0].text), '<!-- burrow:wide -->')
  stable(s)
})

// ------------------------------------------------------ column formats

test('column formats: the comment above a table', () => {
  const md = 'intro\n\n<!-- burrow:format B=kr:0 C=%:1 E=num:2 -->\n| a | b | c | d | e |\n| --- | --- | --- | --- | --- |\n| x | 1 | 0,5 | y | 3 |\n\nafter\n'
  stable(md)
  const t = parse(md).find(b => b.type === 'table')
  assert.deepEqual(t.fmt, [null, 'kr:0', '%:1', null, 'num:2'])
  assert.deepEqual(shape(md).map(x => x[0]), ['p', 'table', 'p'])
  // with a wide marker, in either order, with or without blank lines between
  for (const m of ['<!-- burrow:wide -->\n<!-- burrow:format A=$ -->\n', '<!-- burrow:format A=$ -->\n<!-- burrow:extra-wide -->\n',
    '<!-- burrow:wide -->\n\n<!-- burrow:format A=$ -->\n\n', '<!-- burrow:format A=$ -->\n\n<!-- burrow:wide -->\n', '  <!-- burrow:format A=$ -->\n']) {
    const s = m + '| a |\n| --- |\n| 5 |\n'
    stable(s)
    const bs = parse(s)
    assert.equal(bs.length, 1, s)
    assert.deepEqual(bs[0].fmt, ['$'], s)
    assert.equal(!!bs[0].wide, s.includes('wide'), s)
  }
  // inside a list item
  stable('- list\n\n  <!-- burrow:format A=num -->\n  | x |\n  | --- |\n')
  assert.deepEqual(parse('- list\n\n  <!-- burrow:format A=num -->\n  | x |\n  | --- |\n')[1].fmt, ['num'])
})

test('column formats: entries and kinds', () => {
  assert.deepEqual(fmtSpec('kr'), { kind: 'cur', cur: 'kr', pre: false, dp: null })
  assert.deepEqual(fmtSpec('$:2'), { kind: 'cur', cur: '$', pre: true, dp: 2 })
  assert.deepEqual(fmtSpec('€:suf:1'), { kind: 'cur', cur: '€', pre: false, dp: 1 })
  assert.deepEqual(fmtSpec('NOK:0:pre'), { kind: 'cur', cur: 'NOK', pre: true, dp: 0 })
  assert.deepEqual(fmtSpec('%:1'), { kind: 'pct', dp: 1 })
  assert.deepEqual(fmtSpec('num'), { kind: 'num', dp: null })
  assert.equal(fmtSpec('kr.').cur, 'kr.')
  for (const v of ['', 'kr:5', 'kr:0:0', '%:pre', 'num:suf', '1kr', 'a b', 'toolongcur', 'auto', 'kr:x', 'kr:', '-kr', '50%', ':2']) assert.equal(fmtSpec(v), null, v)
  assert.deepEqual(parseFormatLine('<!-- burrow:format  AA=kr   B=% -->'), [null, '%', ...Array(24).fill(null), 'kr'])
  for (const l of ['<!-- burrow:format -->', '<!-- burrow:format B=kr B=% -->', '<!-- burrow:format b=kr -->', '<!-- burrow:format B=kr:9 -->',
    '<!-- burrow:format B -->', '<!--burrow:format B=kr-->', '<!-- burrow:formats B=kr -->', '<!-- burrow:format B=kr --> x']) assert.equal(parseFormatLine(l), null, l)
  assert.equal(formatLine([null, 'kr:0', null, '%:1']), '<!-- burrow:format B=kr:0 D=%:1 -->')
  assert.equal(formatLine([null, null]), '')
})

test('column formats: unknown or garbled comments stay paragraphs, byte for byte', () => {
  for (const md of ['<!-- burrow:format B=kr:9 -->\n| a | b |\n| --- | --- |\n', '<!-- burrow:format -->\n| a |\n| --- |\n',
    '<!-- burrow:format B=kr B=% -->\n| a | b |\n| --- | --- |\n', '<!-- burrow:format B=kr -->\n', '<!-- burrow:format B=kr -->\n\ntext\n',
    '<!-- burrow:format B=kr -->\n\n\n| a |\n| --- |\n', '<!-- burrow:colour B=red -->\n| a |\n| --- |\n',
    '<!-- burrow:format B=kr -->\n<!-- burrow:format C=% -->\n| a | b | c |\n| --- | --- | --- |\n',
    '<!-- burrow:wide -->\n<!-- burrow:wide -->\n| a |\n| --- |\n', '<!-- burrow:format A=kr -->\n<!-- burrow:format A=kr -->\n<!-- burrow:wide -->\n| a |\n| --- |\n']) {
    stable(md)
    assert.notEqual(parse(md)[0].type, 'table', md)
  }
  // the second of two format lines is the table's
  assert.deepEqual(parse('<!-- burrow:format B=kr -->\n<!-- burrow:format C=% -->\n| a | b | c |\n| --- | --- | --- |\n').at(-1).fmt, [null, null, '%'])
  // a paragraph that reads as a format comment, before a table, is escaped so it doesn't attach
  const s = serialize([mk('p', '<!-- burrow:format A=kr -->'), mk('table', '', 0, { rows: [['a']], align: [null] })])
  assert.equal(s, '\\<!-- burrow:format A=kr -->\n\n| a |\n| --- |\n')
  assert.equal(parse(s)[1].fmt, undefined)
  stable(s)
})

test('column formats: changing them rewrites only the comment', () => {
  const md = '<!-- burrow:wide -->\n\n<!--  burrow:format   C=%:1  B=kr -->\n|a|b|c|\n|-|-|-|\n|x|1|2|\n'
  stable(md)
  const t = parse(md)[0]
  // same formats written differently, e.g. a trailing gap after a column op: kept as written
  assert.equal(serialize([{ ...t, fmt: [null, 'kr', '%:1', null] }]), md)
  // one changed: the comment is rewritten where it was, the wide marker and rows stay
  assert.equal(serialize([{ ...t, fmt: [null, 'kr:0', '%:1'] }]), '<!-- burrow:wide -->\n\n<!-- burrow:format B=kr:0 C=%:1 -->\n|a|b|c|\n|-|-|-|\n|x|1|2|\n')
  // all gone: the comment goes; wide off: the marker and its blank line go
  assert.equal(serialize([{ ...t, fmt: [] }]), '<!-- burrow:wide -->\n\n|a|b|c|\n|-|-|-|\n|x|1|2|\n')
  assert.equal(serialize([{ ...t, wide: undefined, wideSep: undefined }]), '<!--  burrow:format   C=%:1  B=kr -->\n|a|b|c|\n|-|-|-|\n|x|1|2|\n')
  assert.equal(serialize([{ ...t, wide: 'extra' }]), '<!-- burrow:extra-wide -->\n\n<!--  burrow:format   C=%:1  B=kr -->\n|a|b|c|\n|-|-|-|\n|x|1|2|\n')
  // added to a plain table: right above it; a new table gets wide on top, format below
  const p = parse('|a|\n|-|\n')[0]
  assert.equal(serialize([{ ...p, fmt: ['num:2'] }]), '<!-- burrow:format A=num:2 -->\n|a|\n|-|\n')
  assert.equal(serialize([mk('table', '', 0, { rows: [['a']], align: [null], wide: true, fmt: ['%'] })]), '<!-- burrow:wide -->\n<!-- burrow:format A=% -->\n| a |\n| --- |\n')
  // a format line added under a wide marker that had a blank line after it
  const w = parse('<!-- burrow:wide -->\n\n|a|\n|-|\n')[0]
  const s = serialize([{ ...w, fmt: ['kr'] }])
  assert.equal(s, '<!-- burrow:wide -->\n\n<!-- burrow:format A=kr -->\n|a|\n|-|\n')
  stable(s)
  assert.deepEqual([parse(s)[0].wide, parse(s)[0].fmt], [true, ['kr']])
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
  // a link written in angle brackets is kept as written; once its href changes it is re-encoded
  assert.equal(viaDom('[x](<Other page.md>)'), '[x](<Other page.md>)')
  assert.equal(htmlToInline(el('div', {}, [el('a', { href: 'Other page.md' }, [txt('x')])])), '[x](Other%20page.md)')
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:x', 'data:text/html,x', 'vbscript:x']) assert.equal(sanitizeHref(bad), null)
})

test('htmlToInline drops the browser placeholder line break typed at the end', () => {
  assert.equal(htmlToInline(dom('hello')), 'hello')
  const d = dom('hello'); d.childNodes[0].nodeValue = 'hello\n\n'
  assert.equal(htmlToInline(d), 'hello\n')
  d.childNodes[0].nodeValue = 'a\nb'
  assert.equal(htmlToInline(d), 'a\nb')
})

// ------------------------------------------------------- lossless editing

// edit block i with fn and return the new markdown
const editAt = (md, i, fn) => { const bs = parse(md); fn(bs[i]); return serialize(bs) }

test('unchanged blocks keep their bytes; an edit only rewrites its own block', () => {
  const md = '* star item\n+ plus item\n\n3) paren\n7) next\n\nSetext\n======\n\n***\n\n~~~~js\ncode\n~~~~\n\npara   \nwith trailing\n\n\n\n|a|b|\n|-|-|\n|1|2|\n|3|4|'
  assert.equal(serialize(parse(md)), md) // includes the missing final newline
  // editing one item keeps the marker style and every other line
  assert.equal(editAt(md, 1, b => { b.text += '!' }), md.replace('+ plus item', '+ plus item!'))
  assert.equal(editAt(md, 2, b => { b.text = 'p2' }), md.replace('3) paren', '3) p2'))
  assert.equal(editAt(md, 4, b => { b.text = 'Title' }), md.replace('Setext\n', 'Title\n'))
  assert.equal(editAt(md, 6, b => { b.text = 'more' }), md.replace('~~~~js\ncode\n~~~~', '~~~~js\nmore\n~~~~'))
  // a table edit rewrites only the changed row
  const t = parse(md).findIndex(b => b.type === 'table')
  assert.equal(editAt(md, t, b => { b.rows[2][1] = '9' }), md.replace('|3|4|', '| 3 | 9 |'))
  // the blank-line run before an edited block is kept
  const pi = parse(md).findIndex(b => b.text === 'para\nwith trailing')
  assert.equal(editAt(md, pi, b => { b.text = 'para\nwith trailing\nand more' }), md.replace('para   \nwith trailing\n', 'para   \nwith trailing\nand more\n'))
})

test('final newline, CRLF and blank-line runs are kept', () => {
  for (const md of ['no newline', 'a\n\n\n\nb', 'a\r\n\r\n- b\r\n  - c\r\n', '\n\n  \nx\n \n', '- a\n\n- loose\n\n\n- list\n']) assert.equal(serialize(parse(md)), md, JSON.stringify(md))
  const bs = parse('a\r\nb\r\n'); bs[0].text = 'z\nb'
  assert.equal(serialize(bs), 'z\r\nb\r\n')
})

test('headings 4-6 are real block types and keep closing hashes', () => {
  assert.deepEqual(shape('#### Four\n\n##### Five ##\n\n###### Six\n').map(x => x[0]), ['h4', 'h5', 'h6'])
  stable('#### Four\n\n##### Five ##\n\n###### Six ######\n')
  assert.equal(editAt('##### Five ##\n', 0, b => { b.text = 'Fünf' }), '##### Fünf ##\n')
  assert.equal(serialize([mk('h6', 'x')]), '###### x\n')
})

test('nested lists: tab or space indentation is detected and used for new items', () => {
  const tabs = '- a\n\t- b\n\t\t- c\n- d\n'
  assert.deepEqual(parse(tabs).indent, { tab: true, width: 2 })
  assert.deepEqual(shape(tabs).map(x => x[1]), [0, 1, 2, 0])
  assert.equal(serialize(parse(tabs)), tabs)
  const bs = parse(tabs); bs.splice(3, 0, mk('ul', 'new', 1))
  assert.equal(serialize(bs), '- a\n\t- b\n\t\t- c\n\t- new\n- d\n')
  const sp4 = '- a\n    - b\n- c\n', b4 = parse(sp4)
  assert.deepEqual(b4.indent, { tab: false, width: 4 })
  b4.push(mk('ul', 'd', 1))
  assert.equal(serialize(b4), '- a\n    - b\n- c\n    - d\n')
  // mixed files round-trip; an edited item keeps its own indentation
  const mixed = '- a\n\t- tab\n  - two spaces\n- b\n    - four\n'
  assert.equal(serialize(parse(mixed)), mixed)
  assert.equal(editAt(mixed, 2, b => { b.text = 'edited' }), mixed.replace('  - two spaces', '  - edited'))
  // numbered items in space-indented files: children at the marker width
  const ol = parse('1. a\n2. b\n'); ol.push(mk('ul', 'x', 1))
  assert.equal(serialize(ol), '1. a\n2. b\n   - x\n')
})

test('front matter is kept verbatim, as a document field', () => {
  const fm = '---\ntitle: A\ntags:\n  - x\n---\n', md = fm + '# Body\n'
  const bs = parse(md)
  assert.equal(bs.frontmatter, fm)
  assert.deepEqual(shape(md), [['h1', 0, 'Body']])
  assert.equal(serialize(bs), md)
  assert.equal(serialize(parse(fm)), fm)
  assert.equal(serialize(parse('---\n---\n')), '---\n---\n')
  // CRLF and odd spacing stay byte for byte
  const crlf = '---\r\nkey:   "v"  \r\n---\r\n\r\ntext\r\n'
  assert.equal(parse(crlf).frontmatter, '---\r\nkey:   "v"  \r\n---\r\n')
  assert.equal(serialize(parse(crlf)), crlf)
  // not front matter: not at the very start, or never closed
  assert.equal(parse('\n---\na: 1\n---\n').frontmatter, undefined)
  assert.equal(parse('---\na: 1\n').frontmatter, undefined)
  // a document without front matter gets one only when asked
  const doc = parse('x\n')
  assert.equal(serialize(doc), 'x\n')
  doc.frontmatter = fmAdd(null, 'Owner', 'Sam')
  assert.equal(serialize(doc), '---\nOwner: Sam\n---\nx\n')
})

test('front matter properties: types, and an edit touches only its key', () => {
  const fm = '---\nsource-id: 1-2\nbase: "[[Projects.base]]"\nTags:\n  - one\n  - "[[Two]]"\nCreated: 2024-03-18T09:30:00\nDate: 2024-03-18\nDone: false\nVersion: 3\ncover:\nFiles: []\nSummary: \'it\'\'s\'\n---\n'
  const P = fmParse(fm)
  assert.equal(P.ok, true)
  assert.deepEqual(P.props.map(p => [p.key, p.type, p.value]), [
    ['source-id', 'text', '1-2'], ['base', 'link', '[[Projects.base]]'], ['Tags', 'list', ['one', '[[Two]]']],
    ['Created', 'datetime', '2024-03-18T09:30:00'], ['Date', 'date', '2024-03-18'], ['Done', 'bool', false],
    ['Version', 'number', '3'], ['cover', 'empty', ''], ['Files', 'list', []], ['Summary', 'text', "it's"]])
  const only = (a, b) => { const x = a.split('\n'), y = b.split('\n'); return x.filter(l => !y.includes(l)) }
  assert.equal(fmSet(fm, 'source-id', 'abc'), fm.replace('source-id: 1-2', 'source-id: abc'))
  assert.equal(fmSet(fm, 'Summary', 'new'), fm.replace("Summary: 'it''s'", "Summary: 'new'"))
  assert.equal(fmSet(fm, 'Done', true), fm.replace('Done: false', 'Done: true'))
  assert.equal(fmSet(fm, 'cover', 'x: y'), fm.replace('cover:', 'cover: "x: y"'))
  // lists keep untouched items' lines; new wikilink items are quoted
  assert.equal(fmSet(fm, 'Tags', ['one', '[[Two]]', '[[Three]]']), fm.replace('  - "[[Two]]"\n', '  - "[[Two]]"\n  - "[[Three]]"\n'))
  assert.equal(fmSet(fm, 'Tags', ['[[Two]]']), fm.replace('  - one\n', ''))
  assert.equal(fmSet(fm, 'Tags', []), fm.replace('Tags:\n  - one\n  - "[[Two]]"\n', 'Tags: []\n'))
  assert.equal(fmSet(fm, 'Files', ['a']), fm.replace('Files: []', 'Files:\n  - a'))
  assert.deepEqual(only(fmRemove(fm, 'Version'), fm), [])
  assert.equal(fmRemove(fm, 'Version'), fm.replace('Version: 3\n', ''))
  assert.equal(fmRename(fm, 'Tags', 'tags'), fm.replace('Tags:', 'tags:'))
  assert.equal(fmRename(fm, 'Tags', 'Done'), fm) // taken
  assert.equal(fmAdd(fm, 'New key', ['a']), fm.replace('---\n', '').replace(/---\n$/, '') .replace(/^/, '---\n') + 'New key:\n  - a\n---\n')
  // CRLF front matter writes CRLF lines
  const c = '---\r\na: 1\r\nb: 2\r\n---\r\n'
  assert.equal(fmSet(c, 'a', 'x'), '---\r\na: x\r\nb: 2\r\n---\r\n')
  assert.equal(fmAdd(c, 'z', 'q'), '---\r\na: 1\r\nb: 2\r\nz: q\r\n---\r\n')
})

test('front matter outside the supported YAML is shown raw, never rewritten', () => {
  for (const fm of ['---\na:\n  nested: 1\n---\n', '---\nt: |\n  multi\n  line\n---\n', '---\nx: &anchor 1\ny: *anchor\n---\n', '---\nm: {a: 1}\n---\n',
    '---\nq: "unclosed\n---\n', '---\na: 1\na: 2\n---\n', '---\nl:\n  - a: 1\n---\n', '---\nplain: multi\n  line\n---\n']) {
    const P = fmParse(fm)
    assert.equal(P.ok, false, fm)
    assert.equal(fmSet(fm, 'a', 'z'), fm)
    assert.equal(serialize(parse(fm + 'x\n')), fm + 'x\n')
    assert.equal(fmWithInner(fm, fmInner(fm)), fm)
  }
  assert.equal(fmWithInner('---\r\na: 1\r\n---\r\n', 'a: 1\nb: 2'), '---\r\na: 1\r\nb: 2\r\n---\r\n')
})

test('wikilinks and embeds render and survive the DOM exactly', () => {
  const md = 'see [[Page]], [[Page|alias]], [[Page#Heading]], [[#Local]] and ![[pic.png|200]] end'
  const html = inlineToHtml(md)
  assert.ok(html.includes('<a class="md-wl" data-wikilink="Page" data-md="[[Page]]">Page</a>'))
  assert.ok(html.includes('data-wikilink="Page" data-md="[[Page|alias]]">alias</a>'))
  assert.ok(html.includes('data-wikilink="Page" data-heading="Heading"'))
  assert.ok(html.includes('<span class="md-embed" contenteditable="false" data-md-raw="![[pic.png|200]]" data-t="pic.png" data-embed="wiki" data-w="200">pic.png</span>'))
  assert.equal(viaDom(md), md)
  assert.equal(inlineToText('[[Page|alias]]'), 'alias')
  // an edited link text becomes the alias; brackets are never escaped
  const d = dom(inlineToHtml('[[Page]] x')); d.childNodes[0].childNodes[0].nodeValue = 'Other words'
  assert.equal(htmlToInline(d), '[[Page|Other words]] x')
  assert.equal(wikilinkMd('Target', 'Shown'), '[[Target|Shown]]')
  assert.equal(wikilinkMd('Target', 'Target'), '[[Target]]')
  // in a table cell, the pipe is escaped by the table and the link survives
  stable('| [[a\\|b]] |\n| --- |\n')
  assert.equal(parse('| [[a\\|b]] |\n| --- |\n')[0].rows[0][0], '[[a|b]]')
})

test('inline source is kept: delimiters, escapes, link forms, html, nbsp', () => {
  for (const md of ['__strong__ and _em_', '\\# not a heading \\- x', '1\\. not a list', '[x](<a b.md> "title")', '[https://a.com](https://a.com)',
    '<https://a.com>', 'a <u>underlined *it*</u> b', '`` code ``', 'brackets [x] and [ ] stay', 'a\u00a0b', 'a\u200bb', '**[x](https://a.com)**',
    '<u>**bold**</u>', '*a* *b*', 'snake_case and a_b_c', '<span style="x">kept</span> <b>tag</b>', '&amp; &nbsp; entities', 'C:\\Users\\x']) {
    assert.equal(viaDom(md), md, md)
  }
  assert.equal(bare(inlineToHtml('a <u>b</u>')), 'a <u>b</u>')
  // typed text that looks like syntax is escaped just enough
  const t = s => htmlToInline(el('div', {}, [txt(s)]))
  assert.equal(t('<u>x</u>'), '\\<u>x</u>')
  assert.equal(t('[[Page]]'), '[[Page]\\]')
  assert.equal(inlineToText(t('*a* `b` [c](d)')), '*a* `b` [c](d)')
})

test('callouts typed as [!TIP]- and [!tip]+ Title round-trip', () => {
  stable('> [!TIP]-\n')
  stable('> [!tip]+ Title\n> body\n')
  assert.deepEqual(co('> [!TIP]- \n').map(x => [x.kindRaw, x.fold, x.title]), [['TIP', '-', '']])
  assert.deepEqual(co('> [!tip]+ Title\n').map(x => [x.kind, x.kindRaw, x.fold, x.title]), [['tip', 'tip', '+', 'Title']])
  assert.equal(serialize([mk('callout', 'b', 0, { kind: 'tip', kindRaw: 'tip', fold: '+', title: 'Title' })]), '> [!tip]+ Title\n> b\n')
})

test('embeds: targets, sizes and kinds are parsed into rendering hints', () => {
  const I = md => { const x = embedInfo(md); return x && [x.raw, x.kind, x.alt, x.w, x.h, x.sub] }
  assert.deepEqual(I('![[pic.png]]'), ['pic.png', 'wiki', '', null, null, null])
  assert.deepEqual(I('![[pic.png|300]]'), ['pic.png', 'wiki', '', 300, null, null])
  assert.deepEqual(I('![[pic.png| 300x200 ]]'), ['pic.png', 'wiki', '', 300, 200, null])
  assert.deepEqual(I('![[pic.png|A cat|240]]'), ['pic.png', 'wiki', 'A cat', 240, null, null])
  assert.deepEqual(I('![[pic.png|A cat]]'), ['pic.png', 'wiki', 'A cat', null, null, null])
  assert.deepEqual(I('![[sub/Doc.pdf#page=3]]'), ['sub/Doc.pdf', 'wiki', '', null, null, 'page=3'])
  assert.deepEqual(I('![[Other note]]'), ['Other note', 'wiki', '', null, null, null])
  assert.deepEqual(I('![[Projects.base]]'), ['Projects.base', 'wiki', '', null, null, null])
  // relative markdown images are attachments too (raw: the destination, escapes removed, still %-encoded)
  assert.deepEqual(I('![a cat](img/cat%201.png)'), ['img/cat%201.png', 'href', 'a cat', null, null, null])
  assert.deepEqual(I('![a cat|300](<img/cat 1.png>)'), ['img/cat 1.png', 'href', 'a cat', 300, null, null])
  assert.deepEqual(I('![](a\\_b.pdf#page=2 "t")'), ['a_b.pdf', 'href', '', null, null, 'page=2'])
  // external and absolute images stay plain <img>, with the width honoured
  assert.equal(I('![x](https://a.example/b.png)'), null)
  assert.equal(I('![x](/api/file?path=b.png)'), null)
  assert.ok(inlineToHtml('![x|120](https://a.example/b.png)').startsWith('<img src="https://a.example/b.png" alt="x" width="120"'))
  assert.ok(inlineToHtml('![x|120x90](https://a.example/b.png)').includes('width="120" height="90"'))
  // not embeds
  assert.equal(I('[[pic.png]]'), null)
  assert.equal(I('`![[pic.png]]`'), null)
  assert.equal(I('\\![[pic.png]]'), null)
  assert.equal(I('![i](javascript:x)'), null)
  // a text alias that ends in digits but has no pipe is not a size
  assert.deepEqual(I('![[pic.png|Figure 3]]'), ['pic.png', 'wiki', 'Figure 3', null, null, null])
})

test('embeds: atomic in the DOM, whatever the editor renders inside them', () => {
  for (const md of ['![[pic.png]]', '![[pic.png|300]]', 'a ![[x.pdf]] b ![[y.mp3]] c', '![a|200](rel/p.png) and ![b](<s p.png>)', '[![b](x.svg)](https://ci)',
    '**![[pic.png]]** *x*', '![[Note#Head|alias]]', '![[a.png]]![[b.png]]', '![[a.png]]\n![[b.png]]', '![](a\\_b.png)', '![[pic.png]] ']) {
    assert.equal(viaDom(md), md, md)
    // the editor replaces the label with a card or <img>: the markdown is unchanged
    const d = dom(inlineToHtml(md))
    const walk = n => { for (const c of n.childNodes) if (c.nodeType === 1) { if (c.getAttribute('data-embed')) c.childNodes.splice(0, 9, el('img', { src: '/api/file?path=x', alt: 'other' }), el('span', {}, [txt('report.pdf · 2 MB')])); else walk(c) } }
    walk(d)
    assert.equal(htmlToInline(d), md, md)
  }
  // embeds inside blocks round-trip through the DOM like any other inline
  for (const md of ['![[pic.png|300]]\n', '- ![[a.pdf]]\n', '> ![[b.png]]\n', '| ![[c.png\\|80]] |\n| --- |\n']) stable(md)
  assert.equal(inlineToText('see ![[pic.png|300]]'), 'see pic.png')
  // a hand-made chip without the embed marker still needs its text to match
  const chip = el('div', {}, [el('span', { 'data-md-raw': '![[x.png]]', 'data-t': 'x.png' }, [txt('edited')])])
  assert.equal(htmlToInline(chip), 'edited')
})

// ------------------------------------------------------------- math

test('math blocks round-trip exactly', () => {
  stable('Text\n\n$$\nx = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}\n$$\n\n$$e^{i\\pi} + 1 = 0$$\n')
  stable('$$ \\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned} $$\n')
  stable('- item\n\n  $$\n  x^2\n  $$\n')
  stable('$$\n$$\n')
  assert.deepEqual(shape('$$\nx^2\n$$\n\n$$y$$\n'), [['math', 0, 'x^2'], ['math', 0, 'y']])
  assert.deepEqual(shape('  $$\n  a\n  b\n  $$\n').map(x => x[2]), ['a\nb'])
})

test('$$ that is not a math block stays text', () => {
  // inside a code fence
  assert.deepEqual(shape('```\n$$\nx\n$$\n```\n'), [['code', 0, '$$\nx\n$$']])
  stable('```\n$$\nx\n$$\n```\n')
  // unclosed, closed after a blank line, text after the closing $$
  for (const md of ['$$\nx\n', '$$\nx\n\ny\n$$\n', '$$x$$ and more\n']) {
    assert.ok(!parse(md).some(b => b.type === 'math'), md)
    stable(md)
  }
})

test('math blocks are written back from their fields', () => {
  const b = parse('$$\nx\n$$\n')
  b[0].text = 'y\n\nz'
  assert.equal(serialize(b), '$$\ny\nz\n$$\n')
  const one = parse('$$x$$\n')
  one[0].text = 'y'
  assert.equal(serialize(one), '$$y$$\n')
  assert.equal(serialize([mk('math', 'a^2', 0)]), '$$\na^2\n$$\n')
})

test('inline math follows Obsidian rules', () => {
  const tex = md => [...inlineToHtml(md).matchAll(/data-math="([^"]*)"/g)].map(m => decode(m[1]))
  assert.deepEqual(tex('Area $\\pi r^2$ here'), ['\\pi r^2'])
  assert.deepEqual(tex('Prices like $5 and $10 stay text'), [])
  assert.deepEqual(tex('$ x$ and $x $ are not math'), [])
  assert.deepEqual(tex('$x$5 is not math'), [])
  assert.deepEqual(tex('an escaped \\$x$ dollar'), [])
  assert.deepEqual(tex('code `$x$` is code'), [])
  assert.deepEqual(tex('$5 and `$` then'), [])
  assert.deepEqual(tex('$a\\$b$'), ['a\\$b'])
  assert.deepEqual(tex('display $$\\sum_k k$$ inline'), ['\\sum_k k'])
  assert.deepEqual(tex('$a\nb$'), [])
  assert.match(inlineToHtml('$$x$$'), /md-math-d/)
  assert.equal(inlineToText('Area $\\pi r^2$.'), 'Area \\pi r^2.')
})

test('inline math round-trips through the editor DOM', () => {
  for (const md of ['Area $\\pi r^2$ here', 'Prices like $5 and $10.', 'An escaped \\$20 and $x$.', '**bold $x^2$** and *$y$*',
    '$a$**b**', 'code `$x$` and `$` alone', 'display $$\\int_0^1 x\\,dx$$ end', 'cost $5, tax $1', '$$ alone and $ alone'])
    assert.equal(viaDom(md), md, md)
  // the raw source survives whatever the atom shows (KaTeX output replaces its contents)
  const d = dom(inlineToHtml('a $x^2$ b'))
  d.childNodes[1].childNodes = [txt('garbage from katex')]
  assert.equal(htmlToInline(d), 'a $x^2$ b')
})

test('a formula opened for editing is read back as its source', () => {
  const src = t => el('span', { class: 'md-math-src' }, [txt(t)])
  assert.equal(htmlToInline(el('div', {}, [txt('a '), src('$x+1$'), txt(' b')])), 'a $x+1$ b')
  // typed past the closing $: the formula and plain text after it
  assert.equal(htmlToInline(el('div', {}, [txt('a '), src('$x$ more')])), 'a $x$ more')
  // no longer a formula: plain text, escaped only as far as needed
  assert.equal(htmlToInline(el('div', {}, [src('$x')])), '$x')
  // "$y$" typed as plain text (not made a formula) stays text: a dollar gets escaped
  const typed = htmlToInline(el('div', {}, [txt('typed '), txt('$y$')]))
  assert.doesNotMatch(inlineToHtml(typed), /md-math/)
  assert.equal(inlineToText(typed), 'typed $y$')
})

test('math in tables and callouts round-trips', () => {
  stable('| Name | Formula |\n| --- | --- |\n| Pythagoras | $a^2 + b^2 = c^2$ |\n| Price | $5 and $10 |\n')
  stable('> [!tip] Euler $e^{i\\pi}$\n> Area $A = \\pi r^2$, **bold $x$**\n> $$\n> x^2\n> $$\n')
  const t = parse('| a |\n| - |\n| $x$ |\n')
  assert.equal(t[0].rows[1][0], '$x$')
  t[0].rows.push(['$y$'])
  assert.equal(serialize(t), '| a |\n| - |\n| $x$ |\n| $y$ |\n')
})

test('formula cells round-trip: =, \\= and a | inside a formula string', () => {
  const md = '| Item | Total |\n| --- | ---: |\n| a | =B2*C2 |\n| b | \\=not a formula |\n| c | =IF(A2="x\\|y",1,0) |\n| d | `=code` |\n| e | =\'Monthly budget\'!$B$2 |\n'
  stable(md)
  const t = parse(md)[0]
  // the cell keeps the formula text as written; the escaped pipe is a pipe
  assert.deepEqual(t.rows.map(r => r[1]), ['Total', '=B2*C2', '\\=not a formula', '=IF(A2="x|y",1,0)', '`=code`', "='Monthly budget'!$B$2"])
  // an edited formula with a pipe is written back escaped
  t.rows[5][1] = '=CONCAT("a|b",B2*C2)'
  assert.equal(serialize([t]), md.replace("| e | ='Monthly budget'!$B$2 |", '| e | =CONCAT("a\\|b",B2*C2) |'))
  assert.equal(parse(serialize([t]))[0].rows[5][1], '=CONCAT("a|b",B2*C2)')
  // \= renders as a literal = and comes back escaped from the DOM
  assert.equal(inlineToText('\\=5'), '=5')
  assert.equal(viaDom('\\=5'), '\\=5')
})

test('text colour and highlight: written as Obsidian does, read back exactly', () => {
  for (const md of ['a ==hi== b', 'x <mark style="background: #e5484d40;">red</mark> y', '<span style="color: #d44c47">red **b**</span>',
    '<mark>plain</mark>', '<span style="color: tomato">custom</span>', '**==bold hl==**', '==a <span style="color: #337ea9">blue</span> b==',
    'a == b == c', '<span style="x">kept</span>', '<span style="color: #d44c47"><span style="color: #337ea9">in</span> out</span>']) {
    assert.equal(viaDom(md), md, md)
  }
  // typed text that looks like a highlight is escaped
  const t = s => htmlToInline(el('div', {}, [txt(s)]))
  assert.equal(inlineToText(t('==not==')), '==not==')
  assert.equal(inlineToText(t('<mark>x</mark>')), '<mark>x</mark>')
  // marks applied in the editor (data-fg / data-hl), and "" taking a colour off
  const D = (...k) => el('div', {}, k), T = txt
  assert.equal(htmlToInline(D(T('a '), el('span', { 'data-fg': 'red' }, [T('b')]))), 'a <span style="color: #d44c47">b</span>')
  assert.equal(htmlToInline(D(el('mark', { 'data-hl': 'yellow' }, [T('x')]))), '==x==')
  assert.equal(htmlToInline(D(el('mark', { 'data-hl': 'blue' }, [T('x')]))), '<mark style="background: #2e8fd940;">x</mark>')
  assert.equal(htmlToInline(D(el('span', { 'data-fg': 'red' }, [T('a '), el('span', { 'data-fg': '' }, [T('b')])]))), '<span style="color: #d44c47">a </span>b')
  // recolouring drops the old way of writing it
  assert.equal(htmlToInline(D(el('span', { 'data-fg': 'tomato', 'data-md': '<span style="color: tomato">|</span>' }, [el('span', { 'data-fg': 'green' }, [T('c')])]))), '<span style="color: #448361">c</span>')
})

test('block ids: kept as written, found, and replaced in place', async () => {
  const { blockIdOf, withBlockId, partMarkdown, replacePart, headingRef } = await import('../web/md.js')
  for (const md of ['Anna Berg · anna@example.org ^contact', '**b** ^x-1', 'not an id^x', 'a ^ b', '^own']) assert.equal(viaDom(md), md, md)
  assert.equal(blockIdOf('a ^contact'), 'contact')
  assert.equal(blockIdOf('a^contact'), null)
  assert.equal(withBlockId('a ^old', 'new'), 'a ^new')
  assert.equal(inlineToText('Anna ^contact'), 'Anna')
  // typed after the id: the id moves back to the end
  const d = dom(inlineToHtml('Anna ^contact')); d.childNodes.push({ nodeType: 3, nodeName: '#text', nodeValue: ' Berg' })
  assert.equal(htmlToInline(d), 'Anna Berg ^contact')
  const page = '---\ntags: [x]\n---\n# Trip\n\n- Call:\n  - **Anna** ^contact\n    - Office: Tue\n    - Phone: 1\n  - Bob\n\nEnd.\n'
  assert.equal(partMarkdown(page, '^contact'), '- **Anna** ^contact\n  - Office: Tue\n  - Phone: 1\n')
  assert.equal(partMarkdown(page, '^nope'), null)
  assert.equal(replacePart(page, '^contact', '- **Anna B** ^contact\n  - Office: Wed\n').page, '---\ntags: [x]\n---\n# Trip\n\n- Call:\n  - **Anna B** ^contact\n    - Office: Wed\n  - Bob\n\nEnd.\n')
  // the id comes back if the edit dropped it
  assert.equal(replacePart('A ^p\n\nB\n', '^p', 'A changed\n').page, 'A changed ^p\n\nB\n')
})

test('block ids on a line of their own, and heading sections', async () => {
  const { partMarkdown, replacePart, headingRef, sameHeading } = await import('../web/md.js')
  const page = 'Intro\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n^budget\n\n> [!note] Hi\n> body\n\n^c1\n\n- one\n  - two\n- three\n\n^list\n\n# Plan\n\nText\n\n## Who to call\n\n- Anna\n\n### Detail\n\nd\n\n## Next\n\nn\n'
  assert.equal(partMarkdown(page, '^budget'), '| a | b |\n| - | - |\n| 1 | 2 |\n')
  assert.equal(partMarkdown(page, '^c1'), '> [!note] Hi\n> body\n')
  assert.equal(partMarkdown(page, '^list'), '- one\n  - two\n- three\n')
  assert.equal(partMarkdown(page, 'Who to call'), '## Who to call\n\n- Anna\n\n### Detail\n\nd\n')
  assert.equal(partMarkdown(page, 'who TO call'), '## Who to call\n\n- Anna\n\n### Detail\n\nd\n')
  assert.equal(partMarkdown(page, 'Plan#Detail'), '### Detail\n\nd\n')
  assert.equal(partMarkdown(page, 'Nope'), null)
  const t = replacePart(page, '^budget', '| a | b |\n| - | - |\n| 1 | 3 |\n')
  assert.equal(t.page, page.replace('| 1 | 2 |', '| 1 | 3 |'))
  const h = replacePart(page, 'Who to call', '## Who we call\n\n- Anna\n- Bob\n')
  assert.equal(h.heading, 'Who we call')
  assert.equal(h.page, page.replace('## Who to call\n\n- Anna\n\n### Detail\n\nd\n', '## Who we call\n\n- Anna\n- Bob\n'))
  // a section keeps a heading
  assert.equal(replacePart(page, 'Next', 'only text\n').page, page.replace('## Next\n\nn\n', '## Next\n\nonly text\n'))
  assert.equal(headingRef('**Who** to [[call]]?'), 'Who to call?')
  assert.ok(sameHeading('Who to call', 'who  to call'))
})

test('mentions, dates and reminders: atoms that keep their markdown', async () => {
  const { setPeople, parseWhen, dateLabel } = await import('../web/md.js')
  setPeople([{ username: 'sam', name: 'Sam Lee' }, { username: 'owner', name: 'Owner' }, { username: 'a.b', name: 'AB' }])
  for (const md of [
    'Hi @sam. and a@b.org, @nobody',
    '- [ ] Call ⏰ 2026-12-10 09:00 @owner',
    'Due 📅 2027-01-02, and ⏰ 2026-12-10 (no time)',
    '(@a.b) and @a.b. done',
    '📅 2026-12-10 09:00 stays a date and a time',
    'not ⏰ 2026-13-40, not 📅2026-02-30',
  ]) assert.equal(viaDom(md), md, md)
  const h = inlineToHtml('Hi @sam and @owner')
  assert.match(h, /data-user="sam"[^>]*>@Sam Lee</)
  assert.match(inlineToHtml('a@sam'), /^a@sam$/)
  assert.match(inlineToHtml('⏰ 2026-12-10 09:00'), /class="md-chip md-remind/)
  setPeople(null)
  assert.equal(inlineToHtml('@sam'), '@sam')
  const now = new Date(2026, 11, 9, 14, 0)
  assert.deepEqual(parseWhen('tomorrow 3pm', now), { date: '2026-12-10', time: '15:00' })
  assert.deepEqual(parseWhen('next fri', now), { date: '2026-12-18', time: null })
  assert.deepEqual(parseWhen('dec 1', now), { date: '2027-12-01', time: null })
  assert.deepEqual(parseWhen('3pm', now), { date: '2026-12-09', time: '15:00' })
  assert.deepEqual(parseWhen('1pm', now), { date: '2026-12-10', time: '13:00' })
  assert.equal(parseWhen('blah', now), null)
  assert.equal(dateLabel('2026-12-10', now), 'Tomorrow')
  assert.equal(dateLabel('2027-01-02', now), 'Jan 2, 2027')
})

test('a database property renamed or retyped in a row', async () => {
  const { renameFm, retypeFm } = await import('../web/md.js')
  const fm = '---\nstatus: Open\nstatus.options: [Open, Done]\ndue: soon\ntags: a, b\nn: "5"\n---\n'
  assert.equal(renameFm(fm, 'status', 'state'), '---\nstate: Open\nstate.options: [Open, Done]\ndue: soon\ntags: a, b\nn: "5"\n---\n')
  assert.equal(renameFm(fm, 'nope', 'x'), fm)
  assert.equal(renameFm(fm, 'status', 'due'), fm) // the row has one already: left alone
  assert.equal(retypeFm(fm, 'tags', 'multiselect'), '---\nstatus: Open\nstatus.options: [Open, Done]\ndue: soon\ntags:\n  - a\n  - b\nn: "5"\n---\n')
  assert.equal(retypeFm(fm, 'n', 'number'), fm.replace('n: "5"', 'n: 5'))
  assert.equal(retypeFm(fm, 'due', 'date'), fm) // doesn't convert: kept
  assert.equal(retypeFm(fm, 'status', 'select'), fm) // already one value
  assert.equal(retypeFm(fm, 'status', 'text'), fm)
  assert.equal(retypeFm(fm, 'missing', 'number'), fm)
  assert.equal(retypeFm('---\nx: [[A]]\n---\n', 'x', 'number'), '---\nx: [[A]]\n---\n')
})

test('a database property deleted from a row', async () => {
  const { removeFm } = await import('../web/md.js')
  const fm = '---\nstatus: Open\nstatus.options: [Open, Done]\nowner: Sam\n---\n'
  assert.equal(removeFm(fm, 'status'), '---\nowner: Sam\n---\n')
  assert.equal(removeFm(fm, 'owner'), '---\nstatus: Open\nstatus.options: [Open, Done]\n---\n')
  assert.equal(removeFm(fm, 'nope'), fm)
})

test('orderFm: properties take a new order in their own places, every line kept', async () => {
  const { orderFm } = await import('../web/md.js')
  const fm = '---\ntitle: A\n# a comment\ntags:\n  - x\n  - "y"\nstatus: Done\nstatus.options: [Done, Open]\n\nrating: 5\n---\n'
  assert.equal(orderFm(fm, ['rating', 'status', 'tags', 'title']),
    '---\nrating: 5\n# a comment\nstatus: Done\ntags:\n  - x\n  - "y"\nstatus.options: [Done, Open]\n\ntitle: A\n---\n')
  // back again, byte for byte
  assert.equal(orderFm(orderFm(fm, ['rating', 'status', 'tags', 'title']), ['title', 'tags', 'status', 'rating']), fm)
  // a row with only some of them orders those, the rest stay put
  assert.equal(orderFm('---\nb: 2\nz: 0\na: 1\n---\n', ['a', 'b']), '---\na: 1\nz: 0\nb: 2\n---\n')
  assert.equal(orderFm('---\r\nb: 2\r\na: 1\r\n---\r\n', ['a', 'b']), '---\r\na: 1\r\nb: 2\r\n---\r\n')
  // unparsed front matter is left alone
  const odd = '---\na: [1,\n---\n'
  assert.equal(orderFm(odd, ['a']), odd)
})
