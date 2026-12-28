// Excalidraw drawings (.excalidraw), view only: the file's JSON becomes one SVG, shown as a picture.
// Inside an <img> nothing in it can run or load anything, and zoom, print and export work as for images.

const num = (v, d = 0) => (Number.isFinite(+v) && v !== null ? +v : d)
const r2 = n => Math.round(n * 100) / 100
const esc = s => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const color = c => (typeof c === 'string' && /^(#[0-9a-f]{3,8}|[a-z]+|(rgb|hsl)a?\([\d\s.,%/]+\))$/i.test(c) ? c : 'transparent')
const seen = c => c !== 'transparent' && !/^#([0-9a-f]{3}0|[0-9a-f]{6}00)$/i.test(c)

const HAND = "Excalifont, Virgil, 'Chalkboard SE', 'Segoe Print', 'Comic Sans MS', 'Comic Neue', cursive"
const SANS = "Helvetica, Arial, 'Liberation Sans', sans-serif"
const MONO = "'Cascadia Code', 'Comic Shanns', ui-monospace, Menlo, Consolas, monospace"
const FONTS = { 1: HAND, 2: SANS, 3: MONO, 5: HAND, 6: 'Nunito, ' + SANS, 7: "'Lilita One', " + SANS, 8: MONO, 9: SANS }

// The same jitter every time an element is drawn.
function random(seed) {
  let a = (num(seed, 1) | 0) || 1
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---- shapes: lists of cubic segments [from, control, control, to]
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1])
const line = (a, b) => [a, mix(a, b, 1 / 3), mix(a, b, 2 / 3), b]
const corner = (a, c, b) => [a, mix(a, c, 2 / 3), mix(b, c, 2 / 3), b]

function polygon(pts, closed, radius = 0) {
  const n = pts.length, out = []
  if (!radius) {
    for (let i = 0; i < (closed ? n : n - 1); i++) out.push(line(pts[i], pts[(i + 1) % n]))
    return out
  }
  const cut = i => {
    const p = pts[i], a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n]
    if (!closed && (i === 0 || i === n - 1)) return [p, p]
    const at = q => { const d = dist(p, q); return d ? mix(p, q, Math.min(radius, d / 2) / d) : p }
    return [at(a), at(b)]
  }
  const cuts = pts.map((_, i) => cut(i))
  for (let i = 0; i < n; i++) {
    if (closed || (i && i < n - 1)) out.push(corner(cuts[i][0], pts[i], cuts[i][1]))
    if (closed || i < n - 1) out.push(line(cuts[i][1], cuts[(i + 1) % n][0]))
  }
  return out
}
function smooth(pts) {
  const at = i => pts[Math.max(0, Math.min(pts.length - 1, i))]
  return pts.slice(1).map((b, i) => {
    const a = pts[i], p = at(i - 1), n = at(i + 2)
    return [a, [a[0] + (b[0] - p[0]) / 6, a[1] + (b[1] - p[1]) / 6], [b[0] - (n[0] - a[0]) / 6, b[1] - (n[1] - a[1]) / 6], b]
  })
}
function ellipse(w, h) {
  const k = 0.5523, x = w / 2, y = h / 2, p = (a, b) => [x + a * x, y + b * y]
  return [[p(1, 0), p(1, k), p(k, 1), p(0, 1)], [p(0, 1), p(-k, 1), p(-1, k), p(-1, 0)],
    [p(-1, 0), p(-1, -k), p(-k, -1), p(0, -1)], [p(0, -1), p(k, -1), p(1, -k), p(1, 0)]]
}
const xy = p => r2(p[0]) + ' ' + r2(p[1])
function path(segs, closed) {
  let d = '', last = null
  for (const [a, b, c, e] of segs) {
    if (!last || dist(last, a) > 0.01) d += 'M' + xy(a)
    d += 'C' + xy(b) + ' ' + xy(c) + ' ' + xy(e)
    last = e
  }
  return d + (closed ? 'Z' : '')
}
// Drawn by hand: every stroke twice, each a little off.
function sketch(segs, el, rnd) {
  const rough = Math.min(3, num(el.roughness, 1))
  if (rough <= 0) return path(segs)
  let d = ''
  for (let pass = 0; pass < (solid(el) ? 2 : 1); pass++) {
    d += path(segs.map(([a, b, c, e]) => {
      const len = dist(a, e), o = rough * Math.min(1, len / 40) * (len > 200 ? Math.max(0.4, 1.2 - len / 1000) : 1)
      const j = (p, k) => [p[0] + (rnd() - 0.5) * 2 * o * k, p[1] + (rnd() - 0.5) * 2 * o * k]
      return [j(a, 0.8), j(b, 1.4), j(c, 1.4), j(e, 0.8)]
    }))
  }
  return d
}

