#!/usr/bin/env node
// Regenerates the app icons from the master web/icons/icon.svg:
//
//   node scripts/icons.mjs            (CHROME=/path/to/chrome to use another browser binary)
//
// Writes, next to the master in web/icons/:
//   favicon.svg          rounded square, the browser tab icon
//   favicon-32.png       the same for browsers without SVG favicons (Safari)
//   apple-touch-icon.png 180×180, full bleed and opaque: iOS rounds the corners itself
//   icon-192.png         manifest, purpose "any": rounded square on the macOS icon grid (824 of 1024)
//   icon-512.png
//   maskable-512.png     manifest, purpose "maskable": full bleed, the arch well inside the 80% safe circle
//   mask-icon.svg        Safari pinned tab: the arch alone, one colour
//
// PNGs are rendered by headless Chrome over the DevTools protocol (no npm packages), then
// re-encoded here: opaque images drop the alpha channel, and colours are reduced to a 256-entry
// palette when they don't already fit one. Rebuild the server afterwards: the icons are embedded.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'icons')
const CHROME = process.env.CHROME || {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
}[process.platform] || 'google-chrome'

// ---------- the master's parts ----------
const master = fs.readFileSync(path.join(DIR, 'icon.svg'), 'utf8')
const part = re => { const m = master.match(re); if (!m) throw new Error('icon.svg: missing ' + re); return m[0] }
const defs = part(/<defs>[\s\S]*?<\/defs>/).replace(/\s*<!--[\s\S]*?-->/g, '').replace(/>\s+</g, '><')
const noIds = s => s.replace(/ id="(bg|mark|arch)"/g, '')
const bg = noIds(part(/<g id="bg">[\s\S]*?<\/g>/))
const mark = noIds(part(/<g id="mark">[\s\S]*?<\/g>/).replace(/>\s+</g, '><'))
const archD = part(/<path id="arch" d="[^"]+"/).match(/\sd="([^"]+)"/)[1]
const svg = body => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">${body}</svg>`

const full = svg(defs + bg + mark) // the master, flattened
// Rounded square filling the canvas (favicons: nothing masks them).
const rounded = svg(defs + '<clipPath id="c"><rect width="1024" height="1024" rx="230"/></clipPath><g clip-path="url(#c)">' + bg + mark + '</g>')
// The macOS grid: an 824 square with 185 corners, centred. Desktop installs show "any" icons unmasked.
const any = svg(defs + '<clipPath id="c"><rect x="100" y="100" width="824" height="824" rx="185"/></clipPath><g clip-path="url(#c)"><g transform="translate(100 100) scale(.8046875)">' + bg + mark + '</g></g>')
// Maskable: full bleed; the arch at 86% reaches 321 of the 410 px safe radius at 1024.
const maskable = svg(defs + bg + '<g transform="translate(512 512) scale(.86) translate(-512 -512)">' + mark + '</g>')
const pinned = svg(`<path d="${archD}"/>`)

const SVGS = { 'favicon.svg': rounded, 'mask-icon.svg': pinned }
const PNGS = [
  ['favicon-32.png', rounded, 32],
  ['apple-touch-icon.png', full, 180, { opaque: true }],
  ['icon-192.png', any, 192],
  ['icon-512.png', any, 512],
  ['maskable-512.png', maskable, 512, { opaque: true }],
]

// ---------- headless Chrome ----------
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function browser() {
  const port = 9600 + Math.floor(Math.random() * 300)
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'burrow-icons-'))
  const proc = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, '--user-data-dir=' + prof, '--no-first-run',
    '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' })
  let ws
  for (let i = 0; i < 100 && !ws; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      const pg = list.find(x => x.type === 'page')
      if (pg) ws = new WebSocket(pg.webSocketDebuggerUrl)
    } catch {}
    if (!ws) await sleep(100)
  }
  if (!ws) throw new Error('could not start Chrome at ' + CHROME)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0
  const pending = new Map()
  ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id) } }
  const send = (method, params = {}) => new Promise((res, rej) => {
    pending.set(++id, d => (d.error ? rej(new Error(method + ': ' + d.error.message)) : res(d.result)))
    ws.send(JSON.stringify({ id, method, params }))
  })
  await send('Page.enable')
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } })
  return {
    async render(markup, size) {
      await send('Emulation.setDeviceMetricsOverride', { width: size, height: size, deviceScaleFactor: 1, mobile: false })
      const html = '<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:100vw;height:100vh}</style>' + markup
      await send('Page.navigate', { url: 'data:text/html;base64,' + Buffer.from(html).toString('base64') })
      await sleep(250)
      const r = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: size, height: size, scale: 1 } })
      return Buffer.from(r.data, 'base64')
    },
    close() { ws.close(); proc.kill(); setTimeout(() => fs.rmSync(prof, { recursive: true, force: true }), 300) },
  }
}

