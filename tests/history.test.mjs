// node tests/history.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { diffText, diffWords, collapse } from '../web/history.js'

const lines = t => { const l = t.replace(/\r\n/g, '\n').split('\n'); if (l.at(-1) === '') l.pop(); return l }
// the rows must rebuild both sides exactly
function check(a, b) {
  const d = diffText(a, b)
  assert.deepEqual(d.rows.filter(r => r.t !== '+').map(r => r.text), lines(a), 'old side')
  assert.deepEqual(d.rows.filter(r => r.t !== '-').map(r => r.text), lines(b), 'new side')
  for (const r of d.rows) if (r.w) assert.equal(r.w.map(s => s[1]).join(''), r.text, 'word runs rebuild the line')
  return d
}
// LCS length by DP, to check the diff is minimal on small inputs
function lcsLen(a, b) {
  const A = lines(a), B = lines(b), dp = Array.from({ length: A.length + 1 }, () => new Array(B.length + 1).fill(0))
  for (let i = 1; i <= A.length; i++) for (let j = 1; j <= B.length; j++) dp[i][j] = A[i - 1] === B[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1])
  return dp[A.length][B.length]
}
const kept = d => d.rows.filter(r => r.t === '=').length

test('empty and identical', () => {
  assert.deepEqual(check('', '').rows, [])
  assert.equal(check('', '').changed, false)
  const d = check('a\nb\n', 'a\nb\n')
  assert.equal(d.changed, false)
  assert.equal(d.rows.length, 2)
  assert.deepEqual(check('', 'x\ny').rows.map(r => r.t), ['+', '+'])
  assert.deepEqual(check('x\ny', '').rows.map(r => r.t), ['-', '-'])
})

test('all changed', () => {
  const d = check('a\nb\nc', 'x\ny\nz')
  assert.deepEqual(d.rows.map(r => r.t), ['-', '-', '-', '+', '+', '+'])
})

test('insert, delete, replace in the middle', () => {
  let d = check('a\nb\nc', 'a\nX\nb\nc')
  assert.deepEqual(d.rows.map(r => r.t), ['=', '+', '=', '='])
  d = check('a\nb\nc', 'a\nc')
  assert.deepEqual(d.rows.map(r => r.t), ['=', '-', '='])
  d = check('one\nthe quick brown fox\nthree', 'one\nthe quick red fox\nthree')
  assert.deepEqual(d.rows.map(r => r.t), ['=', '-', '+', '='])
  assert.deepEqual(d.rows[1].w, [[0, 'the quick '], [1, 'brown'], [0, ' fox']])
  assert.deepEqual(d.rows[2].w, [[0, 'the quick '], [1, 'red'], [0, ' fox']])
})

test('moved block stays minimal and exact', () => {
  const a = 'h\n1\n2\n3\nm\nn\no\np\nt', b = 'h\nm\nn\no\np\n1\n2\n3\nt'
  const d = check(a, b)
  assert.equal(kept(d), lcsLen(a, b))
})

test('minimal on random small inputs', () => {
  let seed = 7
  const rnd = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
  for (let k = 0; k < 400; k++) {
    const gen = () => Array.from({ length: rnd(12) }, () => 'abcde'[rnd(5)]).join('\n')
    const a = gen(), b = gen()
    assert.equal(kept(check(a, b)), lcsLen(a, b), JSON.stringify([a, b]))
  }
})

test('CRLF and trailing newline', () => {
  let d = check('a\r\nb\r\n', 'a\nb\n')
  assert.equal(d.changed, false); assert.equal(d.eol, true); assert.equal(d.nl, false)
  d = check('a\nb', 'a\nb\n')
  assert.equal(d.changed, false); assert.equal(d.nl, true); assert.equal(d.eol, false)
  d = check('a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n')
  assert.deepEqual(d.rows.map(r => r.t), ['=', '-', '+', '='])
  assert.ok(!d.rows.some(r => r.text.includes('\r')))
  check('\n\n\n', '\n')
  check('a\n\nb', 'a\nb\n\n')
})

test('unicode', () => {
  const d = check('Grüße aus Köln 👋🏽\n日本語のテキスト\nend', 'Grüße aus Zürich 👋🏽\n日本語のテキスト\nend')
  assert.deepEqual(d.rows[0].w, [[0, 'Grüße aus '], [1, 'Köln'], [0, ' 👋🏽']])
  const w = diffWords('café ☕ time', 'café 🍵 time')
  assert.equal(w.a.map(s => s[1]).join(''), 'café ☕ time')
  assert.deepEqual(w.b.filter(s => s[0]), [[1, '🍵']])
  // emoji are code points, never split surrogates
  for (const s of [...w.a, ...w.b]) assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(s[1]))
})

test('too different lines are not word-highlighted', () => {
  assert.equal(diffWords('completely unrelated', 'nothing alike here'), null)
  const d = check('alpha beta\n', 'gamma delta\n')
  assert.ok(!d.rows.some(r => r.w))
})

test('collapse keeps 3 lines of context', () => {
  const a = Array.from({ length: 30 }, (_, i) => 'l' + i).join('\n')
  const b = a.replace('l15', 'L15')
  const c = collapse(diffText(a, b).rows)
  const skips = c.filter(x => x.skip)
  assert.equal(skips.length, 2)
  assert.equal(skips[0].skip.length, 12) // l0..l11
  assert.equal(skips[1].skip.length, 11) // l19..l29
  assert.equal(c.filter(x => !x.skip).length, 3 + 2 + 3)
  // a one-line gap is never folded
  assert.ok(!collapse(diffText('a\nb\nc\nd\ne\nf\ng\nh\ni', 'X\nb\nc\nd\ne\nf\ng\nh\nY').rows).some(x => x.skip))
  assert.equal(collapse(diffText('a\nb', 'a\nb').rows).filter(x => x.skip).length, 1)
})

test('5,000-line doc is fast', () => {
  const base = Array.from({ length: 5000 }, (_, i) => `Line ${i}: some words here about item ${i % 97} and more`)
  const edited = base.slice()
  for (let i = 0; i < 5000; i += 50) edited[i] = edited[i].replace('words', 'WORDS')
  edited.splice(2500, 0, 'inserted 1', 'inserted 2'); edited.splice(100, 30)
  const moved = base.slice(1000, 1200); const mv = base.slice(); mv.splice(1000, 200); mv.splice(4000, 0, ...moved)
  const other = Array.from({ length: 5000 }, (_, i) => 'other ' + i)
  const shuffled = base.slice().sort((x, y) => (x.length * 31 + x.charCodeAt(6)) % 17 - (y.length * 31 + y.charCodeAt(6)) % 17 || x.localeCompare(y))
  for (const [name, b] of [['scattered edits', edited], ['moved block', mv], ['all changed', other], ['shuffled', shuffled]]) {
    const A = base.join('\n') + '\n', B = b.join('\n') + '\n'
    diffText(A, B) // warm up
    const t0 = performance.now(); const d = check(A, B); const ms = performance.now() - t0
    assert.ok(ms < (process.env.CI ? 150 : 50), `${name}: ${ms.toFixed(1)} ms`) // shared CI runners are slower
    console.log(`  ${name}: ${ms.toFixed(1)} ms, ${d.rows.length} rows`)
  }
})