const solid = el => el.strokeStyle !== 'dashed' && el.strokeStyle !== 'dotted'
const radiusOf = (el, size) => {
  const type = el.roundness ? el.roundness.type : el.strokeSharpness === 'round' ? 2 : 0
  return !type ? 0 : type === 3 ? Math.min(num(el.roundness.value, 32) || 32, size / 4) : size / 4
}
const pointsOf = el => (Array.isArray(el.points) ? el.points : []).filter(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
const isLoop = pts => pts.length > 2 && dist(pts[0], pts[pts.length - 1]) <= 8

function strokeAttrs(el, extra = '') {
  const w = num(el.strokeWidth, 1), dash = el.strokeStyle === 'dashed' ? `8 ${8 + w}` : el.strokeStyle === 'dotted' ? `1.5 ${6 + w}` : ''
  return `fill="none" stroke="${color(el.strokeColor)}" stroke-width="${solid(el) ? w : w + 0.5}" stroke-linecap="round" stroke-linejoin="round"${dash && !extra ? ` stroke-dasharray="${dash}"` : ''}`
}

function filled(el, segs, defs) {
  const bg = color(el.backgroundColor)
  if (!seen(bg)) return ''
  const d = path(segs, true)
  if (!['hachure', 'cross-hatch', 'zigzag', 'zigzag-line', 'dashed', 'dots'].includes(el.fillStyle)) return `<path d="${d}" fill="${bg}" fill-rule="evenodd"/>`
  const w = Math.max(0.5, num(el.strokeWidth, 1)), gap = w * 4, id = 'f' + defs.length
  const lines = `M0 ${gap / 2}H${gap}` + (el.fillStyle === 'cross-hatch' ? `M${gap / 2} 0V${gap}` : '')
  defs.push(`<pattern id="${id}" width="${gap}" height="${gap}" patternUnits="userSpaceOnUse" patternTransform="rotate(-41)"><path d="${lines}" stroke="${bg}" stroke-width="${Math.max(0.75, w / 2)}"/></pattern>`)
  return `<path d="${d}" fill="url(#${id})" fill-rule="evenodd"/>`
}

const SOLID_HEADS = new Set(['triangle', 'dot', 'circle', 'diamond'])
function arrowhead(kind, tip, from, room, el, bg) {
  if (!kind) return ''
  const w = num(el.strokeWidth, 1), stroke = color(el.strokeColor), name = String(kind).replace(/_outline$/, '')
  const far = name === 'arrow' ? 30 : name === 'diamond' ? 12 : /^(crowfoot|cardinality)/.test(name) ? 20 : 15
  const size = Math.min(far, room * (name === 'diamond' ? 0.25 : 0.5)), len = dist(from, tip) || 1
  const u = [(tip[0] - from[0]) / len, (tip[1] - from[1]) / len]
  const at = (back, side) => [tip[0] - u[0] * back - u[1] * side, tip[1] - u[1] * back + u[0] * side]
  const attrs = strokeAttrs(el, 'head'), inside = SOLID_HEADS.has(kind) ? stroke : bg
  const shape = pts => `<path d="M${pts.map(xy).join('L')}Z" ${attrs.replace('fill="none"', `fill="${inside}"`)}/>`
  const open = d => `<path d="${d}" ${attrs}/>`
  const wing = size * Math.tan(((name === 'arrow' ? 20 : 25) * Math.PI) / 180)
  if (name === 'bar') return open(`M${xy(at(0, size / 2))}L${xy(at(0, -size / 2))}`)
  if (name === 'dot' || name === 'circle') {
    const c = at(size / 2, 0)
    return `<circle cx="${r2(c[0])}" cy="${r2(c[1])}" r="${r2((size + w - 2) / 2)}" ${attrs.replace('fill="none"', `fill="${inside}"`)}/>`
  }
  if (name === 'triangle') return shape([tip, at(size, wing), at(size, -wing)])
  if (name === 'diamond') return shape([tip, at(size, wing), at(size * 2, 0), at(size, -wing)])
  if (/^(crowfoot|cardinality)/.test(name)) {
    let d = ''
    if (/many/.test(name)) d += `M${xy(at(0, wing))}L${xy(at(size, 0))}L${xy(at(0, -wing))}`
    if (/one/.test(name)) d += `M${xy(at(size, wing))}L${xy(at(size, -wing))}`
    return open(d || `M${xy(at(size, wing))}L${xy(at(size, -wing))}`)
  }
  return open(`M${xy(at(size, wing))}L${xy(tip)}L${xy(at(size, -wing))}`)
}

let ctx = null
function measure(text, font) {
  ctx ||= typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d')
  if (!ctx) return 0
  ctx.font = font
  return ctx.measureText(text).width
}
function textOf(el) {
  const size = num(el.fontSize, 20), family = FONTS[el.fontFamily] || HAND, lh = num(el.lineHeight, 1.25) * size
  const lines = String(el.text ?? '').replace(/\r\n?/g, '\n').split('\n'), w = num(el.width)
  const anchor = { center: 'middle', right: 'end' }[el.textAlign] || 'start', x = anchor === 'middle' ? w / 2 : anchor === 'end' ? w : 0
  // the drawing's own font may be missing here: a wider one is squeezed into the space the text had
  const widths = lines.map(l => measure(l, `${size}px ${family}`)), k = w && Math.max(...widths) > w ? w / Math.max(...widths) : 1
  return `<g font-family="${esc(family)}" font-size="${size}" fill="${color(el.strokeColor)}" text-anchor="${anchor}">` + lines.map((l, i) =>
    l.trim() ? `<text x="${r2(x)}" y="${r2(i * lh + (lh - 1.2 * size) / 2 + 0.9 * size)}" xml:space="preserve"${k < 1 ? ` textLength="${r2(widths[i] * k)}" lengthAdjust="spacingAndGlyphs"` : ''}>${esc(l)}</text>` : '').join('') + '</g>'
}

function pen(el) {
  const pts = pointsOf(el), w = Math.max(1, num(el.strokeWidth, 1) * 2.6), c = color(el.strokeColor)
  if (!pts.length) return ''
  if (pts.length < 3) return `<circle cx="${r2(pts[0][0])}" cy="${r2(pts[0][1])}" r="${r2(w / 2)}" fill="${c}"/>`
  let d = 'M' + xy(pts[0])
  for (let i = 1; i < pts.length - 1; i++) d += 'Q' + xy(pts[i]) + ' ' + xy(mix(pts[i], pts[i + 1], 0.5))
  return `<path d="${d}L${xy(pts[pts.length - 1])}" fill="none" stroke="${c}" stroke-width="${r2(w)}" stroke-linecap="round" stroke-linejoin="round"/>`
}

function linear(el, rnd, defs, bg) {
  const pts = pointsOf(el)
  if (pts.length < 2) return ''
  const round = !!el.roundness || el.strokeSharpness === 'round', loop = isLoop(pts)
  const segs = el.elbowed ? polygon(pts, false, 16) : round && pts.length > 2 ? smooth(pts) : polygon(pts, false)
  let s = loop && el.type === 'line' ? filled(el, segs, defs) : ''
  s += `<path d="${sketch(segs, el, rnd)}" ${strokeAttrs(el)}/>`
  if (el.type !== 'arrow') return s
  const n = pts.length, first = segs[0], last = segs[segs.length - 1]
  // where the line comes from, a little way back along its curve
  const back = ([a, b, c, e], t) => mix(mix(mix(a, b, t), mix(b, c, t), t), mix(mix(b, c, t), mix(c, e, t), t), t)
  return s + arrowhead(el.endArrowhead, pts[n - 1], back(last, 0.7), dist(pts[n - 2], pts[n - 1]), el, bg)
    + arrowhead(el.startArrowhead, pts[0], back(first, 0.3), dist(pts[0], pts[1]), el, bg)
}

function shape(el, scene, defs) {
  const w = num(el.width), h = num(el.height), rnd = random(el.seed), box = (segs) =>
    filled(el, segs, defs) + (seen(color(el.strokeColor)) ? `<path d="${sketch(segs, el, rnd)}" ${strokeAttrs(el)}/>` : '')
  switch (el.type) {
    case 'rectangle': return box(polygon([[0, 0], [w, 0], [w, h], [0, h]], true, radiusOf(el, Math.min(Math.abs(w), Math.abs(h)))))
    case 'diamond': return box(polygon([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]], true, radiusOf(el, Math.min(Math.abs(w), Math.abs(h)))))
    case 'ellipse': return box(ellipse(w, h))
    case 'line': case 'arrow': return linear(el, rnd, defs, scene.bg)
    case 'freedraw': case 'draw': return (isLoop(pointsOf(el)) ? filled(el, smooth(pointsOf(el)), defs) : '') + pen(el)
    case 'text': return textOf(el)
    case 'image': {
      const src = scene.files[el.fileId]?.dataURL, [sx, sy] = Array.isArray(el.scale) ? el.scale.map(v => (v < 0 ? -1 : 1)) : [1, 1], c = el.crop
      if (typeof src !== 'string' || !/^data:image\/[\w.+-]+[;,]/i.test(src)) return `<rect width="${w}" height="${h}" rx="4" fill="#f1f3f5" stroke="#ced4da"/>`
      const flip = sx < 0 || sy < 0 ? ` transform="translate(${sx < 0 ? w : 0} ${sy < 0 ? h : 0}) scale(${sx} ${sy})"` : ''
      const pic = (iw, ih) => `<image href="${esc(src)}" width="${iw}" height="${ih}" preserveAspectRatio="none"/>`
      return `<g${flip}>` + (c && num(c.width) && num(c.height)
        ? `<svg width="${w}" height="${h}" viewBox="${num(c.x)} ${num(c.y)} ${num(c.width)} ${num(c.height)}" preserveAspectRatio="none">${pic(num(c.naturalWidth), num(c.naturalHeight))}</svg>`
        : pic(w, h)) + '</g>'
    }
    case 'frame': case 'magicframe':
      return `<rect width="${w}" height="${h}" rx="8" fill="none" stroke="#bbb" stroke-width="2"/><text x="0" y="-7" font-family="${esc(SANS)}" font-size="14" fill="#999">${esc(el.name || 'Frame')}</text>`
    case 'embeddable': case 'iframe':
      return `<rect width="${w}" height="${h}" rx="8" fill="#f8f9fa" stroke="#ced4da"/><text x="${w / 2}" y="${h / 2}" text-anchor="middle" font-family="${esc(SANS)}" font-size="14" fill="#868e96">${esc(String(el.link || 'Embedded page').slice(0, 80))}</text>`
  }
  return ''
}

