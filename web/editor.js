// burrow block editor. The root is the single contenteditable host so native
// selection spans blocks; gutters, code, tables and rules are non-editable
// islands. Native editing is only allowed inside one block's text; anything
// that crosses blocks is applied to the model and re-rendered. The editor keeps
// its own undo history (native undo never runs).
import { parse, serialize, inlineToHtml, inlineToText, htmlToInline, escapeInline, escapeHtml, sanitizeHref, olNumbers, mk, calloutKind, LIST, TEXT,
  fmParse, fmSet, convertProp, fmAdd, fmRemove, fmRename, orderFm, fmWithInner, fmKeyOk, wikiTarget, blockIdOf, withBlockId, ID_TYPES, ID_AFTER, ownLineId, headingRef, embedInfo, HEADINGS, optionColor, wikilinkMd, mathAt, mathSplit, fmtSpec, normFmt } from './md.js'
import { loadKatex, katexReady, mathHtml } from './math.js'
import { propPairs, printUrl } from './print.js'
import { attachSlashMenu, openKindMenu, CALLOUTS } from './slash.js'
import { attachMentions } from './mention.js'
import { attachLinks } from './links.js'
import { loadDashboard, dashboardArgs, DASHBOARDS } from './dashboards.js'
import { evaluate, pageTables, hasFormulas, isFormula, tokenize, colName, evalMarkdown, FUNCTIONS, pageStyle, formatCell, formatAs, numInfo } from './formulas.js'
import { editTable, tableCan, widthOf } from './tables.js'
import { asSheet } from './touch.js'
import { openPicker, openMenu, pill } from './picker.js'
import { attachKeyBar } from './kbbar.js'
import { attachFmtBar } from './fmtbar.js'
import { attachHandle } from './handle.js'
const coarse = () => matchMedia('(hover: none) and (pointer: coarse)').matches // phones/tablets: no auto-focus on search fields (it pops up the keyboard)
// an element that brings up the on-screen keyboard when focused
const isTextField = e => !!e && e.nodeType === 1 && (e.isContentEditable || e.matches('textarea, select, input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=range], [type=file], [type=color])') && !e.readOnly)

const PH = {
  p: 'Type # for a heading, - for a list, [] for a to-do…', h1: 'Heading 1', h2: 'Heading 2', h3: 'Heading 3',
  h4: 'Heading 4', h5: 'Heading 5', h6: 'Heading 6',
  ul: 'List', ol: 'List', todo: 'To-do', quote: 'Quote', toggle: 'Toggle', callout: 'Callout text',
}
const SHORT = { '#': 'h1', '##': 'h2', '###': 'h3', '####': 'h4', '#####': 'h5', '######': 'h6', '-': 'ul', '*': 'ul', '1.': 'ol', '[]': 'todo', '[ ]': 'todo', '[x]': 'todo', '>': 'toggle', '"': 'quote', '“': 'quote' }
const HIST_MAX = 200

const h = (tag, cls, text) => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text != null) e.textContent = text
  return e
}
const sel = () => getSelection()
// the embedded base an element is in, when it is on the base's own chrome rather than in one of its inputs
// (closest() alone would also match the editable page around the base)
const baseChrome = el => {
  const bv = el?.closest?.('.bw-emb-basev'), f = bv && el.closest('input, textarea, select, [contenteditable="true"]')
  return bv && !(f && bv.contains(f)) ? bv : null
}
const elOf = n => n && (n.nodeType === 1 ? n : n.parentNode)
// an embed (![[x]], ![a](file)), a formula ($x$) or a chip (@sam, a date): one atom, whatever it renders inside
const isEmb = c => c.nodeType === 1 && (c.classList.contains('md-embed') || c.classList.contains('md-math') || c.classList.contains('md-chip'))
const isMath = c => c?.nodeType === 1 && c.classList.contains('md-math')

