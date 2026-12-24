// node tests/marks.test.mjs: inline Markdown completed by typing (web/marks.js)
import test from 'node:test'
import assert from 'node:assert/strict'
import { closedMark } from '../web/marks.js'

// types `text` a character at a time -> the first formatting that completes: "md:the text inside"
const typed = text => {
  for (let i = 1; i <= text.length; i++) {
    const s = text.slice(0, i), m = closedMark(s)
    if (m) return m.md + ':' + s.slice(m.from + m.open, s.length - m.close)
  }
  return null
}

test('each mark completes at its last character, not before', () => {
  assert.equal(typed('so **bold** it'), '**x**:bold')
  assert.equal(typed('so *it* is'), '*x*:it')
  assert.equal(typed('***both***'), '***x***:both')
  assert.equal(typed('_it_'), '_x_:it')
  assert.equal(typed('__bold__'), '__x__:bold')
  assert.equal(typed('run `a * b` now'), '`x`:a * b')
  assert.equal(typed('~~gone~~'), '~~x~~:gone')
  assert.equal(typed('==lit=='), '==x==:lit')
  assert.equal(typed('**two words**'), '**x**:two words')
  assert.equal(typed('see [the docs](https://a.example/x)'), '[x](https://a.example/x):the docs')
})

test('ordinary text stays as it is', () => {
  for (const s of ['2*3*4', '2 * 3 * 4', 'snake_case_name', 'a == b == c', 'x==y==z', '****', '** no **', '``', '\\*no*', '5* and 4*', 'a_b_', '[x](not a link)', '![x](https://a.example/x.png)', '~~~~', '[[Page]](x)'])
    assert.equal(typed(s), null, s)
})