function boundsOf(el) {
  const x = num(el.x), y = num(el.y), pts = pointsOf(el)
  let [x0, y0, x1, y1] = pts.length ? [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))] : [0, 0, num(el.width), num(el.height)]
  if (el.type === 'frame' || el.type === 'magicframe') y0 -= 22
  const cx = (pts.length ? (x0 + x1) / 2 : num(el.width) / 2), cy = pts.length ? (y0 + y1) / 2 : num(el.height) / 2
  const a = num(el.angle), cos = Math.cos(a), sin = Math.sin(a)
  const c = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([px, py]) => [x + cx + (px - cx) * cos - (py - cy) * sin, y + cy + (px - cx) * sin + (py - cy) * cos])
  return { x0: Math.min(...c.map(p => p[0])), y0: Math.min(...c.map(p => p[1])), x1: Math.max(...c.map(p => p[0])), y1: Math.max(...c.map(p => p[1])), cx, cy }
}

/** A drawing file's text as {svg, width, height, pictures}; null when there is nothing in it. Throws when it isn't a drawing. */
export function drawingSvg(text) {
  const doc = JSON.parse(text)
  if (!doc || !Array.isArray(doc.elements)) throw new Error('not a drawing')
  const els = doc.elements.filter(e => e && typeof e === 'object' && !e.isDeleted)
  if (!els.length) return null
  const bg = color(doc.appState?.viewBackgroundColor), scene = { files: doc.files || {}, bg: seen(bg) ? bg : '#ffffff' }
  const defs = [], frames = new Map(), labels = new Map(), B = new Map(els.map(e => [e, boundsOf(e)]))
  for (const e of els) {
    if (e.type === 'frame' || e.type === 'magicframe') frames.set(e.id, e)
    if (e.type === 'text' && e.containerId) labels.set(e.containerId, e)
  }
  let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity
  for (const e of els) {
    if (frames.has(e.frameId)) continue
    const b = B.get(e)
    X0 = Math.min(X0, b.x0); Y0 = Math.min(Y0, b.y0); X1 = Math.max(X1, b.x1); Y1 = Math.max(Y1, b.y1)
  }
  if (!Number.isFinite(X0)) return null
  const pad = 20, x = r2(X0 - pad), y = r2(Y0 - pad), width = Math.ceil(X1 - X0 + 2 * pad), height = Math.ceil(Y1 - Y0 + 2 * pad)
  const area = `x="${x}" y="${y}" width="${width}" height="${height}"`
  for (const [id, f] of frames) defs.push(`<clipPath id="c${[...frames.keys()].indexOf(id)}"><rect x="${num(f.x)}" y="${num(f.y)}" width="${num(f.width)}" height="${num(f.height)}" rx="8"/></clipPath>`)
  const draw = e => {
    const b = B.get(e), a = num(e.angle), op = num(e.opacity, 100), label = e.type === 'arrow' && labels.get(e.id)
    let s = shape(e, scene, defs)
    if (!s) return ''
    s = `<g transform="translate(${r2(num(e.x))} ${r2(num(e.y))})${a ? ` rotate(${r2((a * 180) / Math.PI)} ${r2(b.cx)} ${r2(b.cy)})` : ''}"${op < 100 ? ` opacity="${op / 100}"` : ''}>${s}</g>`
    if (label) {
      const id = 'm' + defs.length
      defs.push(`<mask id="${id}" maskUnits="userSpaceOnUse" ${area}><rect ${area} fill="#fff"/><rect x="${num(label.x) - 4}" y="${num(label.y) - 4}" width="${num(label.width) + 8}" height="${num(label.height) + 8}" fill="#000"/></mask>`)
      s = `<g mask="url(#${id})">${s}</g>`
    }
    return frames.has(e.frameId) ? `<g clip-path="url(#c${[...frames.keys()].indexOf(e.frameId)})">${s}</g>` : s
  }
  const body = els.map(draw).join('')
  return {
    width, height, pictures: els.some(e => e.type === 'image'),
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${x} ${y} ${width} ${height}"><defs>${defs.join('')}</defs><rect ${area} fill="${scene.bg}"/>${body}</svg>`,
  }
}

