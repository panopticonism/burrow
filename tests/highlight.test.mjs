// node tests/highlight.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { highlight, LANGS, langOf } from '../web/highlight.js'

const decode = s => s.replace(/&(amp|lt|gt);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>' })[e])
// [class, text] for every highlighted span (outermost spans only, nested ones flattened into text)
function toks(html) {
  const out = [], re = /<span class="hl-([\w-]+)">|<\/span>|[^<]+/g
  let depth = 0, cur = null, m
  while ((m = re.exec(html))) {
    if (m[1]) { if (!depth++) cur = [m[1], ''] } else if (m[0] === '</span>') { if (!--depth) out.push(cur) } else if (depth) cur[1] += decode(m[0])
  }
  return out
}
const plain = html => decode(html.replace(/<[^>]+>/g, ''))
// every [cls, text] pair must appear as a token
function has(lang, code, ...pairs) {
  const html = highlight(code, lang), t = toks(html)
  assert.equal(plain(html), code, `${lang}: text survives`)
  for (const [c, x] of pairs) assert.ok(t.some(([a, b]) => a === c && b === x), `${lang}: expected ${c} "${x}" in ${JSON.stringify(t)}`)
  return t
}

test('LANGS and aliases', () => {
  assert.ok(LANGS.length >= 19)
  for (const l of LANGS) assert.ok(l.name && l.label && Array.isArray(l.aliases))
  for (const [a, n] of [['js', 'javascript'], ['TSX', 'typescript'], ['rs', 'rust'], ['py', 'python'], ['zsh', 'bash'], ['yml', 'yaml'], ['scss', 'css'],
    ['svg', 'xml'], ['md', 'markdown'], ['c++', 'cpp'], ['h', 'c'], ['cs', 'csharp'], ['patch', 'diff'], ['text', 'plaintext']]) assert.equal(langOf(a)?.name, n, a)
  assert.equal(langOf('elixir'), null)
})

test('javascript', () => {
  has('js', 'const re = /a+b/g, n = 0x1F; // done\nfunction greet(name) { return `hi ${name}` }\nconsole.log(a / b, null)',
    ['kw', 'const'], ['str', '/a+b/g'], ['num', '0x1F'], ['com', '// done'], ['kw', 'function'], ['fn', 'greet'], ['str', '`hi ${name}`'], ['fn', 'log'], ['op', '/'], ['num', 'null'], ['punct', '{'])
})
test('typescript', () => {
  has('ts', 'interface User { id: number }\ntype Id = string\n@Component()\nclass A implements User {}',
    ['kw', 'interface'], ['type', 'User'], ['type', 'number'], ['type', 'Id'], ['meta', '@Component'], ['kw', 'implements'], ['type', 'A'])
})
test('json', () => {
  has('json', '{"name": "burrow", "n": -1.5e3, "ok": true, "x": null}', ['attr', '"name"'], ['str', '"burrow"'], ['num', '-1.5e3'], ['num', 'true'], ['punct', '{'])
})
test('rust', () => {
  has('rust', "#[derive(Debug)]\npub fn main<'a>(x: &'a str) -> Vec<u8> {\n    println!(\"{}\", 'c');\n    let r = r#\"raw\"#;\n}",
    ['meta', '#[derive(Debug)]'], ['kw', 'pub'], ['kw', 'fn'], ['fn', 'main'], ['meta', "'a"], ['type', 'str'], ['type', 'Vec'], ['type', 'u8'], ['fn', 'println!'], ['str', '"{}"'], ['str', "'c'"], ['str', 'r#"raw"#'])
})
test('python', () => {
  has('python', '@dataclass\nclass Pt:\n    def norm(self) -> float:\n        """doc\n        string"""\n        return f"{self.x}" # hi\nprint(True, None)',
    ['meta', '@dataclass'], ['kw', 'class'], ['type', 'Pt'], ['fn', 'norm'], ['var', 'self'], ['str', '"""doc\n        string"""'], ['str', 'f"{self.x}"'], ['com', '# hi'], ['num', 'True'], ['fn', 'print'])
})
test('bash', () => {
  const t = has('bash', '# build\nFOO=1 cargo build --release | grep -v "$HOME/x" && echo ${BAR}\nif [ -f a ]; then rm a; fi',
    ['com', '# build'], ['var', 'FOO'], ['fn', 'cargo'], ['attr', '--release'], ['fn', 'grep'], ['str', '"$HOME/x"'], ['fn', 'echo'], ['var', '${BAR}'], ['kw', 'if'], ['kw', 'then'], ['fn', 'rm'], ['kw', 'fi'])
  assert.ok(!t.some(([c, x]) => c === 'fn' && x === 'build'), 'arguments are not commands')
  assert.match(highlight('echo "hi $USER"', 'sh'), /<span class="hl-str">"hi <span class="hl-var">\$USER<\/span>"<\/span>/)
})
test('yaml', () => {
  has('yaml', '---\nname: burrow # app\nports:\n  - 8080\n  - "x"\nenabled: true\nanchor: &base\nwhen: 2024-01-01', ['meta', '---'], ['attr', 'name'], ['com', '# app'], ['attr', 'ports'], ['num', '8080'],
    ['str', '"x"'], ['num', 'true'], ['var', '&base'])
  assert.ok(!toks(highlight('when: 2024-01-01', 'yaml')).some(([c]) => c === 'num'), 'dates are not numbers')
})
test('toml', () => {
  has('toml', '[package]\nname = "burrow" # n\nversion = 1.5\nedition = 2024-01-01\n[[bin]]\nopt = true', ['type', '[package]'], ['attr', 'name'], ['str', '"burrow"'], ['com', '# n'], ['num', '1.5'],
    ['num', '2024-01-01'], ['type', '[[bin]]'], ['num', 'true'])
})
test('css', () => {
  has('css', '@media (max-width: 760px) {\n  .menu:hover > a, #id { color: #2c6a59 !important; margin: -4px 1.5em; --x: var(--y) }\n}\nbody { background: url(a.png) }',
    ['kw', '@media'], ['fn', '.menu'], ['kw', ':hover'], ['tag', 'a'], ['fn', '#id'], ['attr', 'color'], ['num', '#2c6a59'], ['kw', '!important'], ['num', '-4px'], ['num', '1.5em'],
    ['var', '--x'], ['fn', 'var'], ['tag', 'body'], ['str', 'url(a.png)'])
})
test('html and xml', () => {
  has('html', '<!DOCTYPE html>\n<!-- c -->\n<a href="/x" data-k=\'v\' hidden>&amp;</a>\n<script>const x = 1</script>\n<style>p { color: red }</style>',
    ['meta', '<!DOCTYPE html>'], ['com', '<!-- c -->'], ['punct', '<'], ['tag', 'a'], ['attr', 'href'], ['str', '"/x"'], ['str', "'v'"], ['attr', 'hidden'], ['num', '&amp;'], ['punct', '</'],
    ['kw', 'const'], ['num', '1'], ['tag', 'p'], ['attr', 'color'])
  has('xml', '<?xml version="1.0"?>\n<svg viewBox="0 0 1 1"/>', ['meta', '<?xml version="1.0"?>'], ['tag', 'svg'], ['attr', 'viewBox'], ['punct', '/>'])
})
test('markdown', () => {
  has('md', '# Title\n\nSome **bold**, *it* and `code` [link](https://x.y) [[Note]]\n- [ ] task\n> quote\n\n```js\nlet a = 1\n```',
    ['kw', '# Title'], ['type', '**bold**'], ['var', '*it*'], ['str', '`code`'], ['fn', '[link]'], ['str', '(https://x.y)'], ['fn', '[[Note]]'], ['op', '- [ ]'], ['com', '> quote'],
    ['meta', '```js'], ['kw', 'let'], ['num', '1'], ['meta', '```'])
})
test('sql', () => {
  has('sql', "SELECT id, count(*) FROM notes n -- all\nWHERE n.title ILIKE 'it''s' AND created > $1 LIMIT 10;\nCREATE TABLE t (id uuid PRIMARY KEY)",
    ['kw', 'SELECT'], ['fn', 'count'], ['kw', 'FROM'], ['com', '-- all'], ['kw', 'ILIKE'], ['str', "'it''s'"], ['var', '$1'], ['num', '10'], ['type', 'uuid'], ['kw', 'PRIMARY'])
})
test('go', () => {
  has('go', 'package main\n\nfunc (s *Server) Run(ctx context.Context) error {\n\tmsg := `raw\nline`\n\treturn nil\n}',
    ['kw', 'package'], ['kw', 'func'], ['type', 'Server'], ['fn', 'Run'], ['type', 'Context'], ['type', 'error'], ['str', '`raw\nline`'], ['num', 'nil'])
})
test('java', () => {
  has('java', '@Override\npublic static void main(String[] args) {\n  System.out.println("hi");\n}', ['meta', '@Override'], ['kw', 'public'], ['type', 'void'], ['fn', 'main'], ['type', 'String'], ['fn', 'println'], ['str', '"hi"'])
})
test('c and c++', () => {
  has('c', '#include <stdio.h>\nint main(void) { size_t n = 0; /* x */ return printf("%zu\\n", n); }', ['meta', '#include'], ['str', '<stdio.h>'], ['type', 'int'], ['fn', 'main'], ['type', 'size_t'],
    ['com', '/* x */'], ['kw', 'return'], ['fn', 'printf'], ['str', '"%zu\\n"'])
  has('cpp', 'template <typename T>\nclass Box { std::vector<T> v; constexpr auto get() const noexcept { return nullptr; } };',
    ['kw', 'template'], ['kw', 'typename'], ['kw', 'class'], ['type', 'Box'], ['kw', 'constexpr'], ['type', 'auto'], ['fn', 'get'], ['kw', 'noexcept'], ['num', 'nullptr'])
})
test('csharp', () => {
  has('cs', 'using System;\npublic record Point(int X) { public string Show() => $"P {X}"; }\n#region x', ['kw', 'using'], ['kw', 'record'], ['type', 'Point'], ['type', 'int'], ['type', 'string'],
    ['fn', 'Show'], ['str', '$"P {X}"'], ['meta', '#region'])
})
test('diff', () => {
  has('diff', 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n context\n-old line\n+new line', ['kw', 'diff --git a/x b/x'], ['kw', '--- a/x'], ['kw', '+++ b/x'],
    ['meta', '@@ -1,2 +1,2 @@'], ['del', '-old line'], ['add', '+new line'])
})
test('plain text and empty language: escaped, no spans', () => {
  for (const l of ['', 'plaintext', 'text', null, undefined]) assert.equal(highlight('a <b> & "c" 1', l), 'a &lt;b&gt; &amp; "c" 1')
})

test('escaping', () => {
  for (const l of [...LANGS.map(l => l.name), 'elixir', '']) {
    const code = '<script>alert("x & y")</script> & </span><img src=x onerror=1>'
    const html = highlight(code, l)
    assert.ok(!/<(?!span class="hl-[\w-]+">|\/span>)/.test(html), `${l}: only our own spans are markup: ${html}`)
    assert.equal(plain(html), code, l)
  }
})

test('unterminated strings and comments never throw and keep the text', () => {
  const bad = ['"abc', "'abc", '`abc', '/* abc', '<!-- abc', '"""abc', "'''abc", 'r#"abc', '<a href="x', '```js\nlet', '$(', '${', '\\', '/[', '@@', '#', '', '\u0000￿\ud800']
  for (const l of [...LANGS.map(l => l.name), 'elixir', 'mermaid', '']) for (const b of bad) {
    let html
    assert.doesNotThrow(() => { html = highlight(b + '\nnext line', l) }, `${l} ${b}`)
    assert.equal(plain(html), b + '\nnext line', `${l} ${JSON.stringify(b)}`)
  }
  assert.equal(highlight(undefined, 'js'), '')
  assert.equal(plain(highlight(12345, 'js')), '12345')
})

test('multi-line comments and strings', () => {
  has('js', 'a /* one\ntwo */ b', ['com', '/* one\ntwo */'])
  has('js', 'x = /* open\nto the end', ['com', '/* open\nto the end'])
  has('js', '`a\nb`', ['str', '`a\nb`'])
  has('python', "'''a\nb'''", ['str', "'''a\nb'''"])
  has('html', '<!-- a\nb -->', ['com', '<!-- a\nb -->'])
  has('toml', 'k = """\nmulti\n"""', ['str', '"""\nmulti\n"""'])
  // an unterminated single-line string stops at the end of its line
  const t = has('js', 'let s = "open\nlet t = 1', ['str', '"open'], ['kw', 'let'])
  assert.equal(t.filter(([c]) => c === 'kw').length, 2)
})

test('unknown language: generic strings, numbers, comments', () => {
  has('elixir', 'defmodule A do\n  # comment\n  x = "str" <> \'c\' // 42\nend', ['com', '# comment'], ['str', '"str"'], ['str', "'c'"], ['com', '// 42'])
  has('elixir', 'IO.puts(42)', ['num', '42'], ['fn', 'puts'])
  const t = toks(highlight("don't stop", 'whatever'))
  assert.ok(!t.some(([c]) => c === 'str'), 'apostrophes in prose are not strings')
})

// 5 ms on a developer machine; shared CI runners are a few times slower, so they get more room
// (still far below what a runaway regex would take)
const BUDGET = process.env.CI ? 25 : 5
test(`performance: 1,000 lines under ${BUDGET} ms`, () => {
  const unit = [
    'export async function load(path, { force = false } = {}) {',
    '  const res = await fetch(`/api/note?path=${encodeURIComponent(path)}`) // fetch it',
    "  if (!res.ok) throw new Error('could not load ' + path + ': ' + res.status)",
    '  /* parse */ const data = await res.json(), n = data.items.length * 2.5 / 3',
    '  return { ...data, n, re: /^[a-z]+$/i.test(data.name), ok: true }',
  ]
  const code = Array.from({ length: 1000 }, (_, i) => unit[i % unit.length]).join('\n')
  const big = { js: code, py: code.replace(/\/\/.*/g, '# c'), rust: code, css: code, html: code, md: code, sh: code, yaml: code, sql: code, elixir: code }
  for (const [l, c] of Object.entries(big)) {
    for (let k = 0; k < 5; k++) highlight(c, l) // warm up
    let best = Infinity
    for (let k = 0; k < 7; k++) { const t0 = performance.now(); highlight(c, l); best = Math.min(best, performance.now() - t0) }
    assert.ok(best < BUDGET, `${l}: ${best.toFixed(2)} ms`)
    console.log(`  ${l}: ${best.toFixed(2)} ms for 1,000 lines`)
  }
})