// ---------- PNG decode / encode ----------
function decodePng(buf) {
  let p = 8, w, h, depth, type
  const idat = []
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), t = buf.toString('latin1', p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len)
    if (t === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; type = data[9]; if (data[12]) throw new Error('interlaced PNG') }
    else if (t === 'IDAT') idat.push(data)
    p += 12 + len
  }
  if (depth !== 8 || (type !== 6 && type !== 2)) throw new Error(`unexpected PNG (depth ${depth}, type ${type})`)
  const ch = type === 6 ? 4 : 3, stride = w * ch, raw = zlib.inflateSync(Buffer.concat(idat))
  const out = Buffer.alloc(w * h * 4), prev = Buffer.alloc(stride), cur = Buffer.alloc(stride)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0
      const pr = (() => { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c })
      cur[i] = (row[i] + [0, a, b, (a + b) >> 1, f === 4 ? pr() : 0][f]) & 255
    }
    for (let x = 0; x < w; x++) for (let k = 0; k < 4; k++) out[(y * w + x) * 4 + k] = k < ch ? cur[x * ch + k] : 255
    cur.copy(prev)
  }
  return { w, h, px: out }
}

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c })
function chunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(type, 4, 'latin1')
  let c = -1
  for (const b of Buffer.concat([head.subarray(4), data])) c = CRC[(c ^ b) & 255] ^ (c >>> 8)
  const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ -1) >>> 0)
  return Buffer.concat([head, data, crc])
}
// Rows filtered with the minimum-sum-of-absolute-differences heuristic (0 for palettes).
function filterRows(rows, bpp, palette) {
  const out = [], zero = Buffer.alloc(rows[0].length)
  rows.forEach((row, y) => {
    const prev = y ? rows[y - 1] : zero
    if (palette) { out.push(Buffer.from([0]), row); return }
    let best = null, bestSum = Infinity
    for (let f = 0; f < 5; f++) {
      const r = Buffer.alloc(row.length + 1); r[0] = f
      let sum = 0
      for (let i = 0; i < row.length; i++) {
        const a = i >= bpp ? row[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0
        let pred = 0
        if (f === 1) pred = a; else if (f === 2) pred = b; else if (f === 3) pred = (a + b) >> 1
        else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
        const v = (row[i] - pred) & 255
        r[i + 1] = v; sum += v < 128 ? v : 256 - v
      }
      if (sum < bestSum) { bestSum = sum; best = r }
    }
    out.push(best)
  })
  return Buffer.concat(out)
}
function encodePng(w, h, colorType, rows, extra = []) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = colorType
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType]
  const data = zlib.deflateSync(filterRows(rows, bpp, colorType === 3), { level: 9, memLevel: 9 })
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), ...extra, chunk('IDAT', data), chunk('IEND', Buffer.alloc(0))])
}

// Median cut over the colour histogram: split the box with the widest channel range (weighted by
// how many distinct colours it holds, so antialiased edges keep their steps), at its weighted median.
function quantize(hist, n) {
  let boxes = [[...hist.entries()].map(([k, c]) => ({ k, c, v: [k >>> 24, (k >>> 16) & 255, (k >>> 8) & 255, k & 255] }))]
  const range = b => { let best = [0, -1]; for (let ch = 0; ch < 4; ch++) { let lo = 255, hi = 0; for (const e of b) { lo = Math.min(lo, e.v[ch]); hi = Math.max(hi, e.v[ch]) } if (hi - lo > best[1]) best = [ch, hi - lo] } return best }
  while (boxes.length < n) {
    let bi = -1, bs = 0
    boxes.forEach((b, i) => { if (b.length < 2) return; const s = range(b)[1] * Math.sqrt(b.length); if (s > bs) { bs = s; bi = i } })
    if (bi < 0) break
    const b = boxes[bi], [ch] = range(b)
    b.sort((x, y) => x.v[ch] - y.v[ch])
    const total = b.reduce((s, e) => s + e.c, 0)
    let acc = 0, cut = 1
    for (let i = 0; i < b.length - 1; i++) { acc += b[i].c; if (acc >= total / 2) { cut = i + 1; break } }
    boxes.splice(bi, 1, b.slice(0, cut), b.slice(cut))
  }
  return boxes.map(b => {
    const t = b.reduce((s, e) => s + e.c, 0)
    return [0, 1, 2, 3].map(ch => Math.round(b.reduce((s, e) => s + e.v[ch] * e.c, 0) / t))
  })
}