// ---- caret helpers: plain-text offset <-> DOM position (<br> and an embed count as 1)
function plainLen(node, dropTrailingBr = true) {
  let n = 0, last = null
  const rec = x => { for (const c of x.childNodes) { last = c; if (c.nodeType === 3) n += c.nodeValue.length; else if (c.nodeName === 'BR' || isEmb(c)) n++; else if (c.nodeType === 1) rec(c) } }
  rec(node)
  return n - (dropTrailingBr && last?.nodeName === 'BR' ? 1 : 0)
}
// plain offset of DOM point (node, off) inside el
function offsetIn(el, node, off) {
  const pre = document.createRange()
  pre.selectNodeContents(el)
  try { pre.setEnd(node, off) } catch { return 0 }
  const tmp = h('div')
  tmp.append(pre.cloneContents())
  return plainLen(tmp, false)
}
function caretOffset(el, end = false) {
  const s = sel()
  if (!s.rangeCount) return 0
  const r = s.getRangeAt(0)
  return offsetIn(el, end ? r.endContainer : r.startContainer, end ? r.endOffset : r.startOffset)
}
// DOM point for a plain offset inside el
function posAt(el, off) {
  let node = el, pos = el.childNodes.length
  const rec = x => {
    for (let i = 0; i < x.childNodes.length; i++) {
      const c = x.childNodes[i]
      if (c.nodeType === 3) { if (off <= c.nodeValue.length) { node = c; pos = off; return true } off -= c.nodeValue.length } else if (c.nodeName === 'BR' || isEmb(c)) { if (off === 0) { node = x; pos = i; return true } off-- } else if (c.nodeType === 1 && rec(c)) return true
    }
    return false
  }
  rec(el)
  return [node, pos]
}
function setCaret(el, off) {
  const [n, p] = posAt(el, off)
  sel().setBaseAndExtent(n, p, n, p)
}
function removeLeading(el, n) {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: t => t.parentElement.closest('.md-embed, .md-math, .md-chip') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT })
  let t
  while (n > 0 && (t = w.nextNode())) { const k = Math.min(n, t.nodeValue.length); t.nodeValue = t.nodeValue.slice(k); n -= k }
}
// a reference as a colour key: the same cells whatever $ they carry
const fxKeyOf = raw => raw.replace(/\$/g, '').toUpperCase()
const tmpDiv = html => { const d = h('div'); d.innerHTML = html; return d }
const lenOf = md => plainLen(tmpDiv(inlineToHtml(md)))
const htmlNoTrail = md => { const x = inlineToHtml(md); return md.endsWith('\n') ? x.slice(0, -4) : x }
const joinInline = (a, b) => htmlToInline(tmpDiv(htmlNoTrail(a) + inlineToHtml(b)))
function rangeIn(el, from, to) {
  const r = document.createRange()
  r.setStart(...posAt(el, from))
  if (to == null) r.setEnd(el, el.childNodes.length); else r.setEnd(...posAt(el, Math.max(from, to)))
  return r
}
// inline markdown of the plain-text range [from, to) (to = null: to the end), formatting kept
function sliceInline(md, from, to = null) {
  const r = rangeIn(tmpDiv(htmlNoTrail(md)), from, to), o = h('div')
  o.append(r.cloneContents())
  return htmlToInline(o)
}
function cutInline(md, from, to) {
  const d = tmpDiv(htmlNoTrail(md))
  rangeIn(d, from, to).deleteContents()
  return htmlToInline(d)
}
// a callout's default label: its kind as written, capitalised (NOTE -> Note, bug -> Bug)
const coLabel = b => { const r = b.kindRaw || b.kind || 'note'; return r[0].toUpperCase() + r.slice(1).toLowerCase() }
// a new kind written in the case style of the old one (note -> tip, NOTE -> TIP, Note -> Tip)
function restyle(raw, k) {
  if (raw && raw === raw.toLowerCase()) return k
  if (raw && raw !== raw.toUpperCase() && raw === raw[0].toUpperCase() + raw.slice(1).toLowerCase()) return k[0].toUpperCase() + k.slice(1)
  return k.toUpperCase()
}
const toPara = b => { b.type = 'p'; for (const k of ['kind', 'kindRaw', 'title', 'fold']) delete b[k] }
// property icons (16px, 1.5 stroke)
const pi = d => `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const PICON = {
  text: pi('<path d="M3 4h10M3 8h10M3 12h6"/>'),
  list: pi('<path d="M6 4h7M6 8h7M6 12h7"/><circle cx="3" cy="4" r=".6"/><circle cx="3" cy="8" r=".6"/><circle cx="3" cy="12" r=".6"/>'),
  link: pi('<path d="M4 1.75h5.25l3 3v9.5H4zM9 1.75V5h3.25"/>'),
  check: pi('<rect x="2.5" y="2.5" width="11" height="11" rx="2.5"/><path d="M5.5 8.2l1.8 1.8 3.3-3.6"/>'),
  date: pi('<rect x="2.5" y="3.5" width="11" height="10" rx="2"/><path d="M2.5 6.75h11M5.5 2v3M10.5 2v3"/>'),
  num: pi('<path d="M6 2.5l-1.5 11M11.5 2.5L10 13.5M3 5.75h10M2.5 10.25h10"/>'),
  select: pi('<circle cx="8" cy="8" r="5.75"/><path d="M5.75 7l2.25 2.25L10.25 7"/>'),
  multi: pi('<path d="M2.5 4h1M2.5 8h1M2.5 12h1M6 4h7.5M6 8h7.5M6 12h7.5"/>'),
  url: pi('<path d="M6.75 9.25a2.75 2.75 0 0 0 3.9 0l2-2a2.75 2.75 0 0 0-3.9-3.9l-.6.6M9.25 6.75a2.75 2.75 0 0 0-3.9 0l-2 2a2.75 2.75 0 0 0 3.9 3.9l.6-.6"/>'),
  edit: pi('<path d="M10.5 2.75l2.75 2.75L6 12.75H3.25V10z"/>'),
  plus: pi('<path d="M8 3.5v9M3.5 8h9"/>'),
  up: pi('<path d="M8 13V3.5M4 7.25l4-4 4 4"/>'),
  down: pi('<path d="M8 3v9.5M4 8.75l4 4 4-4"/>'),
  grip: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="currentColor"><circle cx="6" cy="4" r="1.1"/><circle cx="10" cy="4" r="1.1"/><circle cx="6" cy="8" r="1.1"/><circle cx="10" cy="8" r="1.1"/><circle cx="6" cy="12" r="1.1"/><circle cx="10" cy="12" r="1.1"/></svg>',
  x: pi('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>'),
}
const TYPE_ICON = { text: 'text', empty: 'text', number: 'num', link: 'link', bool: 'check', date: 'date', datetime: 'date', list: 'list', select: 'select', multi: 'multi', url: 'url' }
const TYPE_NAME = { text: 'Text', empty: 'Text', number: 'Number', link: 'Page link', bool: 'Checkbox', date: 'Date', datetime: 'Date and time', list: 'List', select: 'Select', multi: 'Multi-select', url: 'Link' }
// A select's options, for a page outside a database: a list beside it in the front matter (`status.options`)
const OPTS = '.options'
const isUrl = v => /^(https?:\/\/|www\.)\S+$/i.test(String(v ?? '').trim())
const urlHref = v => /^www\./i.test(v.trim()) ? 'https://' + v.trim() : v.trim()
let measureCtx = null
/** the rendered width of text in an element's font */
function textWidth(text, el) {
  measureCtx ??= document.createElement('canvas').getContext('2d')
  const cs = getComputedStyle(el)
  measureCtx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
  return Math.ceil(measureCtx.measureText(text).width)
}
/** a date input's width: the longest date in this locale's format, plus room for the picker button */
function dateWidth(el, withTime) {
  const sample = new Date(2026, 11, 28, 23, 58, 58)
  const t = withTime ? sample.toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(el.step === '1' ? { second: '2-digit' } : {}) })
    : sample.toLocaleDateString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' })
  const cs = getComputedStyle(el)
  return textWidth(t, el) + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + 36
}
function fmtDate(v) {
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? v + 'T00:00' : v.replace(' ', 'T'))
  if (isNaN(d)) return v
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', ...(v.length > 10 ? { hour: '2-digit', minute: '2-digit' } : {}) })
}
const CHEV = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>'
const CHECK = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>'
// the table menu's icons (16px, one stroke) and its row shortcuts
const tmSvg = d => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const TM_IC = {
  more: '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>',
  plus: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg>',
  rowAbove: tmSvg('<rect x="2.5" y="8.5" width="11" height="5" rx="1"/><path d="M8 2.25v4.5M5.75 4.5h4.5"/>'),
  rowBelow: tmSvg('<rect x="2.5" y="2.5" width="11" height="5" rx="1"/><path d="M8 9.25v4.5M5.75 11.5h4.5"/>'),
  delRow: tmSvg('<rect x="2.5" y="5.5" width="11" height="5" rx="1"/><path d="M6.75 6.75l2.5 2.5M9.25 6.75l-2.5 2.5"/>'),
  colLeft: tmSvg('<rect x="8.5" y="2.5" width="5" height="11" rx="1"/><path d="M2.25 8h4.5M4.5 5.75v4.5"/>'),
  colRight: tmSvg('<rect x="2.5" y="2.5" width="5" height="11" rx="1"/><path d="M9.25 8h4.5M11.5 5.75v4.5"/>'),
  moveLeft: tmSvg('<path d="M12.5 8h-9M7 4.5L3.5 8 7 11.5"/>'),
  moveRight: tmSvg('<path d="M3.5 8h9M9 4.5l3.5 3.5L9 11.5"/>'),
  delCol: tmSvg('<rect x="5.5" y="2.5" width="5" height="11" rx="1"/><path d="M6.75 6.75l2.5 2.5M9.25 6.75l-2.5 2.5"/>'),
  format: tmSvg('<path d="M6.25 2.5l-1 11M10.75 2.5l-1 11M3 5.75h10.5M2.5 10.25h10.5"/>'),
  fit: tmSvg('<path d="M8 3v10M2 8h3.5M3.75 6L5.75 8l-2 2M14 8h-3.5M12.25 6l-2 2 2 2"/>'),
  full: tmSvg('<path d="M2.75 3.5v9M13.25 3.5v9M5.5 8h5"/>'),
  extra: tmSvg('<path d="M2 3v10M14 3v10M4.5 8h7M6.5 6l-2 2 2 2M9.5 6l2 2-2 2"/>'),
  trash: tmSvg('<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>'),
  next: tmSvg('<path d="M6.25 4.5L9.75 8l-3.5 3.5"/>'),
  back: tmSvg('<path d="M10 3.5L5.5 8l4.5 4.5"/>'),
}
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const MOD_K = IS_MAC ? '⌘' : 'Ctrl+'
const ROW_KEYS = IS_MAC ? { up: ['⌘⇧↑', 'Meta+Shift+ArrowUp'], down: ['⌘⇧↓', 'Meta+Shift+ArrowDown'] }
  : { up: ['Ctrl+Shift+↑', 'Control+Shift+ArrowUp'], down: ['Ctrl+Shift+↓', 'Control+Shift+ArrowDown'] }
// a fixed menu under a button's rect (right-aligned to it) or at a point {x, y}; flips up when there is no
// room below and stays inside the visual viewport
function placeMenu(menu, a) {
  if (asSheet(menu)) return // a phone: a bottom sheet
  const vv = window.visualViewport, vh = vv ? vv.height + vv.offsetTop : innerHeight, vw = innerWidth
  menu.style.maxHeight = Math.max(160, vh - 16) + 'px'
  const mw = menu.offsetWidth, mh = menu.offsetHeight, pt = a.right == null
  const below = pt ? a.y : a.bottom + 4, above = (pt ? a.y : a.top - 4) - mh
  const top = below + mh > vh - 8 && above > 8 ? above : Math.max(8, Math.min(below, vh - mh - 8))
  menu.style.top = Math.round(top) + 'px'
  menu.style.left = Math.round(Math.max(8, Math.min(pt ? a.x : a.right - mw, vw - mw - 8))) + 'px'
}
// a submenu beside its parent menu `pm`, its top level with the item `ir`: right if there's room, else
// left, else over the parent (narrow screens). Returns false when it had to overlay the parent.
function placeSide(menu, pm, ir) {
  if (asSheet(menu)) return false // a phone: a sheet over the parent one (with its ← back)
  const vv = window.visualViewport, vh = vv ? vv.height + vv.offsetTop : innerHeight, vw = innerWidth
  menu.style.maxHeight = Math.max(160, vh - 16) + 'px'
  const mw = menu.offsetWidth, mh = menu.offsetHeight
  const right = pm.right + 4, left = pm.left - 4 - mw
  const side = right + mw <= vw - 8 ? right : left >= 8 ? left : null
  menu.style.top = Math.round(Math.max(8, Math.min(ir.top - 5, vh - mh - 8))) + 'px'
  menu.style.left = Math.round(side ?? Math.max(8, Math.min(pm.left, vw - mw - 8))) + 'px'
  return side != null
}
// climb out of elements a DOM point sits at the very end of (so new content lands after a link, not in it)
function edgeOut(node, off, el) {
  while (node !== el && off === (node.nodeType === 3 ? node.nodeValue.length : node.childNodes.length)) {
    off = [...node.parentNode.childNodes].indexOf(node) + 1
    node = node.parentNode
  }
  return [node, off]
}
// a wikilink turned into an ordinary <a> with the same text
function plainLink(a) {
  const n = document.createElement('a')
  n.textContent = a.textContent
  a.replaceWith(n)
  return n
}
const collapsed = () => { const s = sel(); return !s.rangeCount || s.getRangeAt(0).collapsed }
const fillText = (t, md) => { t.innerHTML = inlineToHtml(md) || '<br>'; capEmbed(t); markEmpty(t) }
// a trailing embed gets the placeholder line break, so the caret has a place after it
const capEmbed = t => { if (t.lastChild && isEmb(t.lastChild)) t.append(h('br')) }
const markEmpty = t => { t.classList.toggle('bw-empty', !plainLen(t) && !t.querySelector('img')); t.classList.toggle('bw-embonly', embedsOnly(t)) }
// only embeds (and images) with nothing but white space between them: shown block-sized
function embedsOnly(t) {
  let n = 0
  const rec = x => {
    for (const c of x.childNodes) {
      if (c.nodeType === 3) { if (/\S/.test(c.nodeValue)) return false } else if (c.nodeType !== 1 || c.nodeName === 'BR') continue
      else if (isMath(c) || c.classList.contains('md-math-src') || c.classList.contains('md-chip')) return false
      else if (isEmb(c) || c.nodeName === 'IMG') n++
      else if (!/^(A|B|STRONG|I|EM|S|DEL|U|SPAN)$/.test(c.nodeName) || !rec(c)) return false
    }
    return true
  }
  return rec(t) && n > 0
}
// ---- embeds: file kinds, icons, labels
const extOf = n => (/\.([a-z0-9]+)$/i.exec(String(n || '').replace(/[?#].*$/s, ''))?.[1] || '').toLowerCase()
const baseName = p => { const b = String(p || '').split('/').pop() || String(p || ''); try { return decodeURIComponent(b) } catch { return b } }
function embedType(r, t) {
  if (r.kind === 'note') return 'note'
  const m = String(r.mime || '').toLowerCase(), e = extOf(r.name || r.path || t) || extOf(t)
  if (m.startsWith('image/') || /^(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/.test(e)) return 'image'
  if (m === 'application/pdf' || e === 'pdf') return 'pdf'
  if (m.startsWith('audio/') || /^(mp3|wav|m4a|ogg|oga|flac|aac|opus)$/.test(e)) return 'audio'
  if (m.startsWith('video/') || /^(mp4|webm|ogv|mov|m4v)$/.test(e)) return 'video'
  if (e === 'base') return 'base'
  return 'file'
}
const KIND_LABEL = { image: 'Image', pdf: 'PDF', audio: 'Audio', video: 'Video', base: 'Base', note: 'Page', missing: 'Not found' }
function fmtSize(n) {
  if (!(n >= 0)) return ''
  const u = ['B', 'KB', 'MB', 'GB']
  let i = 0
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++ }
  return (i && n < 10 ? n.toFixed(1) : Math.round(n)) + ' ' + u[i]
}
const ei = d => `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const DOC = '<path d="M5 2.75h6.5l3.5 3.5v11H5z"/><path d="M11.25 2.75V6.5H15"/>'
const EICON = {
  sync: ei('<path d="M15.75 8.5a6 6 0 0 0-10.9-2.6M4.25 11.5a6 6 0 0 0 10.9 2.6"/><path d="M4.5 2.75v3.5H8M15.5 17.25v-3.5H12"/>'),
  image: ei('<rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2"/><circle cx="7.25" cy="8" r="1.25"/><path d="M3 14l4.25-4 3 2.75 2.5-2.25L17 14"/>'),
  pdf: ei(DOC + '<path d="M7.5 10.25h5M7.5 13h3.5"/>'),
  audio: ei('<path d="M8 14.25V4.5l8-1.75v9.75"/><circle cx="6" cy="14.25" r="2"/><circle cx="14" cy="12.5" r="2"/>'),
  video: ei('<rect x="2.75" y="4.75" width="10.5" height="10.5" rx="2"/><path d="M13.25 8.5l4-2.25v7.5l-4-2.25"/>'),
  base: ei('<rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2"/><path d="M2.75 8h14.5M2.75 12.25h14.5M8 8v8.25"/>'),
  note: ei(DOC + '<path d="M7.5 9.75h5M7.5 12.5h5"/>'),
  file: ei(DOC),
  missing: ei('<path d="M11.5 2.75H5v14.5h10V6.25"/><path d="M3 3l14 14"/>'),
  eye: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z"/><circle cx="8" cy="8" r="1.9"/></svg>',
  spin: '<svg class="bw-spin" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M8 2a6 6 0 1 1-6 6" /></svg>',
  alert: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M8 4.75v3.75M8 11.1v.15"/></svg>',
}
// the markdown that embeds an uploaded file: a wikilink, or a relative link when the name can't be one
const embedMd = raw => /[[\]|#^\n]/.test(raw) ? '![](<' + String(raw).replace(/[<>\n]/g, '') + '>)' : '![[' + raw + ']]'
function uploadError(e) {
  const st = e?.status ?? e?.code
  if (st === 413 || /\b413\b|too large/i.test(e?.message || '')) return 'The file is too large to upload.'
  return e?.message ? String(e.message).replace(/\.?$/, '.') : 'The upload failed.'
}
const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files')
function caretFromPoint(x, y) {
  if (document.caretPositionFromPoint) { const p = document.caretPositionFromPoint(x, y); return p ? [p.offsetNode, p.offset] : null }
  const r = document.caretRangeFromPoint?.(x, y)
  return r ? [r.startContainer, r.startOffset] : null
}
// history snapshots compare blocks without their (unchanging) source
const noSrc = (k, v) => k === 'src' ? undefined : v
const cloneBlocks = bs => bs.map(b => {
  const c = { ...b }
  if (b.rows) c.rows = b.rows.map(r => [...r])
  if (b.align) c.align = [...b.align]
  if (b.fmt) c.fmt = [...b.fmt]
  return c
})
function reveal(el) {
  if (coarse()) return // on touch screens typing never scrolls the page (the user scrolls themselves)
  // against what's visible (above the on-screen keyboard), scrolling only the note's scroll area:
  // scrollIntoView would also pan the whole page on iOS while the keyboard is up
  const r = el.getBoundingClientRect(), vv = window.visualViewport
  const top = vv ? vv.offsetTop : 0, bottom = vv ? vv.offsetTop + vv.height : innerHeight
  if (r.top >= top && r.bottom <= bottom) return
  const sc = scrollParent(el)
  if (!sc || sc === document.scrollingElement) return el.scrollIntoView({ block: 'nearest' })
  const sr = sc.getBoundingClientRect(), lo = Math.max(top, sr.top), hi = Math.min(bottom, sr.bottom)
  if (r.bottom > hi) sc.scrollTop += r.bottom - hi + 12
  else if (r.top < lo) sc.scrollTop -= lo - r.top + 12
}

function rectAt(el) {
  const s = sel()
  if (!s.rangeCount || !el.textContent) return null
  const r = s.getRangeAt(0).cloneRange()
  r.collapse(true)
  let rect = r.getClientRects()[0]
  if (!rect) {
    const off = caretOffset(el), z = document.createTextNode('​')
    r.insertNode(z)
    const zr = document.createRange()
    zr.selectNodeContents(z)
    rect = zr.getBoundingClientRect()
    const p = z.parentNode
    z.remove()
    p.normalize()
    setCaret(el, off)
  }
  return rect
}
function onEdgeLine(el, top) {
  const r = rectAt(el)
  if (!r) return true
  const b = el.getBoundingClientRect(), lh = parseFloat(getComputedStyle(el).lineHeight) || 24
  return top ? r.top < b.top + lh * 0.75 : r.bottom > b.bottom - lh * 0.75
}
const autosize = ta => {
  ta.style.height = 'auto'
  if (!ta.classList.contains('bw-src')) { ta.style.height = ta.scrollHeight + 'px'; return }
  // code: room for a horizontal scrollbar too, and keep the highlight layer under the text
  ta.style.height = ta.scrollHeight + ta.offsetHeight - ta.clientHeight + 'px'
  syncScroll(ta)
}

// ---- code highlighting (lazy): a highlighted <pre> sits under the transparent textarea
let HL = null, hlP = null
const loadHL = () => (hlP ||= import('./highlight.js').then(m => (HL = m), e => { hlP = null; throw e }))
const hlHtml = b => HL ? HL.highlight(b.text, b.lang) : escapeHtml(b.text)
function syncScroll(ta) {
  const p = ta.previousSibling
  if (p && p.scrollLeft !== ta.scrollLeft) p.scrollLeft = ta.scrollLeft
}
// Chrome rounds each inline box to 1/64 px, so a highlight layer with one span per token would drift
// from the textarea's single run of text along a long line. A monospace advance that is a whole number
// of 64ths cannot drift: nudge the code size (by well under 0.1%) to get one.
function snapCodeSize(el) {
  try {
    const fam = getComputedStyle(el).getPropertyValue('--mono').trim() || 'monospace', c = document.createElement('canvas').getContext('2d')
    // 16px on touch screens: iOS zooms into any text field smaller than that when it's focused.
    const base = matchMedia('(pointer: coarse)').matches ? 16 : 13.5
    c.font = base + 'px ' + fam
    const a = c.measureText('0'.repeat(64)).width / 64
    if (a > 0) el.style.setProperty('--code-fs', base * (Math.round(a * 64) / 64) / a + 'px')
  } catch {}
}
function codeLabel(b) {
  const l = b.lang || ''
  if (!l) return 'Plain text'
  if (l === 'mermaid') return 'Mermaid'
  if (l === 'dashboard') return 'Dashboard' + (b.arg ? ' · ' + b.arg : '')
  return HL?.langOf(l)?.label || l
}
const svg = d => `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const CODE_ICON = {
  copy: svg('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5"/>'),
  done: svg('<path d="M3.5 8.5l3 3 6-7"/>'),
  wrap: svg('<path d="M2.5 4h11M2.5 8h9a2 2 0 0 1 0 4H8.5"/><path d="M10 10.5 8.5 12l1.5 1.5M2.5 12h3"/>'),
  chev: '<svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5"/></svg>',
}

// ---- math: the text of an opened formula (line breaks as \n), and a light LaTeX highlight for $$ blocks
function srcText(n) {
  let t = ''
  for (const c of n.childNodes) t += c.nodeType === 3 ? c.nodeValue : c.nodeName === 'BR' ? '\n' : c.nodeType === 1 ? srcText(c) : ''
  return t
}
const texHighlight = src => String(src ?? '').replace(/(%[^\n]*)|(\\(?:[A-Za-z]+|.))|([{}[\]])|([_^&])|(\d+(?:\.\d+)?)|([&<>])/g, (m, com, cmd, br, op, num, ch) =>
  ch ? (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;')
  : `<span class="hl-${com ? 'com' : cmd ? 'kw' : br ? 'punct' : op ? 'op' : 'num'}">${escapeHtml(m)}</span>`)

// ---- mermaid (lazy)
let mermaidP = null, mermaidQ = Promise.resolve(), mermaidTheme = null, mSeq = 0
const dark = () => matchMedia('(prefers-color-scheme: dark)').matches
function loadMermaid() {
  if (window.mermaid) return Promise.resolve(window.mermaid)
  return (mermaidP ||= new Promise((res, rej) => {
    const s = document.createElement('script')
    s.src = new URL('./mermaid.min.js', import.meta.url).href
    s.onload = () => window.mermaid ? res(window.mermaid) : rej(new Error('mermaid did not load'))
    s.onerror = () => { mermaidP = null; s.remove(); rej(new Error('Could not load the diagram renderer')) }
    document.head.append(s)
  }))
}
const errHtml = msg => `<div class="bw-diagram-err">${escapeHtml(String(msg || 'Diagram error').split('\n').slice(0, 6).join('\n'))}</div>`
function renderMermaid(src, theme) {
  const job = async () => {
    let m
    try { m = await loadMermaid() } catch (e) { return errHtml(e.message) }
    if (mermaidTheme !== theme) { m.initialize({ startOnLoad: false, securityLevel: 'strict', theme }); mermaidTheme = theme }
    const id = 'bwm' + (++mSeq)
    try {
      if (!(await m.parse(src, { suppressErrors: true }))) {
        let msg = 'Syntax error in diagram'
        try { await m.parse(src) } catch (e) { msg = e?.message || msg }
        return errHtml(msg)
      }
      return (await m.render(id, src)).svg
    } catch (e) {
      return errHtml(e?.message)
    } finally {
      for (const x of [id, 'd' + id]) { const e = document.getElementById(x); if (e && e.parentNode === document.body) e.remove() }
    }
  }
  const p = mermaidQ.then(job, job)
  mermaidQ = p.catch(() => {})
  return p
}

// Render a dashboard calculator's blocks: ['headline', line, sub] | ['h', text] | ['p', text] | ['t', headers, rows].
function dashboardHtml(blocks) {
  const cell = (tag, c) => `<${tag}>${inlineToHtml(String(c ?? ''))}</${tag}>`
  return blocks.map(([k, a, b]) =>
    k === 'headline' ? `<div class="bw-dash-headline"><div>${inlineToHtml(String(a))}</div><div class="bw-dash-sub">${inlineToHtml(String(b ?? ''))}</div></div>`
    : k === 'h' ? `<h4>${inlineToHtml(String(a))}</h4>`
    : k === 'p' ? `<p>${inlineToHtml(String(a))}</p>`
    : k === 't' ? `<div class="bw-dash-scroll"><table><thead><tr>${a.map(c => cell('th', c)).join('')}</tr></thead><tbody>${b.map(r => `<tr>${r.map(c => cell('td', c)).join('')}</tr>`).join('')}</tbody></table></div>`
    : ''
  ).join('')
}

// nearest ancestor that scrolls vertically (the app's main area), else the document
function scrollParent(el) {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return document.scrollingElement
}

export class Editor {
  constructor(rootEl, opts = {}) {
    const { readOnly = false, onChange = () => {} } = opts
    this.root = rootEl
    this.confirm = opts.confirm || null // ({title, body, ok, danger}) -> Promise<boolean>, the app's dialog
    this.ro = !!readOnly
    this.onChange = onChange
    this.blocks = [mk('p')]
    this.doc = { frontmatter: null }
    this.propsOpen = true
    this.propFields = new Map() // from the shell: key -> {type: select|multiselect, options} of the database this page is a row of
    this.propDb = null // that database: {name, setType(key, type), rename(key, to), remove(key) -> deleted?, reorder(keys)} (null ones when it can't be changed here)
    this.typeHint = new Map()
    this.keptOpts = new Map()
    try { this.propsOpen = localStorage.getItem('burrow.props') !== 'closed' } catch {}
    this.els = new Map()
    this.mcache = new Map()
    this.mtok = new Map()
    this.timers = new Map()
    this.lastCell = null
    this.coOpen = new Map() // read-only: local fold state of callouts
    this.undoStack = []
    this.redoStack = []
    this.pending = null // snapshot taken before a change, committed on changed()
    this.group = null // current typing run
    this.cmd = false // inside our own execCommand
    // attachments: {resolve, upload, open, canUpload, refresh} from the shell
    this.files = opts.files || null
    this.linkOpts = opts.links || {}
    this.uploads = [] // batches being uploaded (placeholders between blocks)
    this.fresh = new Map() // raw -> local preview of a file uploaded in this session, until refs know it
    this.embOpen = new Set() // PDFs with their inline preview open (by markdown)
    rootEl.classList.add('bw-editor')
    for (const t of ['input', 'beforeinput', 'keydown', 'paste', 'copy', 'cut', 'click', 'mousedown', 'contextmenu', 'change', 'focusin', 'focusout', 'dragstart', 'dragover', 'dragleave', 'drop', 'compositionstart', 'compositionend']) rootEl.addEventListener(t, this)
    // embeds are rendered wherever their markup lands (render, native edits, table cells)
    this.mo = new MutationObserver(() => this.hydrate())
    this.mo.observe(rootEl, { childList: true, subtree: true })
    this.onsel = () => this.selChanged()
    document.addEventListener('selectionchange', this.onsel)
    this.ondashptr = e => this.dashPointer(e)
    document.addEventListener('pointerdown', this.ondashptr, true)
    try { document.execCommand('styleWithCSS', false, false) } catch {}
    this.onscheme = () => this.redrawDiagrams()
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', this.onscheme)
    this.render()
    this.slash = attachSlashMenu(this)
    this.mention = attachMentions(this)
    this.links = attachLinks(this, opts.links || {})
    this.kbar = attachKeyBar(this)
    if (!this.ro) this.handle = attachHandle(this)
    // a read-only page gets it too when its text can be commented on (fmtbar.js decides)
    if (!this.ro || this.linkOpts.comment) this.fmtbar = attachFmtBar(this)
  }

  // ---------------------------------------------------------- public API
  load(markdown) {
    const bs = parse(markdown)
    // document properties: front matter (verbatim) and how the file is written
    this.doc = { frontmatter: bs.frontmatter ?? null, crlf: bs.crlf, eol: bs.eol, bom: bs.bom, indent: bs.indent }
    this.blocks = [...bs]
    if (!this.blocks.length) this.blocks.push(mk('p'))
    this.propDraft = null
    this.typeHint = new Map() // key -> number | date: an empty property's chosen type, until it has a value
    this.keptOpts = new Map() // key -> a select's options, kept while it's another type (switching back restores them)
    this.coOpen.clear()
    this.embOpen.clear()
    this.dropFresh()
    this.kmenu?.()
    this.lmenu?.close(false)
    this.tmenu?.close()
    this.fmenu?.close()
    this.clearHistory()
    this.els = new Map() // a new note reuses nothing of the old one's elements
    this.lastTables = null
    this.render()
  }
  markdown() {
    // the placeholder paragraph of an empty body writes nothing after front matter
    const B = this.blocks, blank = this.doc.frontmatter && B.length === 1 && !B[0].src && B[0].type === 'p' && !B[0].text
    return serialize(blank ? [] : B, { ...this.doc, frontmatter: this.doc.frontmatter || '' })
  }
  get frontmatter() { return this.doc.frontmatter }
  setReadOnly(v) { this.lmenu?.close(false); this.tmenu?.close(); this.fmenu?.close(); this.ro = !!v; this.pending = this.group = null; this.propDraft = null; this.coOpen.clear(); this.slash?.close(); this.mention?.close(); this.render() }
  get readOnly() { return this.ro }
  focusStart() {
    const i = this.visible().find(() => true)
    if (i != null) this.focus(this.blocks[i].id, 'start')
  }
  // Search hit -> scroll the block holding `text` (a cleaned snippet, maybe
  // trimmed with …) to the middle and flash it. `line` (1-based in the file)
  // picks among blocks with the same text. False when nothing matches.
  revealText(text, line) {
    const norm = s => String(s ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
    const needle = norm(String(text ?? '').split('…').sort((a, b) => norm(b).length - norm(a).length)[0])
    if (!needle) return false
    const texts = this.blocks.map(b => norm(this.els.get(b.id)?.textContent))
    let hits = this.blocks.map((_, i) => i).filter(i => texts[i].includes(needle))
    // a snippet can span inline markup the block renders differently: try its first words
    if (!hits.length && needle.length > 24) { const head = needle.slice(0, 24); hits = this.blocks.map((_, i) => i).filter(i => texts[i].includes(head)) }
    let target
    if (hits.length) {
      // the k-th source line with this text above `line` -> the k-th block
      let k = 0
      if (hits.length > 1 && line > 0) {
        const src = this.markdown().split(/\r?\n/)
        for (let n = 0; n < Math.min(line - 1, src.length); n++) if (norm(src[n]).includes(needle)) k++
      }
      const i = hits[Math.min(k, hits.length - 1)]
      if (this.hiddenFlags()[i]) { this.openAncestors(i); this.render() }
      target = this.els.get(this.blocks[i].id)
    } else {
      // only in the front matter: the properties panel
      target = this.root.querySelector('.bw-props')
      if (!target) return false
    }
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches
    target.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' })
    target.classList.remove('bw-flash')
    void target.offsetWidth // restart the animation
    target.classList.add('bw-flash')
    clearTimeout(this.flashT)
    this.flashT = setTimeout(() => target.classList.remove('bw-flash'), 1800)
    return true
  }
  destroy() {
    this.slash?.destroy()
    this.mention?.destroy()
    this.kbar?.destroy()
    this.fmtbar?.destroy()
    this.handle?.destroy()
    this.links?.destroy?.()
    this.kmenu?.()
    this.tmenu?.close()
    this.fmenu?.close()
    document.removeEventListener('selectionchange', this.onsel)
    document.removeEventListener('pointerdown', this.ondashptr, true); clearTimeout(this.islandT)
    this.mathPopClose()
    this.fxEnd()
    this.mo.disconnect()
    this.dropFresh()
    matchMedia('(prefers-color-scheme: dark)').removeEventListener?.('change', this.onscheme)
  }

  // collapsed caret in a text block -> {id, offset}
  caret() {
    const s = sel()
    if (!s.rangeCount || !s.isCollapsed) return null
    const c = this.textCtx()
    return c ? { id: c.b.id, offset: offsetIn(c.t, s.focusNode, s.focusOffset) } : null
  }
  getBlock(id) { const b = this.get(id); return b ? cloneBlocks([b])[0] : null }
  caretRect() {
    const s = sel()
    if (!s.rangeCount) return null
    const a = document.activeElement
    const el = this.textCtx()?.t || (a?.classList?.contains('bw-cell') && this.root.contains(a) && a.contains(s.focusNode) ? a : null)
    if (!el) return null
    if (!el.textContent) {
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el), lh = parseFloat(cs.lineHeight) || 24
      return new DOMRect(r.left + (parseFloat(cs.paddingLeft) || 0), r.top, 0, Math.min(lh, r.height))
    }
    return rectAt(el)
  }
  // remove plain-text range [from, to) from a text block
  deleteText(id, from, to) {
    const b = this.get(id)
    if (!b || !TEXT.has(b.type) || this.ro || !(to > from)) return
    this.apiRecord()
    const c = this.caret()
    b.text = cutInline(b.text, from, to)
    const t = this.els.get(id)?.querySelector('.bw-t')
    if (t) {
      fillText(t, b.text)
      if (c && c.id === id) setCaret(t, c.offset <= from ? c.offset : c.offset >= to ? c.offset - (to - from) : from)
    }
    this.changed()
  }
  replaceBlock(id, props = {}) {
    const b = this.get(id)
    if (!b || this.ro) return id
    this.apiRecord()
    const type = props.type || b.type, wasText = TEXT.has(b.type), isText = TEXT.has(type)
    const c = this.caret(), off = c?.id === id ? c.offset : null
    const text = props.text ?? (isText ? (wasText ? b.text : '') : (type === 'code' || type === 'math') && wasText ? inlineToText(b.text) : '')
    const nb = mk(type, text, b.indent, props)
    Object.assign(nb, { id: b.id, type, text, indent: props.indent ?? b.indent })
    if (type === 'toggle' && props.open == null) nb.open = b.type === 'toggle' ? b.open : true
    if (type === 'todo' && props.checked == null) nb.checked = b.type === 'todo' ? b.checked : false
    if (type === 'code' && props.lang == null) nb.lang = b.type === 'code' ? b.lang : ''
    if (type === 'callout') {
      const was = b.type === 'callout', k = calloutKind(props.kind ?? (was ? b.kind : 'note'))
      nb.kind = k
      nb.kindRaw = props.kindRaw ?? (was ? (k === b.kind ? b.kindRaw : restyle(b.kindRaw, k)) : k.toUpperCase())
      nb.title = props.title ?? (was ? b.title : '')
      nb.fold = props.fold ?? (was ? b.fold : '')
    }
    if (type === 'table') {
      nb.rows = (props.rows || nb.rows).map(r => [...r])
      nb.align = props.align ? [...props.align] : Array(Math.max(1, ...nb.rows.map(r => r.length))).fill(null)
    }
    if (type !== 'toggle') this.unnest(this.idx(b))
    this.blocks[this.idx(b)] = nb
    this.render()
    if (isText) this.focus(id, off != null && wasText ? off : 'end')
    else if (type === 'table') this.focus(id, { r: 0, c: 0 })
    else if (type === 'code') this.focus(id, 'start')
    else this.focus(id)
    this.changed()
    return id
  }
  insertAfter(id, props = {}) {
    const b = this.get(id)
    if (!b || this.ro) return null
    this.apiRecord()
    const type = props.type || 'p', nb = mk(type, props.text ?? '', b.indent, props)
    Object.assign(nb, { type, text: props.text ?? '', indent: props.indent ?? b.indent })
    if (type === 'toggle' && props.open == null) nb.open = true
    if (type === 'table') {
      nb.rows = nb.rows.map(r => [...r])
      nb.align = props.align ? [...props.align] : Array(Math.max(1, ...nb.rows.map(r => r.length))).fill(null)
    }
    this.blocks.splice(this.subtreeEnd(this.idx(b)), 0, nb)
    this.render()
    this.focus(nb.id, type === 'table' ? { r: 0, c: 0 } : 'start')
    this.changed()
    return nb.id
  }

  // change a callout's style; the kind is written in the case style it had
  setCalloutKind(id, kind) {
    const b = this.get(id)
    if (!b || b.type !== 'callout' || this.ro) return
    const k = calloutKind(kind), raw = restyle(b.kindRaw, k)
    if (k === b.kind && raw.toLowerCase() === b.kindRaw.toLowerCase()) return
    this.record()
    const st = this.selState()
    Object.assign(b, { kind: k, kindRaw: raw })
    this.render()
    this.restoreSel(st)
    this.changed()
  }
  calloutOpen(b) {
    if (b.fold !== '+' && b.fold !== '-') return true
    return this.coOpen.get(b.id) ?? b.fold === '+'
  }
  // fold or unfold a foldable callout: recorded in edit mode, local in read-only mode
  toggleCallout(b) {
    const open = this.calloutOpen(b)
    if (this.ro) { this.coOpen.set(b.id, !open); return this.render() }
    const st = this.selState(), want = open ? '-' : '+', edit = b.fold !== want
    this.coOpen.delete(b.id)
    if (edit) { this.record(); b.fold = want }
    this.render()
    const inBody = st?.k === 'text' && (st.a.id === b.id || st.f.id === b.id)
    if (inBody && want === '-') this.focusTitle(b.id); else this.restoreSel(st)
    if (edit) this.changed()
  }
  // "Foldable" in the kind menu: fold '' <-> '+'
  setFoldable(id, on) {
    const b = this.get(id)
    if (!b || b.type !== 'callout' || this.ro) return
    const want = on ? (b.fold === '-' || b.fold === '+' ? b.fold : '+') : ''
    if (want === b.fold) return
    const st = this.selState()
    this.record()
    b.fold = want
    this.coOpen.delete(id)
    this.render()
    this.restoreSel(st)
    this.changed()
    const ic = this.els.get(id)?.querySelector('.bw-co-icon')
    if (ic) this.openKinds(b, ic, 'fold')
  }
  focusTitle(id, at = 'end') {
    const t = this.els.get(id)?.querySelector('.bw-co-title')
    if (!t || this.ro) return
    t.focus({ preventScroll: true })
    setCaret(t, at === 'end' ? plainLen(t) : 0)
  }
  openKinds(b, anchor, active) {
    this.kmenu?.()
    this.slash?.close()
    this.mention?.close()
    anchor.setAttribute('aria-expanded', 'true')
    const close = openKindMenu(anchor, b.kind, k => this.setCalloutKind(b.id, k), {
      foldable: b.fold === '+' || b.fold === '-', onFold: on => this.setFoldable(b.id, on), active,
    })
    this.kmenu = () => { this.kmenu = null; anchor.setAttribute('aria-expanded', 'false'); close() }
  }

  // ------------------------------------------------------------- embeds
  get canUpload() { return !this.ro && !!this.files?.upload && !!this.files.canUpload }
  // re-resolve every embed (after the shell's refs changed)
  // Only the embeds' insides change: text, caret, selection and history stay. Waits for an IME to finish.
  refreshEmbeds() {
    if (this.composing) { this.refreshAfterIme = true; return }
    for (const x of this.root.querySelectorAll('.md-embed.bw-emb')) if (this.own(x) && !x.classList.contains('bw-emb-sync')) x.classList.remove('bw-emb')
    this.hydrate()
  }
  dropFresh() { for (const f of this.fresh.values()) URL.revokeObjectURL(f.url); this.fresh.clear() }
  resolveEmbed(t, kind) {
    let r = null
    try { r = this.files.resolve?.(t, kind) ?? null } catch {}
    if (!r || r.kind === 'missing' || (r.kind !== 'note' && !r.url)) r = this.fresh.get(t) || null
    return r
  }
  hydrate(scope = this.root) {
    this.hydrateMath(scope)
    for (const x of scope.querySelectorAll('.md-embed[data-embed]:not(.bw-emb)')) if (this.own(x)) this.buildEmbed(x)
  }
  // render an embed's contents from what its target resolves to; its markdown stays in data-md-raw
  buildEmbed(x) {
    const d = x.dataset, t = d.t, files = this.files, r = files ? this.resolveEmbed(t, d.embed) : null
    const type = files && !r ? 'missing' : embedType(r || { kind: !extOf(t) || extOf(t) === 'md' ? 'note' : 'file' }, t)
    const name = (type !== 'image' && d.alt) || r?.name || baseName(t)
    x.className = 'md-embed bw-emb bw-emb-' + type
    x.removeAttribute('title')
    x.bwOpen = null
    x.replaceChildren()
    if (r && type === 'image') {
      const img = h('img')
      Object.assign(img, { src: r.url, alt: d.alt || name, loading: 'lazy', decoding: 'async', draggable: false })
      if (d.w) img.style.width = d.w + 'px'
      if (d.h) { img.style.height = d.h + 'px'; img.style.objectFit = 'contain' }
      img.onerror = () => { if (x.contains(img)) { x.className = 'md-embed bw-emb bw-emb-missing'; x.replaceChildren(); this.embedCard(x, 'missing', name, 'Couldn’t load this image') } }
      return x.append(img)
    }
    if (r && (type === 'audio' || type === 'video')) {
      const m = h(type)
      Object.assign(m, { src: r.url, controls: true, preload: 'metadata' })
      m.setAttribute('aria-label', name)
      if (type === 'video' && d.w) m.style.width = d.w + 'px'
      x.append(m)
      if (type === 'audio') x.append(h('span', 'bw-emb-cap', name))
      return
    }
    // a base renders its view in place; the shell owns data and editing
    if (r && type === 'base' && files.renderBase) {
      x.classList.add('bw-emb-basev')
      const host = h('div', 'bw-base')
      x.append(host)
      try { files.renderBase(host, { target: t, path: r.path, sub: d.sub || null, readOnly: this.ro }) } catch (e) { console.error(e) }
      return
    }
    // on a line of its own, a block of another page (![[Trip#^contact]]), a section (![[Trip#Who to call]]) or a
    // whole page (![[Trip]]) shows its content, editable in place: a synced block, edited where it was written
    const sub = d.sub || null
    if (r && type === 'note' && r.path && files.renderSynced && d.embed === 'wiki' && this.alone(x)) {
      x.classList.add('bw-emb-sync')
      const bar = h('span', 'bw-sync-bar'), host = h('div', 'bw-sync-host')
      bar.contentEditable = 'false'
      const label = h('span', 'bw-sync-label')
      label.innerHTML = EICON.sync
      label.append(h('span', null, 'Synced'), h('span', 'bw-sync-name', (sub ? 'from ' : '') + (r.name || baseName(t))))
      const act = (name, title, run) => { const b = h('button', 'bw-sync-btn', name); b.type = 'button'; b.tabIndex = -1; b.title = title; b.onmousedown = e => e.preventDefault(); b.onclick = e => { e.preventDefault(); e.stopPropagation(); run(b) }; return b }
      bar.append(label,
        act('Open', sub ? 'Open the page it comes from' : 'Open the page', () => this.linkOpts.navigateWiki?.(sub ? t + '#' + sub : t)),
        act('Copy', 'Copy this synced block, to paste it on other pages', b => {
          navigator.clipboard?.writeText(d.mdRaw).then(() => { b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy' }, 1400) }, () => {})
        }))
      if (!this.ro) bar.append(act('Unsync', 'Turn this copy into ordinary blocks; the original and other copies stay', () => this.unsync(x, r.path, sub)))
      x.append(bar, host)
      try { files.renderSynced(host, { target: t, path: r.path, sub, readOnly: this.ro }) } catch (e) { console.error(e) }
      return
    }
    const meta = type === 'missing' ? 'Not found' : [KIND_LABEL[type] || (extOf(r?.name || t) || 'file').toUpperCase(), fmtSize(r?.size)].filter(Boolean).join(' · ')
    if (r && type === 'note') x.bwOpen = () => d.embed === 'href' ? this.linkOpts.navigate?.(t) : this.linkOpts.navigateWiki?.(t)
    else if (r && (r.path || r.url) && files.open) x.bwOpen = () => files.open(r.path ?? r.url, r)
    this.embedCard(x, type, name, meta, type === 'pdf' && r ? r.url + (/^page=\d+$/.test(d.sub || '') ? '#' + d.sub : '') : null)
  }
  // whether an embed is all there is in its block's text (a block of its own, not inside a sentence or a cell)
  alone(x) {
    const t = x.parentElement
    if (!t || !t.classList.contains('bw-t')) return false
    const b = this.get(t.closest('.bw-b')?.dataset.id)
    return !!b && TEXT.has(b.type) && b.type === 'p' && String(b.text).trim() === x.dataset.mdRaw
  }
  // a synced block's copy becomes ordinary blocks with the synced page's current content
  async unsync(x, path, sub) {
    const id = x.closest('.bw-b')?.dataset.id, b = id && this.get(id)
    if (!b || this.ro) return
    let md
    try { md = await this.files.syncedText?.(path, sub) } catch { return }
    if (md == null || !this.get(id)) return
    // the copy doesn't take the original's id: it would be a second block with the same one
    const id0 = sub?.[0] === '^' ? sub.slice(1) : null
    const bs = [...parse(md)].map(n => ({ ...n, indent: (n.indent || 0) + b.indent, ...(id0 && ID_TYPES.has(n.type) && blockIdOf(n.text) === id0 ? { text: n.text.replace(/[ \t]\^[A-Za-z0-9-]+$/, '') } : {}) }))
    this.record()
    this.blocks.splice(this.idx(b), 1, ...(bs.length ? bs : [mk('p', '', b.indent)]))
    this.render()
    this.focus(bs.length ? bs[bs.length - 1].id : id, 'end')
    this.changed()
  }
  // "Copy as synced block": ![[Page#…]] for block i goes on the clipboard; pasted on another page, it shows the
  // block there, edited here. A paragraph or list item gets an Obsidian id at its end, a table, quote, callout, code
  // or math block one on the line after it; a heading needs none (its section is copied, by the heading's text).
  // Returns the copied markdown.
  async syncBlock(i) {
    const b = this.blocks[i]
    if (!b || this.ro || !this.linkOpts.syncRef) return null
    let sub = null
    if (HEADINGS.includes(b.type)) sub = headingRef(b.text)
    else if (ID_TYPES.has(b.type) || ID_AFTER.has(b.type)) {
      let z = i + 1
      while (z < this.blocks.length && this.blocks[z].indent > b.indent) z++
      let id = ID_TYPES.has(b.type) ? blockIdOf(b.text) : (this.blocks[z]?.indent === b.indent ? ownLineId(this.blocks[z]) : null)
      if (!id) {
        const taken = new Set(this.blocks.map(x => blockIdOf(x.text) || ownLineId(x)).filter(Boolean))
        do id = Math.random().toString(36).slice(2, 8); while (taken.has(id) || /^\d+$/.test(id))
        this.record()
        if (ID_TYPES.has(b.type)) b.text = withBlockId(b.text, id)
        else this.blocks.splice(z, 0, mk('p', '^' + id, b.indent))
        this.render()
        this.changed()
      }
      sub = '^' + id
    }
    const md = sub && this.linkOpts.syncRef(sub)
    if (!md) return null
    try { await navigator.clipboard.writeText(md) } catch { return null }
    return md
  }
  // an embed of this editor written differently from now on (a synced section whose heading was renamed): its
  // block's text changes, without drawing it again (what's in it stays as it is, being edited perhaps)
  retarget(x, raw) {
    const el = x.closest('.bw-b'), b = el && this.get(el.dataset.id), old = x.dataset.mdRaw
    if (!b || !old || old === raw || !String(b.text).includes(old)) return false
    const before = JSON.stringify(b)
    b.text = String(b.text).split(old).join(raw)
    x.dataset.mdRaw = raw
    const info = embedInfo(raw)
    if (info?.sub) x.dataset.sub = info.sub
    if (el.bwKey?.startsWith(before)) el.bwKey = JSON.stringify(b) + el.bwKey.slice(before.length)
    this.changed()
    return true
  }
  embedCard(x, type, name, meta, pdf) {
    const card = h('span', 'bw-emb-card'), ic = h('span', 'bw-emb-ic'), tx = h('span', 'bw-emb-tx')
    ic.innerHTML = EICON[type] || EICON.file
    tx.append(h('span', 'bw-emb-name', name), h('span', 'bw-emb-meta', meta))
    card.append(ic, tx)
    if (type === 'missing') x.title = `Nothing named “${x.dataset.t}” was found`
    else if (x.bwOpen) {
      card.title = type === 'note' ? 'Open page' : 'Open ' + name
      if (this.ro) { card.tabIndex = 0; card.setAttribute('role', 'link') }
    }
    x.append(card)
    if (!pdf) return
    const key = x.dataset.mdRaw, open = this.embOpen.has(key), btn = h('button', 'bw-emb-btn')
    btn.type = 'button'
    if (!this.ro) btn.tabIndex = -1
    btn.dataset.act = 'preview'
    btn.setAttribute('aria-expanded', String(open))
    btn.innerHTML = EICON.eye + '<span></span>'
    btn.lastChild.textContent = open ? 'Hide' : 'Preview'
    btn.setAttribute('aria-label', (open ? 'Hide preview of ' : 'Preview ') + name)
    card.append(btn)
    if (open) {
      const f = h('iframe', 'bw-emb-frame')
      Object.assign(f, { src: pdf, title: name, loading: 'lazy' })
      x.append(f)
      x.classList.add('bw-emb-open')
    }
  }
  // the embed that starts at plain offset `at` of a text host
  embedAt(t, at) {
    for (const x of t.querySelectorAll('.md-embed, .md-chip')) if (offsetIn(t, x.parentNode, [...x.parentNode.childNodes].indexOf(x)) === at) return x
    return null
  }
  embedClick(e, x) {
    const btn = e.target.closest('.bw-emb-btn')
    if (btn) {
      e.preventDefault()
      const key = x.dataset.mdRaw
      if (this.embOpen.has(key)) this.embOpen.delete(key); else this.embOpen.add(key)
      this.buildEmbed(x)
      return x.querySelector('.bw-emb-btn')?.focus({ preventScroll: true })
    }
    if (e.target.closest('audio, video') || !x.bwOpen || e.button) return
    // like links: alt-click and a finished drag-selection stay in the text
    if (!this.ro && (e.altKey || !collapsed())) return
    e.preventDefault()
    x.bwOpen()
  }

  // ------------------------------------------------------------- uploads
  // where pasted or dropped files go: {id, off} (off: plain offset in a text block, null: after the block)
  anchorAtSel() {
    const a = document.activeElement, w = a?.matches?.('.bw-cell, .bw-co-title') && this.root.contains(a) ? a.closest('.bw-b') : null
    if (w) return { id: w.dataset.id, off: null }
    const R = this.selRange()
    if (R) return { id: this.blocks[R.e.i].id, off: R.e.off }
    return { id: this.blocks.at(-1).id, off: null }
  }
  anchorAtPoint(x, y) {
    const p = caretFromPoint(x, y), pt = p && this.root.contains(p[0]) ? this.point(p[0], p[1], false) : null
    if (pt) return { id: this.blocks[pt.i].id, off: pt.off }
    return { id: this.blocks.at(-1).id, off: null }
  }
  // upload files; placeholders show meanwhile, then the embeds go in as one undo step
  async uploadFiles(list, anchor, pasted) {
    if (!this.canUpload || !list.length) return
    const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}` }
    const items = list.map((f, k) => {
      // a pasted screenshot arrives as "image.png": name it the way Obsidian does
      if (pasted && /^image\.\w+$/i.test(f.name || 'image.png')) f = new File([f], `Pasted image ${stamp()}${k ? ' ' + k : ''}.${extOf(f.name) || (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: f.type })
      return { f, name: f.name, err: null, ok: null }
    })
    const batch = { anchor, items }
    this.uploads.push(batch)
    this.drawUploads()
    const res = await Promise.allSettled(items.map(it => Promise.resolve().then(() => this.files.upload(it.f))))
    res.forEach((r, k) => { if (r.status === 'fulfilled' && r.value?.raw) items[k].ok = r.value; else items[k].err = uploadError(r.reason) })
    const ok = items.filter(it => it.ok)
    for (const it of ok) {
      const v = it.ok
      if (!this.fresh.has(v.raw)) this.fresh.set(v.raw, { url: URL.createObjectURL(it.f), name: v.name || it.f.name, mime: v.mime || it.f.type, path: v.path ?? null, kind: 'file', size: v.size ?? it.f.size })
    }
    batch.items = items.filter(it => it.err)
    if (!batch.items.length) this.uploads.splice(this.uploads.indexOf(batch), 1)
    else batch.timer = setTimeout(() => this.dismissUpload(batch), 9000)
    if (ok.length && !this.ro) this.insertEmbeds(batch.anchor, ok.map(it => embedMd(it.ok.raw)))
    else this.drawUploads()
    if (ok.length) Promise.resolve(this.files.refresh?.()).then(() => this.refreshEmbeds(), () => {})
  }
  dismissUpload(batch) {
    clearTimeout(batch.timer)
    const i = this.uploads.indexOf(batch)
    if (i >= 0) { this.uploads.splice(i, 1); this.drawUploads() }
  }
  insertEmbeds(anchor, mds) {
    this.record()
    const st = this.selState(), had = document.activeElement === this.root
    let b = this.get(anchor.id), i = b ? this.idx(b) : this.blocks.length - 1
    b ||= this.blocks[i]
    const nbs = mds.map(md => mk('p', md, b.indent)), off = TEXT.has(b.type) ? anchor.off : null
    if (b.type === 'p' && !b.text.trim()) this.blocks.splice(i, 1, ...nbs)
    else if (off == null || off >= lenOf(b.text)) this.blocks.splice(this.subtreeEnd(i), 0, ...nbs)
    else if (off <= 0) this.blocks.splice(i, 0, ...nbs)
    else {
      const tail = mk(LIST.has(b.type) ? b.type : 'p', sliceInline(b.text, off), b.indent)
      b.text = sliceInline(b.text, 0, off)
      this.blocks.splice(i + 1, 0, ...nbs, tail)
    }
    this.render()
    // the caret follows the files when it was where they went in (or nowhere)
    const there = !st || !had || (st.k === 'text' && st.f.id === anchor.id)
    if (there) this.focus(nbs.at(-1).id, 'end'); else this.restoreSel(st)
    this.changed()
  }
  drawUploads() {
    for (const x of this.root.querySelectorAll(':scope > .bw-upl')) x.remove()
    for (const u of this.uploads) {
      const box = h('div', 'bw-upl')
      box.contentEditable = 'false'
      box.setAttribute('role', 'status')
      for (const it of u.items) {
        const row = h('div', 'bw-upl-row'), ic = h('span', 'bw-upl-ic'), tx = h('span', 'bw-upl-tx')
        row.dataset.state = it.err ? 'err' : 'up'
        ic.innerHTML = it.err ? EICON.alert : EICON.spin
        tx.append(h('span', 'bw-upl-name', it.name), h('span', 'bw-upl-msg', it.err ? 'wasn’t uploaded. ' + it.err : 'Uploading…'))
        row.append(ic, tx)
        if (it.err) {
          const x = h('button', 'bw-upl-x')
          x.type = 'button'
          x.innerHTML = PICON.x
          x.setAttribute('aria-label', 'Dismiss')
          x.onclick = () => this.dismissUpload(u)
          row.append(x)
        }
        box.append(row)
      }
      const b = this.get(u.anchor.id), el = b && this.els.get(b.id)
      box.style.setProperty('--indent', b?.indent || 0)
      if (!el || el.hidden) this.root.append(box)
      else if (u.anchor.off === 0 && TEXT.has(b.type) && b.text.trim()) el.before(box)
      else { let n = el; const end = this.subtreeEnd(this.idx(b)); for (let k = this.idx(b) + 1; k < end; k++) n = this.els.get(this.blocks[k].id) || n; while (n.nextSibling?.classList?.contains('bw-upl') || n.nextSibling?.classList?.contains('bw-hint')) n = n.nextSibling; n.after(box) }
    }
  }

  // ---------------------------------------------------------- links API
  // Tokens are plain objects: {id, s, e} for a text block, {id, r, c, s, e} for a
  // table cell (s/e are plain-text offsets, s <= e).
  saveRange() {
    const s = sel()
    if (!s.rangeCount) return null
    const r = s.getRangeAt(0), a = document.activeElement
    if (a?.classList?.contains('bw-cell') && this.root.contains(a) && a.contains(r.startContainer)) {
      const w = a.closest('.bw-b'), end = a.contains(r.endContainer) ? offsetIn(a, r.endContainer, r.endOffset) : plainLen(a)
      return { id: w.dataset.id, r: +a.dataset.r, c: +a.dataset.c, s: offsetIn(a, r.startContainer, r.startOffset), e: end }
    }
    if (!this.root.contains(r.startContainer) || elOf(r.startContainer).closest('.bw-co-title, .bw-cell')) return null
    const R = this.selRange()
    if (!R || R.s.off == null) return null
    const e = R.cross ? plainLen(this.textEl(R.s.i)) : R.e.off
    return { id: this.blocks[R.s.i].id, s: R.s.off, e: Math.max(R.s.off, e) }
  }
  linkHost(tok) {
    const el = tok && this.els.get(tok.id), b = tok && this.get(tok.id)
    if (!el || !b) return null
    if (tok.r != null) return b.type === 'table' ? el.querySelector(`.bw-cell[data-r="${+tok.r}"][data-c="${+tok.c}"]`) : null
    return TEXT.has(b.type) ? el.querySelector('.bw-t') : null
  }
  restoreRange(tok) {
    const el = this.linkHost(tok)
    if (!el) return false
    if (!this.ro) {
      if (el.classList.contains('bw-cell')) el.focus({ preventScroll: true })
      else if (document.activeElement !== this.root) this.root.focus({ preventScroll: true })
    }
    const len = plainLen(el), [n, p] = posAt(el, Math.min(tok.s, len)), [n2, p2] = posAt(el, Math.min(Math.max(tok.s, tok.e), len))
    sel().setBaseAndExtent(n, p, n2, p2)
    return true
  }
  // the <a> a plain range [s, e] of el is in or on (collapsed: touching it counts)
  findLink(el, s, e) {
    const L = [...el.querySelectorAll('a[href], a[data-wikilink]')].map(a => ({ a, s: offsetIn(el, a, 0), e: offsetIn(el, a, a.childNodes.length) }))
    if (s === e) return (L.find(x => x.s < s && s <= x.e) || L.find(x => x.s <= s && s <= x.e))?.a || null
    return L.find(x => x.s < e && s < x.e)?.a || null
  }
  linkAtRange(tok) {
    const el = this.linkHost(tok)
    if (!el) return null
    const len = plainLen(el), s = Math.min(tok.s, len), a = this.findLink(el, s, Math.min(Math.max(s, tok.e), len))
    if (!a) return null
    return a.dataset.wikilink != null ? { href: '', text: a.textContent, wikilink: a.dataset.wikilink } : { href: a.getAttribute('href'), text: a.textContent }
  }
  applyLink(tok, href, text) {
    const el = !this.ro && this.linkHost(tok)
    href = String(href ?? '').trim()
    if (!el || !sanitizeHref(href)) return false
    this.record()
    const len = plainLen(el), s = Math.min(tok.s, len), e = Math.min(Math.max(s, tok.e), len)
    let a = s === e ? this.findLink(el, s, s) : null
    if (a?.dataset.wikilink != null) a = plainLink(a)
    if (a) {
      a.setAttribute('href', href)
      if (text) a.textContent = text
    } else {
      const r = document.createRange()
      r.setStart(...edgeOut(...posAt(el, s), el))
      r.setEnd(...(s === e ? [r.startContainer, r.startOffset] : posAt(el, e)))
      a = document.createElement('a')
      a.setAttribute('href', href)
      if (s === e || text) { if (s !== e) r.deleteContents(); a.textContent = text || href } else {
        const frag = r.extractContents()
        for (const x of frag.querySelectorAll('a')) x.replaceWith(...x.childNodes)
        a.append(frag)
      }
      r.insertNode(a)
    }
    const end = offsetIn(el, a.parentNode, [...a.parentNode.childNodes].indexOf(a) + 1)
    this.commitHost(el, end)
    return true
  }
  // insert [[target|alias]] at a token (replacing its text, or the link the caret is in)
  insertWikilink(tok, target, alias) {
    const el = !this.ro && this.linkHost(tok)
    target = String(target ?? '').trim()
    if (!el || !target) return false
    this.record()
    const len = plainLen(el), s = Math.min(tok.s, len), e = Math.min(Math.max(s, tok.e), len)
    const r = document.createRange(), cur = s === e ? this.findLink(el, s, s) : null
    if (cur) { r.selectNode(cur); alias ??= cur.textContent } else {
      r.setStart(...edgeOut(...posAt(el, s), el))
      r.setEnd(...(s === e ? [r.startContainer, r.startOffset] : posAt(el, e)))
      if (s !== e) alias ??= r.toString()
    }
    r.deleteContents()
    const a = tmpDiv(inlineToHtml(wikilinkMd(target, alias))).firstChild
    r.insertNode(a)
    const end = offsetIn(el, a.parentNode, [...a.parentNode.childNodes].indexOf(a) + 1)
    this.commitHost(el, end)
    return true
  }
  // insert inline markdown (a mention, a date) at a token, replacing its text; a space after it, caret after that
  insertInline(tok, md) {
    const el = !this.ro && this.linkHost(tok)
    if (!el || !md) return false
    this.record()
    const len = plainLen(el), s = Math.min(tok.s, len), e = Math.min(Math.max(s, tok.e), len)
    const r = document.createRange()
    r.setStart(...edgeOut(...posAt(el, s), el))
    r.setEnd(...(s === e ? [r.startContainer, r.startOffset] : posAt(el, e)))
    r.deleteContents()
    const frag = document.createDocumentFragment(), nodes = [...tmpDiv(inlineToHtml(md)).childNodes]
    frag.append(...nodes)
    // a space after it, unless one follows already
    const next = r.endContainer.nodeType === 3 ? r.endContainer.nodeValue[r.endOffset] : null
    const sp = next === ' ' ? null : document.createTextNode(' ')
    if (sp) frag.append(sp)
    r.insertNode(frag)
    const last = sp || nodes.at(-1)
    const end = offsetIn(el, last.parentNode, [...last.parentNode.childNodes].indexOf(last) + 1) + (sp ? 0 : 1)
    this.commitHost(el, end)
    return true
  }
  // an atom of the text (a date chip) written differently, or removed (raw ''): one step to undo
  replaceAtom(x, raw) {
    const el = !this.ro && x?.isConnected && x.closest('.bw-t, .bw-cell, .bw-co-title')
    if (!el || !this.root.contains(el)) return false
    this.record()
    const at = offsetIn(el, x.parentNode, [...x.parentNode.childNodes].indexOf(x))
    if (raw) x.replaceWith(...tmpDiv(inlineToHtml(raw)).childNodes)
    else {
      // with the space after it, when it had one
      const n = x.nextSibling
      if (n?.nodeType === 3 && n.nodeValue.startsWith(' ')) n.nodeValue = n.nodeValue.slice(1)
      x.remove()
    }
    this.commitHost(el, at)
    return true
  }
  // write a text block's or cell's DOM back to the model, re-render it, caret at plain offset `at`
  commitHost(el, at) {
    const b = this.get(el.closest('.bw-b').dataset.id)
    if (el.classList.contains('bw-cell')) {
      const v = b.rows[+el.dataset.r][+el.dataset.c] = this.cellText(el)
      if (isFormula(v)) this.fxPaint(el, v)
      else { el.innerHTML = inlineToHtml(v); capEmbed(el) }
      el.focus({ preventScroll: true })
    } else {
      b.text = htmlToInline(el)
      fillText(el, b.text)
      if (document.activeElement !== this.root) this.root.focus({ preventScroll: true })
    }
    if (at != null) { const [n, p] = edgeOut(...posAt(el, at), el); sel().setBaseAndExtent(n, p, n, p) }
    this.changed()
  }
  linkOwner(aEl) {
    const host = aEl?.closest?.('.bw-t, .bw-cell')
    return !this.ro && host && this.root.contains(host) && aEl.matches('a') ? host : null
  }
  unlink(aEl) {
    const host = this.linkOwner(aEl)
    if (!host) return false
    this.record()
    aEl.replaceWith(...aEl.childNodes)
    host.normalize()
    this.sync(host)
    return true
  }
  setLinkHref(aEl, href) {
    const host = this.linkOwner(aEl)
    href = String(href ?? '').trim()
    if (!host || !sanitizeHref(href)) return false
    this.record()
    if (aEl.dataset.wikilink != null) aEl = plainLink(aEl)
    aEl.setAttribute('href', href)
    this.sync(host)
    return true
  }

  // ------------------------------------------------------------- history
  clearHistory() { this.undoStack = []; this.redoStack = []; this.pending = null; this.group = null }
  snap(st = this.selState()) { return { blocks: cloneBlocks(this.blocks), fm: this.doc.frontmatter, sel: st } }
  commit() {
    const p = this.pending
    this.pending = null
    if (!p || (p.fm === this.doc.frontmatter && JSON.stringify(p.blocks, noSrc) === JSON.stringify(this.blocks, noSrc))) return
    this.undoStack.push(p)
    if (this.undoStack.length > HIST_MAX) this.undoStack.shift()
    this.redoStack.length = 0
  }
  // call before a structural change; the step is committed by changed()
  record() {
    if (this.ro) return
    this.commit()
    this.group = null
    this.pending = this.snap()
  }
  // public API calls made in one go (e.g. the slash menu's delete + convert) form one step
  apiRecord() {
    if (this.apiBatch) return
    this.record()
    this.apiBatch = true
    queueMicrotask(() => { this.apiBatch = false })
  }
  // called from beforeinput for native typing; groups runs of typing
  typing(it, data) {
    if (this.ro) return
    const now = Date.now(), st = this.selState(), key = JSON.stringify(st)
    const kind = it.startsWith('delete') ? 'd' : 'i', g = this.group
    const once = /Paste|Drop|Replacement|Yank|Transpose/.test(it)
    let fresh = !g || once || g.kind !== kind || now - g.t > 1000
    if (!fresh && it !== 'insertCompositionText' && g.key !== key) fresh = true
    if (!fresh && kind === 'i' && now - g.t > 300 && /[\s.,;:!?)]$/.test(g.last) && !/^[\s.,;:!?)]/.test(data || '')) fresh = true
    if (fresh) { this.commit(); this.pending = this.snap(st) }
    this.group = once ? null : { kind, key, t: now, last: data || (g && !fresh ? g.last : '') }
  }
  afterInput() { if (this.group) this.group.key = JSON.stringify(this.selState()) }
  undo() { this.travel(this.undoStack, this.redoStack) }
  redo() { this.travel(this.redoStack, this.undoStack) }
  travel(from, to) {
    if (this.ro) return
    this.commit()
    this.group = null
    const st = from.pop()
    if (!st) return
    to.push(this.snap())
    this.blocks = cloneBlocks(st.blocks)
    this.doc.frontmatter = st.fm
    this.propDraft = null
    this.propEditing = null
    this.slash?.close()
    this.mention?.close()
    this.kmenu?.()
    this.render()
    this.restoreSel(st.sel)
    this.onChange()
  }

  // ----------------------------------------------------------- selection
  // map a DOM boundary point to {i, off} (off = plain offset, null for non-text blocks)
  point(node, off, end) {
    const root = this.root
    if (!node || !root.contains(node)) return null
    let w = null
    if (node !== root) {
      w = elOf(node).closest('.bw-b, .bw-hint')
      if (!w || !root.contains(w)) return null
      if (w.classList.contains('bw-hint')) { off = [...root.childNodes].indexOf(w) + (end ? 0 : 1); node = root; w = null }
    }
    if (!w) {
      const kids = root.childNodes, ok = k => kids[k]?.classList?.contains('bw-b') && !kids[k].hidden
      let k = end ? off - 1 : off
      while (k >= 0 && k < kids.length && !ok(k)) k += end ? -1 : 1
      if (!ok(k)) { k = end ? off : off - 1; while (k >= 0 && k < kids.length && !ok(k)) k += end ? 1 : -1 }
      if (!ok(k)) return null
      const b = this.get(kids[k].dataset.id), i = this.idx(b), atEnd = k < off
      if (!TEXT.has(b.type)) return { i, off: null, side: atEnd }
      return { i, off: atEnd ? plainLen(kids[k].querySelector('.bw-t')) : 0 }
    }
    const b = this.get(w.dataset.id)
    if (!b) return null
    const i = this.idx(b)
    if (!TEXT.has(b.type)) return { i, off: null, side: end }
    const t = w.querySelector('.bw-t')
    if (t.contains(node)) return { i, off: offsetIn(t, node, off) }
    const r = document.createRange()
    r.selectNodeContents(t)
    return { i, off: r.comparePoint(node, off) < 0 ? 0 : plainLen(t) }
  }
  textEl(i) { return this.els.get(this.blocks[i].id)?.querySelector('.bw-t') }
  // the document selection in model terms
  selRange() {
    const s = sel()
    if (!s.rangeCount) return null
    const r = s.getRangeAt(0)
    if (!this.root.contains(r.startContainer) || !this.root.contains(r.endContainer)) return null
    const a = this.point(r.startContainer, r.startOffset, false)
    let e = r.collapsed ? a : this.point(r.endContainer, r.endOffset, true)
    if (!a || !e) return null
    // an end at the very start of a later block does not select that block
    if (!r.collapsed && e.i > a.i && e.off === 0) {
      const p = this.prevVisible(e.i)
      if (p >= a.i) e = TEXT.has(this.blocks[p].type) ? { i: p, off: plainLen(this.textEl(p)) } : { i: p, off: null, side: true }
    }
    const host = n => elOf(n).closest('.bw-t, .bw-cell, .bw-co-title, .bw-hl')
    const hs = host(r.startContainer)
    return { s: a, e, collapsed: r.collapsed, cross: a.i !== e.i, native: !!hs && hs === host(r.endContainer) }
  }
  textCtx() {
    const s = sel()
    if (!s.rangeCount) return null
    const t = elOf(s.focusNode)?.closest?.('.bw-t')
    if (!t || !this.root.contains(t)) return null
    const w = t.closest('.bw-b'), b = w && this.get(w.dataset.id)
    return b ? { w, b, i: this.idx(b), t } : null
  }
  selState() {
    const a = document.activeElement, root = this.root
    if (a && a !== root && root.contains(a)) {
      const pr = a.closest('.bw-props')
      if (pr) return { k: 'prop', key: a.closest('.bw-prop')?.dataset.key ?? null, part: a.dataset.part || null }
      const id = a.closest('.bw-b')?.dataset.id
      if (!id) return null
      if (a.matches('textarea, input')) return { id, k: 'ta', s: a.selectionStart, e: a.selectionEnd }
      if (a.classList.contains('bw-code-lang')) return { id, k: 'lang' }
      if (a.classList.contains('bw-cell')) return { id, k: 'cell', r: +a.dataset.r, c: +a.dataset.c, s: caretOffset(a), e: caretOffset(a, true) }
      if (a.classList.contains('bw-co-title')) return { id, k: 'title', s: caretOffset(a), e: caretOffset(a, true) }
      return { id, k: 'el' }
    }
    const s = sel()
    if (!s.rangeCount || !root.contains(s.anchorNode) || !root.contains(s.focusNode)) return null
    const r = s.getRangeAt(0), back = !s.isCollapsed && !(r.startContainer === s.anchorNode && r.startOffset === s.anchorOffset)
    const A = this.point(s.anchorNode, s.anchorOffset, back), F = s.isCollapsed ? A : this.point(s.focusNode, s.focusOffset, !back)
    if (!A || !F) return null
    const p = x => ({ id: this.blocks[x.i].id, off: x.off, side: x.side })
    return { k: 'text', a: p(A), f: p(F) }
  }
  domPoint(x) {
    const el = this.els.get(x.id), b = this.get(x.id)
    if (!el || !b || el.hidden) return null
    if (TEXT.has(b.type)) { const t = el.querySelector('.bw-t'); return posAt(t, Math.min(x.off ?? 0, plainLen(t))) }
    return [this.root, [...this.root.childNodes].indexOf(el) + (x.side ? 1 : 0)]
  }
  restoreSel(st) {
    if (this.ro) return
    const el = st && this.els.get(st.id ?? st.a?.id)
    if (st?.k === 'lang') {
      const x = el?.querySelector('.bw-code-lang')
      if (x) return x.focus({ preventScroll: true })
    } else if (st?.k === 'ta') {
      const x = el?.querySelector('textarea')
      if (x) {
        el.classList.add('bw-editing')
        x.focus({ preventScroll: true })
        autosize(x)
        x.setSelectionRange(st.s, st.e)
        return
      }
    } else if (st?.k === 'cell') {
      const cell = el?.querySelector(`.bw-cell[data-r="${st.r}"][data-c="${st.c}"]`)
      if (cell) {
        cell.focus({ preventScroll: true })
        const len = plainLen(cell), [n, p] = posAt(cell, Math.min(st.s, len)), [n2, p2] = posAt(cell, Math.min(st.e, len))
        sel().setBaseAndExtent(n, p, n2, p2)
        return
      }
    } else if (st?.k === 'title') {
      const t = el?.querySelector('.bw-co-title')
      if (t) {
        t.focus({ preventScroll: true })
        const len = plainLen(t), [n, p] = posAt(t, Math.min(st.s, len)), [n2, p2] = posAt(t, Math.min(st.e, len))
        sel().setBaseAndExtent(n, p, n2, p2)
        return
      }
    } else if (st?.k === 'prop') { if (this.focusProp(st.key, st.part)) return } else if (st?.k === 'el' && el) return el.focus({ preventScroll: true })
    else if (st?.k === 'text') {
      const A = this.domPoint(st.a), F = this.domPoint(st.f)
      if (A && F) {
        if (document.activeElement !== this.root) this.root.focus({ preventScroll: true })
        sel().setBaseAndExtent(A[0], A[1], F[0], F[1])
        if (F[0] !== this.root) reveal(elOf(F[0]))
        return
      }
    }
    const id = st?.id ?? st?.f?.id
    if (id && this.get(id)) this.focus(id, 'end')
  }
  selChanged() {
    // typing in a field inside the page (a base's name or cell editor): the browser reports the selection
    // around that field, not in it; touching the selection here would throw away its caret
    { const ae = document.activeElement
      if (ae && ae !== this.root && this.root.contains(ae) && ae.matches('input, textarea, select')) return }
    // a caret inside an embedded base outside its own inputs (a view tab or button took focus and the browser
    // moved the selection along): drop it, or phones bring up the keyboard for nothing
    { const a = sel().anchorNode, el = a && (a.nodeType === 1 ? a : a.parentElement)
      if (el && sel().isCollapsed && this.root.contains(el) && baseChrome(el)) { sel().removeAllRanges(); return } }
    if (!this.root.isConnected) return
    // a caret or selection in a synced block inside this page: its own editor's business
    { const n = sel().anchorNode; if (n && this.root.contains(n) && !this.own(n)) { if (this.curW) { this.curW.classList.remove('bw-cur'); this.curW = null } return } }
    const s = sel(), root = this.root
    const inRoot = s.rangeCount && root.contains(s.anchorNode) && root.contains(s.focusNode)
    const cur = inRoot && !this.ro && document.activeElement === root && s.isCollapsed ? s.anchorNode : null
    // a caret never rests inside an embed: it goes after it
    const em = cur && elOf(cur).closest('.md-embed, .md-math, .md-chip')
    if (em && root.contains(em)) { const p = em.parentNode, k = [...p.childNodes].indexOf(em) + 1; return s.setBaseAndExtent(p, k, p, k) }
    // embeds covered by the selection are shown selected
    const rg = inRoot && !s.isCollapsed ? s.getRangeAt(0) : null
    for (const x of root.querySelectorAll('.bw-emb')) if (this.own(x)) x.classList.toggle('bw-emb-sel', !!rg && rg.intersectsNode(x) && !x.contains(rg.startContainer))
    // keep a collapsed caret inside a block's text
    if (cur && !elOf(cur).closest('.bw-t')) {
      const p = this.point(cur, s.anchorOffset, false)
      if (p && p.off != null) return setCaret(this.textEl(p.i), p.off)
    }
    this.mathCaret()
    const w = cur ? elOf(cur).closest('.bw-b') : null
    if (w !== this.curW) { this.curW?.classList.remove('bw-cur'); w?.classList.add('bw-cur'); this.curW = w }
    // highlight non-text blocks covered by a cross-block selection
    // (not while selecting text inside a dashboard: that's a plain text selection, shown natively)
    const R = inRoot && !s.isCollapsed && !this.dashSel ? this.selRange() : null
    const on = new Set()
    if (R && !R.native) for (let k = R.s.i; k <= R.e.i; k++) if (!TEXT.has(this.blocks[k].type)) on.add(this.blocks[k].id)
    for (const x of root.querySelectorAll(':scope > .bw-sel')) if (!on.has(x.dataset.id)) x.classList.remove('bw-sel')
    for (const id of on) this.els.get(id)?.classList.add('bw-sel')
  }

  // ------------------------------------------------------------- helpers
  changed() { this.commit(); this.onChange(); if (this.fxR || this.fxCell || this.fxFmt) this.fxLive(); if (this.syncDashClass()) this.redrawDashboards() }
  // Pages with a ```dashboard block style their data tables like the dashboard's (grouping by colour).
  syncDashClass() {
    const has = this.blocks.some(b => b.type === 'code' && b.lang === 'dashboard')
    this.root.classList.toggle('bw-has-dash', has)
    return has
  }
  exec(cmd, val = null) { this.cmd = true; try { document.execCommand(cmd, false, val) } finally { this.cmd = false } }
  get(id) { return this.blocks.find(b => b.id === id) }
  // a block's element was changed in place (typing, a native format): it no longer shows what its key says,
  // so the next render rebuilds it rather than keep it (an undo back to the key's state would show the edit)
  stale(b) { const el = this.els.get(b.id); if (el) el.bwKey = null }
  // whether a node is this editor's, not inside a synced block's own editor within it
  own(n) { const e = elOf(n); return !!e && e.closest?.('.bw-editor') === this.root }
  idx(b) { return this.blocks.indexOf(b) }
  hiddenFlags() {
    let hide = -1
    return this.blocks.map(b => {
      if (hide >= 0 && b.indent > hide) return true
      hide = b.type === 'toggle' && !b.open ? b.indent : -1
      return false
    })
  }
  visible() { const f = this.hiddenFlags(); return this.blocks.map((_, i) => i).filter(i => !f[i]) }
  prevVisible(i) { const v = this.visible().filter(j => j < i); return v.length ? v.at(-1) : -1 }
  nextVisible(i) { return this.visible().find(j => j > i) ?? -1 }
  subtreeEnd(i) { let j = i + 1; while (j < this.blocks.length && this.blocks[j].indent > this.blocks[i].indent) j++; return j }
  // a toggle that becomes something else lets go of what was inside it: those lines move out one
  // level (as in Notion), instead of staying nested under a line that no longer folds
  unnest(i) {
    if (this.blocks[i]?.type !== 'toggle') return
    for (let k = i + 1, end = this.subtreeEnd(i); k < end; k++) this.blocks[k].indent = Math.max(0, this.blocks[k].indent - 1)
  }
  shift(i, d) {
    const b = this.blocks[i]
    if (d > 0 && (i === 0 || b.indent > this.blocks[i - 1].indent)) return false
    if (d < 0 && b.indent === 0) return false
    const end = this.subtreeEnd(i)
    for (let k = i; k < end; k++) this.blocks[k].indent = Math.max(0, this.blocks[k].indent + d)
    this.openAncestors(i)
    return true
  }
  // indenting into a collapsed toggle opens it
  openAncestors(i) {
    let min = this.blocks[i].indent
    for (let k = i - 1; k >= 0 && min > 0; k--) {
      const a = this.blocks[k]
      if (a.indent < min) { min = a.indent; if (a.type === 'toggle') a.open = true }
    }
  }
  // index of the block after i, creating an empty paragraph if there is none
  after(i) {
    const n = this.nextVisible(i)
    if (n >= 0) return n
    const at = this.subtreeEnd(i)
    this.blocks.splice(at, 0, mk('p', '', this.blocks[i].indent))
    return at
  }

  // ---------------------------------------------------------- properties
  // The front matter, shown above the first block: one row per property, or the
  // YAML as text when it uses more than the editor can show as fields.
  setFm(fm) {
    const P = fm ? fmParse(fm) : null
    // a front matter emptied of its last property goes away again
    this.doc.frontmatter = P && P.ok && !P.props.length && !P.inner.trim() ? null : fm || null
  }
  propEdit(t, fm) {
    if (this.propEditing !== t) { this.record(); this.propEditing = t }
    this.setFm(fm)
    this.onChange()
  }
  propDone() { if (this.propEditing) { this.propEditing = null; this.commit() } }
  propStep(fm, focus) {
    this.propDone()
    this.record()
    this.setFm(fm)
    this.renderProps(focus)
    this.changed()
  }
  renderProps(focus, typing = false) {
    // replacing the panel blurs its focused field: that blur must not commit again
    this.propBusy = true
    // on a phone a tap on a chip's × or a checkbox must not raise the keyboard: a text field only gets the
    // focus back if one had it (the user was typing)
    const kb = typing || !coarse() || isTextField(document.activeElement)
    try {
      const old = this.root.querySelector(':scope > .bw-props'), n = this.buildProps()
      if (old) { if (n) old.replaceWith(n); else old.remove() } else if (n) this.root.prepend(n)
    } finally { this.propBusy = false }
    if (focus) this.focusProp(focus[0], focus[1], kb)
  }
  focusProp(key, part, kb = true) {
    const pr = this.root.querySelector(':scope > .bw-props')
    if (!pr) return false
    const row = key == null ? pr : [...pr.querySelectorAll('.bw-prop')].find(r => r.dataset.key === key)
    const el = row && (row.querySelector(`[data-part="${part}"]`) || row.querySelector('[data-part]'))
    if (!el) return false
    if (!kb && isTextField(el)) return true
    el.focus({ preventScroll: true })
    if (el.matches('textarea, input[type="text"]')) { const n = el.value.length; el.setSelectionRange(n, n) }
    return true
  }
  addProperty() {
    if (this.ro) return
    this.propsOpen = true
    this.propDraft = { type: 'text' }
    this.renderProps([null, 'draft'], true)
  }

  buildProps() {
    const fm = this.doc.frontmatter, ro = this.ro
    if (fm == null && !this.propDraft) {
      if (ro) return null
      const w = h('div', 'bw-props bw-props-none'), add = h('button', 'bw-prop-add')
      w.contentEditable = 'false'
      add.type = 'button'
      add.innerHTML = PICON.plus + '<span>Add property</span>'
      add.onclick = () => this.addProperty()
      w.append(add)
      return w
    }
    const P = fm != null ? fmParse(fm) : { ok: true, props: [], inner: '' }
    const w = h('div', 'bw-props'), head = h('button', 'bw-props-head'), body = h('div', 'bw-props-body')
    w.contentEditable = 'false'
    w.setAttribute('role', 'group')
    w.setAttribute('aria-label', 'Properties')
    body.id = 'bw-props-' + (this.pid ||= Math.random().toString(36).slice(2, 8))
    head.type = 'button'
    head.setAttribute('aria-expanded', String(this.propsOpen))
    head.setAttribute('aria-controls', body.id)
    head.innerHTML = CHEV + '<span>Properties</span>'
    const shown = P.ok ? P.props.filter(p => !this.isOptsList(p, P.props)) : []
    if (P.ok) head.append(h('span', 'bw-props-count', String(shown.length)))
    head.onclick = () => {
      this.propsOpen = !this.propsOpen
      try { localStorage.setItem('burrow.props', this.propsOpen ? 'open' : 'closed') } catch {}
      head.setAttribute('aria-expanded', String(this.propsOpen))
      body.hidden = !this.propsOpen
    }
    body.hidden = !this.propsOpen
    w.append(head, body)
    if (!P.ok) {
      const note = h('p', 'bw-props-note', ro ? 'Shown as text: this front matter uses YAML the editor can’t show as fields.'
        : 'Edit as text: this front matter uses YAML the editor can’t show as fields.')
      const ta = h('textarea', 'bw-props-raw')
      ta.value = P.inner
      ta.readOnly = ro
      ta.spellcheck = false
      ta.rows = 1
      ta.dataset.part = 'raw'
      ta.setAttribute('aria-label', 'Front matter (YAML)')
      if (!ro) {
        ta.oninput = () => { this.propEdit(ta, fmWithInner(this.doc.frontmatter, ta.value)); autosize(ta) }
        ta.onblur = () => { if (this.propBusy) return; this.propDone(); if (fmParse(this.doc.frontmatter).ok) this.renderProps() }
      }
      body.append(note, ta)
      requestAnimationFrame(() => autosize(ta))
      return w
    }
    for (const p of shown) body.append(this.propRow(p, P.props))
    if (this.propDraft && !ro) body.append(this.draftRow(P.props))
    if (!ro && !this.propDraft) {
      const add = h('button', 'bw-prop-add')
      add.type = 'button'
      add.dataset.part = 'add'
      add.innerHTML = PICON.plus + '<span>Add property</span>'
      add.onclick = () => this.addProperty()
      body.append(add)
    }
    return w
  }

  propRow(p, all) {
    const ro = this.ro, r = h('div', 'bw-prop'), k = h('div', 'bw-prop-k'), v = h('div', 'bw-prop-v')
    r.dataset.key = p.key
    const sel = this.selOf(p, all), hint = p.type === 'empty' ? this.typeHint.get(p.key) : null
    const shown = sel ? (sel.multi ? 'multi' : 'select') : hint || (p.type === 'text' && isUrl(p.value) ? 'url' : p.type)
    r.dataset.type = shown
    const ic = h(ro ? 'span' : 'button', 'bw-prop-ic')
    ic.innerHTML = PICON[TYPE_ICON[shown] || 'text']
    ic.title = TYPE_NAME[shown] || 'Text'
    if (!ro) {
      ic.type = 'button'
      ic.title += ' · change type'
      ic.dataset.part = 'type'
      ic.setAttribute('aria-haspopup', 'menu')
      ic.setAttribute('aria-label', 'Type of ' + p.key + ': ' + (TYPE_NAME[shown] || 'Text'))
      ic.onclick = () => this.typeMenu(ic, p, all, sel, shown)
    }
    if (!ro) r.append(this.propGrip(r, p, all))
    k.append(ic)
    if (ro) k.append(h('span', 'bw-prop-name', p.key))
    else {
      const ki = h('input', 'bw-prop-key')
      Object.assign(ki, { type: 'text', value: p.key, spellcheck: false, autocomplete: 'off' })
      ki.dataset.part = 'key'
      ki.setAttribute('aria-label', 'Property name')
      const commit = () => {
        const nk = ki.value.trim()
        if (nk === p.key) { ki.value = p.key; return true }
        const msg = !nk ? 'Name the property.' : all.some(x => x.key === nk) ? 'A property with this name already exists.' : !fmKeyOk(nk) ? 'This name can’t be used as a property name.' : ''
        if (msg) { ki.setCustomValidity(msg); ki.reportValidity(); return false }
        let fm = fmRename(this.doc.frontmatter, p.key, nk)
        if (all.some(x => x.key === p.key + OPTS) && !all.some(x => x.key === nk + OPTS)) fm = fmRename(fm, p.key + OPTS, nk + OPTS)
        this.propStep(fm, [nk, 'key'])
        // a page in a database: the other rows, and the database's column, follow
        this.propDb?.rename?.(p.key, nk)
        return true
      }
      ki.oninput = () => { ki.setCustomValidity(''); ki.removeAttribute('aria-invalid') }
      ki.onkeydown = e => {
        if (e.key === 'Enter') { e.preventDefault(); if (commit()) this.focusProp(ki.value.trim(), 'value') }
        else if (e.key === 'Escape') { e.preventDefault(); ki.value = p.key; ki.setCustomValidity(''); this.focusProp(p.key, 'value') }
      }
      ki.onblur = () => { if (!this.propBusy && !commit()) { ki.value = p.key; ki.setCustomValidity('') } }
      k.append(ki)
    }
    if (sel) this.selValue(v, p, sel, all)
    else this.propValue(v, hint === 'date' ? { ...p, type: 'date', value: '' } : p)
    r.append(k, v)
    if (!ro) {
      const del = h('button', 'bw-prop-del')
      del.type = 'button'
      del.innerHTML = PICON.x
      del.title = 'Remove property'
      del.setAttribute('aria-label', 'Remove property ' + p.key)
      del.onclick = async () => {
        // a page in a database: the property goes from every row and the table (asked first)
        if (this.propDb?.remove && !(await this.propDb.remove(p.key))) return
        const rest = all.filter(x => !this.isOptsList(x, all)), i = rest.indexOf(p), next = rest[i + 1] || rest[i - 1]
        this.propStep(fmRemove(fmRemove(this.doc.frontmatter, p.key), p.key + OPTS), next ? [next.key, 'key'] : [null, 'add'])
      }
      r.append(del)
    }
    return r
  }

  /** the shown properties' keys, in order */
  propOrder(all) { return all.filter(x => !this.isOptsList(x, all)).map(x => x.key) }
  /** properties in a new order (`keys`); for a page in a database, every row follows */
  reorderProps(keys, focus) {
    const fm = orderFm(this.doc.frontmatter, keys)
    if (fm === this.doc.frontmatter) return
    this.propStep(fm, focus)
    this.propDb?.reorder?.(keys)
  }
  moveProp(p, all, by, part = 'type') {
    const keys = this.propOrder(all), i = keys.indexOf(p.key), j = i + by
    if (i < 0 || j < 0 || j >= keys.length) return
    keys.splice(j, 0, keys.splice(i, 1)[0])
    this.reorderProps(keys, [p.key, part])
  }
  moveItems(p, all) {
    const keys = this.propOrder(all), i = keys.indexOf(p.key), out = []
    if (i > 0) out.push({ label: 'Move up', icon: PICON.up, action: true, on: () => this.moveProp(p, all, -1) })
    if (i >= 0 && i < keys.length - 1) out.push({ label: 'Move down', icon: PICON.down, action: true, on: () => this.moveProp(p, all, 1) })
    if (out[0]) out[0].sep = true
    return out
  }
  /** the handle a property is dragged by (arrow keys move it too) */
  propGrip(r, p, all) {
    const g = h('button', 'bw-prop-grip')
    g.type = 'button'
    g.innerHTML = PICON.grip
    g.dataset.part = 'grip'
    g.title = 'Drag to move'
    g.setAttribute('aria-label', `Move ${p.key} (arrow keys)`)
    g.onkeydown = e => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      e.preventDefault()
      this.moveProp(p, all, e.key === 'ArrowUp' ? -1 : 1, 'grip')
    }
    g.onpointerdown = e => {
      if (e.button !== 0) return
      e.preventDefault()
      const body = r.parentElement, rows = () => [...body.querySelectorAll(':scope > .bw-prop[data-key]')]
      const before = rows().map(x => x.dataset.key).join('\n')
      // on the document: moving the row in the page would drop a pointer capture on the handle
      r.classList.add('bw-prop-drag')
      const move = ev => {
        if (ev.pointerId !== e.pointerId) return
        const others = rows().filter(x => x !== r)
        const next = others.find(x => { const b = x.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2 })
        if (next) { if (r.nextElementSibling !== next) body.insertBefore(r, next) }
        else if (others.length && others.at(-1).nextElementSibling !== r) others.at(-1).after(r)
      }
      const end = () => {
        document.removeEventListener('pointermove', move)
        document.removeEventListener('pointerup', end)
        document.removeEventListener('pointercancel', end)
        r.classList.remove('bw-prop-drag')
        const keys = rows().map(x => x.dataset.key)
        if (keys.join('\n') === before) return
        // hidden `x.options` lists stay where they are; the shown properties take the new order
        this.reorderProps(keys.concat(this.propOrder(all).filter(k => !keys.includes(k))), null)
      }
      document.addEventListener('pointermove', move)
      document.addEventListener('pointerup', end)
      document.addEventListener('pointercancel', end)
    }
    return g
  }

  /** the type menu of a property: converting its value, and for a page in a database, the column's type */
  typeMenu(btn, p, all, sel, shown) {
    const now = { empty: 'text', url: 'text', link: 'text', datetime: 'date' }[shown] || shown
    const db = this.propDb, col = db && this.propFields.has(p.key)
    const types = [['text', 'Text'], ['number', 'Number'], ['select', 'Select'], ['multi', 'Multi-select'], ['list', 'List'], ['bool', 'Checkbox'], ['date', 'Date']]
    openMenu(btn, {
      label: 'Type',
      note: db?.setType ? `Changes it in every row of ${db.name}.` : col ? `${db.name}’s column decides this; it can’t be changed here.` : null,
      items: [
        ...types.map(([t, label]) => ({ label, icon: PICON[TYPE_ICON[t]], checked: t === now, on: () => this.changeType(p, t, all, sel) })),
        ...this.moveItems(p, all),
      ],
    })
  }
  changeType(p, to, all, sel) {
    const key = p.key, db = this.propDb
    if (db && !db.setType && this.propFields.has(key)) return
    const { value, text, items } = convertProp(p, to)
    let fm = fmSet(this.doc.frontmatter, key, value, { text })
    const pick = to === 'select' || to === 'multi', ok = key + OPTS
    if (db?.setType) {
      // the database's column becomes this type (its other pages keep their values); its select
      // columns hold their own options, so this page keeps none
      const dbType = { text: 'text', list: 'text', number: 'number', select: 'select', multi: 'multiselect', bool: 'checkbox', date: 'date' }[to]
      const f = new Map(this.propFields)
      if (pick) f.set(key, { type: dbType, options: (this.propFields.get(key)?.options || []).concat(items.filter(x => !this.propFields.get(key)?.options.some(o => o.value === x)).map(x => ({ value: x, color: optionColor(x) }))) })
      else f.delete(key)
      this.propFields = f
      if (all.some(x => x.key === ok)) fm = fmRemove(fm, ok)
      db.setType(key, dbType)
    } else if (pick) {
      const had = sel?.own ? sel.options.map(o => o.value) : this.keptOpts.get(key) || []
      fm = fmSet(fm, ok, [...had, ...items.filter(x => !had.includes(x))], { after: key })
    } else if (all.some(x => x.key === ok)) {
      if (sel?.own) this.keptOpts.set(key, sel.options.map(o => o.value))
      fm = fmRemove(fm, ok)
    }
    if ((to === 'number' || to === 'date') && value == null) this.typeHint.set(key, to); else this.typeHint.delete(key)
    this.propStep(fm, [key, pick ? 'value' : 'type'])
  }

  /** `status.options` beside a `status` property: its options, not a property of its own */
  isOptsList(p, all) {
    return p.key.endsWith(OPTS) && p.type !== 'link' && (p.type === 'list' || p.type === 'empty') && all.some(x => x.key === p.key.slice(0, -OPTS.length))
  }
  /** a select or multi-select: {multi, options: [{value, color}], own} (own: options kept in this page), else null */
  selOf(p, all) {
    if (!['text', 'empty', 'list', 'number'].includes(p.type)) return null
    if (p.type === 'list' && p.value.some(x => wikiTarget(x) != null)) return null
    if (p.type === 'text' && isUrl(p.value)) return null
    const db = this.propFields.get(p.key)
    if (db && (db.type === 'select' || db.type === 'multiselect')) {
      return { multi: p.type === 'list' || (p.type === 'empty' && db.type === 'multiselect'), options: db.options.map(o => ({ value: o.value, color: o.color })), own: false }
    }
    const o = all.find(x => x.key === p.key + OPTS)
    if (!o || !this.isOptsList(o, all)) return null
    const vals = o.type === 'list' ? o.value.map(String).filter(Boolean) : []
    return { multi: p.type === 'list', options: vals.map(value => ({ value, color: optionColor(value) })), own: true }
  }
  /** a database's select and multi-select columns, for a page that's one of its rows */
  setPropFields(map, db = null) {
    const next = map instanceof Map ? map : new Map()
    const j = m => JSON.stringify([...m])
    this.propDb = db
    if (j(next) === j(this.propFields)) return
    this.propFields = next
    if (this.doc.frontmatter != null && !this.propEditing && !this.propDraft) this.renderProps()
  }

  selValue(v, p, sel, all) {
    const key = p.key, chosen = (p.type === 'list' ? p.value : [p.value]).map(x => String(x ?? '').trim()).filter(Boolean)
    const colorOf = x => sel.options.find(o => o.value === x)?.color || optionColor(x)
    const box = h(this.ro ? 'div' : 'button', 'bw-sel')
    if (!this.ro) { box.type = 'button'; box.dataset.part = 'value'; box.setAttribute('aria-haspopup', 'dialog'); box.setAttribute('aria-label', key + (chosen.length ? ': ' + chosen.join(', ') : ': empty')) }
    if (chosen.length) for (const x of chosen) box.append(pill(x, colorOf(x)))
    v.append(box)
    if (this.ro) return
    box.onclick = () => {
      box.setAttribute('aria-expanded', 'true')
      openPicker(box, { label: key, multi: sel.multi, options: sel.options, chosen, canColor: false }, picked => {
        box.setAttribute('aria-expanded', 'false')
        if (!picked || JSON.stringify(picked) === JSON.stringify(chosen)) return
        let fm = fmSet(this.doc.frontmatter, key, sel.multi ? [...picked] : picked[0] ?? null)
        // a page's own options grow with what it picks; a database's come from its rows
        const known = sel.options.map(o => o.value), add = picked.filter(x => !known.includes(x))
        if (sel.own && add.length) fm = fmSet(fm, key + OPTS, [...known, ...add], { after: key })
        this.propStep(fm, [key, 'value'])
      })
    }
  }

  urlLink(val) {
    const a = h('a', 'bw-prop-url', val)
    a.href = urlHref(val)
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
    return a
  }

  propValue(v, p) {
    const ro = this.ro, key = p.key, set = (val, focus) => this.propStep(fmSet(this.doc.frontmatter, key, val), focus && [key, focus])
    const chip = (val, onX, label) => {
      const c = h('span', 'bw-chip'), t = wikiTarget(val)
      if (t != null) {
        const a = h('a', 'bw-chip-link md-wl', t.split('|')[1]?.trim() || t.split('|')[0])
        a.dataset.wikilink = t.split('|')[0].split('#')[0].trim()
        c.append(a)
      } else c.append(h('span', 'bw-chip-t', val))
      if (onX && !ro) {
        const x = h('button', 'bw-chip-x')
        x.type = 'button'
        x.innerHTML = PICON.x
        x.setAttribute('aria-label', label)
        x.onclick = onX
        c.append(x)
      }
      return c
    }
    if (p.type === 'list') {
      const box = h('div', 'bw-chips')
      p.value.forEach((it, i) => box.append(chip(it, () => set(p.value.filter((_, j) => j !== i), 'item'), 'Remove ' + it)))
      if (!ro) {
        // a compact input that shows only while adding: + (or a click beside the chips) opens it
        const inp = h('input', 'bw-chip-in'), plus = h('button', 'bw-chip-add')
        Object.assign(inp, { type: 'text', spellcheck: false, autocomplete: 'off' })
        inp.dataset.part = 'item'
        inp.setAttribute('aria-label', 'Add to ' + key)
        plus.type = 'button'
        plus.tabIndex = -1
        plus.innerHTML = PICON.plus
        plus.title = 'Add'
        plus.setAttribute('aria-label', 'Add to ' + key)
        plus.onpointerdown = e => e.preventDefault()
        plus.onclick = () => inp.focus()
        box.onclick = e => { if (e.target === box) inp.focus() }
        const add = () => { const x = inp.value.trim(); if (x) set([...p.value, x], 'item') }
        inp.onkeydown = e => {
          if (e.key === 'Enter' || (e.key === ',' && inp.value.trim())) { e.preventDefault(); add() }
          else if (e.key === 'Backspace' && !inp.value && p.value.length) { e.preventDefault(); set(p.value.slice(0, -1), 'item') }
        }
        inp.onblur = e => { if (!this.propBusy && inp.value.trim() && !v.contains(e.relatedTarget)) add() }
        box.append(inp, plus)
      }
      v.append(box)
    } else if (p.type === 'link') {
      const box = h('div', 'bw-chips')
      box.append(chip(p.value, () => set('', 'value'), 'Clear ' + key))
      v.append(box)
    } else if (p.type === 'bool') {
      const c = h('input', 'bw-prop-check')
      c.type = 'checkbox'
      c.checked = p.value
      c.disabled = ro
      c.dataset.part = 'value'
      c.setAttribute('aria-label', key)
      c.onchange = () => set(c.checked, 'value')
      v.append(c)
    } else if ((p.type === 'date' || p.type === 'datetime') && !ro) {
      const d = h('input', 'bw-prop-date'), dt = p.type === 'datetime'
      d.type = dt ? 'datetime-local' : 'date'
      const val = dt ? p.value.replace(' ', 'T').replace(/(Z|[+-]\d{2}:?\d{2})$/, '') : p.value
      if (dt && /:\d{2}:\d{2}/.test(val)) d.step = '1'
      d.value = val.replace(/\.\d+$/, '')
      d.dataset.part = 'value'
      d.setAttribute('aria-label', key)
      // as wide as the date it shows, so the calendar button sits right after it
      requestAnimationFrame(() => { if (d.isConnected) d.style.width = dateWidth(d, dt) + 'px' })
      d.onchange = () => {
        if (!d.value) return set('', 'value')
        let out = d.value
        if (dt) { if (p.value[10] === ' ') out = out.replace('T', ' '); if (/:\d{2}:\d{2}/.test(p.value) && out.length === 16) out += ':00' }
        set(out + (dt ? (/(Z|[+-]\d{2}:?\d{2})$/.exec(p.value)?.[0] || '') : ''), 'value')
      }
      v.append(d)
    } else if (ro) {
      const val = String(p.value ?? '')
      if (!val) { /* nothing to show */ } else if (isUrl(val) && sanitizeHref(urlHref(val))) v.append(this.urlLink(val))
      else v.append(h('span', 'bw-prop-val', p.type === 'date' || p.type === 'datetime' ? fmtDate(val) : val))
    } else if (p.type === 'text' && isUrl(p.value) && sanitizeHref(urlHref(p.value)) && this.urlEditing !== key) {
      // a web address: a link to open; the pencil (or a click beside it) edits the text
      const box = h('div', 'bw-prop-urlbox'), ed = h('button', 'bw-prop-urledit')
      ed.type = 'button'
      ed.innerHTML = PICON.edit
      ed.title = 'Edit link'
      ed.dataset.part = 'value'
      ed.setAttribute('aria-label', 'Edit ' + key)
      const edit = () => { this.urlEditing = key; this.renderProps([key, 'value']) }
      ed.onclick = edit
      box.onclick = e => { if (e.target === box) edit() }
      box.append(this.urlLink(p.value), ed)
      v.append(box)
    } else {
      const ta = h('textarea', 'bw-prop-text')
      ta.value = p.value
      ta.rows = 1
      ta.dataset.part = 'value'
      ta.setAttribute('aria-label', key)
      ta.oninput = () => {
        if (/\n/.test(ta.value)) ta.value = ta.value.replace(/\n/g, ' ')
        this.propEdit(ta, fmSet(this.doc.frontmatter, key, ta.value))
        autosize(ta)
      }
      // Enter ends the undo step and stays; Escape goes back to the text
      ta.onkeydown = e => {
        if (e.key === 'Enter') { e.preventDefault(); this.propDone() } else if (e.key === 'Escape') { e.preventDefault(); this.propDone(); this.focusStart() }
      }
      ta.onblur = () => {
        if (this.propBusy) return
        const was = this.propEditing === ta, editingUrl = this.urlEditing === key
        this.urlEditing = null
        this.propDone()
        // its type may have changed (e.g. a [[link]] or a web address was typed)
        const now = fmParse(this.doc.frontmatter).props.find(x => x.key === key)
        if (editingUrl || (was && (now?.type !== p.type || (now?.type === 'text' && isUrl(now.value))))) this.renderProps()
      }
      v.append(ta)
      requestAnimationFrame(() => autosize(ta))
    }
  }

  draftRow(all) {
    const r = h('div', 'bw-prop bw-prop-draft'), k = h('div', 'bw-prop-k'), v = h('div', 'bw-prop-v'), d = this.propDraft
    const ic = h('span', 'bw-prop-ic')
    ic.innerHTML = PICON[TYPE_ICON[d.type]]
    const ki = h('input', 'bw-prop-key')
    Object.assign(ki, { type: 'text', placeholder: 'Name', spellcheck: false, autocomplete: 'off' })
    ki.dataset.part = 'draft'
    ki.setAttribute('aria-label', 'New property name')
    const ty = h('select', 'bw-prop-type')
    ty.dataset.part = 'type'
    ty.setAttribute('aria-label', 'New property type')
    for (const [val, label] of [['text', 'Text'], ['number', 'Number'], ['select', 'Select'], ['multi', 'Multi-select'], ['list', 'List'], ['bool', 'Checkbox'], ['date', 'Date']]) {
      const o = h('option', null, label)
      o.value = val
      o.selected = val === d.type
      ty.append(o)
    }
    ty.onchange = () => { d.type = ty.value; ic.innerHTML = PICON[TYPE_ICON[d.type]] }
    k.append(ic, ki)
    v.append(ty)
    const cancel = () => { this.propDraft = null; this.renderProps([null, 'add']) }
    const commit = () => {
      const nk = ki.value.trim()
      if (!nk) { cancel(); return true }
      const msg = all.some(x => x.key === nk) ? 'A property with this name already exists.' : !fmKeyOk(nk) ? 'This name can’t be used as a property name.' : ''
      if (msg) { ki.setCustomValidity(msg); ki.reportValidity(); return false }
      const val = { text: null, number: null, select: null, multi: [], list: [], bool: false, date: new Date().toISOString().slice(0, 10) }[d.type]
      if (d.type === 'number') this.typeHint.set(nk, 'number')
      const eol = this.doc.crlf ? '\r\n' : '\n', pick = d.type === 'select' || d.type === 'multi'
      this.propDraft = null
      let fm = fmAdd(this.doc.frontmatter, nk, val, eol)
      // a database's column already says which options there are; elsewhere the page keeps its own
      if (pick && !this.propFields.has(nk) && !all.some(x => x.key === nk + OPTS)) fm = fmAdd(fm, nk + OPTS, [], eol, { after: nk })
      this.propStep(fm, [nk, d.type === 'list' ? 'item' : 'value'])
      if (pick) requestAnimationFrame(() => this.root.querySelector(`:scope > .bw-props .bw-prop[data-key="${CSS.escape(nk)}"] .bw-sel`)?.click())
      return true
    }
    ki.oninput = () => ki.setCustomValidity('')
    ki.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); commit() } else if (e.key === 'Escape') { e.preventDefault(); cancel() }
    }
    r.addEventListener('focusout', e => { if (!this.propBusy && !r.contains(e.relatedTarget) && this.propDraft === d) setTimeout(() => this.propDraft === d && r.isConnected && commit(), 0) })
    r.append(k, v)
    return r
  }

  // ----------------------------------------------------------- rendering
  render(focus) {
    const { root, ro } = this
    // the note's scroll position, before anything here can move it; on touch the keyboard bar also holds the
    // note still for a moment after (iOS scrolls to the new caret on its own, even after a tap in a menu)
    const sc = root.isConnected ? scrollParent(root) : null, top0 = sc ? sc.scrollTop : 0
    this.onBeforeRender?.()
    this.syncDashClass()
    this.kmenu?.()
    this.fxEnd()
    // Blocks that didn't change keep their element, in place: a dashboard, base view, diagram, image or PDF
    // preview isn't rebuilt (and doesn't collapse while it redraws) on every Enter, so nothing around the caret
    // moves. A block's key is its data plus what else its element shows; tables always rebuild (formulas read
    // the whole page). A dashboard keeps its element and recalculates in place when its tables change.
    const view = (ro ? 'ro' : 'rw') + '|' + [...this.embOpen].join('\u0001') + '|' + [...this.coOpen].map(([k, v]) => k + (v ? '+' : '-')).join()
    const tables = JSON.stringify(this.blocks.filter(b => b.type === 'table' || /^h[1-6]$/.test(b.type)))
    const prev = this.els, tablesChanged = tables !== this.lastTables
    // while blocks are swapped (tables always are) the page must not get shorter, or the note's scroll position
    // clamps; iOS can paint that for a frame even though it's put back below
    if (sc) root.style.minHeight = root.offsetHeight + 'px'
    this.lastTables = tables
    this.els = new Map()
    // reused blocks keep their element: drop the old caret-block mark (its placeholder would linger)
    for (const x of root.querySelectorAll('.bw-cur')) x.classList.remove('bw-cur')
    this.curW = null
    this.fxCalc()
    const nodes = [], redash = []
    const props = this.buildProps()
    if (props) nodes.push(props)
    const nums = olNumbers(this.blocks), hidden = this.hiddenFlags()
    this.blocks.forEach((b, i) => {
      const key = b.type === 'table' ? null : JSON.stringify(b) + '|' + nums[i] + '|' + view
      let el = key && prev.get(b.id)
      if (el && el.bwKey === key) {
        if (b.type === 'code' && b.lang === 'dashboard' && tablesChanged) redash.push(b)
      } else {
        el = this.renderBlock(b, nums[i])
        el.bwKey = key
      }
      el.hidden = !!hidden[i]
      nodes.push(el)
      this.els.set(b.id, el)
      if (!ro && !hidden[i] && b.type === 'toggle' && b.open && !(this.blocks[i + 1]?.indent > b.indent)) {
        const hint = h('div', 'bw-hint', 'Empty toggle. Click to add a block.')
        hint.contentEditable = 'false'
        hint.dataset.for = b.id
        hint.style.setProperty('--indent', b.indent + 1)
        nodes.push(hint)
      }
    })
    // put the page together without moving the elements that stay: drop what's gone, then insert the new
    const keep = new Set(nodes)
    for (const n of [...root.childNodes]) if (!keep.has(n)) n.remove()
    let ref = root.firstChild
    for (const n of nodes) { if (n === ref) ref = ref.nextSibling; else root.insertBefore(n, ref) }
    while (ref) { const nx = ref.nextSibling; ref.remove(); ref = nx }
    if (ro) { root.removeAttribute('contenteditable'); root.removeAttribute('role'); root.removeAttribute('aria-multiline') } else {
      root.contentEditable = 'true'
      this.dashSel = false
      root.spellcheck = true
      root.setAttribute('role', 'textbox')
      root.setAttribute('aria-multiline', 'true')
    }
    root.classList.toggle('bw-ro', ro)
    root.classList.toggle('bw-blank', this.blocks.length === 1 && this.blocks[0].type === 'p' && !this.blocks[0].text)
    for (const ta of root.querySelectorAll('textarea')) autosize(ta)
    this.hydrate()
    this.drawUploads()
    for (const b of redash) { const d = this.els.get(b.id)?.querySelector('.bw-dashboard'); if (d) this.drawDashboard(b, d) }
    if (sc) { root.style.minHeight = ''; if (sc.scrollTop !== top0) sc.scrollTop = top0 }
    if (focus) this.focus(focus.id, focus.at)
  }

  renderBlock(b, num) {
    const ro = this.ro, w = h('div', 'bw-b bw-' + b.type)
    w.dataset.id = b.id
    w.style.setProperty('--indent', b.indent)
    if (b.type === 'callout') return this.renderCallout(w, b)
    if (TEXT.has(b.type)) {
      let g = null
      if (b.type === 'ul') { w.dataset.d = b.indent % 3; g = h('span', 'bw-mark bw-bullet') }
      if (b.type === 'ol') g = h('span', 'bw-mark bw-num', (num || 1) + '.')
      if (b.type === 'todo') {
        g = h('span', 'bw-cw')
        const c = h('input', 'bw-check')
        c.type = 'checkbox'
        c.checked = !!b.checked
        c.disabled = ro
        c.setAttribute('aria-label', 'Done')
        g.append(c)
        w.classList.toggle('bw-done', !!b.checked)
      }
      if (b.type === 'toggle') {
        g = h('button', 'bw-mark bw-tog')
        g.type = 'button'
        g.tabIndex = -1
        g.setAttribute('aria-expanded', String(!!b.open))
        g.setAttribute('aria-label', b.open ? 'Collapse' : 'Expand')
        w.classList.toggle('bw-open', !!b.open)
      }
      if (g) { g.contentEditable = 'false'; w.append(g) }
      const t = h('div', 'bw-t')
      fillText(t, b.text)
      t.dataset.ph = PH[b.type]
      w.append(t)
      return w
    }
    w.contentEditable = 'false'
    if (b.type === 'code') this.renderCode(w, b)
    else if (b.type === 'math') this.renderMath(w, b)
    else if (b.type === 'table') this.renderTable(w, b)
    // a divider is focusable so the keyboard can select and delete it; not on touch screens, where its focus
    // box only showed up as a stray grey square
    else if (b.type === 'hr') { if (!ro && !coarse()) w.tabIndex = 0; w.append(h('hr')) }
    return w
  }

  renderCallout(w, b) {
    const ro = this.ro, kind = calloutKind(b.kind), open = this.calloutOpen(b)
    w.dataset.kind = kind
    w.classList.toggle('bw-folded', !open)
    const box = h('div', 'bw-co'), head = h('div', 'bw-co-head')
    head.contentEditable = 'false'
    const icon = h(ro ? 'span' : 'button', 'bw-co-icon')
    icon.innerHTML = CALLOUTS[kind].icon
    if (!ro) {
      icon.type = 'button'
      icon.tabIndex = -1
      icon.title = 'Change callout type'
      icon.setAttribute('aria-label', CALLOUTS[kind].label + ' callout. Change type')
      icon.setAttribute('aria-haspopup', 'listbox')
      icon.setAttribute('aria-expanded', 'false')
    }
    const title = h('span', 'bw-co-title')
    if (ro) { if (b.title) title.innerHTML = inlineToHtml(b.title); else title.textContent = coLabel(b) } else {
      title.innerHTML = inlineToHtml(b.title)
      title.dataset.ph = coLabel(b)
      title.contentEditable = 'true'
      title.spellcheck = true
      title.setAttribute('aria-label', 'Callout title')
      markEmpty(title)
    }
    head.append(icon, title)
    if (b.fold === '+' || b.fold === '-') {
      const f = h('button', 'bw-co-fold')
      f.type = 'button'
      if (!ro) f.tabIndex = -1
      f.innerHTML = CHEV
      f.setAttribute('aria-expanded', String(open))
      f.setAttribute('aria-label', open ? 'Collapse' : 'Expand')
      head.append(f)
    }
    const t = h('div', 'bw-t')
    fillText(t, b.text)
    t.dataset.ph = PH.callout
    box.append(head, t)
    w.append(box)
    return w
  }

  // A code block: header (wrap, copy, language) over a highlighted <pre>; while editing, a
  // transparent textarea with identical metrics lies on top of it and does the editing.
  renderCode(w, b) {
    const ro = this.ro, box = h('div', 'bw-code-box'), head = h('div', 'bw-code-head')
    w.classList.toggle('bw-wrap', !!this.wraps?.has(b.id))
    const btn = (cls, html, title) => {
      const x = h('button', 'bw-code-btn ' + cls)
      x.type = 'button'
      x.innerHTML = html
      x.title = title
      return x
    }
    const wrap = btn('bw-code-wrap', CODE_ICON.wrap, 'Wrap lines')
    wrap.setAttribute('aria-label', 'Wrap lines')
    wrap.setAttribute('aria-pressed', String(w.classList.contains('bw-wrap')))
    const copy = btn('bw-code-copy', CODE_ICON.copy + '<span>Copy</span>', 'Copy code')
    const lang = h(ro ? 'span' : 'button', 'bw-code-lang')
    lang.append(h('span', 'bw-code-lang-t', codeLabel(b)))
    lang.classList.toggle('bw-code-plain', !b.lang)
    if (!ro) {
      lang.type = 'button'
      lang.insertAdjacentHTML('beforeend', CODE_ICON.chev)
      lang.title = 'Change language'
      lang.setAttribute('aria-haspopup', 'listbox')
      lang.setAttribute('aria-expanded', 'false')
    }
    head.append(wrap, copy, lang)
    const body = h('div', 'bw-code-body'), pre = h('pre', 'bw-hl'), code = h('code')
    code.innerHTML = hlHtml(b)
    pre.append(code)
    body.append(pre)
    if (!ro) {
      pre.setAttribute('aria-hidden', 'true')
      const ta = h('textarea', 'bw-src')
      ta.value = b.text
      ta.spellcheck = false
      ta.rows = 1
      ta.setAttribute('aria-label', codeLabel(b) + ' code')
      ta.setAttribute('autocapitalize', 'off')
      ta.setAttribute('autocomplete', 'off')
      ta.addEventListener('scroll', () => syncScroll(ta))
      body.append(ta)
    }
    box.append(head, body)
    w.append(box)
    if (!HL) loadHL().then(() => this.rehighlight(), () => {})
    if (!this.codeFs) {
      this.codeFs = true
      snapCodeSize(this.root)
      document.fonts?.ready.then(() => snapCodeSize(this.root))
    }
    if (b.lang === 'mermaid') {
      w.classList.add('bw-mermaid')
      const d = h('div', 'bw-diagram')
      w.append(d)
      this.drawMermaid(b, d)
    } else if (b.lang === 'dashboard') {
      // Same show/hide behaviour as diagrams: the fence source only shows while editing it.
      w.classList.add('bw-mermaid', 'bw-dashw')
      const d = h('div', 'bw-diagram bw-dashboard')
      w.append(d)
      this.drawDashboard(b, d)
    }
  }

  // the highlighter arrived (or a block changed): repaint every code block's highlight layer and label
  rehighlight(only) {
    for (const b of only ? [only] : this.blocks) {
      if (b.type !== 'code') continue
      const el = this.els.get(b.id), c = el?.querySelector('.bw-hl > code')
      if (!c) continue
      c.innerHTML = hlHtml(b)
      if (!only) {
        el.querySelector('.bw-code-lang-t').textContent = codeLabel(b)
        el.querySelector('.bw-src')?.setAttribute('aria-label', codeLabel(b) + ' code')
      }
    }
  }

  // Header buttons of a code block (also in read-only mode).
  codeAct(b, w, x) {
    if (x.classList.contains('bw-code-copy')) return this.copyCode(b, x)
    if (x.classList.contains('bw-code-wrap')) {
      this.wraps ||= new Set()
      const on = !this.wraps.has(b.id)
      if (on) this.wraps.add(b.id); else this.wraps.delete(b.id)
      w.classList.toggle('bw-wrap', on)
      x.setAttribute('aria-pressed', String(on))
      const ta = w.querySelector('.bw-src')
      if (ta) autosize(ta)
      return
    }
    if (x.classList.contains('bw-code-lang') && !this.ro) return this.openLangMenu(b, x)
  }
  async copyCode(b, x) {
    const text = b.text
    let ok = false
    try { await navigator.clipboard.writeText(text); ok = true } catch {}
    if (!ok) {
      // no async clipboard (plain http): a hidden textarea and the copy command
      const prev = document.activeElement, s = prev?.matches?.('textarea, input') ? [prev.selectionStart, prev.selectionEnd] : null
      const t = document.createElement('textarea')
      t.value = text
      t.setAttribute('readonly', '')
      t.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none'
      document.body.append(t)
      t.select()
      try { ok = document.execCommand('copy') } catch {}
      t.remove()
      if (prev && prev !== document.body) { prev.focus({ preventScroll: true }); if (s) prev.setSelectionRange(...s) }
    }
    clearTimeout(x.bwT)
    x.classList.toggle('bw-copied', ok)
    x.innerHTML = ok ? CODE_ICON.done + '<span>Copied</span>' : CODE_ICON.copy + '<span>Copy failed</span>'
    x.bwT = setTimeout(() => { x.classList.remove('bw-copied'); x.innerHTML = CODE_ICON.copy + '<span>Copy</span>' }, 1500)
  }

  // Language picker: a filterable listbox in the app's menu look; a custom name can be typed.
  openLangMenu(b, btn) {
    if (this.lmenu) { const same = this.lmenu.btn === btn; this.lmenu.close(false); if (same) return }
    // where undo puts the caret back: where it was, or (opened from outside the text) this button
    const s0 = this.selState(), st = s0 && (s0.id ?? s0.a?.id) ? s0 : { id: b.id, k: 'lang' }
    const cur = b.lang || '', curName = HL?.langOf(cur)?.name ?? cur
    const base = [{ v: '', label: 'Plain text', keys: ['plain', 'text', 'plaintext'] },
      ...[...(HL?.LANGS || []).filter(l => l.name !== 'plaintext'), { name: 'mermaid', label: 'Mermaid', aliases: ['diagram'] }]
        .map(l => ({ v: l.name, label: l.label, keys: [l.name, ...l.aliases] })).sort((a, c) => a.label.localeCompare(c.label))]
    if (cur && !base.some(o => o.v === curName)) base.unshift({ v: cur + (b.arg ? ' ' + b.arg : ''), label: codeLabel(b), keys: [cur], cur: true })
    const menu = h('div', 'menu bw-lang-menu'), inp = h('input', 'bw-lang-filter'), list = h('div', 'bw-lang-list')
    const id = 'bwl' + (++mSeq)
    inp.type = 'text'
    inp.placeholder = 'Search or type a language'
    inp.spellcheck = false
    inp.setAttribute('autocomplete', 'off')
    inp.setAttribute('autocapitalize', 'off')
    inp.setAttribute('role', 'combobox')
    inp.setAttribute('aria-expanded', 'true')
    inp.setAttribute('aria-controls', id)
    inp.setAttribute('aria-label', 'Language')
    list.id = id
    list.setAttribute('role', 'listbox')
    list.setAttribute('aria-label', 'Languages')
    menu.append(inp, list)
    let items = [], active = 0
    const setActive = n => {
      if (!items.length) return inp.removeAttribute('aria-activedescendant')
      active = (n + items.length) % items.length
      items.forEach((o, j) => o.classList.toggle('bw-active', j === active))
      inp.setAttribute('aria-activedescendant', items[active].id)
      items[active].scrollIntoView({ block: 'nearest' })
    }
    const fill = () => {
      const q = inp.value.trim().replace(/`/g, ''), ql = q.toLowerCase()
      const opts = !ql ? base : base.filter(o => o.label.toLowerCase().includes(ql) || o.keys.some(k => k.startsWith(ql)))
      const exact = ql && base.some(o => o.label.toLowerCase() === ql || o.keys.includes(ql.split(/\s+/)[0]) && !/\s/.test(ql))
      const all = exact || !q ? opts : [...opts, { v: q, label: `Use “${q}”`, custom: true }]
      list.textContent = ''
      items = all.map((o, j) => {
        const x = h('div', 'menu-item dd-item' + (o.custom ? ' bw-lang-custom' : ''))
        x.id = id + '-' + j
        x.setAttribute('role', 'option')
        const on = !o.custom && (o.cur || o.v === curName)
        x.setAttribute('aria-selected', String(on))
        x.append(h('span', null, o.label), h('span', 'dd-check'))
        if (on) x.lastChild.innerHTML = CODE_ICON.done
        x.bwV = o.v
        x.bwCustom = !!o.custom
        list.append(x)
        return x
      })
      if (!items.length) list.append(h('div', 'bw-lang-empty', 'No match'))
      setActive(ql ? 0 : Math.max(0, items.findIndex(x => x.getAttribute('aria-selected') === 'true')))
    }
    const pick = x => { close(false); this.setCodeLang(b, x.bwV, x.bwCustom, st) }
    const outside = e => { if (!menu.contains(e.target) && !btn.contains(e.target)) close(false) }
    // a sheet doesn't hang off the button: the keyboard opening for its filter (which may scroll or resize) leaves it be
    const onView = e => { if (!menu.contains(e.target) && !menu.classList.contains('as-sheet')) close(false) }
    const close = focus => {
      if (this.lmenu?.menu !== menu) return
      this.lmenu = null
      menu.remove()
      btn.setAttribute('aria-expanded', 'false')
      document.removeEventListener('pointerdown', outside, true)
      removeEventListener('resize', onView)
      removeEventListener('scroll', onView, true)
      if (focus && btn.isConnected) btn.focus({ preventScroll: true })
    }
    inp.addEventListener('input', fill)
    inp.addEventListener('keydown', e => {
      if (e.isComposing) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setActive(active + (e.key === 'ArrowDown' ? 1 : -1)) }
      else if (e.key === 'Home' && !inp.value) { e.preventDefault(); setActive(0) }
      else if (e.key === 'End' && !inp.value) { e.preventDefault(); setActive(items.length - 1) }
      else if (e.key === 'Enter') { e.preventDefault(); if (items[active]) pick(items[active]) }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true) }
      else if (e.key === 'Tab') close(false)
    })
    list.addEventListener('mousedown', e => e.preventDefault())
    list.addEventListener('pointermove', e => { const x = e.target.closest('[role=option]'); if (x) setActive(items.indexOf(x)) })
    list.addEventListener('click', e => { const x = e.target.closest('[role=option]'); if (x) pick(x) })
    fill()
    document.body.append(menu)
    const r = btn.getBoundingClientRect(), vv = window.visualViewport, vh = vv ? vv.height + vv.offsetTop : innerHeight
    const mh = menu.offsetHeight, up = r.bottom + 4 + mh > vh - 8 && r.top - 4 - mh > 8
    menu.style.top = (up ? r.top - 4 - mh : r.bottom + 4) + 'px'
    menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8)) + 'px'
    asSheet(menu)
    btn.setAttribute('aria-expanded', 'true')
    this.lmenu = { menu, btn, close }
    document.addEventListener('pointerdown', outside, true)
    addEventListener('resize', onView)
    addEventListener('scroll', onView, true)
    if (!coarse()) inp.focus({ preventScroll: true }) // no keyboard on phones until the filter is tapped
    items[active]?.scrollIntoView({ block: 'center' })
  }
  // set a code block's language (undoable). A typed "dashboard finance" also sets the argument.
  setCodeLang(b, v, custom, st) {
    if (this.get(b.id) !== b || this.ro) return
    const [lang = '', ...rest] = String(v).trim().replace(/`/g, '').split(/\s+/)
    const arg = custom && rest.length ? rest.join(' ') : b.arg
    const back = () => {
      if (st?.k === 'ta' && st.id === b.id) this.restoreSel(st)
      else this.els.get(b.id)?.querySelector('.bw-code-lang')?.focus({ preventScroll: true })
    }
    if (lang === (b.lang || '') && (arg || '') === (b.arg || '')) return back()
    this.commit()
    this.group = null
    this.pending = this.snap(st)
    b.lang = lang
    if (arg) b.arg = arg; else delete b.arg
    this.render()
    // diagrams and dashboards hide their header unless edited: go to the source
    if (lang === 'mermaid' || lang === 'dashboard') this.focus(b.id, st?.k === 'ta' && st.id === b.id ? st.s : 'end')
    else back()
    this.changed()
  }

  // ```dashboard <name>: a registered calculator computes tables from this page's markdown.
  drawDashboard(b, el) {
    const { id, skip } = dashboardArgs(b.arg)
    const tok = (this.dashTok = (this.dashTok || 0) + 1)
    if (!el.firstChild) el.innerHTML = '<p class="bw-dash-msg">Calculating…</p>'
    loadDashboard(id).then(d => {
      if (tok !== this.dashTok && el.dataset.tok) return
      el.dataset.tok = tok
      if (!d) {
        el.innerHTML = `<p class="bw-dash-msg">${id ? `Unknown dashboard “${escapeHtml(id)}”.` : 'Name a dashboard after the fence, e.g. <code>```dashboard finance</code>.'} Available: ${DASHBOARDS.map(escapeHtml).join(', ')}.</p>`
        return
      }
      let body
      // formulas in the Data tables count as the values they show
      try { const now = new Date(); body = dashboardHtml(d.compute(evalMarkdown(this.markdown(), now), now, { skip })) }
      catch (e) { body = `<p class="bw-dash-msg bw-dash-err"><b>Dashboard error:</b> ${escapeHtml(`${e.name}: ${e.message}`)}</p>` }
      // the same result (typing elsewhere on the page): left as it is, with its scroll and selection
      const html = `<div class="bw-dash-cap">${escapeHtml(d.title)} · calculated from this page</div>${body}`
      if (el.bwHtml !== html) { el.innerHTML = html; el.bwHtml = html }
    }, () => { el.dataset.tok = tok; el.innerHTML = '<p class="bw-dash-msg bw-dash-err">Could not load this dashboard.</p>' })
  }
  redrawDashboards() {
    clearTimeout(this.dashTimer)
    this.dashTimer = setTimeout(() => {
      for (const b of this.blocks) if (b.type === 'code' && b.lang === 'dashboard') {
        const d = this.els.get(b.id)?.querySelector('.bw-dashboard')
        if (d) this.drawDashboard(b, d)
      }
    }, 300)
  }

  renderTable(w, b) {
    const ncol = Math.max(1, b.align?.length || 0, ...b.rows.map(r => r.length))
    b.align = Array.from({ length: ncol }, (_, c) => b.align?.[c] || null)
    const fmt = b.fmt?.some(fmtSpec)
    const wrap = h('div', 'bw-table-wrap'), t = h('table')
    b.rows.forEach((r, ri) => {
      const tr = h('tr')
      for (let c = 0; c < ncol; c++) {
        r[c] ??= ''
        const td = h(ri ? 'td' : 'th', 'bw-cell')
        td.dataset.r = ri
        td.dataset.c = c
        if (b.align[c]) td.style.textAlign = b.align[c]
        if (isFormula(r[c])) this.fxShow(td, b)
        else if (!(fmt && ri && this.nfShow(td, b))) { td.innerHTML = inlineToHtml(r[c]); capEmbed(td) }
        if (!this.ro) td.contentEditable = 'true'
        tr.append(td)
      }
      t.append(tr)
    })
    wrap.append(t)
    // .bw-table-in sizes and centres the table (see the width modes in editor.css); .bw-table-box is
    // exactly as wide as the table, so the menu handle sits on its top-right corner in every mode
    const inner = h('div', 'bw-table-in'), box = h('div', 'bw-table-box')
    box.append(wrap)
    inner.append(box)
    w.append(inner)
    w.classList.toggle('bw-wide', b.wide === true)
    w.classList.toggle('bw-xwide', b.wide === 'extra')
    if (!this.ro) {
      // the table menu (rows, columns, format, width, delete); also on right-click and the context menu key
      const mb = h('button', 'bw-tmenu-btn')
      mb.type = 'button'
      mb.tabIndex = -1
      mb.title = 'Table options'
      mb.setAttribute('aria-label', 'Table options')
      mb.setAttribute('aria-haspopup', 'menu')
      mb.setAttribute('aria-expanded', String(this.tmenu?.id === b.id || this.fmenu?.id === b.id))
      mb.innerHTML = TM_IC.more
      box.append(mb)
      // + to add rows and columns: strips below and right of the table add one at the end; on hover, a
      // small + on the nearest row or column boundary inserts one there
      const plus = (cls, act, label) => {
        const x = h('button', 'bw-tadd ' + cls)
        x.type = 'button'
        x.tabIndex = -1
        x.contentEditable = 'false'
        x.dataset.act = act
        x.title = label
        x.setAttribute('aria-label', label)
        x.innerHTML = TM_IC.plus
        return x
      }
      const insR = plus('bw-tins bw-tins-row', 'ins-row', 'Insert a row here'), insC = plus('bw-tins bw-tins-col', 'ins-col', 'Insert a column here')
      box.append(plus('bw-tadd-row', 'end-row', 'Add a row'), plus('bw-tadd-col', 'end-col', 'Add a column'), insR, insC)
      box.addEventListener('mousemove', e => this.tableHover(box, t, insR, insC, e))
      box.addEventListener('mouseleave', () => box.classList.remove('bw-tins-r', 'bw-tins-c'))
    }
  }
  /** the + on the row and column boundaries nearest the pointer */
  tableHover(box, t, insR, insC, e) {
    if (e.target.closest?.('.bw-tins')) return
    const td = e.target.closest?.('.bw-cell')
    if (!td || !t.contains(td)) return box.classList.remove('bw-tins-r', 'bw-tins-c')
    const br = box.getBoundingClientRect(), cr = td.getBoundingClientRect(), r = +td.dataset.r, c = +td.dataset.c
    const nr = t.rows.length, head = t.rows[0].cells, nc = head.length
    // a new row goes at index ri (never above the header row), a new column at ci
    const ri = Math.max(1, e.clientY > cr.top + cr.height / 2 ? r + 1 : r)
    const ci = e.clientX > cr.left + cr.width / 2 ? c + 1 : c
    box.style.setProperty('--tw', t.getBoundingClientRect().width + 'px')
    box.style.setProperty('--th', t.getBoundingClientRect().height + 'px')
    // the end of the table has its own strips
    box.classList.toggle('bw-tins-r', ri < nr)
    box.classList.toggle('bw-tins-c', ci < nc)
    insR.dataset.at = ri
    insR.dataset.c = c
    insR.style.top = (t.rows[ri - 1].getBoundingClientRect().bottom - br.top) + 'px'
    insC.dataset.at = ci
    insC.dataset.r = r
    insC.style.left = ((ci < nc ? head[ci].getBoundingClientRect().left : head[nc - 1].getBoundingClientRect().right) - br.left) + 'px'
  }
  tableAdd(b, btn) {
    const nr = b.rows.length, nc = b.rows[0]?.length || 1, at = +btn.dataset.at
    switch (btn.dataset.act) {
      case 'end-row': return this.tableAct(b, 'rowBelow', { r: nr - 1, c: 0 })
      case 'end-col': return this.tableAct(b, 'colRight', { r: 0, c: nc - 1 })
      case 'ins-row': return this.tableAct(b, 'rowBelow', { r: Math.min(Math.max(at - 1, 0), nr - 1), c: Math.min(+btn.dataset.c || 0, nc - 1) })
      case 'ins-col': return at < nc ? this.tableAct(b, 'colLeft', { r: +btn.dataset.r || 0, c: at }) : this.tableAct(b, 'colRight', { r: +btn.dataset.r || 0, c: nc - 1 })
    }
  }

  // ---- formulas (formulas.js). A cell starting with = shows its result. With the caret in it, it
  // shows the formula, its references coloured like the cells they point at, and column letters and
  // row numbers float around the table. Every change recomputes the page's formulas.
  fxCalc() {
    this.fxT = pageTables(this.blocks)
    this.fxR = hasFormulas(this.fxT) ? evaluate(this.fxT, { today: new Date() }) : null
    // column formats need the page's number style too
    this.fxFmt = this.blocks.some(b => b.type === 'table' && b.fmt?.some(fmtSpec))
    this.fxPage = this.fxR?.page || (this.fxFmt ? pageStyle(this.fxT) : undefined)
  }
  fxRes(b, r, c) {
    const ti = this.fxR ? this.fxT.findIndex(t => t.id === b.id) : -1
    return ti < 0 ? null : this.fxR.get(ti, r, c)
  }
  // a formula cell showing its result
  fxShow(td, b) {
    const r = +td.dataset.r, c = +td.dataset.c, res = this.fxRes(b, r, c)
    td.classList.add('bw-fx')
    td.classList.remove('bw-fx-edit')
    td.classList.toggle('bw-fx-err', !!res?.err)
    td.classList.toggle('bw-fx-num', !!res?.numeric && !b.align?.[c])
    const text = (r && b.fmt ? formatCell(b.rows[r][c], res, b.fmt[c], this.fxPage) : null) ?? (res ? res.text : '')
    if (td.textContent !== text || td.firstElementChild) td.textContent = text
    td.title = res?.err ? res.why || res.err : b.rows[r][c]
  }
  // A number in a column with a format (b.fmt, <!-- burrow:format … -->) shows formatted; with the
  // caret in it, as written. Bold or italic around the number stays.
  nfShow(td, b) {
    const r = +td.dataset.r, c = +td.dataset.c, raw = b.rows[r]?.[c]
    const text = r && !isFormula(raw) ? formatCell(raw, null, b.fmt?.[c], this.fxPage) : null
    if (text == null) { if (td.classList.contains('bw-nf')) { td.classList.remove('bw-nf', 'bw-fx-num'); td.removeAttribute('title'); td.innerHTML = inlineToHtml(raw ?? ''); capEmbed(td) } return false }
    const w = /^(\*\*\*|\*\*|\*|___|__|_|~~|==)(\S(?:.*\S)?)\1$/.exec(String(raw).trim())
    const html = w && numInfo(w[2]) ? inlineToHtml(w[1] + 'BWNF' + w[1]) : ''
    td.innerHTML = html.includes('BWNF') ? html.replace('BWNF', escapeHtml(text)) : escapeHtml(text)
    td.classList.add('bw-nf')
    td.classList.toggle('bw-fx-num', !b.align?.[c])
    if (text !== inlineToText(raw).trim()) td.title = raw; else td.removeAttribute('title')
    return true
  }
  // the caret entered a cell of a formatted column: show what is written
  nfEdit(td, b) {
    this.nfCell = td
    if (!td.classList.contains('bw-nf')) return
    td.classList.remove('bw-nf', 'bw-fx-num')
    td.removeAttribute('title')
    td.innerHTML = inlineToHtml(b.rows[+td.dataset.r][+td.dataset.c])
    capEmbed(td)
    this.hydrateMath(td)
    setCaret(td, plainLen(td))
  }
  nfLeave() {
    const td = this.nfCell
    this.nfCell = null
    if (!td?.isConnected || td.classList.contains('bw-fx')) return
    const b = this.get(td.closest('.bw-b')?.dataset.id)
    if (b?.type === 'table') this.nfShow(td, b)
  }
  // the cell's markdown from its DOM. A formula is kept as typed (no markdown escapes); a typed \= is a literal =.
  cellText(td) {
    const b = this.get(td.closest('.bw-b').dataset.id), r = +td.dataset.r, c = +td.dataset.c
    if ((td.classList.contains('bw-fx') && !td.classList.contains('bw-fx-edit')) || td.classList.contains('bw-nf')) return b.rows[r][c]
    const v = htmlToInline(td).replace(/\n/g, ' ')
    if (isFormula(v)) return td.textContent.replace(/[\n ]/g, ' ')
    return v.startsWith('\\\\=') ? v.slice(1) : v
  }
  // the formula source with its references coloured; caret at plain offset `at`
  fxPaint(td, src, at) {
    const keys = []
    let html = '', last = 0
    for (const t of tokenize(src)) {
      if (t.t !== 'ref') continue
      const k = fxKeyOf(t.raw)
      if (!keys.includes(k)) keys.push(k)
      html += escapeHtml(src.slice(last, t.s)) + `<span class="bw-fx-ref" style="--fx-c: var(--fx-${keys.indexOf(k) % 6 + 1})">${escapeHtml(t.raw)}</span>`
      last = t.e
    }
    td.innerHTML = html + escapeHtml(src.slice(last))
    if (at != null) setCaret(td, Math.min(at, src.length))
  }
  fxEdit(td, b) {
    if (td.classList.contains('bw-fx-edit')) return
    const v = b.rows[+td.dataset.r][+td.dataset.c]
    if (!isFormula(v)) return
    td.classList.add('bw-fx-edit')
    td.classList.remove('bw-fx-err', 'bw-fx-num')
    td.removeAttribute('title')
    this.fxPaint(td, v, v.length)
    this.fxCell = this.fxOpened = td
    this.fxMarks()
  }
  // typed into a cell: a formula is (still) being written, or the cell stopped being one
  fxTyped(td, b, v) {
    if (isFormula(v)) {
      if (!td.classList.contains('bw-fx-edit')) { td.classList.add('bw-fx', 'bw-fx-edit'); td.removeAttribute('title'); this.fxCell = td }
      if (!this.composing) this.fxPaint(td, v, caretOffset(td))
      this.fxSuggest(td)
    } else if (td.classList.contains('bw-fx-edit')) {
      td.classList.remove('bw-fx', 'bw-fx-edit', 'bw-fx-err', 'bw-fx-num')
      this.fxCell = null
      this.fxAcClose()
    }
  }
  fxLeave() {
    const td = this.fxCell
    this.fxCell = null
    this.fxAcClose()
    if (!td?.isConnected) return this.fxMarks()
    const b = this.get(td.closest('.bw-b')?.dataset.id), v = b?.rows[+td.dataset.r]?.[+td.dataset.c]
    td.classList.remove('bw-fx-edit')
    if (b && v != null && !isFormula(v)) {
      td.classList.remove('bw-fx')
      td.innerHTML = inlineToHtml(v)
      capEmbed(td)
      this.hydrateMath(td)
    }
    this.fxLive()
  }
  // recompute every formula on the page and refresh what they show
  fxLive() {
    this.fxCalc()
    for (const t of this.fxT) {
      const el = this.els.get(t.id), b = this.get(t.id)
      if (el && b) for (const td of el.querySelectorAll('.bw-fx:not(.bw-fx-edit)')) this.fxShow(td, b)
      if (el && b?.fmt) for (const td of el.querySelectorAll('.bw-nf')) this.nfShow(td, b)
    }
    this.fxMarks()
  }
  fxEnd() {
    this.fxCell = null
    this.fxAcClose()
    this.fxGuideOff()
  }
  // colour the cells the edited formula refers to, like its references
  fxMarks() {
    for (const x of this.root.querySelectorAll('.bw-fx-hl')) { x.classList.remove('bw-fx-hl'); x.style.removeProperty('--fx-c'); x.style.boxShadow = '' }
    const td = this.fxCell
    if (!td?.isConnected) return this.fxGuideOff()
    const b = this.get(td.closest('.bw-b').dataset.id), src = b.rows[+td.dataset.r][+td.dataset.c], res = this.fxRes(b, +td.dataset.r, +td.dataset.c)
    const keys = []
    for (const t of tokenize(src)) if (t.t === 'ref' && !keys.includes(fxKeyOf(t.raw))) keys.push(fxKeyOf(t.raw))
    const grids = new Map()
    for (const ref of res?.refs || []) {
      const t = this.fxT[ref.ti], el = t && this.els.get(t.id)
      if (!el) continue
      if (!grids.has(el)) { const g = new Map(); for (const x of el.querySelectorAll('.bw-cell')) g.set(x.dataset.r + ':' + x.dataset.c, x); grids.set(el, g) }
      const g = grids.get(el), color = `var(--fx-${keys.indexOf(fxKeyOf(src.slice(ref.s, ref.e))) % 6 + 1})`
      const B = ref.b || ref.a, c1 = Math.min(ref.a.c, B.c), c2 = Math.max(ref.a.c, B.c)
      const r1 = ref.cols ? 1 : Math.min(ref.a.r, B.r), r2 = ref.cols ? t.rows.length - 1 : Math.max(ref.a.r, B.r)
      for (let r = r1; r <= Math.min(r2, t.rows.length - 1); r++) for (let c = c1; c <= c2; c++) {
        const x = g.get(r + ':' + c)
        if (!x || x === td) continue
        x.classList.add('bw-fx-hl')
        x.style.setProperty('--fx-c', color)
        const sh = []
        if (r === r1) sh.push('inset 0 2px 0 0 var(--fx-c)')
        if (r === r2 || r === t.rows.length - 1) sh.push('inset 0 -2px 0 0 var(--fx-c)')
        if (c === c1) sh.push('inset 2px 0 0 0 var(--fx-c)')
        if (c === c2) sh.push('inset -2px 0 0 0 var(--fx-c)')
        x.style.boxShadow = sh.join(', ')
      }
    }
    this.fxGuide()
  }
  // column letters above the edited table and row numbers to its left: a layer over the page
  fxGuide() {
    if (!this.fxG) {
      const g = this.fxG = h('div', 'bw-fx-guide')
      g.setAttribute('aria-hidden', 'true')
      document.body.append(g)
      this.onFxView ||= () => { this.fxGuidePlace(); this.fxAcPlace() }
      addEventListener('scroll', this.onFxView, true)
      addEventListener('resize', this.onFxView)
    }
    this.fxGuidePlace()
  }
  fxGuidePlace() {
    const td = this.fxCell, g = this.fxG
    if (!g) return
    if (!td?.isConnected) return this.fxGuideOff()
    const table = td.closest('table'), wr = table.parentElement.getBoundingClientRect(), tr = table.getBoundingClientRect()
    // small tabs centred on the table's top and left borders (clear of the text around the table)
    // row numbers sit left of the table, or on its border where the page has no margin (phones)
    const r0 = +td.dataset.r, c0 = +td.dataset.c, edge = Math.max(tr.left, wr.left), room = edge >= 26, left = room ? edge : Math.max(edge, 10)
    let html = ''
    for (const cell of table.rows[0]?.cells || []) {
      const x = cell.getBoundingClientRect(), mid = (x.left + x.right) / 2
      if (mid < wr.left + 8 || mid > wr.right - 8) continue
      html += `<span class="bw-fx-col${+cell.dataset.c === c0 ? ' bw-on' : ''}" style="left:${mid}px;top:${tr.top}px">${colName(+cell.dataset.c)}</span>`
    }
    for (const row of table.rows) {
      const x = row.getBoundingClientRect(), ri = +row.cells[0]?.dataset.r
      html += `<span class="bw-fx-row${ri === r0 ? ' bw-on' : ''}${room ? '' : ' bw-fx-in'}" style="left:${left}px;top:${(x.top + x.bottom) / 2}px">${ri + 1}</span>`
    }
    g.innerHTML = html
  }
  fxGuideOff() {
    if (!this.fxG) return
    this.fxG.remove()
    this.fxG = null
    removeEventListener('scroll', this.onFxView, true)
    removeEventListener('resize', this.onFxView)
  }
  // function names: a small list after "=", "(", "," or an operator while a name is typed
  fxSuggest(td) {
    const s = sel()
    if (!s.rangeCount || !s.isCollapsed || this.composing) return this.fxAcClose()
    const before = td.textContent.slice(0, caretOffset(td)), m = /(?:^=|[=(,;+\-*/^&<>]\s*)([A-Za-z][A-Za-z0-9]*)$/.exec(before)
    const pre = m?.[1].toUpperCase(), hits = pre ? FUNCTIONS.filter(f => f.startsWith(pre) && f !== pre) : []
    if (!hits.length || /^[A-Za-z]{1,3}\d/.test(pre)) return this.fxAcClose()
    let ac = this.fxAc
    if (!ac) {
      ac = this.fxAc = h('div', 'bw-fx-ac')
      ac.setAttribute('role', 'listbox')
      ac.addEventListener('mousedown', e => {
        e.preventDefault()
        const it = e.target.closest('[data-fn]')
        if (it) this.fxAcPick(it.dataset.fn)
      })
      document.body.append(ac)
    }
    ac.dataset.pre = pre
    ac.dataset.i = 0
    ac.innerHTML = hits.slice(0, 8).map((f, i) => `<div class="bw-fx-ac-i${i ? '' : ' bw-on'}" role="option" data-fn="${f}"><b>${f.slice(0, pre.length)}</b>${f.slice(pre.length)}</div>`).join('')
    this.fxAcPlace()
  }
  fxAcPlace() {
    const ac = this.fxAc, td = this.fxCell
    if (!ac) return
    if (!td?.isConnected) return this.fxAcClose()
    const r = td.getBoundingClientRect()
    ac.style.left = Math.max(8, Math.min(r.left, innerWidth - ac.offsetWidth - 8)) + 'px'
    ac.style.top = (r.bottom + 4 + ac.offsetHeight > innerHeight - 8 ? r.top - ac.offsetHeight - 4 : r.bottom + 4) + 'px'
  }
  fxAcClose() { this.fxAc?.remove(); this.fxAc = null }
  fxAcPick(fn) {
    const td = this.fxCell, ac = this.fxAc
    if (!td || !ac) return
    const off = caretOffset(td), src = td.textContent, pre = ac.dataset.pre
    const head = src.slice(0, off - pre.length) + fn + '(', tail = src.slice(off), b = this.get(td.closest('.bw-b').dataset.id)
    this.record()
    const v = b.rows[+td.dataset.r][+td.dataset.c] = (head + (tail[0] === '(' ? tail.slice(1) : tail)).replace(/[\n ]/g, ' ')
    this.fxAcClose()
    this.fxPaint(td, v, head.length)
    this.changed()
  }
  // keys while a formula is edited (the suggestion list)
  fxKey(e, t) {
    const ac = this.fxAc
    if (!ac || e.metaKey || e.ctrlKey || e.altKey) return false
    const items = [...ac.children], i = +ac.dataset.i
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const j = (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length
      items.forEach((x, k) => x.classList.toggle('bw-on', k === j))
      ac.dataset.i = j
    } else if (e.key === 'Enter' || e.key === 'Tab') this.fxAcPick(items[i].dataset.fn)
    else if (e.key === 'Escape') this.fxAcClose()
    else return false
    e.preventDefault()
    return true
  }

  // light while preparing a print or an export, else the page's colour scheme
  mermaidTheme() { return this.printLight || !dark() ? 'default' : 'dark' }
  // Resolves once the diagram shows its render in the current theme. Renders are cached per theme,
  // so switching to the print theme and back is instant after the first time.
  drawMermaid(b, el) {
    const theme = this.mermaidTheme(), ck = theme + '\n' + b.id
    const show = (d, html, th) => { d.innerHTML = html; d.dataset.theme = th }
    const c = this.mcache.get(ck)
    if (c && c.text === b.text) { show(el, c.html, theme); return Promise.resolve() }
    if (!b.text.trim()) { el.innerHTML = '<div class="bw-diagram-empty">Empty diagram. Click to edit.</div>'; delete el.dataset.theme; return Promise.resolve() }
    if (c) show(el, c.html, theme)
    else if (!el.firstChild) el.innerHTML = '<div class="bw-diagram-empty bw-pending">Rendering diagram…</div>'
    const tok = (this.mtok.get(b.id) || 0) + 1
    this.mtok.set(b.id, tok)
    return renderMermaid(b.text, theme).then(html => {
      this.mcache.set(ck, { text: b.text, html })
      if (this.mtok.get(b.id) !== tok) return
      const cur = this.els.get(b.id)?.querySelector('.bw-diagram')
      if (cur) show(cur, html, theme)
    })
  }
  redrawDiagrams() {
    const out = []
    for (const b of this.blocks) if (b.type === 'code' && b.lang === 'mermaid') {
      const d = this.els.get(b.id)?.querySelector('.bw-diagram')
      if (d) out.push(this.drawMermaid(b, d))
    }
    return Promise.all(out)
  }

  // ---- print. printMode(true) lays the page out for paper without touching the document: collapsed
  // toggles and folded callouts open, properties become a key/value list, external links get their
  // URL for print, lazy images load, diagrams switch to light colours. printMode(false) undoes it.
  printMode(on) {
    const root = this.root
    if (!on) {
      const P = this.printing
      if (!P) return
      this.printing = null
      for (const el of P.shown) if (el.isConnected) el.hidden = true
      for (const el of P.opened) el.classList.remove('bw-open')
      for (const el of P.folded) el.classList.add('bw-folded')
      for (const a of P.purl) delete a.dataset.purl
      for (const x of P.squeezed) x.classList.remove('bw-print-squeeze')
      for (const x of P.long) x.classList.remove('bw-print-long')
      P.props?.remove()
      if (this.printLight) { this.printLight = false; this.redrawDiagrams() }
      return
    }
    if (this.printing) return
    const P = this.printing = { shown: [], opened: [], folded: [], purl: [], squeezed: [], long: [], props: null }
    for (const el of root.querySelectorAll(':scope > .bw-b[hidden]')) { el.hidden = false; P.shown.push(el) }
    for (const el of root.querySelectorAll(':scope > .bw-toggle:not(.bw-open)')) { el.classList.add('bw-open'); P.opened.push(el) }
    for (const el of root.querySelectorAll('.bw-callout.bw-folded')) { el.classList.remove('bw-folded'); P.folded.push(el) }
    for (const a of root.querySelectorAll('a[href]')) {
      const u = printUrl(a.textContent, a.getAttribute('href'))
      if (u && !a.closest('.bv')) { a.dataset.purl = u; P.purl.push(a) }
    }
    for (const img of root.querySelectorAll('img[loading="lazy"]')) img.loading = 'eager'
    // Sizes on paper, estimated from the screen layout (print text is ~11.3px, the printable width
    // ~680px, a page ~900px high). A table wider than the paper even with its cells wrapped between
    // words may also break inside them; a block taller than a page may break across pages.
    root.classList.add('bw-print-measure')
    for (const t of root.querySelectorAll('.bw-table table, .bw-dashboard table, table.bv-table')) {
      const w0 = t.style.width
      t.style.width = 'min-content'
      const fs = parseFloat(getComputedStyle(t).fontSize) || 15, w = t.offsetWidth * 11.3 / fs
      t.style.width = w0
      if (w > 660) { t.classList.add('bw-print-squeeze'); P.squeezed.push(t) }
    }
    root.classList.remove('bw-print-measure')
    for (const x of root.querySelectorAll(':scope > :is(.bw-code, .bw-callout, .bw-quote, .bw-mermaid)')) if (x.offsetHeight > 780) { x.classList.add('bw-print-long'); P.long.push(x) }
    const fm = this.doc.frontmatter
    if (fm != null) {
      const F = fmParse(fm), dl = h('dl', 'bw-print-props')
      dl.contentEditable = 'false'
      if (F.ok) for (const [k, v] of propPairs(F.props)) dl.append(h('dt', null, k), h('dd', null, v))
      else if (F.inner.trim()) dl.append(h('pre', null, F.inner.trimEnd()))
      if (dl.firstChild) { root.prepend(dl); P.props = dl }
    }
    if (this.mermaidTheme() !== 'default') { this.printLight = true; this.redrawDiagrams() } else this.printLight = true
  }
  // Waits (at most `ms`) until everything the page shows has rendered: diagrams in the print theme,
  // formulas, dashboards, base views and images (decoded).
  async settle(ms = 12000) {
    const root = this.root, end = Date.now() + ms
    const left = () => Math.max(0, end - Date.now())
    const within = (p, t = left()) => Promise.race([p, new Promise(r => setTimeout(r, t))])
    const jobs = [this.redrawDiagrams()]
    if (root.querySelector('.md-math, .bw-mathb')) {
      jobs.push(loadKatex().then(() => {
        this.hydrateMath()
        for (const b of this.blocks) if (b.type === 'math') { const d = this.els.get(b.id)?.querySelector('.bw-math-out'); if (d) this.drawMath(b, d) }
      }, () => {}))
    }
    await within(Promise.all(jobs))
    // dashboards, base views and diagrams still on their placeholder
    const busy = () => root.querySelector('.bw-dashboard:not([data-tok]), .bv-skel, .bw-pending, .md-math:not(.bw-mk)')
    while (busy() && left() > 0) await new Promise(r => setTimeout(r, 80))
    const imgs = [...root.querySelectorAll('img')].map(img => {
      if (img.loading === 'lazy') img.loading = 'eager'
      const done = img.complete ? Promise.resolve() : new Promise(r => { img.addEventListener('load', r, { once: true }); img.addEventListener('error', r, { once: true }) })
      return done.then(() => (img.naturalWidth && img.decode ? img.decode().catch(() => {}) : null))
    })
    await within(Promise.all(imgs))
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  }

  // ---- math. A $$ block is edited like a diagram: its LaTeX in a code box over a live preview.
  renderMath(w, b) {
    w.classList.add('bw-mermaid', 'bw-mathb')
    const box = h('div', 'bw-code-box'), head = h('div', 'bw-code-head')
    const copy = h('button', 'bw-code-btn bw-code-copy')
    copy.type = 'button'
    copy.innerHTML = CODE_ICON.copy + '<span>Copy</span>'
    copy.title = 'Copy LaTeX'
    const lang = h('span', 'bw-code-lang')
    lang.append(h('span', 'bw-code-lang-t', 'LaTeX'))
    head.append(copy, lang)
    const body = h('div', 'bw-code-body'), pre = h('pre', 'bw-hl'), code = h('code')
    code.innerHTML = texHighlight(b.text)
    pre.append(code)
    body.append(pre)
    if (!this.ro) {
      pre.setAttribute('aria-hidden', 'true')
      const ta = h('textarea', 'bw-src')
      ta.value = b.text
      ta.spellcheck = false
      ta.rows = 1
      ta.setAttribute('aria-label', 'Formula (LaTeX)')
      ta.setAttribute('autocapitalize', 'off')
      ta.setAttribute('autocomplete', 'off')
      ta.addEventListener('scroll', () => syncScroll(ta))
      body.append(ta)
    }
    box.append(head, body)
    const out = h('div', 'bw-diagram bw-math-out')
    w.append(box, out)
    if (!this.codeFs) {
      this.codeFs = true
      snapCodeSize(this.root)
      document.fonts?.ready.then(() => snapCodeSize(this.root))
    }
    this.drawMath(b, out)
  }
  drawMath(b, el) {
    if (!b.text.trim()) { el.innerHTML = `<div class="bw-diagram-empty">${this.ro ? 'Empty formula' : 'Empty formula. Click to write LaTeX.'}</div>`; return }
    if (katexReady()) { el.innerHTML = mathHtml(b.text, true); return }
    if (!el.firstChild) el.innerHTML = '<div class="bw-diagram-empty bw-pending">Rendering formula…</div>'
    loadKatex().then(() => {
      const cur = this.els.get(b.id)?.querySelector('.bw-math-out')
      if (cur) this.drawMath(b, cur)
    }, e => { el.innerHTML = errHtml(e.message) })
  }
  // inline formulas render wherever their markup lands (text, table cells, callout titles)
  hydrateMath(scope = this.root) {
    const xs = [...scope.querySelectorAll('.md-math:not(.bw-mk)')].filter(x => this.own(x))
    if (!xs.length) return
    if (!katexReady()) {
      loadKatex().then(() => this.hydrateMath(), () => { for (const x of this.root.querySelectorAll('.md-math:not(.bw-mk)')) x.classList.add('bw-mk', 'bw-math-nok') })
      return
    }
    for (const x of xs) {
      x.classList.add('bw-mk')
      x.innerHTML = mathHtml(x.dataset.math ?? '', x.classList.contains('md-math-d'))
    }
  }

  // Inline math. A formula is an atom showing the rendered formula. With the caret next to it (or
  // on a click) it opens into its markdown source, $…$, as plain text in a .md-math-src span, which
  // htmlToInline reads back as markdown: editing there edits the source. It renders again once the
  // caret leaves it. While it is open, a preview of the formula floats under it.
  mathHost(n) {
    const e = elOf(n)?.closest?.('.bw-t, .bw-cell, .bw-co-title')
    return e && this.root.contains(e) && e.isContentEditable ? e : null
  }
  mathCaret() {
    if (this.mathBusy) return
    const s = sel(), open = this.mathOpen
    const H = !this.ro && s.rangeCount ? this.mathHost(s.focusNode) : null
    if (open) {
      if (open.isConnected && H && H.contains(open) && this.mathTouch(H, open, s)) return this.mathPopPlace()
      this.closeMath(open)
    }
    if (!H || !s.isCollapsed || this.composing) return
    const inside = elOf(s.focusNode).closest('.md-math')
    if (inside && H.contains(inside)) return this.openMath(inside, 'end')
    const off = caretOffset(H)
    for (const x of H.querySelectorAll('.md-math')) {
      const at = offsetIn(H, x.parentNode, [...x.parentNode.childNodes].indexOf(x))
      if (at === off - 1) return this.openMath(x, 'end')
      if (at === off) return this.openMath(x, 'start')
    }
  }
  // the selection's focus (or anchor) is inside the open source or right at its edge
  mathTouch(H, x, s) {
    const a = offsetIn(H, x.parentNode, [...x.parentNode.childNodes].indexOf(x)), z = a + plainLen(x, false)
    const at = (n, o) => { if (!H.contains(n)) return false; const v = offsetIn(H, n, o); return v >= a && v <= z }
    return at(s.focusNode, s.focusOffset) || (!s.isCollapsed && at(s.anchorNode, s.anchorOffset))
  }
  openMath(x, where) {
    const H = this.mathHost(x)
    if (!H || this.ro) return
    if (this.mathOpen && this.mathOpen !== x) this.closeMath(this.mathOpen)
    if (!x.isConnected || !x.dataset.mdRaw) return
    const src = h('span', 'md-math-src', x.dataset.mdRaw)
    src.spellcheck = false
    this.mathBusy = true
    x.replaceWith(src)
    this.mathOpen = src
    const host = H.classList.contains('bw-t') ? this.root : H
    if (document.activeElement !== host) host.focus({ preventScroll: true })
    const tn = src.firstChild, p = where === 'end' ? tn.length : 0
    sel().setBaseAndExtent(tn, p, tn, p)
    this.mathBusy = false
    this.mathPopUpdate()
  }
  closeMath(x) {
    if (this.mathOpen === x) this.mathOpen = null
    this.mathPopClose()
    if (!x.isConnected) return
    const H = elOf(x.parentNode).closest('.bw-t, .bw-cell, .bw-co-title'), s = sel()
    const keep = H && s.rangeCount && s.isCollapsed && H.contains(s.focusNode)
    const a = H ? offsetIn(H, x.parentNode, [...x.parentNode.childNodes].indexOf(x)) : 0, L = plainLen(x, false), off = keep ? caretOffset(H) : 0
    const d = tmpDiv(mathSplit(srcText(x)).map(p => p.raw != null ? inlineToHtml(p.raw) : escapeHtml(p.t).replace(/\n/g, '<br>')).join(''))
    const n = plainLen(d, false)
    this.mathBusy = true
    x.replaceWith(...d.childNodes)
    if (keep) setCaret(H, off > a ? off - L + n : off)
    this.mathBusy = false
    if (!H) return
    this.hydrateMath(H)
    if (H.classList.contains('bw-t')) { capEmbed(H); markEmpty(H) }
  }
  // typing the closing $ of a formula ($…$ or $$…$$) makes it one, still open for editing
  mathTyped(e, H) {
    if (this.composing || !/^insert(Text|ReplacementText)$/.test(e.inputType || '') || !String(e.data ?? '').includes('$')) return this.mathPopUpdate()
    const s = sel()
    if (!s.rangeCount || !s.isCollapsed) return this.mathPopUpdate()
    const n = s.focusNode, p = s.focusOffset
    if (n?.nodeType !== 3 || !H.contains(n) || elOf(n).closest('.md-math-src, code')) return this.mathPopUpdate()
    const v = n.nodeValue.slice(0, p), last = mathSplit(v).at(-1)
    if (last?.raw == null) return
    const j = v.length - last.raw.length
    // \$ is a dollar sign
    if (v[j - 1] === '\\') return
    const r = document.createRange(), span = h('span', 'md-math-src')
    span.spellcheck = false
    r.setStart(n, j)
    r.setEnd(n, p)
    this.mathBusy = true
    r.surroundContents(span)
    if (this.mathOpen?.isConnected) this.closeMath(this.mathOpen)
    this.mathOpen = span
    const tn = span.firstChild
    sel().setBaseAndExtent(tn, tn.length, tn, tn.length)
    this.mathBusy = false
    this.mathPopUpdate()
  }
  mathPopUpdate() {
    const x = this.mathOpen
    if (!x?.isConnected) return this.mathPopClose()
    const toks = mathSplit(srcText(x)).filter(p => p.raw != null)
    if (!toks.length) return this.mathPopClose()
    let pop = this.mathPop
    if (!pop) {
      pop = this.mathPop = h('div', 'bw-math-pop')
      pop.setAttribute('aria-hidden', 'true')
      document.body.append(pop)
      this.onMathView ||= () => this.mathPopPlace()
      addEventListener('scroll', this.onMathView, true)
      addEventListener('resize', this.onMathView)
    }
    if (katexReady()) pop.innerHTML = toks.map(t => { const r = mathAt(t.raw, 0); return mathHtml(r.tex, r.display) }).join('')
    else { pop.innerHTML = '<span class="bw-math-pop-wait">Rendering…</span>'; loadKatex().then(() => this.mathPopUpdate(), () => {}) }
    this.mathPopPlace()
  }
  mathPopPlace() {
    const x = this.mathOpen, pop = this.mathPop
    if (!x?.isConnected || !pop) return
    const rs = x.getClientRects(), r = rs[rs.length - 1] || x.getBoundingClientRect()
    const w = pop.offsetWidth, hh = pop.offsetHeight
    pop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px'
    pop.style.top = (r.bottom + 8 + hh > innerHeight - 8 ? Math.max(8, (rs[0] || r).top - hh - 8) : r.bottom + 8) + 'px'
  }
  mathPopClose() {
    if (!this.mathPop) return
    this.mathPop.remove()
    this.mathPop = null
    removeEventListener('scroll', this.onMathView, true)
    removeEventListener('resize', this.onMathView)
  }

  focus(id, at = 'start') {
    if (this.ro) return
    const el = this.els.get(id), b = this.get(id)
    if (!el || !b) return
    if (TEXT.has(b.type)) {
      const t = el.querySelector('.bw-t')
      if (document.activeElement !== this.root) this.root.focus({ preventScroll: true })
      setCaret(t, at === 'end' ? plainLen(t) : typeof at === 'number' ? at : 0)
      reveal(t)
    } else if (b.type === 'code' || b.type === 'math') {
      if (at === 'lang') return el.querySelector('.bw-code-lang')?.focus({ preventScroll: true })
      const ta = el.querySelector('textarea')
      el.classList.add('bw-editing')
      ta.focus({ preventScroll: true })
      reveal(ta)
      autosize(ta)
      const p = at === 'end' ? ta.value.length : typeof at === 'number' ? at : 0
      ta.setSelectionRange(p, p)
    } else if (b.type === 'table') {
      const cells = el.querySelectorAll('.bw-cell')
      const cell = at && typeof at === 'object' ? el.querySelector(`.bw-cell[data-r="${at.r}"][data-c="${at.c}"]`) : at === 'end' ? cells[cells.length - 1] : cells[0]
      if (!cell) return
      cell.focus({ preventScroll: true })
      reveal(cell)
      setCaret(cell, at === 'start' ? 0 : plainLen(cell))
    } else {
      // a divider takes focus only so the keyboard can delete it; on a phone that focus (gone a moment later when
      // the caret moves to the line after it) made iOS scroll to it
      if (coarse() && b.type === 'hr') return
      el.focus({ preventScroll: true }); reveal(el)
    }
  }
  focusIdx(i, at) { if (i >= 0) this.focus(this.blocks[i].id, at) }

  // -------------------------------------------------------------- events
  handleEvent(e) {
    // what happens inside a synced block is its own editor's (it sits inside this one)
    if (e.target !== this.root && !this.own(e.target)) return
    // a selection inside a dashboard copies natively (plain text of the selected cells)
    if ((e.type === 'copy' || e.type === 'cut') && this.dashSel) return
    this['on' + e.type]?.(e)
  }
  dashPointer(e) {
    const inDash = !this.ro && this.root.contains(e.target) && e.target.closest?.('.bw-dashboard')
    if (inDash && !this.dashSel) { this.dashSel = true; this.root.contentEditable = 'false' }
    else if (!inDash && this.dashSel) { this.dashSel = false; if (!this.ro && !this.islandTap) this.root.contentEditable = 'true' }
    // A touch on an embedded base's controls (view tabs, toolbar, headers, pills): iOS focuses the editable page
    // under the tapped button (which the base then redraws away) and brings up the keyboard. So the page is not
    // editable for the length of the tap; the base's own inputs still focus. Any other touch restores it first.
    const island = !this.ro && e.pointerType !== 'mouse' && this.root.contains(e.target) && baseChrome(e.target)
    if (this.islandTap && !island) this.islandEnd(true)
    if (!island) return
    clearTimeout(this.islandT)
    if (!this.islandTap) { this.islandTap = true; this.root.contentEditable = 'false' }
    const up = () => {
      document.removeEventListener('pointerup', up, true); document.removeEventListener('pointercancel', up, true)
      this.islandT = setTimeout(() => this.islandEnd(), 600) // past the click and iOS's focus handling
    }
    document.addEventListener('pointerup', up, true); document.addEventListener('pointercancel', up, true)
  }
  islandEnd(now = false) {
    clearTimeout(this.islandT)
    if (!this.islandTap) return
    this.islandTap = false
    if (!this.ro && !this.dashSel && this.root.isConnected) this.root.contentEditable = 'true'
  }

  // block of an event target (for clicks, changes, focus, inputs in islands)
  ctx(e) {
    const w = e.target.closest?.('.bw-b')
    if (!w || !this.root.contains(w)) return null
    const b = this.get(w.dataset.id)
    return b ? { w, b, i: this.idx(b), t: e.target } : null
  }

  onbeforeinput(e) {
    if (this.cmd) return
    const it = e.inputType || ''
    if (this.ro) return e.preventDefault()
    if (it === 'historyUndo' || it === 'historyRedo') { e.preventDefault(); return it === 'historyUndo' ? this.undo() : this.redo() }
    if (it === 'insertFromDrop' || it === 'deleteByDrag') return e.preventDefault()
    const tg = e.target
    if (tg !== this.root) {
      // textarea, language input, table cell: native editing, recorded as typing
      if (this.root.contains(tg) && tg.closest?.('.bw-b')) { if (it.startsWith('format')) this.record(); else this.typing(it, e.data) }
      return
    }
    const R = this.selRange()
    if (!R) return e.preventDefault()
    if (!R.native) {
      e.preventDefault()
      if (it.startsWith('delete')) { if (!R.collapsed) this.replaceSel(R, 'delete') }
      else if (it === 'insertParagraph') this.replaceSel(R, 'insertParagraph')
      else if (it === 'insertLineBreak') this.replaceSel(R, 'insert', '\n')
      else if (it.startsWith('insert') && it !== 'insertCompositionText') {
        const d = e.data ?? e.dataTransfer?.getData('text/plain') ?? ''
        if (d) this.replaceSel(R, 'insert', d)
      }
      return
    }
    const c = this.textCtx()
    if (!c) return e.preventDefault()
    if (it.startsWith('delete') && R.collapsed) {
      // a deletion that would reach outside the block (word/line delete at an edge) is structural
      const tr = e.getTargetRanges?.()[0]
      if (tr && !(c.t.contains(tr.startContainer) && c.t.contains(tr.endContainer))) {
        e.preventDefault()
        this.record()
        return /Backward/.test(it) ? this.backspace(c.b, c.i) : this.del(c.b, c.i, c.t)
      }
    }
    if (it === 'insertParagraph') { e.preventDefault(); this.record(); return this.enter(c.b, c.i, c.t) }
    if (it.startsWith('format')) return this.record()
    this.typing(it, e.data)
  }

  oncompositionend() {
    this.composing = false
    if (this.refreshAfterIme) { this.refreshAfterIme = false; setTimeout(() => this.refreshEmbeds()) }
  }
  oncompositionstart() {
    this.composing = true
    const R = !this.ro && this.selRange()
    if (R && !R.native && !R.collapsed) this.replaceSel(R, 'delete')
  }

  oninput(e) {
    if (this.ro) return
    const tg = e.target
    if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
      // native undo slipped through (e.g. execCommand): discard it and use ours
      this.render()
      return e.inputType === 'historyUndo' ? this.undo() : this.redo()
    }
    if (tg === this.root) {
      const c = this.textCtx()
      if (!c) return
      const { b, t } = c
      if (!t.firstChild) { t.append(h('br')); setCaret(t, 0) }
      this.mathTyped(e, t)
      b.text = htmlToInline(t)
      this.stale(b)
      markEmpty(t)
      this.afterInput()
      if ((b.type === 'p' || b.type === 'toggle') && this.shortcut(b, t)) return
      this.root.classList.remove('bw-blank')
      return this.changed()
    }
    const c = this.ctx(e)
    if (!c) return
    const { b } = c
    this.stale(b)
    if ((tg.classList.contains('bw-cell') && tg.textContent[0] !== '=') || tg.classList.contains('bw-co-title')) this.mathTyped(e, tg)
    if (tg.classList.contains('bw-cell')) {
      const v = b.rows[+tg.dataset.r][+tg.dataset.c] = this.cellText(tg)
      this.fxTyped(tg, b, v)
    } else if (tg.classList.contains('bw-co-title')) {
      b.title = htmlToInline(tg).replace(/\n/g, ' ')
      markEmpty(tg)
    } else if (tg.classList.contains('bw-src')) {
      b.text = tg.value
      this.rehighlight(b)
      autosize(tg)
      if (b.lang === 'mermaid') {
        clearTimeout(this.timers.get(b.id))
        this.timers.set(b.id, setTimeout(() => {
          const d = this.els.get(b.id)?.querySelector('.bw-diagram')
          if (d) this.drawMermaid(b, d)
        }, 400))
      } else if (b.type === 'math') {
        const el = this.els.get(b.id), code = el?.querySelector('.bw-hl > code'), d = el?.querySelector('.bw-math-out')
        if (code) code.innerHTML = texHighlight(b.text)
        if (d) this.drawMath(b, d)
      }
    } else return
    this.afterInput()
    this.changed()
  }

  shortcut(b, t) {
    const plain = t.textContent.replace(/ /g, ' ')
    // [!kind] / [!kind]- / [!kind]+ and a space: a callout (also from a toggle, so "> [!TIP]- " works)
    const co = /^\[!([A-Za-z][\w-]*)\]([+-]?) /.exec(plain)
    if (co && caretOffset(t) === co[0].length) return this.calloutShortcut(b, t, co)
    if (b.type !== 'p') return false
    const m = /^(#{1,6}|[-*]|1\.|\[ ?\]|\[x\]|>|"|“|---|```) /i.exec(plain)
    if (!m || caretOffset(t) !== m[0].length) return false
    this.record()
    removeLeading(t, m[0].length)
    const k = m[1].toLowerCase(), rest = htmlToInline(t)
    if (k === '---') {
      b.type = 'hr'
      b.text = ''
      const p = mk('p', rest, b.indent)
      this.blocks.splice(this.idx(b) + 1, 0, p)
      this.render({ id: p.id, at: 'start' })
    } else if (k === '```') {
      Object.assign(b, { type: 'code', lang: '', text: t.textContent })
      this.render({ id: b.id, at: 'start' })
    } else {
      b.type = SHORT[k]
      b.text = rest
      if (b.type === 'todo') b.checked = k === '[x]'
      if (b.type === 'toggle') b.open = true
      this.render({ id: b.id, at: 0 })
    }
    this.changed()
    return true
  }

  calloutShortcut(b, t, co) {
    this.record()
    removeLeading(t, co[0].length)
    const title = htmlToInline(t).replace(/\s*\n\s*/g, ' ').trim()
    for (const k of ['open', 'checked']) delete b[k]
    Object.assign(b, { type: 'callout', text: '', kind: calloutKind(co[1]), kindRaw: co[1], fold: co[2], title })
    // a collapsed callout stays open while it is being written; the file keeps "-"
    if (co[2] === '-') this.coOpen.set(b.id, true)
    this.render()
    this.focusTitle(b.id, 'start')
    this.changed()
    return true
  }

  onkeydown(e) {
    if (e.defaultPrevented || e.isComposing) return
    const mod = e.metaKey || e.ctrlKey, k = e.key.length === 1 ? e.key.toLowerCase() : e.key
    if (mod && !e.altKey && (k === 'z' || (k === 'y' && e.ctrlKey && !e.metaKey))) {
      if (this.ro) return
      e.preventDefault()
      return k === 'y' || e.shiftKey ? this.redo() : this.undo()
    }
    const t = e.target
    if (mod && k === 'a' && !e.shiftKey && !e.altKey && t === this.root) { e.preventDefault(); return this.selectAll() }
    if ((e.key === 'Enter' || e.key === ' ') && t.classList?.contains('bw-emb-card')) { e.preventDefault(); return t.closest('.md-embed')?.bwOpen?.() }
    if (this.ro) return
    const c = this.ctx(e)
    if (t.classList?.contains('bw-cell')) return c && this.keyCell(e, c)
    if (t.classList?.contains('bw-co-title')) return c && this.keyTitle(e, c)
    if (t.classList?.contains('bw-src')) return c && this.keyCode(e, c)
    if (t.classList?.contains('bw-code-lang')) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); this.openLangMenu(c.b, t) }
      else if (e.key === 'Escape') { e.preventDefault(); this.focus(c.b.id, 'start') }
      return
    }
    if (c?.b.type === 'hr' && t === c.w) return this.keyHr(e, c)
    if (t !== this.root) return
    const R = this.selRange()
    if (R && !R.native && !R.collapsed) return this.keyMulti(e, R)
    const tc = this.textCtx()
    if (tc) this.keyText(e, tc)
  }

  // ⌘A: first the block's text, then everything
  selectAll() {
    const c = this.textCtx(), R = this.selRange()
    if (c && R && !R.cross) {
      const len = plainLen(c.t)
      if (!(R.s.off === 0 && R.e.off === len)) {
        const r = rangeIn(c.t, 0, len)
        return sel().setBaseAndExtent(r.startContainer, r.startOffset, r.endContainer, r.endOffset)
      }
    }
    sel().setBaseAndExtent(this.root, 0, this.root, this.root.childNodes.length)
  }

  // keys while the selection spans blocks
  keyMulti(e, R) {
    const mod = e.metaKey || e.ctrlKey, k = e.key
    if (k === 'Tab' && !mod && !e.altKey) { e.preventDefault(); return this.indentRange(R, e.shiftKey ? -1 : 1) }
    if (k === 'Enter' && !mod) { e.preventDefault(); return e.shiftKey ? this.replaceSel(R, 'insert', '\n') : this.replaceSel(R, 'insertParagraph') }
    if (k === 'Backspace' || k === 'Delete') { e.preventDefault(); return this.replaceSel(R, 'delete') }
    if (mod && !e.altKey) {
      const kk = k.toLowerCase()
      const cmd = kk === 'b' && !e.shiftKey ? 'bold' : kk === 'i' && !e.shiftKey ? 'italic' : kk === 'u' && !e.shiftKey ? 'underline' : kk === 's' && e.shiftKey ? 'strikeThrough' : null
      if (cmd) { e.preventDefault(); return this.formatMulti(cmd, R) }
      if (kk === 'h' && e.shiftKey) { e.preventDefault(); return this.toggleHighlight() }
      if (kk === 'e' || kk === 'k' || k === 'Enter') e.preventDefault()
    }
  }

  indentRange(R, d) {
    const B = this.blocks
    let end = R.e.i + 1
    for (let k = R.s.i; k < end; k++) end = Math.max(end, this.subtreeEnd(k))
    if (d > 0 && (R.s.i === 0 || B[R.s.i].indent > B[R.s.i - 1].indent)) return
    if (d < 0 && !B.slice(R.s.i, end).some(b => b.indent > 0)) return
    this.record()
    const st = this.selState()
    for (let k = R.s.i; k < end; k++) B[k].indent = Math.max(0, B[k].indent + d)
    if (d > 0) this.openAncestors(R.s.i)
    this.render()
    this.restoreSel(st)
    this.changed()
  }

  formatMulti(cmd, R) {
    this.record()
    this.exec(cmd)
    for (let k = R.s.i; k <= R.e.i; k++) {
      const b = this.blocks[k], t = TEXT.has(b.type) && this.textEl(k)
      if (t) b.text = htmlToInline(t)
    }
    const st = this.selState()
    this.render()
    this.restoreSel(st)
    this.changed()
  }

  // delete a model range; returns the caret {id, at}
  deleteRange({ s, e }) {
    const B = this.blocks, first = B[s.i], last = B[e.i]
    const ft = s.off != null, lt = e.off != null
    if (ft) {
      if (s.i === e.i) first.text = cutInline(first.text, s.off, e.off)
      else {
        first.text = joinInline(sliceInline(first.text, 0, s.off), lt ? sliceInline(last.text, e.off) : '')
        B.splice(s.i + 1, e.i - s.i)
      }
      return { id: first.id, at: s.off }
    }
    if (lt && e.i > s.i) {
      last.text = sliceInline(last.text, e.off)
      B.splice(s.i, e.i - s.i)
      return { id: last.id, at: 0 }
    }
    const nb = mk('p', '', first.indent)
    B.splice(s.i, e.i - s.i + 1, nb)
    return { id: nb.id, at: 0 }
  }

  // replace the selection (any shape) with nothing, a paragraph split, or text
  replaceSel(R, kind, data = '') {
    if (R.collapsed && R.s.off == null) return
    this.record()
    this.slash?.close()
    this.mention?.close()
    const pos = R.collapsed ? { id: this.blocks[R.s.i].id, at: R.s.off } : this.deleteRange(R)
    this.render(pos)
    if (kind === 'insertParagraph') { const c = this.textCtx(); if (c) return this.enter(c.b, c.i, c.t) }
    if (kind === 'insert' && data) return this.insertPlain(data)
    this.changed()
  }

  // insert plain text at the caret and report it like native typing
  insertPlain(data) {
    const s = sel()
    if (!s.rangeCount || !this.textCtx()) return this.changed()
    const r = s.getRangeAt(0), tn = document.createTextNode(data)
    r.insertNode(tn)
    s.setBaseAndExtent(tn, data.length, tn, data.length)
    this.root.dispatchEvent(new InputEvent('input', { bubbles: true, data, inputType: 'insertText' }))
  }

  // formatting shortcuts shared by text blocks and table cells
  keyFormat(e, t) {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return false
    const k = e.key.toLowerCase()
    const cmd = k === 'b' && !e.shiftKey ? 'bold' : k === 'i' && !e.shiftKey ? 'italic' : k === 'u' && !e.shiftKey ? 'underline' : k === 's' && e.shiftKey ? 'strikeThrough' : null
    if (cmd) { e.preventDefault(); this.record(); this.exec(cmd); this.sync(t); return true }
    if (k === 'h' && e.shiftKey) { e.preventDefault(); this.toggleHighlight(); return true }
    if (k === 'e') { e.preventDefault(); this.inlineCode(t); return true }
    if (k === 'k') {
      e.preventDefault()
      if (this.links?.openPicker && !t.classList.contains('bw-co-title')) this.links.openPicker(); else this.link(t)
      return true
    }
    return false
  }

  sync(t) {
    const w = t.closest('.bw-b'), b = w && this.get(w.dataset.id)
    if (!b) return
    this.stale(b)
    if (t.classList.contains('bw-cell')) b.rows[+t.dataset.r][+t.dataset.c] = this.cellText(t)
    else if (t.classList.contains('bw-co-title')) { b.title = htmlToInline(t).replace(/\n/g, ' '); markEmpty(t) }
    else { b.text = htmlToInline(t); markEmpty(t) }
    this.changed()
  }

  // Colour the selected text: k 'c' (text colour) or 'h' (highlight), v a colour name, or '' to take it off.
  // Works across blocks, in table cells and callout titles; undoable. Returns whether anything changed.
  applyColor(k, v) {
    if (this.ro) return false
    const s = sel()
    if (!s.rangeCount || s.isCollapsed) return false
    const r = s.getRangeAt(0)
    if (!this.root.contains(r.commonAncestorContainer) && r.commonAncestorContainer !== this.root) return false
    const hosts = [...this.root.querySelectorAll('.bw-t, .bw-cell, .bw-co-title')].filter(t => this.own(t) && r.intersectsNode(t))
    if (!hosts.length) return false
    const st = this.selState()
    this.record()
    let any = false
    for (const t of hosts) {
      const x = document.createRange()
      x.selectNodeContents(t)
      if (t.contains(r.startContainer)) x.setStart(r.startContainer, r.startOffset)
      if (t.contains(r.endContainer)) x.setEnd(r.endContainer, r.endOffset)
      if (x.collapsed || !x.toString()) continue
      const w = document.createElement(k === 'h' ? 'mark' : 'span')
      w.setAttribute(k === 'h' ? 'data-hl' : 'data-fg', v)
      w.append(x.extractContents())
      x.insertNode(w)
      const b = this.get(t.closest('.bw-b')?.dataset.id)
      if (!b) continue
      if (t.classList.contains('bw-cell')) b.rows[+t.dataset.r][+t.dataset.c] = this.cellText(t)
      else if (t.classList.contains('bw-co-title')) b.title = htmlToInline(t).replace(/\n/g, ' ')
      else b.text = htmlToInline(t)
      any = true
    }
    this.render()
    this.restoreSel(st)
    if (any) this.changed()
    return any
  }
  // the colour of the selection's start, as {c, h} (for the colour menu, and ⌘⇧H toggling)
  selColor() {
    const s = sel(), n = s.rangeCount && elOf(s.getRangeAt(0).startContainer)
    // a selection starting at a text node's very end begins in what follows
    return { c: n?.closest?.('[data-fg]')?.dataset.fg || '', h: n?.closest?.('[data-hl]')?.dataset.hl || '' }
  }
  toggleHighlight() { return this.applyColor('h', this.selColor().h === 'yellow' ? '' : 'yellow') }

  inlineCode(t) {
    const s = sel()
    if (!s.rangeCount) return
    const r = s.getRangeAt(0)
    if (!t.contains(r.commonAncestorContainer)) return
    const start = caretOffset(t), end = caretOffset(t, true)
    let n = r.commonAncestorContainer
    while (n && n !== t && n.nodeName !== 'CODE') n = n.parentNode
    this.record()
    if (n && n !== t) n.replaceWith(document.createTextNode(n.textContent))
    else {
      if (r.collapsed) return
      const code = h('code', null, r.toString())
      r.deleteContents()
      r.insertNode(code)
    }
    this.sync(t)
    t.innerHTML = inlineToHtml(htmlToInline(t)) || '<br>'
    setCaret(t, end > start ? end : start)
  }

  // Small in-app URL box at the caret (instead of the browser's prompt()). Resolves the text, or null.
  askUrl(rect) {
    return new Promise(res => {
      const box = h('div', 'menu bw-url-pop'), inp = h('input')
      inp.type = 'text'; inp.placeholder = 'Paste or type a link…'; inp.setAttribute('aria-label', 'Link URL')
      box.append(inp)
      document.body.append(box)
      const w = box.offsetWidth, hgt = box.offsetHeight
      box.style.left = Math.max(8, Math.min(rect.left, innerWidth - w - 8)) + 'px'
      box.style.top = (rect.bottom + 6 + hgt > innerHeight - 8 ? Math.max(8, rect.top - hgt - 6) : rect.bottom + 6) + 'px'
      let done = false
      const finish = v => { if (done) return; done = true; box.remove(); document.removeEventListener('pointerdown', outside, true); res(v) }
      const outside = e => { if (!box.contains(e.target)) finish(null) }
      inp.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); finish(inp.value.trim() || null) }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null) }
      })
      inp.addEventListener('blur', () => setTimeout(() => finish(null), 0))
      document.addEventListener('pointerdown', outside, true)
      inp.focus()
    })
  }

  async link(t) {
    const s = sel()
    if (!s.rangeCount) return
    const r = s.getRangeAt(0)
    if (!t.contains(r.commonAncestorContainer)) return
    let a = r.startContainer
    while (a && a !== t && a.nodeName !== 'A') a = a.parentNode
    if (a && a !== t) {
      const off = caretOffset(t)
      this.record()
      a.replaceWith(...a.childNodes)
      this.sync(t)
      setCaret(t, off)
      return
    }
    const saved = r.cloneRange(), host = t.isContentEditable && t.matches('.bw-cell, .bw-co-title') ? t : this.root
    const rc = r.getBoundingClientRect(), at = rc.width || rc.height ? rc : t.getBoundingClientRect()
    let url = (await this.askUrl(at)) || ''
    if (!url) { host.focus({ preventScroll: true }); s.removeAllRanges(); s.addRange(saved); return }
    if (!/^([a-z][a-z0-9+.-]*:|[/#.?])/i.test(url)) url = (/^[^\s@]+@[^\s@]+$/.test(url) ? 'mailto:' : 'https://') + url
    host.focus({ preventScroll: true })
    s.removeAllRanges()
    s.addRange(saved)
    if (!sanitizeHref(url)) return
    this.record()
    if (saved.collapsed) {
      const el = h('a', null, url)
      el.href = url
      saved.insertNode(el)
      setCaret(t, caretOffset(t) + url.length)
    } else this.exec('createLink', url)
    this.sync(t)
  }

  keyText(e, { b, i, t }) {
    if (this.keyFormat(e, t)) return
    const mod = e.metaKey || e.ctrlKey, coll = collapsed()
    // an embed is one unit: the arrows step over it, Backspace and Delete remove it whole
    if (coll && !mod && !e.altKey && !e.shiftKey && /^(Backspace|Delete|ArrowLeft|ArrowRight)$/.test(e.key) && t.querySelector('.md-embed, .md-chip')) {
      const off = caretOffset(t), back = e.key === 'Backspace' || e.key === 'ArrowLeft', at = back ? off - 1 : off
      if (at >= 0 && this.embedAt(t, at)) {
        e.preventDefault()
        if (e.key.startsWith('Arrow')) return setCaret(t, back ? at : at + 1)
        this.record()
        b.text = cutInline(b.text, at, at + 1)
        fillText(t, b.text)
        setCaret(t, at)
        return this.changed()
      }
    }
    if (e.key === 'Backspace' && coll && !e.shiftKey && caretOffset(t) === 0) { e.preventDefault(); this.record(); return this.backspace(b, i) }
    if (e.key === 'Delete' && coll && !e.shiftKey && caretOffset(t) >= plainLen(t)) { e.preventDefault(); this.record(); return this.del(b, i, t) }
    if (mod && e.key === 'Enter') {
      e.preventDefault()
      const off = caretOffset(t)
      this.record()
      if (b.type === 'todo') b.checked = !b.checked
      else { b.type = 'todo'; b.checked = false }
      this.render({ id: b.id, at: off })
      return this.changed()
    }
    if (e.altKey || mod) return
    switch (e.key) {
      case 'Enter':
        if (e.shiftKey) { if (/^h|toggle/.test(b.type)) e.preventDefault(); return }
        e.preventDefault()
        this.record()
        return this.enter(b, i, t)
      case 'Tab': {
        e.preventDefault()
        const off = caretOffset(t), end = caretOffset(t, true)
        this.record()
        if (this.shift(i, e.shiftKey ? -1 : 1)) {
          this.render()
          const nt = this.textEl(this.idx(b))
          this.root.focus({ preventScroll: true })
          sel().setBaseAndExtent(...posAt(nt, off), ...posAt(nt, end))
          this.changed()
        }
        return
      }
      case 'ArrowUp': case 'ArrowDown': {
        // native movement between text blocks; step into code, tables and rules ourselves
        if (e.shiftKey || !coll) return
        const up = e.key === 'ArrowUp'
        if (!onEdgeLine(t, up)) return
        if (up && b.type === 'callout') { e.preventDefault(); return this.focusTitle(b.id) }
        const j = up ? this.prevVisible(i) : this.nextVisible(i)
        if (j < 0 || TEXT.has(this.blocks[j].type)) return
        e.preventDefault()
        return this.focusIdx(j, up ? 'end' : 'start')
      }
      case 'ArrowLeft': case 'ArrowRight': {
        if (e.shiftKey || !coll) return
        const left = e.key === 'ArrowLeft'
        if (left ? caretOffset(t) !== 0 : caretOffset(t) < plainLen(t)) return
        if (left && b.type === 'callout') { e.preventDefault(); return this.focusTitle(b.id) }
        const j = left ? this.prevVisible(i) : this.nextVisible(i)
        if (j < 0) return
        e.preventDefault()
        this.focusIdx(j, left ? 'end' : 'start')
      }
    }
  }

  enter(b, i, t) {
    const plain = t.textContent.replace(/ /g, ' ').trim()
    let m
    if (b.type === 'p' && (m = /^```([\w+#.-]*)$/.exec(plain))) {
      Object.assign(b, { type: 'code', lang: m[1], text: '' })
      this.render({ id: b.id, at: 'start' })
      return this.changed()
    }
    // $$ and Enter: a math block (a paragraph that is just $$x$$: one holding x)
    const md = b.type === 'p' && htmlToInline(t).trim(), dm = md && md.startsWith('$$') && (md === '$$' || mathAt(md, 0))
    if (dm && (dm === true || (dm.display && dm.end === md.length))) {
      Object.assign(b, { type: 'math', text: dm === true ? '' : dm.tex.trim() })
      this.render({ id: b.id, at: 'end' })
      return this.changed()
    }
    if (b.type === 'p' && /^\|(?:[^|]*\|)+$/.test(plain)) {
      const bare = /^\|+$/.test(plain), n = bare ? Math.max(1, plain.length - 1) : plain.slice(1, -1).split('|').length
      const head = bare ? Array(n).fill('') : plain.slice(1, -1).split('|').map(x => escapeInline(x.trim()))
      Object.assign(b, { type: 'table', text: '', rows: [head, Array(n).fill('')], align: Array(n).fill(null) })
      this.render({ id: b.id, at: { r: bare ? 0 : 1, c: 0 } })
      return this.changed()
    }
    const empty = !plain && !t.querySelector('img')
    if (empty && (LIST.has(b.type) || b.type === 'quote' || b.type === 'toggle' || b.type === 'callout')) {
      if (!(LIST.has(b.type) && this.shift(i, -1))) { this.unnest(i); toPara(b) }
      this.render({ id: b.id, at: 0 })
      return this.changed()
    }
    const s = sel()
    // Enter on an empty last line of a quote or callout leaves it for a new paragraph
    if ((b.type === 'quote' || b.type === 'callout') && collapsed() && caretOffset(t) >= lenOf(b.text) && b.text.endsWith('\n')) {
      b.text = b.text.slice(0, -1)
      const nb = mk('p', '', b.indent)
      this.blocks.splice(this.subtreeEnd(i), 0, nb)
      this.render({ id: nb.id, at: 'start' })
      return this.changed()
    }
    if (s.rangeCount && !s.getRangeAt(0).collapsed) s.getRangeAt(0).deleteContents()
    if (!empty && caretOffset(t) === 0) {
      const nb = mk(LIST.has(b.type) ? b.type : 'p', '', b.indent)
      b.text = htmlToInline(t)
      this.blocks.splice(i, 0, nb)
      this.render({ id: b.id, at: 0 })
      return this.changed()
    }
    const r = document.createRange()
    r.selectNodeContents(t)
    const cur = s.getRangeAt(0)
    r.setStart(cur.startContainer, cur.startOffset)
    const tail = h('div')
    tail.append(r.extractContents())
    b.text = htmlToInline(t)
    const rest = htmlToInline(tail), hasKids = this.blocks[i + 1]?.indent > b.indent
    let type = LIST.has(b.type) ? b.type : 'p', indent = b.indent, at = i + 1
    if (b.type === 'toggle') {
      if (b.open) indent++
      else { type = 'toggle'; at = this.subtreeEnd(i) }
    } else if (hasKids) indent++
    const nb = mk(type, rest, indent)
    if (type === 'toggle') nb.open = false
    this.blocks.splice(at, 0, nb)
    this.render({ id: nb.id, at: 'start' })
    this.changed()
  }

  backspace(b, i) {
    if (b.type !== 'p') {
      this.unnest(i)
      toPara(b)
      this.render({ id: b.id, at: 0 })
      return this.changed()
    }
    if (b.indent > 0 && this.shift(i, -1)) {
      this.render({ id: b.id, at: 0 })
      return this.changed()
    }
    const pi = this.prevVisible(i)
    if (pi < 0) return
    const p = this.blocks[pi]
    if (TEXT.has(p.type)) {
      const at = lenOf(p.text)
      if (p.type === 'callout' && p.fold === '-') p.fold = '+'
      p.text = joinInline(p.text, b.text)
      this.blocks.splice(i, 1)
      this.render({ id: p.id, at })
    } else if (p.type === 'hr') {
      this.blocks.splice(pi, 1)
      this.render({ id: b.id, at: 0 })
    } else {
      if (!b.text) this.blocks.splice(i, 1)
      this.render({ id: p.id, at: 'end' })
      if (b.text) return
    }
    this.changed()
  }

  del(b, i, t) {
    const ni = this.nextVisible(i)
    if (ni < 0) return
    const n = this.blocks[ni], at = plainLen(t)
    if (TEXT.has(n.type)) b.text = joinInline(b.text, n.text)
    else if (n.type !== 'hr') return
    this.blocks.splice(ni, 1)
    this.render({ id: b.id, at })
    this.changed()
  }

  keyCode(e, { b, i, t }) {
    const mod = e.metaKey || e.ctrlKey
    if (e.key === 'Tab' && !mod) {
      e.preventDefault()
      const v = t.value, s0 = t.selectionStart, e0 = t.selectionEnd, multi = v.slice(s0, e0).includes('\n')
      if (!e.shiftKey && !multi) { this.record(); t.setRangeText('  ', s0, e0, 'end') } else {
        // indent / outdent every selected line (a selection ending at a line start leaves that line alone)
        const ls = v.lastIndexOf('\n', s0 - 1) + 1, le = e0 > s0 && v[e0 - 1] === '\n' ? e0 - 1 : e0
        let end = v.indexOf('\n', le)
        if (end < 0) end = v.length
        const old = v.slice(ls, end), lines = old.split('\n')
        const out = lines.map(l => e.shiftKey ? l.replace(/^(?: {1,2}|\t)/, '') : l ? '  ' + l : l)
        const neu = out.join('\n')
        if (neu === old) return
        this.record()
        t.setRangeText(neu, ls, end)
        t.setSelectionRange(Math.max(ls, s0 + out[0].length - lines[0].length), Math.max(ls, e0 + neu.length - old.length))
      }
      t.dispatchEvent(new Event('input', { bubbles: true }))
    } else if (e.key === 'Escape' || (mod && e.key === 'Enter')) {
      e.preventDefault()
      const n = this.after(i)
      this.render({ id: this.blocks[n].id, at: 'start' })
    } else if (e.key === 'Backspace' && !t.value) {
      e.preventDefault()
      this.record()
      Object.assign(b, { type: 'p', text: '' })
      delete b.lang
      this.render({ id: b.id, at: 0 })
      this.changed()
    } else if ((e.key === 'ArrowUp' || e.key === 'ArrowLeft') && t.selectionStart === 0 && t.selectionEnd === 0 && !e.shiftKey) {
      const j = this.prevVisible(i)
      if (j >= 0) { e.preventDefault(); this.focusIdx(j, 'end') }
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowRight') && t.selectionStart === t.value.length && !e.shiftKey) {
      const n = this.nextVisible(i)
      if (n >= 0) { e.preventDefault(); this.focusIdx(n, 'start') }
    }
  }

  keyCell(e, { b, i, t }) {
    if (t.classList.contains('bw-fx-edit') ? this.fxKey(e, t) : this.keyFormat(e, t)) return
    const r = +t.dataset.r, c = +t.dataset.c, nr = b.rows.length, nc = b.rows[0].length
    // the table menu, and its row shortcuts (⌘⇧↑ / ⌘⇧↓, Ctrl+Shift elsewhere: insert a row above / below)
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey)) {
      e.preventDefault()
      this.tmKey = Date.now()
      return this.openTableMenu(b, { at: { r, c }, kb: true })
    }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.shiftKey && !e.altKey && (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) {
      const act = e.key === 'ArrowUp' ? 'rowAbove' : 'rowBelow'
      e.preventDefault()
      if (tableCan(b, act, { r, c })) this.tableAct(b, act, { r, c })
      return
    }
    const go = (rr, cc) => this.focus(b.id, { r: rr, c: cc })
    const addRow = () => { this.record(); b.rows.push(Array(nc).fill('')); this.render(); this.changed() }
    if (e.key === 'Tab') {
      e.preventDefault()
      if (e.shiftKey) {
        if (c > 0) go(r, c - 1); else if (r > 0) go(r - 1, nc - 1); else this.focusIdx(this.prevVisible(i), 'end')
      } else if (c < nc - 1) go(r, c + 1)
      else { if (r === nr - 1) addRow(); go(r + 1, 0) }
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (e.shiftKey || e.metaKey || e.ctrlKey) return
      if (r === nr - 1) addRow()
      go(r + 1, c)
    } else if (e.key === 'ArrowUp' && !e.shiftKey && onEdgeLine(t, true)) {
      e.preventDefault()
      if (r > 0) go(r - 1, c); else this.focusIdx(this.prevVisible(i), 'end')
    } else if (e.key === 'ArrowDown' && !e.shiftKey && onEdgeLine(t, false)) {
      e.preventDefault()
      if (r < nr - 1) go(r + 1, c)
      else {
        const n = this.nextVisible(i)
        if (n >= 0) this.focusIdx(n, 'start')
        else { this.record(); const j = this.after(i); this.render({ id: this.blocks[j].id, at: 'start' }); this.changed() }
      }
    }
  }

  // keys in a callout's title: one line; Enter / ArrowDown go to the body
  keyTitle(e, { b, i, t }) {
    if (this.keyFormat(e, t)) return
    const k = e.key, coll = collapsed()
    const toBody = () => this.calloutOpen(b) ? this.focus(b.id, 'start') : this.focusIdx(this.nextVisible(i), 'start')
    if (k === 'Enter' || k === 'Escape') { e.preventDefault(); if (!e.shiftKey || k === 'Escape') toBody() }
    else if (k === 'ArrowDown' && !e.shiftKey) { e.preventDefault(); toBody() }
    else if (k === 'ArrowUp' && !e.shiftKey) { e.preventDefault(); this.focusIdx(this.prevVisible(i), 'end') }
    else if (k === 'ArrowRight' && coll && !e.shiftKey && caretOffset(t) >= plainLen(t) && this.calloutOpen(b)) { e.preventDefault(); this.focus(b.id, 'start') }
    else if (k === 'ArrowLeft' && coll && !e.shiftKey && caretOffset(t) === 0) { e.preventDefault(); this.focusIdx(this.prevVisible(i), 'end') }
  }

  keyHr(e, { i }) {
    const k = e.key
    if (k === 'Backspace' || k === 'Delete') {
      e.preventDefault()
      this.record()
      const p = this.prevVisible(i), n = this.nextVisible(i)
      const target = p >= 0 ? [this.blocks[p].id, 'end'] : n >= 0 ? [this.blocks[n].id, 'start'] : null
      this.blocks.splice(i, 1)
      if (!this.blocks.length) this.blocks.push(mk('p'))
      this.render(target ? { id: target[0], at: target[1] } : { id: this.blocks[0].id })
      this.changed()
    } else if (k === 'Enter') {
      e.preventDefault()
      this.record()
      const nb = mk('p', '', this.blocks[i].indent)
      this.blocks.splice(i + 1, 0, nb)
      this.render({ id: nb.id })
      this.changed()
    } else if (k === 'ArrowUp' || k === 'ArrowLeft') {
      e.preventDefault()
      this.focusIdx(this.prevVisible(i), 'end')
    } else if (k === 'ArrowDown' || k === 'ArrowRight') {
      e.preventDefault()
      this.focusIdx(this.nextVisible(i), 'start')
    }
  }

  // ------------------------------------------------------ clipboard, drag
  // markdown of a cross-block selection, clipped to the selected text
  selMarkdown(R) {
    if (!R || R.native || R.collapsed) return null
    const out = []
    for (let k = R.s.i; k <= R.e.i; k++) {
      const b = cloneBlocks([this.blocks[k]])[0]
      if (TEXT.has(b.type)) {
        const from = k === R.s.i ? R.s.off ?? 0 : 0, to = k === R.e.i ? R.e.off : null
        if (from || to != null) b.text = sliceInline(b.text, from, to)
      }
      out.push(b)
    }
    const min = Math.min(...out.map(b => b.indent))
    for (const b of out) b.indent -= min
    return serialize(out)
  }
  // markdown of a selection inside one block's text that covers an embed (the card's text is not content)
  embedSelMarkdown(R) {
    if (!R || !R.native || R.collapsed || R.cross || R.s.off == null) return null
    const rg = sel().getRangeAt(0), t = this.textEl(R.s.i)
    if (!t || ![...t.querySelectorAll('.md-embed, .md-math, .md-chip')].some(x => rg.intersectsNode(x))) return null
    return sliceInline(this.blocks[R.s.i].text, R.s.off, R.e.off)
  }
  oncopy(e) {
    const R0 = this.selRange(), m0 = this.embedSelMarkdown(R0)
    if (m0 != null) { e.preventDefault(); return e.clipboardData.setData('text/plain', m0) }
    const md = this.selMarkdown(this.selRange())
    if (md == null) return
    e.preventDefault()
    e.clipboardData.setData('text/plain', md)
  }
  oncut(e) {
    if (this.ro) return
    const R = this.selRange(), md = this.embedSelMarkdown(R) ?? this.selMarkdown(R)
    if (md == null) return
    e.preventDefault()
    e.clipboardData.setData('text/plain', md)
    this.replaceSel(R, 'delete')
  }
  ondragstart(e) { if (!this.ro) e.preventDefault() }
  // files dragged in from the system: the caret shows where they will go
  ondragover(e) {
    if (!hasFiles(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = this.canUpload ? 'copy' : 'none'
    if (!this.canUpload) return
    this.root.classList.add('bw-drop')
    const p = caretFromPoint(e.clientX, e.clientY)
    if (p && this.root.contains(p[0]) && elOf(p[0]).closest('.bw-t') && !elOf(p[0]).closest('.md-embed')) {
      if (document.activeElement !== this.root) this.root.focus({ preventScroll: true })
      sel().setBaseAndExtent(p[0], p[1], p[0], p[1])
    }
  }
  ondragleave(e) { if (!this.root.contains(e.relatedTarget)) this.root.classList.remove('bw-drop') }
  ondrop(e) {
    this.root.classList.remove('bw-drop')
    if (hasFiles(e)) {
      e.preventDefault()
      e.stopPropagation()
      if (this.canUpload) this.uploadFiles([...e.dataTransfer.files], this.anchorAtPoint(e.clientX, e.clientY))
      return
    }
    if (!this.ro) e.preventDefault()
  }

  onpaste(e) {
    if (this.ro) return
    const a = document.activeElement
    if (a?.matches?.('textarea, input')) return // native; recorded via beforeinput
    const cell = a?.matches?.('.bw-cell, .bw-co-title') && this.root.contains(a) ? a : null
    const R = !cell && this.selRange()
    if (!cell && !R) return
    e.preventDefault()
    const text = (e.clipboardData?.getData('text/plain') || '').replace(/\r\n?/g, '\n')
    // files (a screenshot, files copied in the Finder): uploaded, unless the clipboard is really text
    const fl = [...(e.clipboardData?.files || [])]
    if (fl.length && (!text.trim() || fl.every(f => text.includes(f.name)))) return this.uploadFiles(fl, this.anchorAtSel(), true)
    if (!text) return
    this.record()
    this.slash?.close()
    this.mention?.close()
    if (R && !R.native) {
      if (R.collapsed && R.s.off == null) return
      this.render(R.collapsed ? { id: this.blocks[R.s.i].id, at: R.s.off } : this.deleteRange(R))
    }
    const t = cell || this.textCtx()?.t
    if (!t) return this.changed()
    const s = sel(), r = s.rangeCount ? s.getRangeAt(0) : null
    if (r && !r.collapsed && /^(https?:\/\/|mailto:)\S+$/i.test(text.trim())) {
      this.exec('createLink', text.trim())
      return this.sync(t)
    }
    // exactly one [[link]] or ![[embed]] (a copied synced block, say): pasted as that, not as text
    if (/^!?\[\[[^[\]\n]+\]\]$/.test(text.trim())) {
      this.exec('insertHTML', inlineToHtml(text.trim()))
      return this.sync(t)
    }
    if (cell || !text.trim().includes('\n')) {
      this.exec('insertText', text.replace(/\s*\n\s*/g, ' '))
      return this.sync(t)
    }
    this.pasteBlocks(t, text)
  }

  pasteBlocks(t, text) {
    const b = this.get(t.closest('.bw-b').dataset.id)
    const s = sel()
    if (s.rangeCount) s.getRangeAt(0).deleteContents()
    const items = parse(text)
    if (!items.length) return this.changed()
    const rg = document.createRange()
    rg.selectNodeContents(t)
    if (s.rangeCount) rg.setStart(s.getRangeAt(0).startContainer, s.getRangeAt(0).startOffset)
    const tail = h('div')
    tail.append(rg.extractContents())
    const after = htmlToInline(tail)
    b.text = htmlToInline(t)
    for (const x of items) x.indent += b.indent
    let at = this.idx(b) + 1, last = b
    if (items[0].type === 'p' && items[0].text) b.text = joinInline(b.text, items.shift().text)
    else if (b.type === 'p' && !b.text) { this.blocks.splice(at - 1, 1); at-- }
    this.blocks.splice(at, 0, ...items)
    if (items.length) last = items.at(-1)
    let pos = 'end'
    if (after) {
      if (TEXT.has(last.type)) { pos = lenOf(last.text); last.text = joinInline(last.text, after) } else {
        const nb = mk('p', after, last.indent)
        this.blocks.splice(this.idx(last) + 1, 0, nb)
        last = nb
        pos = 0
      }
    }
    if (!this.blocks.length) this.blocks.push(last = mk('p'))
    this.render({ id: last.id, at: pos })
    this.changed()
  }

  // --------------------------------------------------------------- mouse
  onmousedown(e) {
    // a formula opens into its source where it was clicked
    const mx = !this.ro && e.button === 0 && e.target.closest?.('.md-math')
    if (mx && this.root.contains(mx)) { e.preventDefault(); return this.openMath(mx, 'end') }
    // keep focus in the table cell when using the table menu
    if (!this.ro && e.button === 2 && e.target.closest?.('.bw-cell') && this.root.contains(e.target) && !e.shiftKey) e.preventDefault()
    if (e.target.closest?.('.bw-tmenu-btn, .bw-tadd, .bw-tog, .bw-co-icon, .bw-co-fold, .bw-emb-btn, .bw-upl-x, .bw-code-btn, .bw-code-lang')) e.preventDefault()
    // buttons in an embedded base (view tabs, toolbar, headers): no caret in the page around them, which on
    // phones would bring up the keyboard (the base redraws, the tapped button goes and the caret stays)
    if (baseChrome(e.target) && e.target.closest('button, [role="button"], [role="tab"]')) e.preventDefault()
  }

  onclick(e) {
    const tgt = e.target
    // a click that opened a formula: the caret goes to its end (the click landed on the result, not the source)
    const fxo = this.fxOpened
    this.fxOpened = null
    if (fxo && fxo === this.fxCell && fxo.contains(tgt) && collapsed()) setCaret(fxo, plainLen(fxo))
    const emb = tgt.closest?.('.bw-emb')
    if (emb && this.root.contains(emb) && !tgt.closest('a[href], a[data-wikilink]')) return this.embedClick(e, emb)
    // links: clicks and hover belong to the links module
    if (tgt.closest?.('a[href], a[data-wikilink], .md-embed, .md-chip')) return
    const hint = tgt.closest?.('.bw-hint')
    if (hint && !this.ro) {
      this.record()
      const tb = this.get(hint.dataset.for), nb = mk('p', '', tb.indent + 1)
      this.blocks.splice(this.idx(tb) + 1, 0, nb)
      this.render({ id: nb.id })
      return this.changed()
    }
    const c = this.ctx(e)
    const cb = (c?.b.type === 'code' || c?.b.type === 'math') && tgt.closest('.bw-code-btn, button.bw-code-lang')
    if (cb) return this.codeAct(c.b, c.w, cb)
    if (c?.b.type === 'toggle' && tgt.closest('.bw-tog')) {
      const st = this.selState()
      this.record()
      c.b.open = !c.b.open
      this.render()
      // keep the caret, unless it was inside the part that just collapsed
      if (st && !this.ro) {
        const id = st.id ?? st.f?.id, el = id && this.els.get(id)
        if (el && !el.hidden) this.restoreSel(st); else this.focus(c.b.id, 'end')
      }
      if (!this.ro) this.changed()
      return
    }
    if (c?.b.type === 'callout') {
      if (tgt.closest('.bw-co-fold')) return this.toggleCallout(c.b)
      const ic = tgt.closest('.bw-co-icon')
      if (ic && !this.ro) return this.kmenu ? this.kmenu() : this.openKinds(c.b, ic)
    }
    if (c?.b.type === 'table' && tgt.closest('.bw-tmenu-btn') && !this.ro) return this.openTableMenu(c.b, { kb: e.detail === 0 })
    if (c?.b.type === 'table' && tgt.closest('.bw-tadd') && !this.ro) return this.tableAdd(c.b, tgt.closest('.bw-tadd'))
    // Clicking a diagram edits its source. A dashboard has nothing to edit: its tables are just read and selected.
    if (((c?.b.type === 'code' && c.b.lang === 'mermaid') || c?.b.type === 'math') && tgt.closest('.bw-diagram') && !this.ro) return this.focus(c.b.id, 'end')
    if (tgt === this.root && !this.ro) {
      const last = this.blocks.at(-1), el = this.els.get(last.id)
      if (el && e.clientY < el.getBoundingClientRect().bottom) return
      if (!collapsed()) return
      if (last.type === 'p' && !last.text && !last.indent) return this.focus(last.id)
      this.record()
      const nb = mk('p')
      this.blocks.push(nb)
      this.render({ id: nb.id })
      this.changed()
    }
  }

  onchange(e) {
    const c = this.ctx(e)
    if (!c || this.ro || !e.target.classList.contains('bw-check')) return
    this.record()
    c.b.checked = e.target.checked
    c.w.classList.toggle('bw-done', c.b.checked)
    this.changed()
  }

  // A table menu action (tables.js editTable) at cell `at`: the menu's cell, else the caret's, else the
  // last. One undo step. The re-render rebuilds the page and focuses a cell, which would scroll it: the
  // table stays at the same spot on screen instead.
  // where a change made from a menu or button puts the caret: there, unless that would raise the keyboard on a
  // touch screen that doesn't have it up (the user wasn't typing)
  softFocus(f) { return !coarse() || isTextField(document.activeElement) ? f : null }
  tableAct(b, act, at = this.tableCol(b)) {
    if (act === 'delTable') return this.deleteTable(b)
    const sc = scrollParent(this.root), top0 = this.els.get(b.id)?.getBoundingClientRect().top
    this.record()
    const to = editTable(this.blocks, b, act, at)
    if (!to) { this.pending = null; return }
    this.lastCell = { id: b.id, ...to }
    this.render(this.softFocus({ id: b.id, at: to }))
    const t = this.els.get(b.id)
    if (sc && t && top0 != null) sc.scrollTop += t.getBoundingClientRect().top - top0
    this.changed()
  }
  // Delete table: asks first (opts.confirm, the app's dialog), then removes the block; undo brings it back.
  async deleteTable(b) {
    const st = this.selState(), sc = scrollParent(this.root)
    if (this.confirm) {
      const nr = b.rows.length - 1, nc = b.rows[0]?.length || 0
      const size = `${nr} row${nr === 1 ? '' : 's'} and ${nc} column${nc === 1 ? '' : 's'}`
      const ok = await this.confirm({ title: 'Delete this table?', body: `The table and its ${size} are removed from the page. You can undo this with ${MOD_K}Z.`, ok: 'Delete table', danger: true })
      if (!ok) return this.restoreSel(st)
    }
    const i = this.idx(b)
    if (this.ro || i < 0 || this.blocks[i].type !== 'table') return
    const top = sc?.scrollTop, p = this.prevVisible(i), n = this.nextVisible(i)
    const target = p >= 0 ? [this.blocks[p].id, 'end'] : n >= 0 ? [this.blocks[n].id, 'start'] : null
    this.record()
    this.blocks.splice(i, 1)
    if (!this.blocks.length) this.blocks.push(mk('p'))
    if (this.lastCell?.id === b.id) this.lastCell = null
    this.render(this.softFocus(target ? { id: target[0], at: target[1] } : { id: this.blocks[0].id }))
    if (sc && top != null) sc.scrollTop = top
    this.changed()
  }

  // ---- the table menu: the ⋯ handle above the table's top-right corner, a right-click on a cell, or the
  // context menu key / Shift+F10 in a cell. Like the Format menu, the caret stays where it is and keys are
  // read while the menu is open (arrows, Home/End, Enter, → into Format, Esc). Rows and columns act on
  // `at`: the clicked cell, else the caret's, else the last focused one. `point` opens it at the pointer.
  openTableMenu(b, { point = null, at = null, kb = false, active: want = null } = {}) {
    const open = this.tmenu || this.fmenu
    if (open) { open.close(); if (open.id === b.id && !point && !kb && !want) return }
    const id = b.id
    at = at || this.tableCol(b)
    this.lastCell = { id, r: at.r, c: at.c }
    const anchor = point ? () => point : () => this.els.get(id)?.querySelector('.bw-tmenu-btn')?.getBoundingClientRect()
    const menu = h('div', 'menu bw-tmenu')
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', 'Table')
    let items = [], active = -1
    const cellEl = () => this.els.get(id)?.querySelector(`.bw-cell[data-r="${at.r}"][data-c="${at.c}"]`)
    const fill = () => {
      const t = this.get(id)
      if (!t || t.type !== 'table') return close()
      at = { r: Math.min(at.r, t.rows.length - 1), c: Math.min(at.c, t.rows[0].length - 1) }
      const { r, c } = at, head = String(inlineToText(t.rows[0]?.[c] ?? '')).trim()
      const lab = h('div', 'bw-tm-head')
      lab.append(h('b', null, 'Column ' + colName(c)), document.createTextNode((head ? ' · ' + head : '') + (r ? ', row ' + (r + 1) : ', header row')))
      lab.title = lab.textContent
      menu.textContent = ''
      menu.append(lab)
      items = []
      const sp = fmtSpec(t.fmt?.[c]), wd = widthOf(t)
      const item = ({ label, icon, act, key, why, role = 'menuitem', on, cls, sub, run }) => {
        const x = h('div', 'menu-item bw-tm-i' + (cls ? ' ' + cls : ''))
        x.setAttribute('role', role)
        if (on != null) x.setAttribute('aria-checked', String(on))
        const ok = !act || tableCan(t, act, at)
        if (!ok) { x.setAttribute('aria-disabled', 'true'); if (why) x.title = why }
        x.append(Object.assign(h('span', 'bw-tm-ic'), { innerHTML: icon || '' }), h('span', 'bw-tm-l', label))
        if (sub) { x.setAttribute('aria-haspopup', 'menu'); x.append(h('span', 'bw-tm-v', sub), Object.assign(h('span', 'bw-tm-ic bw-tm-sub'), { innerHTML: TM_IC.next })) }
        if (key) { x.append(h('kbd', 'bw-tm-k', key[0])); x.setAttribute('aria-keyshortcuts', key[1]) }
        if (on != null) x.append(Object.assign(h('span', 'dd-check'), { innerHTML: on ? CHECK : '' }))
        x.bwAct = act || null
        x.bwRun = ok ? run || (() => { close(); this.tableAct(this.get(id), act, at) }) : null
        items.push(x)
        menu.append(x)
        return x
      }
      const hr = () => menu.append(h('hr'))
      item({ label: 'Insert row above', icon: TM_IC.rowAbove, act: 'rowAbove', key: ROW_KEYS.up, why: 'The header stays the first row' })
      item({ label: 'Insert row below', icon: TM_IC.rowBelow, act: 'rowBelow', key: ROW_KEYS.down })
      item({ label: r ? 'Delete row ' + (r + 1) : 'Delete header row', icon: TM_IC.delRow, act: 'delRow', why: 'A table keeps at least one row. Use Delete table.' })
      hr()
      item({ label: 'Insert column left', icon: TM_IC.colLeft, act: 'colLeft' })
      item({ label: 'Insert column right', icon: TM_IC.colRight, act: 'colRight' })
      item({ label: 'Move column left', icon: TM_IC.moveLeft, act: 'moveLeft', why: 'Already the first column' })
      item({ label: 'Move column right', icon: TM_IC.moveRight, act: 'moveRight', why: 'Already the last column' })
      item({ label: 'Delete column ' + colName(c) + (head ? ' · ' + head : ''), icon: TM_IC.delCol, act: 'delCol', why: 'A table keeps at least one column. Use Delete table.' })
      hr()
      const fmtName = !sp ? 'Auto' : sp.kind === 'num' ? 'Number' : sp.kind === 'pct' ? 'Percent' : sp.cur
      item({ label: 'Format', icon: TM_IC.format, sub: fmtName, cls: 'bw-tm-fmt', run: () => toFormat() })
      hr()
      menu.append(h('div', 'bw-tm-label', 'Width'))
      for (const [w, label, icon] of [['fit', 'Fit to content', TM_IC.fit], ['full', 'Full width', TM_IC.full], ['extra', 'Extra wide', TM_IC.extra]])
        item({ label, icon, act: w, role: 'menuitemradio', on: wd === w, run: wd === w ? () => close(true) : null })
      hr()
      item({ label: 'Delete table', icon: TM_IC.trash, act: 'delTable', cls: 'danger' })
      if (active >= items.length) active = -1
      setActive(active)
    }
    const enabled = x => x.getAttribute('aria-disabled') !== 'true'
    // an active delete item (hover or keys) tints the cells it would remove
    const doomed = act => {
      const box = this.els.get(id)
      box?.querySelectorAll('.bw-cell-doomed').forEach(x => x.classList.remove('bw-cell-doomed'))
      const q = act === 'delRow' ? `.bw-cell[data-r="${at.r}"]` : act === 'delCol' ? `.bw-cell[data-c="${at.c}"]` : act === 'delTable' ? '.bw-cell' : null
      if (q) box?.querySelectorAll(q).forEach(x => x.classList.add('bw-cell-doomed'))
    }
    const setActive = n => {
      active = n; items.forEach((x, j) => x.classList.toggle('bw-active', j === n))
      doomed(items[n] && enabled(items[n]) ? items[n].bwAct : null)
    }
    const step = d => {
      for (let k = 1; k <= items.length; k++) {
        const j = ((active < 0 ? (d > 0 ? -1 : 0) : active) + d * k + items.length * 2) % items.length
        if (enabled(items[j])) return setActive(j)
      }
    }
    const run = x => { if (x?.bwRun && enabled(x)) x.bwRun() }
    // Format opens beside the menu: on hover (after a short pause), on click, or with → / Enter. `kb`
    // moves the keys into it; hover leaves them here until the pointer enters the submenu.
    let hoverT = 0
    const fmtItem = () => items.find(x => x.classList.contains('bw-tm-fmt'))
    const toFormat = (kb = true) => {
      clearTimeout(hoverT)
      const t = this.get(id)
      if (!t) return
      if (this.fmenu?.sub === menu) { if (kb) this.fmenu.takeKeys(); return }
      this.openFmtMenu(t, {
        parent: menu, c: at.c, kb,
        item: () => fmtItem()?.getBoundingClientRect(),
        back: () => setActive(items.indexOf(fmtItem())),
        changed: () => { const a = active; fill(); setActive(a) },
      })
    }
    const subClose = () => { clearTimeout(hoverT); if (this.fmenu?.sub === menu) this.fmenu.close() }
    const onKey = e => {
      if (e.isComposing) return
      if (this.fmenu?.sub === menu && this.fmenu.hasKeys()) return // the open Format submenu reads them
      const k = e.key
      if (k === 'Shift' || k === 'Control' || k === 'Alt' || k === 'Meta') return
      if (k === 'ArrowDown' || k === 'ArrowUp') { subClose(); step(k === 'ArrowDown' ? 1 : -1) }
      else if (k === 'Home' || k === 'End') { setActive(-1); step(k === 'Home' ? 1 : -1) }
      else if ((k === 'Enter' || k === ' ') && active >= 0) run(items[active])
      else if (k === 'ArrowRight' && items[active]?.classList.contains('bw-tm-fmt')) run(items[active])
      else if (k === 'Escape' || k === 'ContextMenu' || (k === 'F10' && e.shiftKey)) { if (k !== 'Escape') this.tmKey = Date.now(); close(true) }
      else return close()
      e.preventDefault(); e.stopPropagation()
    }
    const onDown = e => { if (!menu.contains(e.target) && !e.target.closest?.('.bw-tmenu-btn, .bw-fmt-menu')) close() }
    const onView = e => { if (menu.contains(e.target) || this.fmenu?.menu.contains(e.target)) return; if (point && !menu.classList.contains('as-sheet')) close(); else place() }
    const onResize = () => { if (!menu.classList.contains('as-sheet')) close() }
    const place = () => {
      const a = anchor()
      if (!a) return close()
      placeMenu(menu, a)
    }
    menu.addEventListener('mousedown', e => e.preventDefault())
    menu.addEventListener('pointermove', e => {
      const x = e.target.closest('.bw-tm-i')
      if (!x || !enabled(x) || items.indexOf(x) === active) return
      setActive(items.indexOf(x))
      clearTimeout(hoverT)
      // hovering Format opens it; hovering another item closes it (a pause, so a diagonal move to it survives)
      if (x.classList.contains('bw-tm-fmt')) hoverT = setTimeout(() => toFormat(false), 120)
      else if (this.fmenu?.sub === menu) hoverT = setTimeout(() => { if (!this.fmenu?.menu.matches(':hover')) subClose() }, 200)
    })
    menu.addEventListener('pointerleave', () => { clearTimeout(hoverT); if (this.fmenu?.sub !== menu) setActive(-1) })
    menu.addEventListener('click', e => { const x = e.target.closest('.bw-tm-i'); if (x?.classList.contains('bw-tm-fmt')) toFormat(true); else run(x) })
    const L = [[document, 'keydown', onKey, true], [document, 'mousedown', onDown, true], [window, 'resize', onResize], [window, 'scroll', onView, true]]
    for (const [t, n, f, cap] of L) t.addEventListener(n, f, !!cap)
    // without the caret in the table, the cell the menu acts on is outlined while it is open
    const mark = () => { const x = cellEl(); if (x && x !== document.activeElement) x.classList.add('bw-cell-target') }
    const close = (refocus = false) => {
      if (this.tmenu?.menu !== menu) return
      this.tmenu = null
      subClose()
      menu.remove()
      for (const [t, n, f, cap] of L) t.removeEventListener(n, f, !!cap)
      this.els.get(id)?.querySelectorAll('.bw-cell-target, .bw-cell-doomed').forEach(x => x.classList.remove('bw-cell-target', 'bw-cell-doomed'))
      if (!this.fmenu) this.els.get(id)?.querySelector('.bw-tmenu-btn')?.setAttribute('aria-expanded', 'false')
      // Esc goes back to the cell the menu was about
      if (refocus) { const x = cellEl(); if (x && !this.els.get(id)?.contains(document.activeElement)) this.focus(id, at) }
    }
    this.tmenu = { id, menu, close }
    document.body.append(menu)
    fill()
    if (want === 'fmt' || kb) setActive(Math.max(0, items.findIndex(x => want === 'fmt' ? x.classList.contains('bw-tm-fmt') : enabled(x))))
    place()
    this.els.get(id)?.querySelector('.bw-tmenu-btn')?.setAttribute('aria-expanded', 'true')
    mark()
  }
  // a right-click on a cell opens the table menu at the pointer. Shift+right-click (and a long press on
  // touch screens) keeps the browser's own menu. The caret and the selection stay when the cell already
  // has them; another cell gets the caret where it was clicked.
  oncontextmenu(e) {
    if (this.ro || e.shiftKey) return
    const td = e.target.closest?.('.bw-cell'), c = td && this.ctx(e)
    if (!c || c.b.type !== 'table' || e.pointerType === 'touch') return
    e.preventDefault()
    // the context menu key already opened (or closed) it: keyCell / the menu's keys
    if (Date.now() - (this.tmKey || 0) < 800) return
    if (document.activeElement !== td) {
      td.focus({ preventScroll: true })
      const p = !td.classList.contains('bw-fx') && (document.caretPositionFromPoint?.(e.clientX, e.clientY) || document.caretRangeFromPoint?.(e.clientX, e.clientY))
      const node = p && (p.offsetNode || p.startContainer), off = p && (p.offset ?? p.startOffset)
      if (node && td.contains(node)) sel().setBaseAndExtent(node, off, node, off); else setCaret(td, plainLen(td))
    }
    this.openTableMenu(c.b, { point: { x: e.clientX, y: e.clientY }, at: { r: +td.dataset.r, c: +td.dataset.c } })
  }

  // the column the table actions apply to: the caret's, else the last
  tableCol(b) {
    const nc = b.rows[0].length, cur = this.lastCell?.id === b.id ? this.lastCell : null
    return { r: cur ? Math.min(cur.r, b.rows.length - 1) : b.rows.length - 1, c: cur ? Math.min(cur.c, nc - 1) : nc - 1 }
  }
  // set column c's number format (an entry value like 'kr:0', or null for Auto); undoable
  setColFormat(b, c, v) {
    const f = [...(b.fmt || [])]
    f[c] = v
    const n = normFmt(f)
    if (JSON.stringify(n) === JSON.stringify(normFmt(b.fmt))) return
    const sc = scrollParent(this.root), top0 = this.els.get(b.id)?.getBoundingClientRect().top
    this.record()
    if (n) b.fmt = n; else delete b.fmt
    const { r } = this.tableCol(b)
    this.lastCell = { id: b.id, r, c }
    this.render({ id: b.id, at: { r, c } })
    const t = this.els.get(b.id)
    if (sc && t && top0 != null) sc.scrollTop += t.getBoundingClientRect().top - top0
    this.changed()
  }
  // The Format menu (table menu → Format): Auto, Number, Currency (kr), Currency (other…), Percent, and
  // Decimals. The caret stays in its cell (keys are read while the menu is open); a pick applies at once
  // and the menu stays open so a kind and its decimals can be chosen in one go. It opens where the table
  // menu was (`anchor` -> the handle's rect or a point); `back` (the back button, ← or Esc) reopens that.
  // With `parent` (the table menu) it is a submenu beside it, level with the Format item (`item()`): keys stay
  // with the table menu until the pointer enters it or `kb`/takeKeys() hands them over; ← and Esc give them back.
  openFmtMenu(b, { anchor, back = null, parent = null, item: itemRect = null, c: col = null, kb = false, changed = null } = {}) {
    this.fmenu?.close()
    const c = col ?? this.tableCol(b).c, id = b.id
    let keys = !parent || kb, over = false
    const menu = h('div', 'menu bw-fmt-menu')
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', 'Number format')
    let items = [], active = -1, other = false
    const btnOf = () => this.els.get(id)?.querySelector('.bw-tmenu-btn')
    const cur = () => { const t = this.get(id); return t ? fmtSpec(t.fmt?.[c]) : null }
    const entry = (kind, dp, x) => (kind === 'pct' ? '%' : kind === 'num' ? 'num' : x) + (dp == null ? '' : ':' + dp)
    const place = () => {
      if (parent) {
        const ir = itemRect?.()
        if (!ir || !parent.isConnected) return close()
        const was = over
        over = !placeSide(menu, parent.getBoundingClientRect(), ir)
        if (over !== was) { fill(); placeSide(menu, parent.getBoundingClientRect(), ir) } // overlaying: show ←
        return
      }
      const a = anchor?.()
      if (!a) return close()
      placeMenu(menu, a)
      btnOf()?.setAttribute('aria-expanded', 'true')
    }
    const apply = v => {
      const t = this.get(id)
      if (!t || t.type !== 'table') return close()
      this.setColFormat(t, c, v)
      changed?.()
      fill()
      place()
    }
    const fill = () => {
      const t = this.get(id)
      if (!t || t.type !== 'table') return close()
      const sp = cur(), page = this.fxPage || pageStyle(this.fxT || []), dp = sp?.dp ?? null
      const head = String(inlineToText(t.rows[0]?.[c] ?? '')).trim()
      menu.textContent = ''
      const lab = h('div', 'bw-fmt-col')
      if (back && (!parent || over)) {
        const bk = h('button', 'bw-fmt-back')
        bk.type = 'button'
        bk.tabIndex = -1
        bk.title = 'Back to the table menu'
        bk.setAttribute('aria-label', 'Back to the table menu')
        bk.innerHTML = TM_IC.back
        bk.onclick = goBack
        lab.append(bk)
      }
      const lt = h('span', 'bw-fmt-colt')
      lt.append(h('b', null, 'Format'), document.createTextNode(' · Column ' + colName(c) + (head ? ' · ' + head : '')))
      lab.append(lt)
      lab.title = lt.textContent
      menu.append(lab)
      items = []
      const item = (label, on, run, eg, cls) => {
        const x = h('div', 'menu-item dd-item bw-fmt-i' + (cls ? ' ' + cls : ''))
        x.setAttribute('role', 'menuitemradio')
        x.setAttribute('aria-checked', String(on))
        const l = h('span', 'bw-fmt-l', label)
        x.append(l)
        if (eg) x.append(h('span', 'bw-fmt-eg', eg))
        const k = h('span', 'dd-check')
        if (on) k.innerHTML = CHECK
        x.append(k)
        x.bwRun = run
        items.push(x)
        return x
      }
      const kinds = h('div', 'bw-fmt-kinds')
      const kr = sp?.kind === 'cur' && sp.cur === 'kr' && !sp.pre
      kinds.append(
        item('Auto', !sp, () => apply(null), 'as written'),
        item('Number', sp?.kind === 'num', () => apply(entry('num', dp)), formatAs(1234.5, { kind: 'num', dp }, page)),
        item('Currency (kr)', kr, () => apply(entry('cur', dp, 'kr')), formatAs(1234, { kind: 'cur', cur: 'kr', pre: false, dp }, page)))
      if (sp?.kind === 'cur' && !kr) kinds.append(item(`Currency (${sp.cur})`, true, () => {}, formatAs(1234, sp, page)))
      if (other) {
        const row = h('div', 'bw-fmt-other'), inp = h('input', 'bw-fmt-cur'), ok = h('button', 'bw-fmt-ok', 'Apply'), hint = h('div', 'bw-fmt-hint', 'A symbol ($, €) goes before the number, letters (NOK, USD) after.')
        inp.type = 'text'
        inp.placeholder = '$, €, NOK…'
        inp.maxLength = 8
        inp.spellcheck = false
        inp.setAttribute('autocomplete', 'off')
        inp.setAttribute('autocapitalize', 'off')
        inp.setAttribute('aria-label', 'Currency symbol or code')
        if (sp?.kind === 'cur' && !kr) inp.value = sp.cur
        ok.type = 'button'
        const go = () => {
          const v = inp.value.trim()
          if (!fmtSpec(v) || /[:]/.test(v)) { inp.setAttribute('aria-invalid', 'true'); hint.textContent = 'Use 1–8 characters without spaces that don’t start with a digit, like $, € or NOK.'; hint.classList.add('bw-fmt-bad'); return inp.focus() }
          other = false
          apply(entry('cur', dp, v))
          this.els.get(id)?.querySelector(`.bw-cell[data-r="${this.tableCol(this.get(id)).r}"][data-c="${c}"]`)?.focus({ preventScroll: true })
        }
        inp.addEventListener('keydown', e => {
          if (e.isComposing) return
          if (e.key === 'Enter') { e.preventDefault(); go() }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); other = false; fill(); place() }
          else { inp.removeAttribute('aria-invalid') }
        })
        ok.addEventListener('click', go)
        row.append(inp, ok)
        kinds.append(row, hint)
        requestAnimationFrame(() => { if (inp.isConnected) { inp.focus({ preventScroll: true }); inp.select() } })
      } else kinds.append(item('Currency (other…)', false, () => { other = true; fill(); place() }))
      kinds.append(item('Percent', sp?.kind === 'pct', () => apply(entry('pct', dp)), formatAs(0.125, { kind: 'pct', dp }, page)))
      menu.append(kinds, h('div', 'bw-fmt-sep'))
      const drow = h('div', 'bw-fmt-dec'), seg = h('div', 'bw-fmt-seg')
      drow.append(h('span', 'bw-fmt-dl', 'Decimals'), seg)
      seg.setAttribute('role', 'group')
      seg.setAttribute('aria-label', 'Decimals')
      for (const d of [null, 0, 1, 2, 3, 4]) {
        const x = h('div', 'bw-fmt-d', d == null ? 'Auto' : String(d))
        x.setAttribute('role', 'menuitemradio')
        x.setAttribute('aria-checked', String(!!sp && dp === d))
        x.setAttribute('aria-label', d == null ? 'Decimals: as needed' : `${d} decimal${d === 1 ? '' : 's'}`)
        if (!sp) { x.setAttribute('aria-disabled', 'true'); x.title = 'Pick a format first' }
        x.bwRun = sp ? () => apply(sp.kind === 'cur' ? entry('cur', d, sp.cur) + (sp.pre !== !/\p{L}/u.test(sp.cur) ? (sp.pre ? ':pre' : ':suf') : '') : entry(sp.kind, d)) : null
        seg.append(x)
        items.push(x)
      }
      menu.append(drow)
      if (active >= items.length) active = items.length - 1
      setActive(active)
    }
    const setActive = n => { active = n; items.forEach((x, j) => x.classList.toggle('bw-active', j === n)) }
    const run = x => { if (x?.bwRun && x.getAttribute('aria-disabled') !== 'true') x.bwRun() }
    const onKey = e => {
      if (!keys || e.target.closest?.('.bw-fmt-other')) return
      const k = e.key
      if (k === 'ArrowDown' || k === 'ArrowUp' || ((k === 'ArrowLeft' || k === 'ArrowRight') && items[active]?.classList.contains('bw-fmt-d'))) {
        const step = k === 'ArrowDown' || k === 'ArrowRight' ? 1 : -1
        setActive(((active < 0 && step < 0 ? 0 : active) + step + items.length) % items.length)
      } else if ((k === 'Enter' || k === ' ') && active >= 0) run(items[active])
      else if (k === 'Escape' || (k === 'ArrowLeft' && back)) goBack()
      else if (k === 'Shift' || k === 'Control' || k === 'Alt' || k === 'Meta') return
      else { close(); if (parent) this.tmenu?.close(); return }
      e.preventDefault(); e.stopPropagation()
    }
    const onDown = e => { if (!menu.contains(e.target) && !parent?.contains(e.target) && !e.target.closest?.('.bw-tmenu-btn')) close() }
    const onView = e => { if (!menu.contains(e.target)) place() }
    const onResize = () => { if (!menu.classList.contains('as-sheet')) close() }
    menu.addEventListener('mousedown', e => { if (!e.target.closest('input')) e.preventDefault() })
    menu.addEventListener('pointerenter', () => { keys = true })
    menu.addEventListener('pointermove', e => { const x = e.target.closest('.bw-fmt-i, .bw-fmt-d'); if (x) setActive(items.indexOf(x)) })
    menu.addEventListener('click', e => run(e.target.closest('.bw-fmt-i, .bw-fmt-d')))
    const L = [[document, 'keydown', onKey, true], [document, 'mousedown', onDown, true], [window, 'resize', onResize], [window, 'scroll', onView, true]]
    for (const [t, n, f, cap] of L) t.addEventListener(n, f, !!cap)
    const close = () => {
      if (this.fmenu?.menu !== menu) return
      this.fmenu = null
      menu.remove()
      for (const [t, n, f, cap] of L) t.removeEventListener(n, f, !!cap)
      if (!this.tmenu) btnOf()?.setAttribute('aria-expanded', 'false')
    }
    // back to the table menu (Esc without one: close, the caret is still in its cell)
    const goBack = () => { close(); if (back) back() }
    const takeKeys = () => { keys = true; if (active < 0) setActive(Math.max(0, items.findIndex(x => x.getAttribute('aria-checked') === 'true'))) }
    this.fmenu = { id, menu, close, sub: parent, hasKeys: () => keys, takeKeys }
    document.body.append(menu)
    fill()
    place()
    if (parent && kb) takeKeys()
  }

  onfocusin(e) {
    const c = this.ctx(e)
    if (!c) return
    if (e.target.classList.contains('bw-cell')) {
      this.lastCell = { id: c.b.id, r: +e.target.dataset.r, c: +e.target.dataset.c }
      if (e.target.classList.contains('bw-fx') && !this.ro) this.fxEdit(e.target, c.b)
      else if (!this.ro && +e.target.dataset.r && fmtSpec(c.b.fmt?.[+e.target.dataset.c])) this.nfEdit(e.target, c.b)
    }
    if (((c.b.type === 'code' && c.b.lang === 'mermaid') || c.b.type === 'math') && !this.ro) {
      c.w.classList.add('bw-editing')
      autosize(c.w.querySelector('textarea'))
    }
  }

  onfocusout(e) {
    if (e.target === this.root && this.curW) { this.curW.classList.remove('bw-cur'); this.curW = null }
    if (e.target === this.fxCell) this.fxLeave()
    if (e.target === this.nfCell) this.nfLeave()
    const c = this.ctx(e)
    if ((c?.b.type === 'code' || c?.b.type === 'math') && !c.w.contains(e.relatedTarget)) c.w.classList.remove('bw-editing')
  }
}
