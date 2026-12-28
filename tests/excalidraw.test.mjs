// node tests/excalidraw.test.mjs: Excalidraw files as SVG
import test from 'node:test'
import assert from 'node:assert/strict'
import { drawingSvg } from '../web/excalidraw.js'

const el = (type, o = {}) => ({ id: type, type, x: 0, y: 0, width: 200, height: 100, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 0, opacity: 100, seed: 7, ...o })
const draw = (elements, more = {}) => drawingSvg(JSON.stringify({ type: 'excalidraw', version: 2, elements, ...more }))

test('the picture is as large as what is drawn, deleted elements left out', () => {
  const d = draw([el('rectangle', { x: 100, y: 50 }), el('ellipse', { x: 5000, isDeleted: true })])
  assert.deepEqual([d.width, d.height], [240, 140])
  assert.match(d.svg, /viewBox="80 30 240 140"/)
  const turned = draw([el('rectangle', { angle: Math.PI / 2 })])
  assert.deepEqual([turned.width, turned.height], [140, 240])
  assert.equal(draw([]), null)
  assert.equal(draw([el('text', { isDeleted: true })]), null)
})

test('every kind of element draws, and the same way each time', () => {
  const pts = [[0, 0], [50, 40], [120, 10]]
  const all = ['rectangle', 'diamond', 'ellipse'].map(t => el(t, { roughness: 1, backgroundColor: '#ffc9c9', roundness: { type: 3 } }))
    .concat(['line', 'arrow', 'freedraw'].map(t => el(t, { points: pts, roughness: 2, endArrowhead: 'arrow', roundness: { type: 2 } })),
      el('arrow', { points: pts, elbowed: true, startArrowhead: 'dot', endArrowhead: 'crowfoot_one_or_many' }), el('text', { text: 'Hi\nthere', fontSize: 20 }),
      el('frame', { name: 'Step 1' }), el('rectangle', { fillStyle: 'cross-hatch', backgroundColor: '#a5d8ff' }), el('embeddable', { link: 'https://a.example' }))
  const a = draw(all).svg
  assert.equal(a, draw(all).svg)
  assert.doesNotMatch(a, /NaN|undefined|Infinity/)
  assert.match(a, />Hi<.*>there<.*Step 1/s)
  for (const h of ['arrow', 'bar', 'dot', 'circle', 'circle_outline', 'triangle', 'triangle_outline', 'diamond', 'diamond_outline', 'crowfoot_one', 'crowfoot_many', null]) {
    assert.doesNotMatch(draw([el('arrow', { points: pts, startArrowhead: h, endArrowhead: h })]).svg, /NaN|undefined/)
  }
})

test('missing or odd values don’t break it, and nothing from the file becomes markup', () => {
  const bad = '"><script>alert(1)</script>'
  const d = draw([
    el('text', { text: bad, fontSize: null, strokeColor: bad, textAlign: bad }), el('frame', { name: bad }), el('embeddable', { link: bad }), { type: bad }, null,
    el('arrow', { points: [[0, 0], ['x', 1], null] }), el('line', { points: null }), el('image', { fileId: 'a' }), el('image', { fileId: 'b' }), el('rectangle', { x: 'a', strokeWidth: bad, seed: bad }),
  ], { files: { a: { dataURL: 'https://evil.example/x.png' }, b: { dataURL: 'data:image/png;base64,' + bad } }, appState: { viewBackgroundColor: bad } })
  assert.doesNotMatch(d.svg, /<script|evil\.example|NaN|undefined/)
  assert.equal(d.pictures, true)
  assert.throws(() => drawingSvg('not json'))
  assert.throws(() => drawingSvg('{"a":1}'))
})

test('an arrow stops short of its label, and a frame cuts off what sticks out', () => {
  const d = draw([el('arrow', { id: 'a', points: [[0, 0], [200, 0]], height: 0 }), el('text', { id: 't', containerId: 'a', text: 'yes', x: 80, y: -12, width: 40, height: 25 })])
  assert.match(d.svg, /<mask .*<g mask="url\(#m0\)">/s)
  const f = draw([el('rectangle', { x: 150, frameId: 'f' }), el('frame', { id: 'f' })])
  assert.equal(f.width, 240)
  assert.match(f.svg, /clip-path="url\(#c0\)"/)
})