const drawn = new Map() // url -> {text, res}: a page drawn again doesn't flicker
function render(url, text) {
  const had = drawn.get(url)
  if (had?.text === text) return had.res
  const d = drawingSvg(text)
  const res = d && { ...d, src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(d.svg) }
  drawn.delete(url)
  drawn.set(url, { text, res })
  if (drawn.size > 20) drawn.delete(drawn.keys().next().value)
  return res
}
/** Shows the drawing at `url` in `img`. Resolves to false when it is empty, rejects when it can't be shown. */
export async function showDrawing(img, url) {
  const put = d => {
    if (!d) return false
    img.width = d.width; img.height = d.height
    img.classList.add('drawing')
    // in dark mode a drawing is inverted, as Excalidraw does; photos in one wouldn't survive it
    img.classList.toggle('drawing-light', d.pictures)
    if (img.getAttribute('src') !== d.src) img.src = d.src
    return true
  }
  const had = drawn.get(url)
  if (had) put(had.res)
  let r
  try { r = await fetch(url, { credentials: 'same-origin' }) } catch (e) { if (had) return !!had.res; throw e }
  if (!r.ok) throw new Error(r.status === 404 ? 'This file doesn’t exist anymore.' : 'Couldn’t load this drawing.')
  const text = await r.text()
  let d
  try { d = render(url, text) } catch { throw new Error('This drawing couldn’t be read.') }
  return put(d)
}