function optimize({ w, h, px }, { opaque }) {
  const n = w * h, hist = new Map()
  let hasAlpha = false
  for (let i = 0; i < n; i++) {
    const o = i * 4
    if (px[o + 3] !== 255) hasAlpha = true
    if (px[o + 3] === 0) px[o] = px[o + 1] = px[o + 2] = 0 // one transparent colour
    const k = ((px[o] << 24) | (px[o + 1] << 16) | (px[o + 2] << 8) | px[o + 3]) >>> 0
    hist.set(k, (hist.get(k) || 0) + 1)
  }
  if (opaque && hasAlpha) throw new Error('expected an opaque image')
  const candidates = []
  // Truecolour, lossless.
  const ch = hasAlpha ? 4 : 3, rows = []
  for (let y = 0; y < h; y++) { const r = Buffer.alloc(w * ch); for (let x = 0; x < w; x++) for (let k = 0; k < ch; k++) r[x * ch + k] = px[(y * w + x) * 4 + k]; rows.push(r) }
  candidates.push(encodePng(w, h, hasAlpha ? 6 : 2, rows))
  // Palette: exact when it fits, else median cut.
  const pal = hist.size <= 256 ? [...hist.keys()].map(k => [k >>> 24, (k >>> 16) & 255, (k >>> 8) & 255, k & 255]) : quantize(hist, 256)
  pal.sort((a, b) => a[3] - b[3]) // translucent entries first keeps tRNS short
  const idx = new Map(), near = k => {
    let v = idx.get(k)
    if (v !== undefined) return v
    const c = [k >>> 24, (k >>> 16) & 255, (k >>> 8) & 255, k & 255]
    let bd = Infinity
    pal.forEach((p, i) => { const d = (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 + (p[2] - c[2]) ** 2 + 2 * (p[3] - c[3]) ** 2; if (d < bd) { bd = d; v = i } })
    idx.set(k, v); return v
  }
  const prow = []
  for (let y = 0; y < h; y++) { const r = Buffer.alloc(w); for (let x = 0; x < w; x++) { const o = (y * w + x) * 4; r[x] = near(((px[o] << 24) | (px[o + 1] << 16) | (px[o + 2] << 8) | px[o + 3]) >>> 0) } prow.push(r) }
  const plte = Buffer.from(pal.flatMap(p => p.slice(0, 3)))
  const lastT = pal.findLastIndex(p => p[3] !== 255)
  const extra = [chunk('PLTE', plte)]
  if (lastT >= 0) extra.push(chunk('tRNS', Buffer.from(pal.slice(0, lastT + 1).map(p => p[3]))))
  candidates.push(encodePng(w, h, 3, prow, extra))
  return { png: candidates.reduce((a, b) => (b.length < a.length ? b : a)), colors: hist.size, palette: candidates[1].length <= candidates[0].length }
}

// ---------- run ----------
for (const [name, body] of Object.entries(SVGS)) {
  fs.writeFileSync(path.join(DIR, name), body + '\n')
  console.log(`${name.padEnd(22)} ${String(body.length + 1).padStart(6)} B`)
}
const b = await browser()
try {
  for (const [name, markup, size, opt = {}] of PNGS) {
    const shot = await b.render(markup, size)
    const img = decodePng(shot)
    if (img.w !== size || img.h !== size) throw new Error(`${name}: rendered ${img.w}×${img.h}`)
    const { png, colors, palette } = optimize(img, opt)
    fs.writeFileSync(path.join(DIR, name), png)
    console.log(`${name.padEnd(22)} ${String(png.length).padStart(6)} B  (${size}×${size}, ${colors} colours${palette ? ', palette' : ''}; Chrome's was ${shot.length} B)`)
  }
} finally {
  b.close()
}
