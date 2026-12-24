// What the parts of a database view share: icons, labels, and small helpers for properties and titles.
import { svgIcon, DOTS } from './icons.js'
import { dayTitle } from './journal.js'
import { optionColor, makeResolver } from './bases.js'

export const svg = d => svgIcon(d)
export const IC = {
  up: svg('<path d="M8 12.5v-9M4.5 7L8 3.5 11.5 7"/>'), down: svg('<path d="M8 3.5v9M4.5 9L8 12.5 11.5 9"/>'),
  plus: svg('<path d="M8 3v10M3 8h10"/>'), open: svg('<path d="M9.5 2.75h3.75v3.75M13.25 2.75L7.5 8.5"/><path d="M11.5 9.5v3a.75.75 0 0 1-.75.75h-7.5a.75.75 0 0 1-.75-.75v-7.5a.75.75 0 0 1 .75-.75h3"/>'),
  x: svg('<path d="M5 5l6 6M11 5l-6 6"/>'), warn: svg('<path d="M8 2.5l6 10.5H2z"/><path d="M8 6.75v2.75M8 11.25v.01"/>'),
  base: svg('<rect x="2" y="2.75" width="12" height="10.5" rx="1.25"/><path d="M2 6.25h12M2 9.75h12M6.25 6.25v7"/>'),
  cards: svg('<rect x="2.25" y="2.25" width="5" height="5" rx="1"/><rect x="8.75" y="2.25" width="5" height="5" rx="1"/><rect x="2.25" y="8.75" width="5" height="5" rx="1"/><rect x="8.75" y="8.75" width="5" height="5" rx="1"/>'),
  list: svg('<path d="M5.5 4h8M5.5 8h8M5.5 12h8"/><circle cx="2.75" cy="4" r=".5"/><circle cx="2.75" cy="8" r=".5"/><circle cx="2.75" cy="12" r=".5"/>'),
  check: svg('<path d="M3.5 8.5l3 3 6-7"/>'),
  more: svgIcon(DOTS, { solid: true }),
  filter: svg('<path d="M2.5 3.5h11L9.25 8.5v4.25l-2.5 1v-5.25z"/>'),
  back: svg('<path d="M10 3.5L5.5 8l4.5 4.5"/>'),
  clear: svg('<path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M5 4.5l.5 8.5h5l.5-8.5"/>'),
  rename: svg('<path d="M9.75 3.75l2.5 2.5M3 13l.6-2.6 7.4-7.4a1.06 1.06 0 0 1 1.5 0l1 1a1.06 1.06 0 0 1 0 1.5L6.1 12.9z"/>'),
  left: svg('<path d="M12.5 8h-9M7 4.5L3.5 8 7 11.5"/>'), right: svg('<path d="M3.5 8h9M9 4.5l3.5 3.5L9 11.5"/>'),
  hide: svg('<path d="M2 8s2.25-4.25 6-4.25S14 8 14 8s-2.25 4.25-6 4.25S2 8 2 8z"/><circle cx="8" cy="8" r="1.75"/><path d="M3 13L13 3"/>'),
  grip: svgIcon('<circle cx="6" cy="4" r="1"/><circle cx="10" cy="4" r="1"/><circle cx="6" cy="8" r="1"/><circle cx="10" cy="8" r="1"/><circle cx="6" cy="12" r="1"/><circle cx="10" cy="12" r="1"/>', { solid: true }),
  chev: svg('<path d="M4.5 6.25L8 9.75l3.5-3.5"/>'),
  props: svg('<path d="M2.5 4h2M7 4h6.5M2.5 8h6M11 8h2.5M2.5 12h2M7 12h6.5"/><circle cx="5.75" cy="4" r="1.25"/><circle cx="9.75" cy="8" r="1.25"/><circle cx="5.75" cy="12" r="1.25"/>'),
  copy: svg('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.75a1.25 1.25 0 0 0-1.25-1.25h-5.5A1.25 1.25 0 0 0 2.5 3.75v5.5a1.25 1.25 0 0 0 1.25 1.25H5.5"/>'),
  trash: svg('<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>'),
  wideFull: svg('<path d="M2.75 3.5v9M13.25 3.5v9M5.5 8h5"/>'),
  code: svg('<path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5"/>'),
  // the page-table width icons ( editor.js): stretch out, and shrink in
  wideOn: svgIcon('<path d="M2.5 4v12M17.5 4v12M5.5 10h9M8 7.5L5.5 10 8 12.5M12 7.5l2.5 2.5-2.5 2.5"/>', { stroke: 1.5, box: 20 }),
  wideOff: svgIcon('<path d="M10 4v12M2.5 10h4.5M5 7.5L7.5 10 5 12.5M17.5 10H13M15 7.5L12.5 10l2.5 2.5"/>', { stroke: 1.5, box: 20 }),
}
// one glyph per property type, shown in column headers and the type menu
export const TYPE_IC = {
  text: svg('<path d="M3 4.25h10M3 8h10M3 11.75h6"/>'),
  select: svg('<circle cx="8" cy="8" r="5.5"/><path d="M5.75 7.1L8 9.35l2.25-2.25"/>'),
  multiselect: IC.list,
  checkbox: svg('<rect x="2.75" y="2.75" width="10.5" height="10.5" rx="2.25"/><path d="M5.5 8.25l1.75 1.75 3.25-3.75"/>'),
  date: svg('<rect x="2.5" y="3.5" width="11" height="10" rx="1.75"/><path d="M2.5 6.75h11M5.5 2v3M10.5 2v3"/>'),
  number: svg('<path d="M6.5 2.5L5 13.5M11 2.5L9.5 13.5M3 6h10.5M2.5 10h10.5"/>'),
  link: svg('<path d="M7 9.25a2.5 2.5 0 0 0 3.5 0l2-2A2.5 2.5 0 0 0 9 3.75l-.5.5M9 6.75a2.5 2.5 0 0 0-3.5 0l-2 2A2.5 2.5 0 0 0 7 12.25l.5-.5"/>'),
  file: svg('<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>'),
  formula: svg('<path d="M10.75 2.75c-1.5 0-2 .75-2.25 2l-1.5 7c-.25 1.25-.75 1.75-2.25 1.75M5.5 6.5h5"/>'),
  relation: svg('<path d="M3 5.5h7.5M8.25 3.25l2.25 2.25-2.25 2.25M13 10.5H5.5M7.75 8.25L5.5 10.5l2.25 2.25"/>'),
  rollup: svg('<path d="M11.5 3H4.5l4 5-4 5h7"/>'),
}
export const TYPE_LABEL = { text: 'Text', select: 'Select', multiselect: 'Multi-select', checkbox: 'Checkbox', date: 'Date', number: 'Number', link: 'Link', relation: 'Relation', rollup: 'Rollup', formula: 'Formula' }
// card sizes: the minimum card width in px, saved to the view as cardSize (a number, as Obsidian does)
export const SIZES = { s: 180, m: 240, l: 320 }
export const sizeOf = v => {
  if (typeof v === 'string' && /^(s|small|m|medium|l|large)$/i.test(v)) return v[0].toLowerCase()
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 'm'
  return Object.entries(SIZES).sort((a, b) => Math.abs(a[1] - n) - Math.abs(b[1] - n))[0][0]
}
// view widths, saved as `width: fit | extra` (none = full width, the text column).
// Tables offer fit, full and extra; cards and lists full and extra.
export const WIDTHS = { full: ['Full width', 'Use the text column’s width'], extra: ['Extra wide', 'Use the whole page width'], fit: ['Fit to content', 'Shrink to fit the columns'] }
export const widthOf = (v, w) => w === 'extra' || (w === 'fit' && v.type === 'table') ? w : 'full'
export const ISO = /^\d{4}-\d{2}-\d{2}$/
export const stemOf = p => String(p || '').split('/').pop().replace(/\.[^.]+$/, '')
// a row's title: its name cell, a day's readable date, or the name kept in the aliases of "Kickoff 7f3a.md"
export let rowName = () => null
export const setRowName = f => { rowName = f }
export const rowTitle = (text, path) => { const s = stemOf(path), t = text || s; return (t === s || t === s + '.md') && (rowName(path) || dayTitle(s)) || t }
// a front matter key for a property id; null for file.*, formula.* and this.*
export function propKey(id) {
  const s = String(id || '')
  let m = /^note\[\s*(["'])(.*)\1\s*\]$/.exec(s)
  if (m) return m[2]
  if ((m = /^note\.(.+)$/.exec(s))) return m[1]
  return /^(file|formula|this)\./.test(s) ? null : s || null
}
export const isTitle = id => id === 'file.name' || id === 'file.basename'
export const fmOf = row => '---\n' + (row.fm || '') + (row.fm && !/\n$/.test(row.fm) ? '\n' : '') + '---\n'
export const isPick = f => f?.type === 'select' || f?.type === 'multiselect'
export const optStr = x => typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : null
export const colorIn = (field, value) => field?.options?.find(x => x.value === value)?.color || optionColor(value)
// initials for a card without a cover: a leading emoji, else the first letters of two words
export function initials(t) {
  const s = String(t || '').trim(), e = /^\p{Extended_Pictographic}(️|‍\p{Extended_Pictographic})*/u.exec(s)
  if (e) return e[0]
  const w = s.split(/[\s_\-–—.]+/).map(x => x.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean)
  return ((w[0]?.[0] || '') + (w[1]?.[0] || '')).toUpperCase() || '·'
}

// one resolver per tree listing (data.paths() returns the same array until the tree changes)
let rPaths = null, rFn = null
export const resolverFor = data => { const ps = data.paths(); if (ps !== rPaths) { rPaths = ps; rFn = makeResolver(ps) } return rFn }
