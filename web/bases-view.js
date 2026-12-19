// Bases: renders a .base file's views (table, cards, list) from the notes' front matter.
// renderBase(host, {text, path, thisPath, viewName, readOnly, embed, data}); `data` is the shell's
// provider: props, paths, url, open, updateProp, createNote, rename, saveBase, subscribe, toast.
import { parseBase, toNotes, runView, formatValue, newNoteProps, editBase, renamePropInBase, removePropFromBase, removeFormulaFromBase, propUses, makeResolver, optionColor, COLORS, PROP_TYPES, normType, ROLLUPS, rollupFormula, rollupOf, relationRows, sheetToExpr, sheetOf, computedCols, SHEET_FUNCTIONS, SUMMARIES, summarize, evaluate } from './bases.js'
import { fmParse, fmKeyOk } from './fm.js'
import { asSheet, coarse } from './touch.js'
import { buildPicker } from './picker.js'
import { h, parentOf, scrollParent } from './util.js'
import { dayTitle, monthTitle } from './journal.js'

const svg = d => `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`
const IC = {
  up: svg('<path d="M8 12.5v-9M4.5 7L8 3.5 11.5 7"/>'), down: svg('<path d="M8 3.5v9M4.5 9L8 12.5 11.5 9"/>'),
  plus: svg('<path d="M8 3v10M3 8h10"/>'), open: svg('<path d="M9.5 2.75h3.75v3.75M13.25 2.75L7.5 8.5"/><path d="M11.5 9.5v3a.75.75 0 0 1-.75.75h-7.5a.75.75 0 0 1-.75-.75v-7.5a.75.75 0 0 1 .75-.75h3"/>'),
  x: svg('<path d="M5 5l6 6M11 5l-6 6"/>'), warn: svg('<path d="M8 2.5l6 10.5H2z"/><path d="M8 6.75v2.75M8 11.25v.01"/>'),
  base: svg('<rect x="2" y="2.75" width="12" height="10.5" rx="1.25"/><path d="M2 6.25h12M2 9.75h12M6.25 6.25v7"/>'),
  cards: svg('<rect x="2.25" y="2.25" width="5" height="5" rx="1"/><rect x="8.75" y="2.25" width="5" height="5" rx="1"/><rect x="2.25" y="8.75" width="5" height="5" rx="1"/><rect x="8.75" y="8.75" width="5" height="5" rx="1"/>'),
  list: svg('<path d="M5.5 4h8M5.5 8h8M5.5 12h8"/><circle cx="2.75" cy="4" r=".5"/><circle cx="2.75" cy="8" r=".5"/><circle cx="2.75" cy="12" r=".5"/>'),
  check: svg('<path d="M3.5 8.5l3 3 6-7"/>'),
  more: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>',
  filter: svg('<path d="M2.5 3.5h11L9.25 8.5v4.25l-2.5 1v-5.25z"/>'),
  back: svg('<path d="M10 3.5L5.5 8l4.5 4.5"/>'),
  clear: svg('<path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M5 4.5l.5 8.5h5l.5-8.5"/>'),
  rename: svg('<path d="M9.75 3.75l2.5 2.5M3 13l.6-2.6 7.4-7.4a1.06 1.06 0 0 1 1.5 0l1 1a1.06 1.06 0 0 1 0 1.5L6.1 12.9z"/>'),
  left: svg('<path d="M12.5 8h-9M7 4.5L3.5 8 7 11.5"/>'), right: svg('<path d="M3.5 8h9M9 4.5l3.5 3.5L9 11.5"/>'),
  hide: svg('<path d="M2 8s2.25-4.25 6-4.25S14 8 14 8s-2.25 4.25-6 4.25S2 8 2 8z"/><circle cx="8" cy="8" r="1.75"/><path d="M3 13L13 3"/>'),
  grip: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><circle cx="6" cy="4" r="1"/><circle cx="10" cy="4" r="1"/><circle cx="6" cy="8" r="1"/><circle cx="10" cy="8" r="1"/><circle cx="6" cy="12" r="1"/><circle cx="10" cy="12" r="1"/></svg>',
  chev: svg('<path d="M4.5 6.25L8 9.75l3.5-3.5"/>'),
  props: svg('<path d="M2.5 4h2M7 4h6.5M2.5 8h6M11 8h2.5M2.5 12h2M7 12h6.5"/><circle cx="5.75" cy="4" r="1.25"/><circle cx="9.75" cy="8" r="1.25"/><circle cx="5.75" cy="12" r="1.25"/>'),
  copy: svg('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.75a1.25 1.25 0 0 0-1.25-1.25h-5.5A1.25 1.25 0 0 0 2.5 3.75v5.5a1.25 1.25 0 0 0 1.25 1.25H5.5"/>'),
  trash: svg('<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>'),
  wideFull: svg('<path d="M2.75 3.5v9M13.25 3.5v9M5.5 8h5"/>'),
  code: svg('<path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5"/>'),
  // the page-table width icons ( editor.js): stretch out, and shrink in
  wideOn: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4v12M17.5 4v12M5.5 10h9M8 7.5L5.5 10 8 12.5M12 7.5l2.5 2.5-2.5 2.5"/></svg>',
  wideOff: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 4v12M2.5 10h4.5M5 7.5L7.5 10 5 12.5M17.5 10H13M15 7.5L12.5 10l2.5 2.5"/></svg>',
}
// one glyph per property type, shown in column headers and the type menu
const TYPE_IC = {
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
const TYPE_LABEL = { text: 'Text', select: 'Select', multiselect: 'Multi-select', checkbox: 'Checkbox', date: 'Date', number: 'Number', link: 'Link', relation: 'Relation', rollup: 'Rollup', formula: 'Formula' }
// card sizes: the minimum card width in px, saved to the view as cardSize (a number, as Obsidian does)
const SIZES = { s: 180, m: 240, l: 320 }
const sizeOf = v => {
  if (typeof v === 'string' && /^(s|small|m|medium|l|large)$/i.test(v)) return v[0].toLowerCase()
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 'm'
  return Object.entries(SIZES).sort((a, b) => Math.abs(a[1] - n) - Math.abs(b[1] - n))[0][0]
}
// view widths, saved as `width: fit | extra` (none = full width, the text column).
// Tables offer fit, full and extra; cards and lists full and extra.
const WIDTHS = { full: ['Full width', 'Use the text column’s width'], extra: ['Extra wide', 'Use the whole page width'], fit: ['Fit to content', 'Shrink to fit the columns'] }
const widthOf = (v, w) => w === 'extra' || (w === 'fit' && v.type === 'table') ? w : 'full'
// nearest ancestor that scrolls vertically (the app's main area), else the document
const ISO = /^\d{4}-\d{2}-\d{2}$/
const stemOf = p => String(p || '').split('/').pop().replace(/\.[^.]+$/, '')
// a row's title as shown: a page named for a day reads as a date (2026-12-13 -> 13 Dec 2026)
// a row's title: its name cell, a day's readable date, or the name kept in the aliases of "Kickoff 7f3a.md"
let rowName = () => null
const rowTitle = (text, path) => { const s = stemOf(path), t = text || s; return (t === s || t === s + '.md') && (rowName(path) || dayTitle(s)) || t }
// a front matter key for a property id; null for file.*, formula.* and this.*
export function propKey(id) {
  const s = String(id || '')
  let m = /^note\[\s*(["'])(.*)\1\s*\]$/.exec(s)
  if (m) return m[2]
  if ((m = /^note\.(.+)$/.exec(s))) return m[1]
  return /^(file|formula|this)\./.test(s) ? null : s || null
}
const isTitle = id => id === 'file.name' || id === 'file.basename'
const fmOf = row => '---\n' + (row.fm || '') + (row.fm && !/\n$/.test(row.fm) ? '\n' : '') + '---\n'
const isPick = f => f?.type === 'select' || f?.type === 'multiselect'
const optStr = x => typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : null
const colorIn = (field, value) => field?.options?.find(x => x.value === value)?.color || optionColor(value)
// initials for a card without a cover: a leading emoji, else the first letters of two words
function initials(t) {
  const s = String(t || '').trim(), e = /^\p{Extended_Pictographic}(️|‍\p{Extended_Pictographic})*/u.exec(s)
  if (e) return e[0]
  const w = s.split(/[\s_\-–—.]+/).map(x => x.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean)
  return ((w[0]?.[0] || '') + (w[1]?.[0] || '')).toUpperCase() || '·'
}

// one resolver per tree listing (data.paths() returns the same array until the tree changes)
let rPaths = null, rFn = null
// saved formulas are brought up to date when a base is shown (TODAY() moves on), at most once a minute
const fxAt = new Map()
const resolverFor = data => { const ps = data.paths(); if (ps !== rPaths) { rPaths = ps; rFn = makeResolver(ps) } return rFn }

// per base + context: the picked view, a local sort and filter survive re-renders (editor re-renders embeds)
const memo = new Map()
// every view of one .base file on screen shares its text: an edit in one (width, sort, type…) must
// start from the others' saved edits, and they redraw with it
const peers = new Map()
function share(path, sync) {
  let set = peers.get(path)
  if (!set) peers.set(path, set = new Set())
  set.add(sync)
  return () => { set.delete(sync); if (!set.size) peers.delete(path) }
}
const broadcast = (path, text, from) => { for (const f of [...(peers.get(path) || [])]) if (f !== from) f(text) }

export function renderBase(host, o) {
  const data = o.data, key = [o.path, o.thisPath, o.viewName].join('\n')
  if (data.title) rowName = data.title
  const st = memo.get(key) || { view: o.viewName || null, sort: null, filter: null, size: {}, width: {} }
  memo.set(key, st)
  if (o.viewName && !st.touched) st.view = o.viewName
  let rows = null, notes = null, err = null, newPath = null, alive = true, pop = null, loading = false
  const parsed = parseBase(o.text || '')
  // a fresh copy of the text (mounting fetches it) also updates views of the same base already shown
  const sync = text => {
    if (!host.isConnected && rows) return unshare()
    if (text === o.text) return
    o.text = text; Object.assign(parsed, parseBase(text)); if (alive) draw()
  }
  const unshare = share(o.path, sync)
  broadcast(o.path, o.text, sync)
  const canSave = () => !o.readOnly && !!data.saveBase
  const refreshFx = () => {
    if (!data.computeRows || o.readOnly || !computedCols(parsed.config).length || Date.now() - (fxAt.get(o.path) || 0) < 60e3) return
    fxAt.set(o.path, Date.now()); data.computeRows().catch(() => {})
  }
  // a property column turned into a formula: its {key, expr, sheet}, worked out and written into the pages
  const savedFx = id => { const k = String(id).replace(/^note\./, ''); return /^(file|formula)\./.test(String(id)) ? null : computedCols(parsed.config).find(c => c.key === k) || null }
  host.classList.add('bv')
  host.classList.toggle('bv-embed', !!o.embed)
  host.classList.toggle('bv-shared', !!data.viewRows)
  // the editor must not treat typing and clicks inside a view as edits to its own text
  for (const t of ['keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste', 'copy', 'cut', 'click', 'mousedown', 'change', 'focusin', 'focusout', 'dragstart', 'drop', 'compositionstart', 'compositionend'])
    host.addEventListener(t, e => e.stopPropagation())

  const unsub = data.subscribe?.(() => { if (!host.isConnected) return stop(); load() })
  function stop() {
    alive = false; unsub?.(); unshare(); pop?.close(false)
    document.removeEventListener('pointerdown', onDown, true)
    document.removeEventListener('pointerup', onUp, true)
    document.removeEventListener('pointercancel', onUp, true)
  }

  // Shared pages (data.viewRows): the server sends each view's rows already filtered, without paths;
  // they're fetched per view and cached. Everything is read-only and nothing links anywhere.
  const shared = !!data.viewRows, byView = new Map()
  function viewKey() {
    const vs = Array.isArray(parsed.config?.views) ? parsed.config.views : []
    const i = Math.max(0, vs.findIndex(x => x && x.name === st.view))
    return vs[i]?.name != null ? String(vs[i].name) : i
  }
  async function load() {
    if (shared) {
      const k = viewKey()
      try {
        const r = await data.viewRows(k)
        if (!alive) return
        byView.set(k, { raw: r.rows || [], notes: toNotes(r.rows || []), truncated: !!r.truncated })
        err = null
      } catch (e) { if (!alive) return; err = e }
      return draw()
    }
    // the same rows as shown (a change elsewhere, or nothing new): nothing to draw
    const had = rows, hadErr = err
    try { const r = await data.props(); if (!alive) return; if (r !== rows) { rows = r; notes = toNotes(r, resolverFor(data)); fmCache.clear() } err = null; refreshFx() }
    catch (e) { if (!alive) return; err = e }
    if (rows === had && !err && !hadErr && host.childElementCount) return
    if (busy()) { stale = true; return }
    draw()
  }

  function run() {
    let cfg = parsed.config || {}
    const views = Array.isArray(cfg.views) && cfg.views.length ? cfg.views : [{ type: 'table', name: 'Table' }]
    let i = Math.max(0, views.findIndex(v => v && v.name === st.view))
    if (st.sort && st.sort.view === views[i].name) cfg = { ...cfg, views: views.map((v, j) => j === i ? { ...v, sort: [{ property: st.sort.id, direction: st.sort.dir }] } : v) }
    return runView(cfg, notes, { viewName: views[i].name, thisPath: o.thisPath || o.path, basePath: o.path, now: new Date(), resolve: resolverFor(data), prefiltered: shared })
  }
  // the local filter ("Status is any of …"), applied after the view runs
  function filtered(v) {
    const f = st.filter && st.filter.view === v.name ? st.filter : null, c = f && v.columns.find(x => x.id === f.id)
    if (!c || !f.values.length) return null
    const match = row => [row.cells[c.id]].flat().some(x => f.values.includes(formatValue(x).text))
    v.groups = v.groups.map(g => ({ ...g, rows: g.rows.filter(match) })).filter(g => g.rows.length)
    return { ...f, label: c.label || c.id, field: c.field }
  }

  // the control that has focus, as a selector that finds its twin after a redraw
  function focusKey(a) {
    if (!a || !host.contains(a) || pop?.el.contains(a)) return null
    const q = CSS.escape
    if (a.matches('.bv-th')) return `[data-col-head="${q(a.closest('th').dataset.colHead)}"] .bv-th`
    if (a.matches('.bv-rs')) return `[data-col-head="${q(a.closest('th').dataset.colHead)}"] .bv-rs`
    if (a.matches('.bv-tab')) return `.bv-tab[data-view="${q(a.dataset.view)}"]`
    if (a.matches('td[data-col]')) return `[data-path="${q(a.closest('tr').dataset.path)}"] td[data-col="${q(a.dataset.col)}"]`
    for (const c of ['bv-more', 'bv-new-more', 'bv-tab-add', 'bv-tab-more', 'bv-fchip-main', 'bv-new']) if (a.classList.contains(c)) return '.' + c
    return null
  }
  function draw() {
    const fe = pop && pop.el.contains(document.activeElement) ? document.activeElement : null
    const fk = focusKey(document.activeElement)
    host.replaceChildren()
    host.classList.remove('bv-w-fit', 'bv-w-extra')
    if (shared && !err) {
      const got = byView.get(viewKey())
      if (!got) { host.append(skeleton()); if (!loading) { loading = true; load().finally(() => { loading = false }) } return }
      rows = got.raw; notes = got.notes
    }
    if (err) return host.append(shared && (err.status === 422 || err.status === 404 || err.status === 403) ? unavailable()
      : err.status === 403 ? stateCard('Bases aren’t shown in shared links.', 'This view lists other notes.')
      : stateCard('Couldn’t load this base.', err.message, ['Try again', () => { err = null; draw(); load() }]))
    if (!notes) return host.append(skeleton())
    let r
    try { r = run() } catch (e) { return host.append(stateCard('Couldn’t show this base.', e.message)) }
    const v = r.view, errors = [...(parsed.errors || []), ...(r.errors || [])], flt = filtered(v)
    const w = widthOf(v, st.width[v.name] ?? v.width)
    if (w !== 'full') host.classList.add('bv-w-' + w)
    host.append(head(r, v, flt))
    if (errors.length) {
      const d = h('details', 'bv-errors'), s = h('summary')
      s.innerHTML = IC.warn; s.append(errors.length === 1 ? '1 problem in this base' : errors.length + ' problems in this base')
      const ul = h('ul'); for (const e of errors) ul.append(h('li', '', typeof e === 'string' ? e : e.message || String(e)))
      d.append(s, ul); host.append(d)
    }
    const shown = v.groups.reduce((a, g) => a + g.rows.length, 0)
    if (!shown) host.append(flt ? stateCard('No notes match this filter.', `Nothing here has ${flt.label} set to ${flt.values.join(' or ')}.`, ['Clear filter', () => { st.filter = null; draw() }]) : empty())
    else host.append(v.type === 'cards' ? cards(v) : v.type === 'list' ? list(v) : table(v))
    if (shared && byView.get(viewKey())?.truncated) host.append(h('p', 'bv-trunc', `Showing the first ${notes.length.toLocaleString()} rows`))
    if (newPath) { const t = host.querySelector(`[data-path="${CSS.escape(newPath)}"] .bv-title`); newPath = null; const fx = () => data.computeRows?.()?.catch(() => {}); if (t && data.rename) renameInline(t, fx); else fx() }
    if (fk && (!document.activeElement || document.activeElement === document.body)) host.querySelector(fk)?.focus({ preventScroll: true })
    // an open dropdown follows its anchor across redraws
    if (pop) {
      const a = pop.sel && host.querySelector(pop.sel)
      if (!a) pop.close(true)
      else { pop.anchor = a; if (a.hasAttribute('aria-haspopup')) a.setAttribute('aria-expanded', 'true'); host.append(pop.el); pop.repaint?.(r.view); pop.place(); if (fe && fe.isConnected && pop.el.contains(fe)) fe.focus({ preventScroll: true }) }
    }
  }

  // toolbar: view tabs and the active filter on the left; the count, New and one "View options" menu on the right
  function head(r, v, flt) {
    const bar = h('div', 'bv-head'), tabs = h('div', 'bv-tabs')
    tabs.setAttribute('role', 'tablist')
    const canViews = canSave() && Array.isArray(parsed.config?.views) && parsed.config.views.length > 0
    const tabEls = []
    r.views.forEach((x, i) => {
      const on = x.name === v.name, b = h('button', 'bv-tab', x.name || 'View')
      b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(on)); b.dataset.view = x.name
      b.prepend(Object.assign(h('span', 'bv-tab-ic'), { innerHTML: IC[x.type] || IC.base }))
      b.onclick = () => { if (b.dataset.dragged) return; st.view = x.name; st.touched = true; pop?.close(true); draw() }
      if (canViews) {
        b.oncontextmenu = e => { e.preventDefault(); tabMenu(b, r, i) }
        b.onkeydown = e => { if (e.key === 'F2') { e.preventDefault(); renameTab(b, r, i) } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); tabMenu(b, r, i) } }
        b.onpointerdown = e => dragSort(e, b, tabEls, (from, to) => moveView(r, from, to), () => tabs)
      }
      tabEls.push(b); tabs.append(b)
      if (on && canViews) {
        const m = h('button', 'bv-tab-more'); m.type = 'button'; m.innerHTML = IC.chev
        m.title = 'View settings'; m.setAttribute('aria-label', `“${x.name}” view settings`); m.setAttribute('aria-haspopup', 'menu')
        m.onclick = () => tabMenu(m, r, i)
        tabs.append(m)
      }
    })
    if (canViews) {
      const add = h('button', 'bv-tab-add'); add.type = 'button'; add.innerHTML = IC.plus
      add.title = 'Add a view'; add.setAttribute('aria-label', 'Add a view'); add.setAttribute('aria-haspopup', 'menu')
      add.onclick = () => addViewMenu(add, v)
      tabs.append(add)
    }
    bar.append(tabs)
    if (flt) bar.append(filterChip(v, flt))
    bar.append(h('span', 'bv-grow'))
    const right = h('div', 'bv-right')
    const shown = v.groups.reduce((a, g) => a + g.rows.length, 0)
    right.append(h('span', 'bv-count', (v.total > shown ? `${shown} of ${v.total}` : String(shown)) + (v.total === 1 ? ' note' : ' notes')))
    if (st.sort && st.sort.view === v.name && canSave()) {
      const s = btn('Save sort', null, async () => {
        try { await saveText(t => editBase(t, { type: 'sort', view: v.name, sort: [{ property: st.sort.id, direction: st.sort.dir }] })); st.sort = null; draw() }
        catch (e) { toast(e) }
      })
      s.title = 'Save this sort to the base file'; right.append(s)
    }
    if (!o.readOnly && data.createNote) {
      // New, and beside it ▾: the database's templates and "New template"
      const grp = h('div', 'bv-newgrp')
      grp.append(btn('New', IC.plus, () => addRow(v), 'bv-new'))
      if (data.templates && (data.newTemplate || data.templates().length)) {
        const m = h('button', 'bv-btn bv-new bv-new-more')
        m.type = 'button'; m.innerHTML = IC.chev; m.title = 'New from a template'
        m.setAttribute('aria-label', 'New from a template'); m.setAttribute('aria-haspopup', 'menu')
        m.onclick = () => templateMenu(m, v)
        grp.append(m)
      }
      right.append(grp)
    }
    if (viewItems(v).length) {
      const m = h('button', 'bv-btn bv-more')
      m.type = 'button'; m.innerHTML = IC.more; m.title = 'View options'
      m.setAttribute('aria-label', 'View options'); m.setAttribute('aria-haspopup', 'menu')
      m.onclick = () => viewMenu(m, v)
      right.append(m)
    }
    bar.append(right)
    return bar
  }
  // what the view options menu offers here: [section, ...items]; read-only gets Filter and Open only
  function viewItems(v) {
    const out = [], ro = o.readOnly || shared
    if (shared) return v.columns.some(c => isPick(c.field)) ? [['filter']] : []
    if (v.columns.some(c => isPick(c.field))) out.push(['filter'])
    if (canSave()) out.push(['props'])
    if (!ro) out.push(['width', ...(v.type === 'table' ? ['fit', 'full', 'extra'] : ['full', 'extra'])])
    if (!ro && v.type === 'cards') out.push(['size', 's', 'm', 'l'])
    const more = []
    if (o.embed && data.open) more.push('open')
    if (!o.embed && !ro && host.closest('.viewer')?.querySelector('.fv-src')) more.push('source')
    if (more.length) out.push(['page', ...more])
    return out
  }
  function viewMenu(b, v) {
    if (pop && pop.anchor === b) return pop.close(false)
    const curW = widthOf(v, st.width[v.name] ?? v.width), curS = st.size[v.name] || sizeOf(v.cardSize)
    openPop(b, '.bv-more', (el, P) => {
      menuKeys(el, P)
      viewItems(v).forEach(([sec, ...items], i, all) => {
        if (i && !(sec === 'props' && all[i - 1][0] === 'filter')) el.append(h('hr'))
        if (sec === 'props') el.append(mi('Properties', IC.props, () => { P.close(false); propsPanel(b, v) }))
        else if (sec === 'filter') {
          const f = st.filter?.view === v.name ? st.filter : null
          el.append(mi(f ? 'Edit filter' : 'Filter', IC.filter, () => { P.close(false); filterMenu(b, v) }))
        } else if (sec === 'width') {
          el.append(h('div', 'bv-pop-label', 'Width'))
          for (const w of items) el.append(mi(WIDTHS[w][0], w === 'fit' ? IC.wideOff : w === 'extra' ? IC.wideOn : IC.wideFull, () => { P.close(false); setWidth(v, w) }, w === curW, 'menuitemradio'))
        } else if (sec === 'size') {
          el.append(h('div', 'bv-pop-label', 'Card size'))
          for (const [k, name] of [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']]) el.append(mi(name, null, () => { P.close(false); setSize(v, k) }, k === curS, 'menuitemradio'))
        } else for (const it of items) {
          if (it === 'open') el.append(mi('Open as page', IC.open, () => { P.close(false); data.open(o.path) }))
          if (it === 'source') el.append(mi('Show source', IC.code, () => { P.close(false); host.closest('.viewer')?.querySelector('.fv-src')?.click() }))
        }
      })
    }, { cls: 'bv-menu bv-vmenu', align: 'right' })
    focusFirst(pop.el)
  }
  // the active filter, removable, next to the tabs
  function filterChip(v, flt) {
    const c = h('span', 'bv-fchip'), m = h('button', 'bv-fchip-main'), x = h('button', 'bv-fchip-x')
    m.type = x.type = 'button'
    m.append(Object.assign(h('span', 'bv-fchip-ic'), { innerHTML: IC.filter }), h('span', 'bv-fchip-k', flt.label + ':'), ' ', h('span', 'bv-fchip-v', flt.values.length > 2 ? flt.values.length + ' options' : flt.values.join(', ')))
    m.title = `Filter: ${flt.label} is ${flt.values.join(' or ')}. Click to change.`
    m.setAttribute('aria-haspopup', 'menu')
    m.onclick = () => filterMenu(m, v)
    x.innerHTML = IC.x; x.setAttribute('aria-label', 'Clear filter'); x.title = 'Clear filter'
    x.onclick = () => { st.filter = null; pop?.close(false); draw(); host.querySelector('.bv-more')?.focus({ preventScroll: true }) }
    c.append(m, x)
    return c
  }
  // Saves run one at a time, each built from the latest text (pass a function of the current text),
  // so quick successive changes can't overwrite or undo each other. The view redraws from the saved text.
  let saving = Promise.resolve()
  function saveText(make) {
    const run = async () => {
      const text = typeof make === 'function' ? make(o.text) : make
      if (text === o.text) return
      await data.saveBase(text, o.path)
      o.text = text
      Object.assign(parsed, parseBase(text))
      broadcast(o.path, text, sync)
    }
    const p = saving.then(run, run)
    saving = p.catch(() => {})
    return p
  }
  // one edit of the .base file: a single save, then a redraw that keeps the view where it is on screen
  async function change(make, after) {
    const sc = scrollParent(host), top0 = host.getBoundingClientRect().top
    let ok = true
    try { await saveText(make) } catch (e) { ok = false; toast(e) }
    if (ok) after?.()
    if (!alive) return ok
    draw()
    if (sc) sc.scrollTop += host.getBoundingClientRect().top - top0
    return ok
  }

  function btn(text, icon, on, cls = '') {
    const b = h('button', 'bv-btn ' + cls, text)
    b.type = 'button'
    if (icon) b.prepend(Object.assign(h('span'), { innerHTML: icon }))
    b.onclick = on
    return b
  }
  function stateCard(title, msg, action) {
    const c = h('div', 'bv-state bv-card-state')
    c.append(Object.assign(h('span', 'bv-state-ic'), { innerHTML: IC.base }), h('p', 'bv-state-t', title))
    if (msg) c.append(h('p', 'bv-state-m', msg))
    if (action) c.append(btn(action[0], null, action[1]))
    return c
  }
  // a shared page can't show this base (unsupported filters, or the embed isn't on the page)
  function unavailable() {
    const c = h('div', 'bv-unavail')
    const tx = h('span', 'bv-unavail-tx')
    tx.append(h('span', 'bv-unavail-name', stemOf(o.path || o.ref || '') || 'Base'), h('span', 'bv-state-m', 'This database view can’t be shown on a shared page.'))
    c.append(Object.assign(h('span', 'bv-state-ic'), { innerHTML: IC.base }), tx)
    return c
  }
  const empty = () => stateCard('No notes match this view.', o.readOnly || !data.createNote ? 'Notes appear here when their properties match the base’s filters.' : 'Add one with New, or give a note the properties this base filters on.')
  function toast(e) { data.toast ? data.toast(e) : console.error(e) }

  function templateMenu(b, v) {
    if (pop && pop.anchor === b) return pop.close(false)
    openPop(b, '.bv-new-more', (el, P) => {
      menuKeys(el, P)
      const ts = data.templates()
      el.append(h('div', 'bv-pop-label', ts.length ? 'New from a template' : 'No templates yet'))
      for (const t of ts) el.append(mi(t.name, TYPE_IC.file, () => { P.close(false); addRow(v, t.path) }))
      if (data.newTemplate) {
        if (ts.length) el.append(h('hr'))
        el.append(mi('New template', IC.plus, () => { P.close(false); data.newTemplate() }))
        const note = h('p', 'bv-pop-empty', 'Templates are the pages in this database’s Templates folder.')
        el.append(note)
      }
    }, { cls: 'bv-menu', align: 'right' })
    focusFirst(pop.el)
  }
  async function addRow(v, tpl) {
    // a journal's new page is named for today, from its usual template
    if (parsed.config?.journal === true && data.newDay) return data.newDay(tpl || null)
    try {
      const props = newNoteProps(parsed.config || {}, v.name, o.thisPath || o.path) || {}
      // in a folder's database, every column shown is in the new page too (a saved formula is worked
      // out once the page has its name: a write before that would redraw the name field away)
      if (data.addRows) for (const c of v.columns) {
        const k = propKey(c.id)
        if (k && fmKeyOk(k) && !(k in props)) props[k] = c.field?.type === 'checkbox' ? 'false' : ''
      }
      newPath = await data.createNote(parentOf(o.path), props, tpl)
    } catch (e) { newPath = null; toast(e) }
  }

  // ---- popovers: one at a time, fixed over the page, anchored to a cell or button.
  // `sel` finds the anchor again after a redraw; close(commit, refocus).
  function openPop(anchor, sel, build, opt = {}) {
    pop?.close(true)
    const el = h('div', 'bv-pop ' + (opt.cls || ''))
    const P = { el, sel, anchor, closed: false }
    P.place = () => {
      if (asSheet(el)) return // a phone: every menu, panel and picker is a bottom sheet
      const r = P.anchor.getBoundingClientRect(), vw = innerWidth, vh = innerHeight
      // panels become a full-width sheet on small screens
      if (opt.sheet && vw <= 720) {
        Object.assign(el.style, { left: '8px', width: vw - 16 + 'px', minWidth: '0', top: Math.round(Math.min(r.bottom + 4, vh - el.offsetHeight - 8)) + 'px' })
        return
      }
      el.style.minWidth = Math.min(opt.cover ? Math.max(r.width + 2, 260) : r.width, vw - 16) + 'px'
      const w = el.offsetWidth, ht = el.offsetHeight
      let top = opt.cover ? r.top - 1 : r.bottom + 4, left = opt.cover ? r.left - 1 : opt.align === 'right' ? r.right - w : r.left
      if (top + ht > vh - 8) top = Math.max(8, (opt.cover ? r.bottom + 1 : r.top - 4) - ht)
      left = Math.max(8, Math.min(left, vw - w - 8))
      el.style.top = Math.round(top) + 'px'; el.style.left = Math.round(left) + 'px'
    }
    const outside = e => { if (!el.contains(e.target) && !P.anchor.contains(e.target) && !P.side?.contains(e.target)) P.close(true) }
    P.close = (commit = true, refocus = false) => {
      if (P.closed) return
      P.closed = true
      P.side?.remove(); P.side = null
      if (pop === P) pop = null
      document.removeEventListener('pointerdown', outside, true)
      removeEventListener('scroll', P.place, true); removeEventListener('resize', P.place)
      el.remove()
      if (P.anchor.hasAttribute('aria-haspopup')) P.anchor.setAttribute('aria-expanded', 'false')
      opt.onClose?.(commit)
      if (refocus && P.anchor.isConnected) P.anchor.focus({ preventScroll: true })
    }
    pop = P
    if (anchor.hasAttribute('aria-haspopup')) anchor.setAttribute('aria-expanded', 'true')
    build(el, P)
    host.append(el)
    P.place()
    document.addEventListener('pointerdown', outside, true)
    addEventListener('scroll', P.place, true); addEventListener('resize', P.place)
    return P
  }
  // a keyboard-navigable menu of buttons
  function menuKeys(el, P) {
    el.setAttribute('role', 'menu')
    el.addEventListener('keydown', e => {
      const items = [...el.querySelectorAll('.bv-mi')], i = items.indexOf(document.activeElement)
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus() }
      else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); items[e.key === 'Home' ? 0 : items.length - 1]?.focus() }
      else if (e.key === 'Escape') { e.preventDefault(); P.close(false, true) }
      else if (e.key === 'Tab') { e.preventDefault(); P.close(false, true) }
    })
  }
  function mi(content, icon, on, checked, role = 'menuitem') {
    const b = h('button', 'bv-mi')
    b.type = 'button'; b.setAttribute('role', checked == null ? role : role === 'menuitem' ? 'menuitemcheckbox' : role)
    if (checked != null) b.setAttribute('aria-checked', String(!!checked))
    if (icon) b.append(Object.assign(h('span', 'bv-mi-ic'), { innerHTML: icon }))
    const t = h('span', 'bv-mi-t'); t.append(content); b.append(t)
    if (checked) b.append(Object.assign(h('span', 'bv-mi-check'), { innerHTML: IC.check }))
    b.onclick = on
    return b
  }
  const focusFirst = el => (el.querySelector('.bv-mi[aria-checked="true"]') || el.querySelector('.bv-mi'))?.focus()

  // ---- column header menu: sort, and the property's type
  function headMenu(b, v, c) {
    if (pop && pop.anchor === b) return pop.close(false)
    const s = st.sort && st.sort.view === v.name && st.sort.id === c.id ? st.sort.dir : null
    const sel = `[data-col-head="${CSS.escape(c.id)}"] .bv-th`
    openPop(b, sel, (el, P) => {
      menuKeys(el, P)
      const sort = dir => () => { st.sort = dir ? { view: v.name, id: c.id, dir } : null; P.close(false, true); draw() }
      el.append(mi('Sort ascending', IC.up, sort('ASC'), s === 'ASC'), mi('Sort descending', IC.down, sort('DESC'), s === 'DESC'))
      if (s) el.append(mi('Clear sort', IC.x, sort(null)))
      if (canSave() && v.total) {
        const cur = v.summaries?.[c.id], it = mi('Calculate', TYPE_IC.rollup, () => { el.replaceChildren(); totalItems(el, P, v, c); P.place(); focusFirst(el) })
        if (cur) it.append(h('span', 'bv-mi-note', cur))
        el.append(h('hr'), it)
      }
      if (canSave()) {
        const ids = colIds(v), i = ids.indexOf(c.id)
        el.append(h('hr'), mi('Rename', IC.rename, () => renameCol(el, P, v, c)))
        const at = i < 0 ? ids.length : i
        el.append(mi('Insert column left', IC.plus, () => { P.close(false); addColMenu(b, v, at, sel) }))
        el.append(mi('Insert column right', IC.plus, () => { P.close(false); addColMenu(b, v, at + 1, sel) }))
        if (i > 0) el.append(mi('Move left', IC.left, () => { P.close(false, true); moveCol(v, c.id, i - 1) }))
        if (i >= 0 && i < ids.length - 1) el.append(mi('Move right', IC.right, () => { P.close(false, true); moveCol(v, c.id, i + 1) }))
        if (ids.length > 1) el.append(mi('Hide', IC.hide, () => {
          P.close(false)
          host.querySelector(`[data-col-head="${CSS.escape(ids[i + 1] ?? ids[i - 1])}"] .bv-th`)?.focus({ preventScroll: true })
          setOrder(v, ids.filter(x => x !== c.id))
        }))
      }
      if (c.field?.type && propKey(c.id) && canSave()) {
        el.append(h('hr'), h('div', 'bv-pop-label', 'Property type'))
        // a new type converts the values in every row (and template), as changing it in a page does
        const set = ty => () => {
          P.close(false, true)
          const paths = v.rowPaths || [], k = propKey(c.id)
          // a saved formula stops being one: the pages keep their last values
          change(t => { let x = editBase(t, { type: 'property', id: c.id, key: 'type', value: ty }); if (savedFx(c.id)) { x = editBase(x, { type: 'property', id: c.id, key: 'computed', value: null }); x = editBase(x, { type: 'property', id: c.id, key: 'sheet', value: null }) } return x }, () => data.retypeRows?.(paths, k, ty))
        }
        const auto = h('span'); auto.append('Automatic', h('span', 'bv-mi-note', TYPE_LABEL[c.field.inferred] || 'Text'))
        el.append(mi(auto, TYPE_IC[c.field.inferred] || TYPE_IC.text, set(null), !c.field.configured && !savedFx(c.id)))
        // the database list takes this menu's place (no closing and reopening)
        const pickDb = () => { el.replaceChildren(); dbList(el, P, c.field.database, d => relink(c, d, v)); P.place(); focusFirst(el) }
        for (const t of PROP_TYPES) el.append(mi(TYPE_LABEL[t], TYPE_IC[t], t === 'relation' ? (c.field.type === 'relation' ? () => P.close(false, true) : pickDb) : set(t), c.field.configured && c.field.type === t && !savedFx(c.id)))
        // a formula takes the column's place in this view; the pages keep their values
        if (data.computeRows) el.append(mi(TYPE_LABEL.formula, TYPE_IC.formula, () => { P.close(false); formulaMenu(b, v, { sel, replace: c.id, name: c.label || c.id }) }, !!savedFx(c.id)))
        if (c.field.type === 'relation') {
          // which database it points at, and a way to change it
          el.append(h('hr'), h('div', 'bv-pop-label', 'Related database'))
          const db = c.field.database, it = mi(db ? dbName(db) : 'Choose a database', IC.base, pickDb)
          if (db) it.append(h('span', 'bv-mi-note', 'Change'))
          el.append(it)
        }
      }
      const ru = /^formula\./.test(c.id) && canSave() ? rollupOf(parsed.config, c.id) : null
      if (ru) el.append(h('hr'), mi('Edit rollup', TYPE_IC.rollup, () => { P.close(false); rollupMenu(b, v, { sel, id: c.id, ru }) }))
      else if (savedFx(c.id) && canSave() && data.computeRows) el.append(h('hr'), mi('Edit formula', TYPE_IC.formula, () => { P.close(false); formulaMenu(b, v, { sel, replace: c.id, name: c.label || c.id }) }))
      else if (/^formula\./.test(c.id) && canSave() && parsed.config?.formulas?.[c.id.slice(8)] != null) el.append(h('hr'), mi('Edit formula', TYPE_IC.formula, () => { P.close(false); formulaMenu(b, v, { sel, id: c.id }) }))
      // Delete: a property column deletes the property, from the base and every row (after asking),
      // as deleting it inside a page does; a formula column deletes the formula. What every file has
      // (folder, size…) can only be hidden. (Hide is this view only.)
      const whole = !!(propKey(c.id) && data.removeRows), fx = /^formula\./.test(c.id)
      if (canSave() && colIds(v).length > 1 && (whole || fx)) {
        const d = mi(whole ? 'Delete property' : 'Delete column', IC.trash, () => { P.close(false); whole ? deleteProperty(v, c) : deleteFormula(c) })
        d.classList.add('bv-danger'); el.append(h('hr'), d)
      }
    }, { cls: 'bv-menu' })
    pop.el.querySelector('.bv-mi')?.focus() // not the ticked type: that scrolls a phone's sheet past the top
  }

  // ---- a row's menu (its ⋯, or a right-click on the row): open, duplicate, delete its page
  function rowMenu(anchor, path, at) {
    if (pop && pop.anchor === anchor && !at) return pop.close(false)
    openPop(anchor, `[data-path="${CSS.escape(path)}"] .bv-row-more`, (el, P) => {
      menuKeys(el, P)
      if (data.open) el.append(mi('Open', TYPE_IC.file, () => { P.close(false); data.open(path) }))
      if (data.duplicateRow) el.append(mi('Duplicate', IC.copy, () => { P.close(false); data.duplicateRow(path) }))
      if (data.deleteRow) { el.append(h('hr')); const d = mi('Delete', IC.trash, () => { P.close(false); data.deleteRow(path).catch?.(toast) }); d.classList.add('bv-danger'); el.append(d) }
    }, { cls: 'bv-menu' })
    if (at) { pop.el.style.left = Math.round(Math.min(at.x, innerWidth - pop.el.offsetWidth - 8)) + 'px'; pop.el.style.top = Math.round(Math.min(at.y, innerHeight - pop.el.offsetHeight - 8)) + 'px' }
    focusFirst(pop.el)
  }

  // ---- delete a property: asked first, then out of the base and every row
  async function deleteProperty(v, c) {
    const key = propKey(c.id)
    let run
    try { run = await data.removeRows(v.rowPaths || [], key, propUses(o.text, key)) } catch (e) { return toast(e) }
    if (!run) return
    change(t => removePropFromBase(t, key), run)
  }

  // ---- delete a formula or rollup column: asked first, then the formula and its place in every view
  async function deleteFormula(c) {
    const name = c.id.slice(8)
    if (data.confirmDelete && !(await data.confirmDelete(c.label || name))) return
    change(t => removeFormulaFromBase(t, name))
  }

  // ---- columns: order, rename, add. The view's `order` holds the shown columns, in order.
  const colIds = v => v.columns.map(c => c.id)
  const setOrder = (v, ids) => change(t => editBase(t, { type: 'order', view: v.name, order: ids }))
  function moveCol(v, id, to, refocus = true) {
    const ids = colIds(v).filter(x => x !== id)
    ids.splice(to, 0, id)
    return setOrder(v, ids).then(() => refocus && host.querySelector(`[data-col-head="${CSS.escape(id)}"] .bv-th`)?.focus({ preventScroll: true }))
  }
  // the header menu turns into a name field; clearing it (or the property's own name) drops displayName
  // A property column renames the property itself: in the base and in every row (and template),
  // as renaming it in a page does. File and formula columns get a display name instead.
  function renameCol(el, P, v, c) {
    el.replaceChildren()
    const key = propKey(c.id), whole = !!(key && data.renameRows)
    const f = h('form', 'bv-pop-form'), inp = h('input', 'bv-pop-input'), lab = h('label', 'bv-pop-label', whole ? 'Property name' : 'Column name')
    const id = 'bv-r' + Math.random().toString(36).slice(2, 8)
    inp.id = id; lab.htmlFor = id; inp.value = whole ? c.label || key : c.label || ''; inp.autocomplete = 'off'; inp.spellcheck = false
    inp.placeholder = c.prop || c.id
    f.append(lab, inp)
    if (whole) f.append(h('p', 'bv-pop-empty', 'Renames it in every row.'))
    inp.oninput = () => inp.setCustomValidity('')
    f.onsubmit = e => {
      e.preventDefault()
      const t = inp.value.trim(), dflt = c.prop || c.id
      if (whole) {
        if (t === (c.label || key)) return P.close(false, true)
        const taken = t !== key && ((v.propKeys || []).includes(t) || Object.keys(parsed.config?.properties || {}).some(x => propKey(x) === t))
        const msg = !t ? 'Name the property.' : taken ? 'A property with this name already exists.' : !fmKeyOk(t) ? 'This name can’t be used as a property name.' : ''
        if (msg) { inp.setCustomValidity(msg); inp.reportValidity(); return }
        P.close(false, true)
        if (t === key) return change(x => editBase(x, { type: 'property', id: c.id, key: 'displayName', value: null }))
        const paths = v.rowPaths || []
        change(x => renamePropInBase(x, key, t), () => data.renameRows(paths, key, t))
        return
      }
      P.close(false, true)
      if (t === (c.label || '')) return
      change(x => editBase(x, { type: 'property', id: c.id, key: 'displayName', value: t && t !== dflt ? t : null }))
    }
    inp.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); P.close(false, true) } }
    el.append(f); P.place(); inp.focus(); inp.select()
  }
  // every column a view could show: front matter keys of the base's notes, then file fields and formulas
  const FILE_IDS = ['file.name', 'file.folder', 'file.path', 'file.ext', 'file.size', 'file.ctime', 'file.mtime', 'file.tags', 'file.links']
  function allCols(v) {
    const P = parsed.config?.properties || {}, out = [], seen = new Set()
    const add = (id, kind) => { if (seen.has(id)) return; seen.add(id); out.push({ id, kind, label: colLabel(id) }) }
    for (const c of v.columns) add(c.id, c.kind)
    for (const k of v.propKeys || []) if (![...seen].some(x => propKey(x) === k)) add(k, 'note')
    for (const k of Object.keys(P)) add(k, /^file\./.test(k) ? 'file' : /^formula\./.test(k) ? 'formula' : 'note')
    for (const k of Object.keys(parsed.config?.formulas || {})) add('formula.' + k, 'formula')
    for (const k of FILE_IDS) if (!(k === 'file.name' && seen.has('file.basename'))) add(k, 'file')
    return out
  }
  const FILE_NAMES = { 'file.name': 'Name', 'file.basename': 'Name', 'file.folder': 'Folder', 'file.path': 'Path', 'file.ext': 'Extension', 'file.size': 'Size', 'file.ctime': 'Created', 'file.mtime': 'Modified', 'file.tags': 'Tags', 'file.links': 'Links' }
  function colLabel(id) {
    const P = parsed.config?.properties || {}, k = propKey(id)
    for (const x of [id, k && 'note.' + k, k]) if (x && P[x] && P[x].displayName != null) return String(P[x].displayName)
    return FILE_NAMES[id] || (/^formula\./.test(id) ? id.slice(8) : k || id)
  }
  const colIcon = c => c.kind === 'file' || /^file\./.test(c.id) ? TYPE_IC.file : c.kind === 'formula' || /^formula\./.test(c.id) ? TYPE_IC.formula : TYPE_IC[c.field?.type] || TYPE_IC.text

  // Insert column left/right (header menu): a name and a type at once. Pick a type to get a column of
  // that type (named after it unless a name is typed); Enter after a name makes a Text one. A typed
  // name that matches a property the notes already have offers that one instead.
  function addColMenu(b, v, at = colIds(v).length, sel = '.bv-th') {
    if (pop && pop.anchor === b) return pop.close(false)
    openPop(b, sel, (el, P) => {
      menuKeys(el, P)
      const inp = h('input', 'bv-pop-input'), list = h('div', 'bv-pop-list'), shown = new Set(colIds(v))
      inp.placeholder = 'Property name'; inp.setAttribute('aria-label', 'Name of the new property'); inp.autocomplete = 'off'; inp.spellcheck = false
      const head = h('div', 'bv-pop-form'); head.append(inp)
      el.append(head, list)
      const cands = allCols(v).filter(c => !shown.has(c.id))
      const taken = new Set([...allCols(v).flatMap(c => [c.id, c.label]), ...shown].map(x => String(x).toLowerCase()))
      const free = base => { let n = base; for (let k = 2; taken.has(n.toLowerCase()); k++) n = base + ' ' + k; return n }
      const focusCol = id => host.querySelector(`[data-col-head="${CSS.escape(id)}"] .bv-th`)?.focus({ preventScroll: true })
      const add = (id, ty, db) => {
        if (ty === 'relation' && db === undefined) { el.replaceChildren(); dbList(el, P, null, d => add(id, ty, d)); P.place(); return focusFirst(el) }
        // a relation without a typed name is named after its database
        if (id == null) id = free(ty === 'relation' && db ? dbName(db) : TYPE_LABEL[ty] || 'Property')
        P.close(false, true)
        const ids = colIds(v); ids.splice(Math.min(at, ids.length), 0, id)
        change(t => {
          const x = editBase(t, { type: 'order', view: v.name, order: ids })
          return ty === 'relation' ? setRelation(x, id, db) : ty ? editBase(x, { type: 'property', id, key: 'type', value: ty }) : x
        }, () => { if (propKey(id)) data.addRows?.(propKey(id), ty) }).then(() => focusCol(id))
      }
      const exItem = c => { const it = mi(c.label, colIcon(c), () => add(c.id)); if (c.label !== c.id) it.append(h('span', 'bv-mi-note', c.id)); return it }
      // the submenu's list: your properties, then formulas, then what every file has
      const exList = () => {
        const kind = c => /^file\./.test(c.id) ? 'file' : /^formula\./.test(c.id) ? 'formula' : 'note', out = []
        for (const [k, title] of [['note', null], ['formula', 'Formulas'], ['file', 'File info']]) {
          const cs = cands.filter(c => kind(c) === k)
          if (!cs.length) continue
          if (title) out.push(h('div', 'bv-pop-label', title))
          out.push(...cs.map(c => { const it = exItem(c); if (k !== 'note') it.querySelector('.bv-mi-note')?.remove(); return it }))
        }
        return out
      }
      // "Already in your notes": a submenu beside this one (on hover, click or →); on a phone, in place
      let sideT = 0
      const closeSide = (refocus = false) => { clearTimeout(sideT); if (!P.side) return; P.side.remove(); P.side = null; refocus && list.querySelector('.bv-ex')?.focus() }
      const openSide = (item, focus) => {
        clearTimeout(sideT)
        if (asSheet(el)) { list.replaceChildren(mi('Back', IC.back, () => { paint(); list.querySelector('.bv-ex')?.focus() }), h('hr'), ...exList()); list.querySelector('.bv-mi')?.focus(); return }
        if (!P.side) {
          const side = P.side = h('div', 'bv-pop bv-menu bv-side'), sl = h('div', 'bv-pop-list')
          side.setAttribute('role', 'menu'); side.setAttribute('aria-label', 'Already in your notes')
          sl.append(...exList()); side.append(sl); document.body.append(side)
          const m = el.getBoundingClientRect(), r = item.getBoundingClientRect(), w = side.offsetWidth, ht = side.offsetHeight
          side.style.left = Math.round(m.right + 4 + w <= innerWidth - 8 ? m.right + 4 : Math.max(8, m.left - 4 - w)) + 'px'
          side.style.top = Math.round(Math.max(8, Math.min(r.top - 5, innerHeight - ht - 8))) + 'px'
          side.addEventListener('pointerenter', () => clearTimeout(sideT))
          side.addEventListener('keydown', e => {
            const its = [...side.querySelectorAll('.bv-mi')], i = its.indexOf(document.activeElement)
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); its[(i + (e.key === 'ArrowDown' ? 1 : -1) + its.length) % its.length]?.focus() }
            else if (e.key === 'ArrowLeft' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSide(true) }
            else if (e.key === 'Tab') { e.preventDefault(); P.close(false, true) }
          })
        }
        if (focus) P.side.querySelector('.bv-mi')?.focus()
      }
      list.addEventListener('pointerover', e => {
        const it = e.target.closest('.bv-mi'); if (!it) return
        clearTimeout(sideT)
        if (it.classList.contains('bv-ex')) sideT = setTimeout(() => openSide(it, false), 120)
        else if (P.side) sideT = setTimeout(() => { if (!P.side?.matches(':hover')) closeSide() }, 200)
      })
      const paint = () => {
        const q = inp.value.trim(), lq = q.toLowerCase()
        list.replaceChildren(); closeSide()
        if (!q && cands.length) {
          const ex = mi('Already in your notes', IC.props, () => openSide(ex, true))
          ex.classList.add('bv-ex'); ex.setAttribute('aria-haspopup', 'menu')
          ex.append(Object.assign(h('span', 'bv-mi-sub'), { innerHTML: IC.chev }))
          ex.addEventListener('keydown', e => { if (e.key === 'ArrowRight') { e.preventDefault(); openSide(ex, true) } })
          list.append(ex, h('hr'))
        }
        const hits = lq ? cands.filter(c => c.label.toLowerCase().includes(lq) || c.id.toLowerCase().includes(lq)).slice(0, 8) : []
        if (hits.length) {
          list.append(h('div', 'bv-pop-label', 'Already in your notes'))
          for (const c of hits) list.append(exItem(c))
        }
        const same = shown.has(q) || cands.some(c => c.id.toLowerCase() === lq || c.label.toLowerCase() === lq)
        if (q && shown.has(q)) list.append(h('p', 'bv-pop-empty', 'That column is already shown.'))
        else if (!same && !/^(file|formula|this)\./.test(q)) {
          if (hits.length) list.append(h('hr'))
          list.append(h('div', 'bv-pop-label', q ? 'New property “' + q + '” as' : 'New property'))
          for (const ty of PROP_TYPES) list.append(mi(TYPE_LABEL[ty], TYPE_IC[ty], () => add(q || (ty === 'relation' ? null : free(TYPE_LABEL[ty])), ty)))
          list.append(mi('Rollup', TYPE_IC.rollup, () => { P.close(false); rollupMenu(b, v, { sel, at, name: q }) }))
          list.append(mi('Formula', TYPE_IC.formula, () => { P.close(false); formulaMenu(b, v, { sel, at, name: q }) }))
        }
      }
      inp.oninput = paint
      inp.onkeydown = e => {
        if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.bv-mi')?.focus() }
        else if (e.key === 'Enter') {
          e.preventDefault()
          const q = inp.value.trim(), lq = q.toLowerCase(), hit = cands.find(c => c.id.toLowerCase() === lq || c.label.toLowerCase() === lq)
          if (hit) add(hit.id); else if (q && !shown.has(q) && !/^(file|formula|this)\./.test(q)) add(q, 'text')
        }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); P.close(false, true) }
      }
      el.addEventListener('keydown', e => { if (e.key === 'ArrowUp' && document.activeElement === list.querySelector('.bv-mi')) { e.preventDefault(); e.stopImmediatePropagation(); inp.focus() } }, true)
      paint()
      P.focus = inp
    }, { cls: 'bv-menu bv-addmenu' })
    if (!coarse()) pop.focus.focus()
  }

  // ---- relations and rollups
  // databases a relation can point at: bases in a folder of their own name
  const databases = () => (data.paths?.() || []).filter(p => /\.base$/i.test(p) && p.includes('/') && stemOf(p) === p.split('/').slice(-2, -1)[0]).sort((a, b) => dbName(a).localeCompare(dbName(b)))
  const dbName = p => stemOf(p)
  const setRelation = (t, id, db) => editBase(editBase(t, { type: 'property', id, key: 'type', value: 'relation' }), { type: 'property', id, key: 'database', value: db })
  // the relation columns of this base: [{name, database}]
  const relations = () => Object.entries(parsed.config?.properties || {}).filter(([id, pc]) => pc && normType(pc.type) === 'relation' && propKey(id)).map(([id, pc]) => ({ name: propKey(id), database: pc.database != null ? String(pc.database) : null }))
  // the databases a relation can point at, the current one ticked; each with the folder it's in
  function dbMenu(anchor, sel, current, pick) {
    openPop(anchor, sel, (el, P) => { menuKeys(el, P); dbList(el, P, current, pick) }, { cls: 'bv-menu' })
    focusFirst(pop.el)
  }
  function dbList(el, P, current, pick) {
    const dbs = databases()
    el.append(h('div', 'bv-pop-label', 'Relate to pages of'))
    if (!dbs.length) el.append(h('p', 'bv-pop-empty', 'There are no databases yet.'))
    for (const d of dbs) {
      const where = d === o.path ? 'this database' : d.split('/').slice(0, -2).join(' › ') || 'top level'
      const it = mi(dbName(d), IC.base, () => { P.close(false, true); if (d !== current) pick(d) }, d === current)
      it.insertBefore(h('span', 'bv-mi-note', where), it.querySelector('.bv-mi-check'))
      el.append(it)
    }
  }
  // a relation pointed at another database: its links (to pages of the old one) are emptied in this database's
  // pages, after asking when there are any, and then the column points at the new one
  async function relink(c, db, v) {
    const k = propKey(c.id), had = new Map()
    for (const n of [...relationRows(o.path, notes), ...v.groups.flatMap(g => g.rows).map(r => ({ path: r.path, props: notes.find(n => n.path === r.path)?.props || {} }))])
      if (k && !had.has(n.path)) { const x = Object.keys(n.props).find(key => key.toLowerCase() === k.toLowerCase()); if (x && [n.props[x]].flat().some(y => y != null && y !== '')) had.set(n.path, x) }
    const name = c.label || c.id
    if (had.size) {
      const ok = await confirmDlg({ title: `Relate ${name} to ${dbName(db)}?`, body: `In this column, ${had.size === 1 ? 'one page links' : had.size + ' pages link'} to pages of ${c.field.database ? dbName(c.field.database) : 'another database'}. Changing the database removes those links.`, ok: 'Change database' })
      if (!ok) return
    }
    // a column named after its database (or not named at all) takes the new database's name
    const old = c.field.database ? dbName(c.field.database) : null, k0 = propKey(c.id) || c.id
    const follow = name.toLowerCase() === k0.toLowerCase() || (old && name.toLowerCase() === old.toLowerCase())
    if (!(await change(x => {
      x = setRelation(x, c.id, db)
      return follow ? editBase(x, { type: 'property', id: c.id, key: 'displayName', value: dbName(db) === k0 ? null : dbName(db) }) : x
    }))) return
    let failed = 0
    for (const [path, key] of had) { try { await data.updateProp(path, key, null) } catch { failed++ } }
    const now = follow ? dbName(db) : name
    data.notify?.(failed ? `${now} now relates to ${dbName(db)}, but ${failed} page${failed === 1 ? '' : 's'} couldn’t be cleared.` : follow ? `${name} is now ${now}, related to pages of ${dbName(db)}.` : `${name} now relates to pages of ${dbName(db)}.`)
  }
  // a rollup: a relation, a property of its pages and what to do with them, saved as an Obsidian formula.
  // e: {sel, at, name} for a new column, {sel, id, ru} to edit one
  function rollupMenu(anchor, v, e) {
    const rels = relations()
    openPop(anchor, e.sel, (el, P) => {
      const form = h('form', 'bv-pop-form bv-rollup')
      el.append(h('div', 'bv-pop-label', e.id ? 'Rollup' : 'New rollup'))
      if (!rels.length) {
        el.append(h('p', 'bv-pop-empty', 'A rollup sums, counts or shows what related pages have. Add a Relation column first.'))
        return
      }
      const field = (lab, ctl) => { const l = h('label', 'bv-rf'); l.append(h('span', 'bv-rf-l', lab), ctl); return l }
      const sel = (opts, cur) => { const x = h('select', 'bv-input'); for (const [val, text] of opts) { const op = h('option', null, text); op.value = val; if (val === cur) op.selected = true; x.append(op) } return x }
      const name = h('input', 'bv-input'); name.value = e.id ? e.id.slice(8) : e.name || ''; name.placeholder = 'Rollup'; name.autocomplete = 'off'
      const rel = sel(rels.map(r => [r.name, r.name + (r.database ? ' → ' + dbName(r.database) : '')]), e.ru?.relation ?? rels[0].name)
      const prop = h('select', 'bv-input'), fn = sel(ROLLUPS.map(([k, n, w]) => [k, w ? n + ' · ' + w : n]), e.ru?.fn ?? 'sum')
      const fillProps = keep => {
        const r = rels.find(x => x.name === rel.value), keys = new Map()
        for (const n of relationRows(r?.database, notes)) for (const k of Object.keys(n.props)) keys.set(k, (keys.get(k) || 0) + 1)
        const ks = [...keys].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(x => x[0])
        prop.replaceChildren()
        for (const [val, text] of [['', 'The pages themselves'], ...ks.map(k => [k, k])]) { const op = h('option', null, text); op.value = val; prop.append(op) }
        prop.value = keep != null && [...prop.options].some(x => x.value === keep) ? keep : ks.includes('Hours') ? 'Hours' : ks[0] ?? ''
      }
      fillProps(e.ru ? e.ru.property ?? '' : null)
      rel.onchange = () => fillProps(prop.value)
      const ok = h('button', 'bv-btn bv-primary', e.id ? 'Save' : 'Add rollup'); ok.type = 'submit'
      form.append(...(e.id ? [] : [field('Name', name)]), field('Relation', rel), field('Property', prop), field('Calculate', fn), ok)
      form.onsubmit = ev => {
        ev.preventDefault()
        const ru = { relation: rel.value, property: prop.value || null, fn: fn.value }
        const taken = new Set(Object.keys(parsed.config?.formulas || {}).map(x => x.toLowerCase()))
        let nm = e.id ? e.id.slice(8) : (name.value.trim().replace(/[.:#[\]]/g, ' ').trim() || (ROLLUPS.find(x => x[0] === ru.fn)?.[1] ?? 'Rollup') + ' ' + (ru.property || ru.relation))
        if (!e.id) for (let k = 2, b0 = nm; taken.has(nm.toLowerCase()); k++) nm = b0 + ' ' + k
        const id = 'formula.' + nm
        P.close(false, true)
        change(t => {
          let x = editBase(t, { type: 'formula', name: nm, value: rollupFormula(ru) })
          x = editBase(x, { type: 'property', id, key: 'rollup', value: { relation: ru.relation, property: ru.property, function: ru.fn } })
          if (!e.id) { const ids = colIds(v); ids.splice(Math.min(e.at ?? ids.length, ids.length), 0, id); x = editBase(x, { type: 'order', view: v.name, order: ids }) }
          return x
        })
      }
      form.addEventListener('keydown', ev => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); P.close(false, true) } })
      el.append(form)
      P.focus = e.id ? rel : name
    }, { cls: 'bv-menu bv-addmenu' })
    if (!coarse()) pop.focus?.focus()
  }
  // A formula column, typed the spreadsheet way (=Price * Qty, =DAYS(Due, Start)) or as an Obsidian
  // formula. The spreadsheet text is saved beside the formula it becomes, for editing it again.
  function formulaMenu(anchor, v, e) {
    const F = parsed.config?.formulas || {}, name0 = e.id ? e.id.slice(8) : null
    // a property turned into a formula can't use itself
    const cols = allCols(v).filter(c => c.id !== e.id && c.id !== e.replace).map(c => ({ id: c.id, label: c.label || c.id }))
    openPop(anchor, e.sel, (el, P) => {
      const form = h('form', 'bv-pop-form bv-rollup bv-formula')
      el.append(h('div', 'bv-pop-label', e.id || e.replace ? 'Formula' + (e.replace ? ' for “' + e.name + '”' : '') : 'New formula'))
      const field = (lab, ctl) => { const l = h('label', 'bv-rf'); l.append(h('span', 'bv-rf-l', lab), ctl); return l }
      const name = h('input', 'bv-input'); name.value = e.name || ''; name.placeholder = 'Formula'; name.autocomplete = 'off'
      const src = h('input', 'bv-input bv-fx-src'); src.autocomplete = 'off'; src.spellcheck = false; src.placeholder = '=Price * Qty'
      if (e.id) {
        const sh = sheetOf(parsed.config, e.id), r = sh && sheetToExpr(sh, cols)
        src.value = r && r.expr === String(F[name0]) ? sh : String(F[name0] ?? '')
      }
      const saved = e.replace ? savedFx(e.replace) : null
      if (saved) { const r = saved.sheet && sheetToExpr(saved.sheet, cols); src.value = r && r.expr === saved.expr ? saved.sheet : saved.expr }
      const out = h('div', 'bv-fx-out'), help = h('details', 'bv-fx-help'), sum = h('summary', null, 'Functions and columns')
      help.append(sum,
        h('p', null, 'Start with = and name columns as they’re shown, in [brackets] when they have spaces: =[Due date] - TODAY(), =DAYS(End, Start), =IF(Done, "✓", "").'),
        h('p', 'bv-fx-fns', SHEET_FUNCTIONS.join(' · ')),
        h('p', null, 'Columns: ' + cols.filter(c => !/^file\.(?!name)/.test(c.id)).map(c => c.label).join(', ')),
        h('p', null, 'Without =, it’s an Obsidian formula, saved as typed.'))
      // the formula, as saved: {expr, sheet} or {error}
      const read = () => {
        const t = src.value.trim()
        if (!t) return { error: 'Type a formula, like =Price * Qty.' }
        if (!t.startsWith('=')) return { expr: t, sheet: null }
        const r = sheetToExpr(t, cols), m = /no column called “(.*)”/.exec(r.error || '')
        if (m && e.replace && [e.name, propKey(e.replace)].some(x => String(x).toLowerCase() === m[1].toLowerCase())) return { error: `The formula replaces “${e.name}”, so it can’t use it.` }
        return r.error ? r : { expr: r.expr, sheet: t }
      }
      const show = () => {
        const r = read(); out.classList.toggle('bv-fx-err', !!r.error)
        if (r.error) { out.textContent = src.value.trim() ? r.error : ''; return }
        const p0 = v.groups?.find(g => g.rows.length)?.rows[0]?.path, first = notes && p0 ? notes.find(n => n.path === p0) : null
        if (!first) { out.textContent = ''; return }
        const res = evaluate(r.expr, first, { formulas: F, notes, thisPath: o.thisPath || o.path, basePath: o.path, resolve: resolverFor(data) })
        if (res.errors.length) { out.classList.add('bv-fx-err'); out.textContent = res.errors[0]; return }
        out.textContent = (rowName(first.path) || stemOf(first.path)) + ': ' + (formatValue(res.value).text || '(empty)')
      }
      src.oninput = show
      const ok = h('button', 'bv-btn bv-primary', e.id || saved ? 'Save' : e.replace ? 'Use formula' : 'Add formula'); ok.type = 'submit'
      const had = e.replace && !saved ? (v.groups || []).flatMap(g => g.rows).filter(r => { const x = r.cells[e.replace]; return x != null && x !== '' && !(Array.isArray(x) && !x.length) }).length : 0
      const note = e.replace ? h('p', 'bv-fx-note', `Each page’s “${e.name}” is worked out by this formula and saved in the page, kept up to date as the page changes.` + (had ? ` The values ${had === 1 ? 'one page has' : had + ' pages have'} now are replaced.` : '')) : null
      form.append(...(e.id || e.replace ? [] : [field('Name', name)]), field('Formula', src), out, ...(note ? [note] : []), help, ok)
      form.onsubmit = ev => {
        ev.preventDefault()
        const r = read()
        if (r.error) { out.classList.add('bv-fx-err'); out.textContent = r.error; return src.focus() }
        // a property turned into a formula: the base says how to work it out, then every page gets its value
        if (e.replace) {
          P.close(false, true)
          return change(t => {
            const x = editBase(t, { type: 'property', id: e.replace, key: 'computed', value: r.expr })
            return editBase(x, { type: 'property', id: e.replace, key: 'sheet', value: r.sheet })
          }, () => data.computeRows(null, e.name))
        }
        const taken = new Set([...Object.keys(F), ...allCols(v).flatMap(c => [c.id, c.label || c.id])].map(x => String(x).toLowerCase()))
        let nm = name0 ?? (name.value.trim().replace(/[.:#[\]]/g, ' ').trim() || 'Formula')
        if (!e.id) for (let k = 2, b0 = nm; taken.has(nm.toLowerCase()); k++) nm = b0 + ' ' + k
        // a new formula column in a folder's database: a property, with its value saved in every page
        if (!e.id && data.computeRows) {
          if (!fmKeyOk(nm)) { out.classList.add('bv-fx-err'); out.textContent = 'This name can’t be used as a property name.'; return name.focus() }
          P.close(false, true)
          return change(t => {
            let x = editBase(t, { type: 'property', id: nm, key: 'computed', value: r.expr })
            x = editBase(x, { type: 'property', id: nm, key: 'sheet', value: r.sheet })
            const ids = colIds(v); ids.splice(Math.min(e.at ?? ids.length, ids.length), 0, nm)
            return editBase(x, { type: 'order', view: v.name, order: ids })
          }, () => data.computeRows(null, nm))
        }
        const id = 'formula.' + nm
        P.close(false, true)
        change(t => {
          let x = editBase(t, { type: 'formula', name: nm, value: r.expr })
          x = editBase(x, { type: 'property', id, key: 'sheet', value: r.sheet })
          if (!e.id) { const ids = colIds(v); ids.splice(Math.min(e.at ?? ids.length, ids.length), 0, id); x = editBase(x, { type: 'order', view: v.name, order: ids }) }
          return x
        })
      }
      form.addEventListener('keydown', ev => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); P.close(false, true) } })
      el.append(form); show()
      P.focus = e.id || e.replace ? src : name
    }, { cls: 'bv-menu bv-addmenu bv-fxpop' })
    if (!coarse()) pop.focus?.focus()
  }

  // ---- totals: one per column under a table, saved in the view's `summaries` (as Obsidian does)
  function sumKind(v, c) {
    const ty = c.field?.type
    if (ty === 'number' || ty === 'checkbox' || ty === 'date') return ty
    // a formula or file column: what its values are
    const vals = v.groups.flatMap(g => g.rows.map(r => r.cells[c.id])).filter(x => x != null && x !== '')
    if (vals.length && vals.every(x => typeof x === 'number')) return 'number'
    if (vals.length && vals.every(x => x instanceof Date)) return 'date'
    return null
  }
  function totalsRow(v, cols) {
    const S = v.summaries || {}
    if (!cols.some(c => S[c.id])) return null
    const tr = h('tr', 'bv-totals'), rows = v.groups.flatMap(g => g.rows)
    for (const c of cols) {
      const td = h('td'); td.dataset.col = c.id
      if (colWidth(v, c.id)) sizeCell(td, colWidth(v, c.id))
      const fn = S[c.id], b = h('button', 'bv-total' + (fn || isTitle(c.id) ? ' bv-on' : '')); b.type = 'button'
      if (fn) {
        const val = summarize(fn, rows.map(r => r.cells[c.id]))
        b.append(h('span', 'bv-total-l', fn), h('span', 'bv-total-v', formatValue(val).text || '–'))
      } else b.append(h('span', 'bv-total-l', isTitle(c.id) ? rows.length + ' rows' : 'Calculate'))
      b.title = fn ? fn + ' of ' + (c.label || c.id) : 'Show a total for ' + (c.label || c.id)
      if (canSave()) b.onclick = () => totalMenu(b, v, c)
      else b.disabled = true
      td.append(b); tr.append(td)
    }
    return tr
  }
  // no totals yet: a strip under the table offers one for the column the pointer is over
  function totalStrip(v, cols, wrap) {
    const strip = h('div', 'bv-totstrip'), b = h('button', 'bv-total'), l = h('span', 'bv-total-l')
    b.type = 'button'; b.tabIndex = -1; b.hidden = true; b.append(l); strip.append(b)
    let cur = null
    strip.onpointermove = e => {
      if (e.pointerType === 'touch' || (pop && pop.anchor === b)) return
      const i = [...wrap.querySelectorAll('thead th')].findIndex(th => { const r = th.getBoundingClientRect(); return e.clientX >= r.left && e.clientX < r.right })
      b.hidden = i < 0
      if (i < 0) return
      cur = cols[i]
      const s = strip.getBoundingClientRect(), r = wrap.querySelectorAll('thead th')[i].getBoundingClientRect()
      const left = Math.max(r.left, s.left), right = Math.min(r.right, s.right)
      Object.assign(b.style, { left: left - s.left + 'px', width: right - left + 'px' })
      l.textContent = isTitle(cur.id) ? v.groups.reduce((n, g) => n + g.rows.length, 0) + ' rows' : 'Calculate'
      b.title = 'Show a total for ' + (cur.label || cur.id)
    }
    strip.onpointerleave = () => { if (!(pop && pop.anchor === b)) b.hidden = true }
    b.onclick = () => totalMenu(b, v, cur, () => { b.hidden = true })
    return strip
  }
  function totalItems(el, P, v, c) {
    const kind = sumKind(v, c), cur = v.summaries?.[c.id] || null
    const set = fn => () => {
      P.close(false, true)
      const next = { ...(v.summaries || {}) }
      if (fn) next[c.id] = fn; else delete next[c.id]
      change(t => editBase(t, { type: 'set', view: v.name, key: 'summaries', value: Object.keys(next).length ? next : null }))
    }
    el.append(mi('None', IC.x, set(null), !cur))
    for (const group of [kind && SUMMARIES[kind], SUMMARIES.any].filter(Boolean)) {
      el.append(h('hr'))
      for (const fn of group) el.append(mi(fn, null, set(fn), cur === fn))
    }
  }
  function totalMenu(b, v, c, onClose) {
    if (pop && pop.anchor === b) return pop.close(false)
    openPop(b, `.bv-totals [data-col="${CSS.escape(c.id)}"] .bv-total`, (el, P) => { menuKeys(el, P); totalItems(el, P, v, c) }, { cls: 'bv-menu', onClose })
    focusFirst(pop.el)
  }

  // the pages of a relation cell: the related database's rows, searchable, ticked when linked.
  // Saved once, when it closes, as a list of [[links]]; links it can't place are kept as they were.
  function relPick(td, v, id, row, p, field) {
    if (pop && pop.anchor === td) return
    if (!field.database) return toast(new Error('Choose this relation’s database first: open the column’s menu and pick Relation.'))
    const k = keyOf(v, id), res = resolverFor(data)
    const raw = p ? [p.value].flat().filter(x => x != null && x !== '').map(String) : []
    const cands = relationRows(field.database, notes).filter(n => n.path !== row.path).sort((a, b) => stemOf(a.path).localeCompare(stemOf(b.path)))
    const at = x => { const m = /^\[\[([^\]|#]+)/.exec(x.trim()); return m ? res(m[1], row.path) : null }
    const chosen = new Set(raw.map(at).filter(Boolean)), start = [...chosen].sort().join('\n')
    const others = raw.filter(x => !at(x) || !cands.some(n => n.path === at(x)))
    const md = (data.paths?.() || []).filter(x => /\.md$/i.test(x)), base = x => stemOf(x).toLowerCase()
    const linkFor = path => { const b = base(path), one = md.filter(x => base(x) === b).length <= 1; return '[[' + (one ? stemOf(path) : path.replace(/\.md$/i, '')) + ']]' }
    openPop(td, `[data-path="${CSS.escape(row.path)}"] [data-col="${CSS.escape(id)}"]`, (el, P) => {
      menuKeys(el, P)
      const inp = h('input', 'bv-pop-input'), list = h('div', 'bv-pop-list')
      inp.placeholder = 'Find a page in ' + dbName(field.database); inp.autocomplete = 'off'; inp.spellcheck = false
      const head = h('div', 'bv-pop-form'); head.append(inp); el.append(head, list)
      const paint = () => {
        const q = inp.value.trim().toLowerCase()
        const hits = cands.filter(n => !q || stemOf(n.path).toLowerCase().includes(q)).sort((a, b) => (chosen.has(b.path) - chosen.has(a.path)) || 0).slice(0, 60)
        list.replaceChildren(...hits.map(n => mi(stemOf(n.path), TYPE_IC.file, () => { chosen.has(n.path) ? chosen.delete(n.path) : chosen.add(n.path); const f = document.activeElement === inp; paint(); f && inp.focus() }, chosen.has(n.path))))
        if (!hits.length) list.append(h('p', 'bv-pop-empty', cands.length ? 'No page matches.' : dbName(field.database) + ' has no pages yet.'))
      }
      inp.oninput = paint
      inp.onkeydown = ev => {
        if (ev.key === 'ArrowDown') { ev.preventDefault(); list.querySelector('.bv-mi')?.focus() }
        else if (ev.key === 'Enter') { ev.preventDefault(); list.querySelector('.bv-mi')?.click() }
        else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); P.close(true, true) }
      }
      paint()
      P.focus = inp
    }, {
      cover: true, cls: 'bv-sel bv-relpick',
      onClose: () => {
        td.classList.remove('bv-open')
        if ([...chosen].sort().join('\n') === start) return
        const keep = cands.filter(n => chosen.has(n.path)).map(n => raw.find(x => at(x) === n.path) ?? linkFor(n.path))
        const val = [...keep, ...others]
        save(row.path, k, val.length ? val : null)
      },
    })
    td.classList.add('bv-open')
    if (!coarse()) pop.focus.focus({ preventScroll: true })
  }

  // ---- views: add, rename, duplicate, change type, move, delete. Names are unique; the last view stays.
  const VIEW_LABEL = { table: 'Table', cards: 'Cards', list: 'List' }
  const viewNames = () => (parsed.config?.views || []).map((x, i) => x?.name != null ? String(x.name) : `View ${i + 1}`)
  function freeName(base, taken = viewNames()) {
    if (!taken.includes(base)) return base
    for (let n = 2; ; n++) if (!taken.includes(`${base} ${n}`)) return `${base} ${n}`
  }
  const goView = name => { st.view = name; st.touched = true }
  function addViewMenu(b, v) {
    if (pop && pop.anchor === b) return pop.close(false)
    openPop(b, '.bv-tab-add', (el, P) => {
      menuKeys(el, P)
      el.append(h('div', 'bv-pop-label', 'New view'))
      for (const ty of ['table', 'cards', 'list']) el.append(mi(VIEW_LABEL[ty], IC[ty === 'table' ? 'base' : ty], () => {
        P.close(false)
        // "Table 2" when the base already has a table, and so on
        const n = (parsed.config?.views || []).filter(x => (x?.type || 'table') === ty).length, label = VIEW_LABEL[ty]
        const taken = viewNames()
        let name = n ? '' : freeName(label)
        for (let k = n + 1; !name; k++) if (!taken.includes(`${label} ${k}`)) name = `${label} ${k}`
        const view = { type: ty, name, ...(v.columns.length ? { order: colIds(v) } : {}) }
        change(t => editBase(t, { type: 'view-add', view }), () => goView(name)).then(() => tabFocus(name))
      }))
    }, { cls: 'bv-menu' })
    focusFirst(pop.el)
  }
  const tabFocus = name => host.querySelector(`.bv-tab[data-view="${CSS.escape(name)}"]`)?.focus({ preventScroll: true })
  function tabMenu(anchor, r, i) {
    if (pop && pop.anchor === anchor) return pop.close(false)
    const x = r.views[i], n = r.views.length
    openPop(anchor, anchor.classList.contains('bv-tab-more') ? '.bv-tab-more' : `.bv-tab[data-view="${CSS.escape(x.name)}"]`, (el, P) => {
      menuKeys(el, P)
      el.append(mi('Rename', IC.rename, () => { P.close(false); renameTab(host.querySelector(`.bv-tab[data-view="${CSS.escape(x.name)}"]`), r, i) }),
        mi('Duplicate', IC.copy, () => {
          P.close(false)
          const name = freeName(x.name + ' copy')
          change(t => editBase(t, { type: 'view-duplicate', view: i, name }), () => goView(name)).then(() => tabFocus(name))
        }))
      el.append(h('hr'), h('div', 'bv-pop-label', 'Layout'))
      for (const ty of ['table', 'cards', 'list']) el.append(mi(VIEW_LABEL[ty], IC[ty === 'table' ? 'base' : ty], () => {
        P.close(false, true)
        if (ty !== x.type) change(t => editBase(t, { type: 'set', view: i, key: 'type', value: ty }))
      }, ty === x.type, 'menuitemradio'))
      if (n > 1) {
        el.append(h('hr'))
        if (i > 0) el.append(mi('Move left', IC.left, () => { P.close(false); moveView(r, i, i - 1) }))
        if (i < n - 1) el.append(mi('Move right', IC.right, () => { P.close(false); moveView(r, i, i + 1) }))
        el.append(h('hr'))
        const del = mi('Delete view', IC.trash, async () => {
          P.close(false)
          const ok = await confirmDlg({ title: `Delete the “${x.name}” view?`, body: 'The notes stay as they are. Only this view is removed from the base.', ok: 'Delete view' })
          if (!ok) return tabFocus(x.name)
          const next = r.views[i + 1]?.name ?? r.views[i - 1]?.name
          change(t => editBase(t, { type: 'view-delete', view: i }), () => goView(next)).then(() => tabFocus(next))
        })
        del.classList.add('bv-mi-danger'); el.append(del)
      }
    }, { cls: 'bv-menu' })
    focusFirst(pop.el)
  }
  function moveView(r, from, to) {
    const name = r.views[from].name, shown = r.view.name
    return change(t => editBase(t, { type: 'view-move', view: from, to }), () => goView(shown)).then(() => tabFocus(name))
  }
  // rename in place: the tab becomes a field; Enter or leaving saves, Esc cancels
  function renameTab(b, r, i) {
    if (!b) return
    const old = r.views[i].name, inp = h('input', 'bv-tab-input')
    inp.value = old; inp.setAttribute('aria-label', 'View name'); inp.size = Math.max(6, old.length + 1)
    inp.autocomplete = 'off'; inp.spellcheck = false
    let fin = false
    const finish = keep => {
      if (fin) return; fin = true
      const t = inp.value.trim()
      if (!keep || !t || t === old) { draw(); return tabFocus(old) }
      if (viewNames().includes(t)) { toast(new Error(`There’s already a view named “${t}”.`)); draw(); return tabFocus(old) }
      const was = st.view === old
      change(x => editBase(x, { type: 'view-rename', view: i, name: t }), () => {
        if (was) goView(t)
        for (const k of ['width', 'size']) if (old in st[k]) { st[k][t] = st[k][old]; delete st[k][old] }
      }).then(() => tabFocus(t))
    }
    inp.oninput = () => { inp.size = Math.max(6, inp.value.length + 1) }
    inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); finish(true) } else if (e.key === 'Escape') { e.preventDefault(); finish(false) } }
    inp.onblur = () => finish(true)
    b.replaceWith(inp); inp.focus(); inp.select()
  }
  // a confirm dialog in the app's .dlg look: Enter confirms, Esc or Cancel declines
  function confirmDlg({ title, body, ok }) {
    return new Promise(res => {
      let yes = false
      const d = h('dialog', 'dlg dlg-confirm'), hd = h('header'), x = h('button', 'icon-btn'), bd = h('div', 'dlg-body')
      d.setAttribute('aria-label', title); d.tabIndex = -1
      x.type = 'button'; x.title = 'Close'; x.setAttribute('aria-label', 'Close'); x.innerHTML = IC.x; x.onclick = () => d.close()
      hd.append(h('h2', '', title), x)
      const acts = h('div', 'confirm-actions'), no = h('button', 'btn', 'Cancel'), go = h('button', 'btn danger-solid', ok)
      no.type = go.type = 'button'; no.onclick = () => d.close(); go.onclick = () => { yes = true; d.close() }
      acts.append(no, go); bd.append(h('p', 'confirm-text', body), acts); d.append(hd, bd)
      d.addEventListener('close', () => { d.remove(); res(yes) })
      d.addEventListener('mousedown', e => { if (e.target === d) d.close() })
      document.body.append(d); d.showModal(); go.focus()
    })
  }

  // ---- Properties panel: every property, a switch to show it, drag (or Alt+↑/↓) to reorder the shown ones
  function propsPanel(b, v) {
    let q = ''
    openPop(b, '.bv-more', (el, P) => {
      el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Properties')
      const top = h('div', 'bv-pp-head'), inp = h('input', 'bv-pop-input'), body = h('div', 'bv-pp-body')
      inp.type = 'search'; inp.placeholder = 'Search properties'; inp.setAttribute('aria-label', 'Search properties'); inp.autocomplete = 'off'; inp.spellcheck = false
      top.append(h('div', 'bv-pp-title', 'Properties'), inp)
      el.append(top, body)
      const paint = cur => {
        v = cur || v
        const focusId = fid
        body.replaceChildren()
        const ids = colIds(v), lq = q.trim().toLowerCase(), all = allCols(v)
        const match = c => !lq || c.label.toLowerCase().includes(lq) || c.id.toLowerCase().includes(lq)
        const shown = ids.map(id => all.find(c => c.id === id) || { id, label: colLabel(id), kind: 'note' }).filter(match)
        const hidden = all.filter(c => !ids.includes(c.id)).filter(match)
        const section = (title, list, on) => {
          if (!list.length) return
          const lab = h('div', 'bv-pop-label', title), ul = h('div', 'bv-pp-list'); ul.setAttribute('role', 'list')
          for (const c of list) ul.append(rowOf(c, on, ids))
          body.append(lab, ul)
          if (on && !lq) for (const r of ul.children) r.querySelector('.bv-pp-grip').onpointerdown = e => dragRows(e, r, ul)
        }
        section('Shown in this view', shown, true)
        section('Hidden', hidden, false)
        if (!body.children.length) body.append(h('p', 'bv-pop-empty', 'No properties match.'))
        if (focusId) body.querySelector(`.bv-pp-row[data-id="${CSS.escape(focusId)}"] .bv-switch`)?.focus({ preventScroll: true })
      }
      const rowOf = (c, on, ids) => {
        const r = h('div', 'bv-pp-row'); r.dataset.id = c.id; r.setAttribute('role', 'listitem')
        const grip = h('span', 'bv-pp-grip'); grip.innerHTML = on ? IC.grip : ''; if (on) grip.title = 'Drag to reorder'
        const ic = h('span', 'bv-mi-ic'); ic.innerHTML = colIcon(v.columns.find(x => x.id === c.id) || c)
        const name = h('span', 'bv-pp-name', c.label)
        if (c.label !== c.id) name.title = c.id
        const kind = /^file\./.test(c.id) ? 'file' : /^formula\./.test(c.id) ? 'formula' : null
        if (kind) name.append(h('span', 'bv-pp-kind', kind))
        const sw = h('button', 'bv-switch'); sw.type = 'button'; sw.setAttribute('role', 'switch'); sw.setAttribute('aria-checked', String(on))
        sw.setAttribute('aria-label', (on ? 'Hide ' : 'Show ') + c.label)
        const last = on && ids.length < 2
        if (last) { sw.disabled = true; sw.title = 'A view shows at least one property' }
        sw.onclick = () => setOrder(v, on ? ids.filter(x => x !== c.id) : [...ids, c.id])
        sw.onkeydown = e => {
          const rows = [...body.querySelectorAll('.bv-switch')], i = rows.indexOf(sw)
          if (on && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
            e.preventDefault()
            const j = ids.indexOf(c.id) + (e.key === 'ArrowUp' ? -1 : 1)
            if (j >= 0 && j < ids.length) moveCol(v, c.id, j, false)
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); rows[i + (e.key === 'ArrowDown' ? 1 : -1)]?.focus() }
        }
        if (on) r.append(grip); else r.classList.add('bv-pp-off')
        r.append(ic, name, sw)
        return r
      }
      // drag a shown row by its grip; drop bar between rows
      const dragRows = (e, r, ul) => {
        if (e.button !== 0) return
        e.preventDefault()
        const rows = [...ul.children], from = rows.indexOf(r), grip = e.currentTarget
        let to = from, bar = null
        grip.setPointerCapture?.(e.pointerId)
        r.classList.add('bv-dragsrc')
        const move = ev => {
          const rs = rows.map(x => x.getBoundingClientRect())
          let g = rs.findIndex(x => ev.clientY < x.top + x.height / 2); if (g < 0) g = rs.length
          to = g
          if (!bar) { bar = h('div', 'bv-dropbar bv-dropbar-h'); host.append(bar) }
          const y = g < rs.length ? rs[g].top : rs.at(-1).bottom, u = ul.getBoundingClientRect()
          Object.assign(bar.style, { top: Math.round(y - 1) + 'px', left: Math.round(u.left) + 'px', width: Math.round(u.width) + 'px' })
          bar.hidden = g === from || g === from + 1
        }
        const end = ev => {
          grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', end); grip.removeEventListener('pointercancel', end)
          bar?.remove(); r.classList.remove('bv-dragsrc')
          const dest = to > from ? to - 1 : to
          if (ev.type === 'pointerup' && dest !== from) moveCol(v, r.dataset.id, dest, false)
        }
        grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', end); grip.addEventListener('pointercancel', end)
      }
      // which row has focus, so a repaint after a save puts it back
      let fid = null
      body.addEventListener('focusin', e => { fid = e.target.closest('.bv-pp-row')?.dataset.id ?? null })
      inp.addEventListener('focusin', () => { fid = null })
      inp.oninput = () => { q = inp.value; paint() }
      el.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); P.close(false, true) }
        else if (e.key === 'ArrowDown' && e.target === inp) { e.preventDefault(); body.querySelector('.bv-switch:not(:disabled)')?.focus() }
      })
      P.repaint = cur => paint(cur)
      paint()
      P.focus = inp
    }, { cls: 'bv-ppanel', align: 'right', sheet: true })
    if (!coarse()) pop.focus.focus()
  }

  // drag to reorder: header cells (columns) and view tabs. A press that moves 5px starts a drag; a drop
  // bar shows where it lands. `items` are the elements in order, `axis` x; done(from, to) on drop.
  function dragSort(e, src, items, done, frame) {
    if (e.button !== 0 || e.pointerType === 'touch') return
    const x0 = e.clientX, from = items.indexOf(src)
    let on = false, to = from, bar = null
    const move = ev => {
      if (!on) {
        if (Math.abs(ev.clientX - x0) < 5) return
        on = true; src.setPointerCapture?.(ev.pointerId)
        bar = h('div', 'bv-dropbar'); host.append(bar)
        src.classList.add('bv-dragsrc'); host.classList.add('bv-dragging')
      }
      const rs = items.map(x => x.getBoundingClientRect())
      let g = rs.findIndex(r => ev.clientX < r.left + r.width / 2)
      if (g < 0) g = rs.length
      to = g
      const x = g < rs.length ? rs[g].left : rs.at(-1).right, fr = (frame?.() || src).getBoundingClientRect()
      Object.assign(bar.style, { left: Math.round(x - 1) + 'px', top: Math.round(fr.top) + 'px', height: Math.round(fr.height) + 'px' })
      bar.hidden = g === from || g === from + 1
    }
    const end = ev => {
      src.removeEventListener('pointermove', move); src.removeEventListener('pointerup', end); src.removeEventListener('pointercancel', end)
      if (!on) return
      bar?.remove(); src.classList.remove('bv-dragsrc'); host.classList.remove('bv-dragging')
      src.dataset.dragged = '1'; setTimeout(() => delete src.dataset.dragged, 0)
      const dest = to > from ? to - 1 : to
      if (ev.type === 'pointerup' && dest !== from) done(from, dest)
    }
    src.addEventListener('pointermove', move); src.addEventListener('pointerup', end); src.addEventListener('pointercancel', end)
  }

  // ---- filter: one property, "is any of" a set of options; local to this view, not saved
  function filterMenu(b, v) {
    if (pop && pop.anchor === b) return pop.close(false)
    const cands = v.columns.filter(c => isPick(c.field))
    let id = st.filter?.view === v.name ? st.filter.id : cands.length === 1 ? cands[0].id : null
    openPop(b, b.classList.contains('bv-more') ? '.bv-more' : '.bv-fchip-main', (el, P) => {
      menuKeys(el, P)
      const paint = () => {
        el.replaceChildren()
        const c = cands.find(x => x.id === id)
        if (!c) {
          el.append(h('div', 'bv-pop-label', 'Filter by'))
          for (const x of cands) el.append(mi(x.label || x.id, TYPE_IC[x.field.type], () => { id = x.id; paint(); focusFirst(el) }))
          return
        }
        const cur = st.filter?.view === v.name && st.filter.id === c.id ? st.filter.values : []
        const lab = h('div', 'bv-pop-label')
        if (cands.length > 1) { const bk = h('button', 'bv-pop-back'); bk.type = 'button'; bk.innerHTML = IC.back; bk.setAttribute('aria-label', 'Other properties'); bk.onclick = () => { id = null; paint(); focusFirst(el) }; lab.append(bk) }
        lab.append(`${c.label || c.id} is any of`); el.append(lab)
        for (const x of c.field.options) {
          const on = cur.includes(x.value)
          el.append(mi(pill(x.value, x.color), null, () => {
            const vals = on ? cur.filter(y => y !== x.value) : [...cur, x.value]
            st.filter = vals.length ? { view: v.name, id: c.id, values: vals } : null
            const at = [...el.querySelectorAll('.bv-mi')].indexOf(document.activeElement)
            draw(); paint(); el.querySelectorAll('.bv-mi')[at]?.focus()
          }, on))
        }
        if (!c.field.options.length) el.append(h('p', 'bv-pop-empty', 'No options yet.'))
        if (cur.length) { el.append(h('div', 'bv-pop-sep'), mi('Clear filter', IC.x, () => { st.filter = null; P.close(false, true); draw() })) }
      }
      paint()
    }, { cls: 'bv-menu bv-fmenu', align: b.classList.contains('bv-more') ? 'right' : null })
    focusFirst(pop.el)
  }

  // ---- view width and card size, saved to the view (width: fit | extra; cardSize: px)
  async function setWidth(v, w) {
    // keep the view at the same spot on screen while it resizes
    const sc = scrollParent(host), top0 = host.getBoundingClientRect().top
    st.width[v.name] = w; draw()
    if (sc) sc.scrollTop += host.getBoundingClientRect().top - top0
    host.querySelector('.bv-more')?.focus({ preventScroll: true })
    if (!canSave()) return
    try { await saveText(t => editBase(t, { type: 'set', view: v.name, key: 'width', value: w === 'full' ? null : w })) } catch (e) { toast(e) }
    // drop the optimistic value only if no newer pick replaced it meanwhile, then show the saved state
    if (st.width[v.name] === w) delete st.width[v.name]
    if (alive) draw()
  }
  async function setSize(v, k) {
    const sc = scrollParent(host), top0 = host.getBoundingClientRect().top
    st.size[v.name] = k; draw()
    if (sc) sc.scrollTop += host.getBoundingClientRect().top - top0
    host.querySelector('.bv-more')?.focus({ preventScroll: true })
    if (!canSave()) return
    try { await saveText(t => editBase(t, { type: 'set', view: v.name, key: 'cardSize', value: SIZES[k] })) } catch (e) { toast(e) }
    if (st.size[v.name] === k) delete st.size[v.name]
    if (alive) draw()
  }

  // ---- cells
  const fmCache = new Map()
  function fmProp(path, k) {
    let p = fmCache.get(path)
    if (!p) { const row = rows.find(x => x.path === path); p = row ? fmParse(fmOf(row)) : { ok: false, props: [] }; fmCache.set(path, p) }
    return p.ok ? p.props.find(x => x.key === k) || null : undefined
  }
  // the column's usual type, for cells that don't have the property yet
  function colType(v, k) {
    const n = {}
    for (const g of v.groups) for (const r of g.rows) { const p = fmProp(r.path, k); if (p && p.type !== 'empty') n[p.type] = (n[p.type] || 0) + 1 }
    return Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0] || 'text'
  }
  const colOf = (v, id) => v.columns.find(c => c.id === id)
  function pill(text, color) { const p = h('span', 'bv-pill bv-c-' + (color || optionColor(text)), text); p.title = text; return p }
  function value(v, id, row, ro = false) {
    const val = row.cells[id], f = formatValue(val), field = colOf(v, id)?.field, box = h('span', 'bv-val bv-k-' + f.kind)
    if (isTitle(id)) {
      box.append(linkEl('bv-title', rowTitle(f.text, row.path), row.path))
      if (v.type === 'table' && (data.deleteRow || data.duplicateRow) && !o.readOnly) {
        const m = h('button', 'bv-row-more'); m.type = 'button'; m.innerHTML = IC.more; m.tabIndex = -1
        m.title = 'Row options'; m.setAttribute('aria-label', 'Options for ' + rowTitle(f.text, row.path)); m.setAttribute('aria-haspopup', 'menu')
        m.onclick = e => { e.stopPropagation(); rowMenu(m, row.path) }
        box.append(m)
      }
      return box
    }
    if (f.kind === 'bool' || (field?.type === 'checkbox' && (f.kind === 'empty' || f.kind === 'text'))) {
      const k = keyOf(v, id), c = h('input', 'bv-check'); c.type = 'checkbox'
      c.checked = val === true || (typeof val === 'string' && /^(true|yes|y|x|1|done)$/i.test(val.trim()))
      c.disabled = ro || !!o.readOnly || !k; c.setAttribute('aria-label', label(v, id))
      c.onchange = () => save(row.path, k, c.checked)
      box.append(c); return box
    }
    if (isPick(field) && f.kind !== 'empty') {
      const items = [val].flat(), strs = items.map(optStr)
      if (strs.every(x => x != null)) {
        box.className = 'bv-val bv-pills'
        for (const s of strs) if (s) box.append(pill(s, colorIn(field, s)))
        return box
      }
    }
    if (Array.isArray(val)) { for (const x of val) box.append(chip(x, row.path)); return box }
    if (f.kind === 'link') { box.append(chip(val, row.path)); return box }
    if (f.kind === 'text' && !shared && /^https?:\/\/\S+$/i.test(f.text)) {
      const u = h('a', 'bv-url', f.text.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, ''))
      u.tabIndex = 0; u.setAttribute('role', 'link'); u.title = f.text
      u.onclick = e => { e.preventDefault(); e.stopPropagation(); window.open(f.text, '_blank', 'noopener,noreferrer') }
      u.onkeydown = e => { if (e.key === 'Enter') u.onclick(e) }
      box.append(u); return box
    }
    box.textContent = f.kind === 'empty' ? '' : f.text
    return box
  }
  // a link's file: resolved by the engine, or here from the note it's written in
  const linkTo = (l, from) => !l ? null : l.path || (l.target ? resolverFor(data)(l.target, from) : null)
  function chip(x, from) {
    const f = formatValue(x), path = f.kind === 'link' ? linkTo(f.links?.[0], from) : null
    return path ? linkEl('bv-chip bv-chip-link', f.text, path) : h('span', 'bv-chip', f.text)
  }
  // no href: the editor's link handling (hover cards, click routing) stays out of views
  function linkEl(cls, text, path) {
    if (shared) return h('span', cls.replace('bv-chip-link', '').trim() + ' bv-plain', text)
    const a = h('a', cls, text)
    a.tabIndex = 0; a.setAttribute('role', 'link'); a.title = 'Open ' + stemOf(path)
    a.onclick = e => { e.preventDefault(); e.stopPropagation(); data.open(path) }
    a.onkeydown = e => { if (e.key === 'Enter') a.onclick(e) }
    return a
  }
  const label = (v, id) => colOf(v, id)?.label || id
  const keyOf = (v, id) => { const c = colOf(v, id); return c && 'editable' in c ? (c.editable ? c.prop : null) : propKey(id) }

  async function save(path, k, val) {
    try { await data.updateProp(path, k, val) } catch (e) { toast(e); draw() }
  }

  // A redraw that comes in (a save, a change elsewhere) while a cell is edited, or in the middle of a click,
  // waits: it would take the cell or the clicked one away. settle() does it once both are over.
  let stale = false, down = false
  const onDown = () => { down = true }, onUp = () => setTimeout(() => { down = false; settle() })
  document.addEventListener('pointerdown', onDown, true)
  document.addEventListener('pointerup', onUp, true)
  document.addEventListener('pointercancel', onUp, true)
  const busy = () => down || !!host.querySelector('.bv-editing')
  function settle() { if (stale && alive && !busy()) { stale = false; draw() } }

  // A month calendar under a date cell, for the text field in it (which keeps the keyboard): a day saves
  // it (pick), Today and Clear too; done: closed from outside. -> {show(iso), close()}
  function calendar(td, iso, pick, done) {
    const loc = navigator.language || undefined
    const first = (() => { try { const l = new Intl.Locale(loc || 'en'); return ((l.getWeekInfo?.() || l.weekInfo)?.firstDay ?? 1) % 7 } catch { return 1 } })()
    const p2 = n => String(n).padStart(2, '0'), ymd = d => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
    const parse = t => ISO.test(t || '') ? new Date(+t.slice(0, 4), +t.slice(5, 7) - 1, +t.slice(8, 10)) : null
    let sel = parse(iso), month = sel || new Date(), body = null
    const paint = () => {
      if (!body) return
      const y = month.getFullYear(), m = month.getMonth(), today = ymd(new Date())
      const head = h('div', 'bv-cal-head'), prev = h('button', 'bv-cal-nav'), next = h('button', 'bv-cal-nav')
      prev.type = next.type = 'button'
      prev.innerHTML = svg('<path d="M10 3.5L5.5 8l4.5 4.5"/>'); prev.setAttribute('aria-label', 'Previous month')
      next.innerHTML = svg('<path d="M6 3.5L10.5 8 6 12.5"/>'); next.setAttribute('aria-label', 'Next month')
      prev.onclick = () => { month = new Date(y, m - 1, 1); paint() }
      next.onclick = () => { month = new Date(y, m + 1, 1); paint() }
      head.append(prev, h('span', 'bv-cal-title', new Intl.DateTimeFormat(loc, { month: 'long', year: 'numeric' }).format(new Date(y, m, 1))), next)
      const grid = h('div', 'bv-cal-grid')
      grid.setAttribute('role', 'grid')
      const wd = new Intl.DateTimeFormat(loc, { weekday: 'narrow' })
      for (let i = 0; i < 7; i++) grid.append(h('span', 'bv-cal-wd', wd.format(new Date(2024, 0, 7 + ((first + i) % 7)))))
      const start = new Date(y, m, 1 - ((new Date(y, m, 1).getDay() - first + 7) % 7))
      for (let i = 0; i < 42; i++) {
        const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i), key = ymd(d)
        if (i === 35 && d.getMonth() !== m) break
        const b = h('button', 'bv-cal-day', String(d.getDate()))
        b.type = 'button'
        b.setAttribute('aria-label', new Intl.DateTimeFormat(loc, { dateStyle: 'full' }).format(d))
        if (d.getMonth() !== m) b.classList.add('bv-cal-out')
        if (key === today) b.classList.add('bv-cal-today')
        if (sel && key === ymd(sel)) { b.classList.add('bv-cal-sel'); b.setAttribute('aria-selected', 'true') }
        b.onclick = () => pick(key)
        grid.append(b)
      }
      const foot = h('div', 'bv-cal-foot'), t = h('button', 'bv-cal-btn', 'Today'), c = h('button', 'bv-cal-btn', 'Clear')
      t.type = c.type = 'button'
      t.onclick = () => pick(today)
      c.onclick = () => pick('')
      foot.append(t, c)
      body.replaceChildren(head, grid, foot)
      P.place()
    }
    const P = openPop(td, null, el => {
      body = el
      // the field keeps the focus (and the keyboard): nothing in here takes it
      el.addEventListener('mousedown', e => e.preventDefault())
    }, { cls: 'bv-calpop', onClose: () => done() })
    paint()
    return {
      show(t) { const d = parse(t); if (d) { sel = d; month = d; paint() } },
      close() { if (!P.closed) P.close(false) },
    }
  }

  // where in a cell's shown text a click landed (characters from its start), or null
  function clickOffset(td, e) {
    if (!e) return null
    let node, off
    const cp = document.caretPositionFromPoint?.(e.clientX, e.clientY)
    if (cp) { node = cp.offsetNode; off = cp.offset }
    else { const r = document.caretRangeFromPoint?.(e.clientX, e.clientY); node = r?.startContainer; off = r?.startOffset }
    if (!node || !td.contains(node)) return null
    const rg = document.createRange()
    rg.setStart(td, 0); rg.setEnd(node, off)
    return rg.toString().length
  }

  // inline editor for one property cell. It takes the cell's place without moving anything: same
  // padding, same size, the text where it was; a click puts the caret where it landed (`e`), Enter or F2
  // selects it all.
  function edit(td, v, id, row, e) {
    const k = keyOf(v, id)
    if (o.readOnly || !k || td.classList.contains('bv-editing')) return
    const p = fmProp(row.path, k)
    if (p === undefined) return toast(new Error('This note’s properties use YAML that can’t be edited here.'))
    const field = colOf(v, id)?.field
    if (isPick(field)) return pick(td, v, id, row, p, field.type === 'multiselect')
    if (field?.type === 'relation') return relPick(td, v, id, row, p, field)
    const type = field?.configured ? { checkbox: 'bool', date: 'date', number: 'number', text: p?.type === 'list' ? 'list' : 'text' }[field.type] : p && p.type !== 'empty' ? p.type : colType(v, k)
    if (type === 'bool') return
    const shown = td.textContent, at = clickOffset(td, e), box = td.getBoundingClientRect()
    // the cell keeps its size while it's edited (its column and row don't shift)
    td.style.width = box.width + 'px'
    td.style.minWidth = box.width + 'px'
    td.style.height = box.height + 'px'
    td.classList.add('bv-editing')
    // ending an edit never redraws the table: a click on another cell blurs this one first, and a redraw
    // there would take that cell away before the click lands (two clicks to edit it)
    const was = [...td.childNodes]
    const old = td.replaceChildren.bind(td), done = val => {
      td.classList.remove('bv-editing')
      td.style.width = td.style.minWidth = td.style.height = ''
      if (val === undefined) td.replaceChildren(...was)
      else {
        row.cells[id] = val
        try { td.replaceChildren(value(v, id, row)) } catch { td.replaceChildren(...was) }
        save(row.path, k, val)
      }
      settle()
    }
    if (type === 'list') {
      const items = p && Array.isArray(p.value) ? [...p.value] : p && p.value ? [p.value] : []
      td.style.height = ''
      const wrap = h('div', 'bv-listedit'), inp = h('input', 'bv-input bv-cellin')
      inp.placeholder = 'Add…'; inp.setAttribute('aria-label', label(v, id))
      const paint = () => { wrap.replaceChildren(...items.map((x, i) => { const c = h('span', 'bv-chip', x), b = h('button', 'bv-chip-x'); b.type = 'button'; b.innerHTML = IC.x; b.setAttribute('aria-label', 'Remove ' + x); b.onmousedown = e => e.preventDefault(); b.onclick = () => { items.splice(i, 1); paint(); inp.focus() }; c.append(b); return c }), inp) }
      let fin = false
      const finish = keep => { if (fin) return; fin = true; if (inp.value.trim()) items.push(inp.value.trim()); done(keep ? items : undefined) }
      inp.onkeydown = e => {
        if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); if (inp.value.trim()) { items.push(inp.value.trim()); inp.value = ''; paint(); inp.focus() } else finish(true) }
        else if (e.key === 'Backspace' && !inp.value && items.length) { items.pop(); paint(); inp.focus() }
        else if (e.key === 'Escape') { e.preventDefault(); finish(false) }
      }
      wrap.addEventListener('focusout', e => { if (!wrap.contains(e.relatedTarget)) setTimeout(() => !wrap.contains(document.activeElement) && finish(true)) })
      paint(); old(wrap); inp.focus(); return
    }
    const raw = p ? (Array.isArray(p.value) ? p.value.join(', ') : String(p.value ?? '')) : ''
    const isDate = type === 'date' && (!raw || ISO.test(raw))
    // text wraps as the cell did (a one-line field would reflow it); Enter still saves
    // a date is typed as it's shown (2026-08-11) with its calendar beside it: a native date field is
    // wider than the column
    const inp = h(isDate || type === 'number' ? 'input' : 'textarea', 'bv-input bv-cellin')
    if (inp.tagName === 'INPUT') inp.type = 'text'
    else { inp.rows = 1; inp.spellcheck = false }
    let cal = null
    if (type === 'number') inp.inputMode = 'decimal'
    // a phone picks a date from the calendar: no keyboard over it
    if (isDate && coarse()) inp.inputMode = 'none'
    inp.value = raw; inp.setAttribute('aria-label', label(v, id))
    const grow = () => { if (inp.tagName !== 'TEXTAREA') return; inp.style.height = '0'; inp.style.height = inp.scrollHeight + 'px'; td.style.height = '' }
    inp.addEventListener('input', grow)
    let fin = false
    // a typed date that isn't one is dropped, never saved as text
    const finish = keep => { if (fin) return; fin = true; cal?.close(); const t = inp.value.trim(); done(!keep || t === raw || (isDate && t && !ISO.test(t)) ? undefined : t || null) }
    inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); finish(true) } else if (e.key === 'Escape') { e.preventDefault(); finish(false) } }
    inp.onblur = () => finish(true)
    if (isDate) inp.addEventListener('input', () => cal?.show(inp.value.trim()))
    old(inp)
    grow()
    inp.focus({ preventScroll: true })
    // a date: its calendar under the cell (the keyboard still types into the field)
    if (isDate) cal = calendar(td, raw, iso => { inp.value = iso; finish(true) }, () => finish(true))
    {
      // the caret where the click landed, when the cell showed the value as it's written; else at the end
      if (e && at != null && shown.trim() === raw.trim()) { const k = Math.min(raw.length, Math.max(0, at - (shown.length - shown.trimStart().length))); inp.setSelectionRange(k, k) }
      else if (e) inp.setSelectionRange(raw.length, raw.length)
      else inp.select()
    }
  }

  // select / multi-select dropdown over a cell: search or create, pick, colour an option.
  // A pick on a select saves and closes; a multi-select saves once, when it closes.
  function pick(td, v, id, row, p, multi) {
    if (pop && pop.anchor === td) return
    const k = keyOf(v, id), c = colOf(v, id), lab = c.label || c.id
    const pv = p ? p.value : null
    let chosen = [pv].flat().map(optStr).filter(Boolean)
    if (!multi) chosen = chosen.slice(0, 1)
    const start = JSON.stringify(chosen)
    let S = null
    const P = openPop(td, `[data-path="${CSS.escape(row.path)}"] [data-col="${CSS.escape(id)}"]`, (el, P) => {
      S = buildPicker(el, P, {
        label: lab, multi, chosen, options: c.field.options, canColor: canSave(),
        async recolor(opt, col, options) {
          const keep = options.filter(x => x.configured || x === opt).map(x => ({ value: x.value, color: x.color }))
          try { await saveText(t => editBase(t, { type: 'property', id, key: 'options', value: keep })) }
          catch (e) { toast(e); throw e }
          c.field.options = options.map(x => x === opt ? { ...x, configured: true } : { ...x })
        },
      })
    }, {
      cover: true, cls: 'bv-sel',
      onClose: commit => {
        td.classList.remove('bv-open')
        const now = S.chosen
        const changed = commit && JSON.stringify(now) !== start
        if (changed) {
          row.cells[id] = multi ? [...now] : now[0] ?? null
          td.replaceChildren(value(v, id, row))
          save(row.path, k, multi ? [...now] : now[0] ?? null)
        } else if (S.recolored) draw()
      },
    })
    td.classList.add('bv-open')
    if (!coarse()) P.focus.focus({ preventScroll: true })
  }

  function renameInline(a, after) {
    if (!data.rename) return
    const path = a.closest('[data-path]').dataset.path, old = rowName(path) || stemOf(path), inp = h('input', 'bv-input bv-rename')
    inp.value = old; inp.setAttribute('aria-label', 'Note name')
    let fin = false
    const finish = async keep => {
      if (fin) return; fin = true
      const t = inp.value.trim().replace(/[\\/]/g, '-')
      // the name goes back in place (no redraw: a click elsewhere in the table that ended this must land);
      // a rename redraws once the tree and the rows have it
      if (inp.isConnected) inp.replaceWith(a)
      if (keep && t && t !== old) {
        try { data.renamePage ? await data.renamePage(path, t) : await data.rename(path, (parentOf(path) ? parentOf(path) + '/' : '') + t + '.md') } catch (e) { toast(e) }
      }
      settle()
      after?.()
    }
    inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); finish(true) } else if (e.key === 'Escape') { e.preventDefault(); finish(false) } }
    inp.onblur = () => finish(true)
    a.replaceWith(inp); inp.focus(); inp.select()
  }

  // a group's heading: the value as a pill for select properties
  function groupLabel(v, g) {
    const f = v.groupField, box = h('span', 'bv-group-l')
    const strs = g.value == null ? [] : [g.value].flat().map(optStr)
    if (isPick(f) && strs.length && strs.every(Boolean)) { box.classList.add('bv-pills'); for (const s of strs) box.append(pill(s, colorIn(f, s))) }
    else if (g.value == null) { box.classList.add('bv-group-none'); box.textContent = 'No ' + (label(v, v.groupBy?.property) || 'value').toLowerCase() }
    else box.textContent = (typeof g.value === 'string' && monthTitle(g.value)) || g.label
    return box
  }
  // a group's heading folds it away (remembered per database, view and group). A journal starts with
  // only its newest month open; a search shows every group.
  const foldKey = (v, g) => o.path + '|' + v.name + '|' + g.key
  const folds = () => { try { return JSON.parse(localStorage.getItem('bv-folds')) || {} } catch { return {} } }
  const folded = (v, g, i) => !st.filter && (folds()[foldKey(v, g)] ?? (parsed.config?.journal === true && i > 0))
  function setFolded(v, g, on) {
    const f = folds(), k = foldKey(v, g)
    delete f[k]; f[k] = on
    const ks = Object.keys(f); for (const x of ks.slice(0, Math.max(0, ks.length - 500))) delete f[x]
    try { localStorage.setItem('bv-folds', JSON.stringify(f)) } catch {}
    draw()
  }
  function groupHead(v, g, i) {
    const shut = folded(v, g, i), b = h('button', 'bv-fold')
    b.type = 'button'; b.setAttribute('aria-expanded', String(!shut))
    b.append(Object.assign(h('span', 'bv-fold-ic'), { innerHTML: IC.chev }), groupLabel(v, g), h('span', 'bv-group-n', String(g.rows.length)))
    b.onclick = () => setFolded(v, g, !shut)
    if (st.filter) b.disabled = true
    return b
  }

  // ---- column widths: the view's `columnSize` ({id: px}, as Obsidian writes it). Drag a header's right
  // edge (or focus it and press ←/→) to resize; a double-click goes back to automatic.
  const MIN_W = 60
  const sizeKey = id => propKey(id) ? 'note.' + propKey(id) : id
  const colWidth = (v, id) => { const s = v.columnSize || {}, w = Number(s[id] ?? s[sizeKey(id)]); return w > 0 ? Math.max(MIN_W, Math.round(w)) : 0 }
  // a sized column's cells get a fixed content width (less their 2 × 10px padding): long chips, links
  // and images then shorten with "…" instead of holding the column open
  const sizeCell = (td, w) => { td.classList.add('bv-sized'); td.style.setProperty('--cw', Math.max(0, w - 20) + 'px') }
  const sizeCol = (th, w) => { th.style.width = th.style.minWidth = th.style.maxWidth = w + 'px'; th.classList.add('bv-sized') }
  function saveWidth(v, id, w) {
    const s = { ...(v.columnSize || {}) }
    delete s[id]; delete s[sizeKey(id)]
    if (w) s[sizeKey(id)] = w
    v.columnSize = Object.keys(s).length ? s : null
    return change(t => editBase(t, { type: 'set', view: v.name, key: 'columnSize', value: v.columnSize }))
  }
  function resizer(th, t, v, c) {
    const r = h('div', 'bv-rs')
    r.setAttribute('role', 'separator'); r.setAttribute('aria-orientation', 'vertical'); r.tabIndex = 0
    r.setAttribute('aria-label', 'Resize ' + (c.label || c.id)); r.title = 'Drag to resize · double-click for automatic'
    const live = w => {
      sizeCol(th, w)
      for (const td of t.querySelectorAll(`td[data-col="${CSS.escape(c.id)}"]`)) sizeCell(td, w)
      r.setAttribute('aria-valuenow', String(w))
    }
    r.onpointerdown = e => {
      if (e.button !== 0) return
      e.preventDefault(); e.stopPropagation()
      const x0 = e.clientX, w0 = Math.round(th.getBoundingClientRect().width)
      let w = w0
      r.setPointerCapture?.(e.pointerId); t.classList.add('bv-resizing')
      const move = ev => { w = Math.max(MIN_W, Math.round(w0 + ev.clientX - x0)); live(w) }
      const end = ev => {
        r.removeEventListener('pointermove', move); r.removeEventListener('pointerup', end); r.removeEventListener('pointercancel', end)
        t.classList.remove('bv-resizing')
        if (ev.type === 'pointerup' && w !== w0) saveWidth(v, c.id, w)
      }
      r.addEventListener('pointermove', move); r.addEventListener('pointerup', end); r.addEventListener('pointercancel', end)
    }
    r.ondblclick = e => { e.preventDefault(); if (colWidth(v, c.id)) saveWidth(v, c.id, 0) }
    let kt = 0
    r.onkeydown = e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      const w = Math.max(MIN_W, Math.round(th.getBoundingClientRect().width) + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 50 : 10))
      live(w); clearTimeout(kt); kt = setTimeout(() => saveWidth(v, c.id, w), 500)
    }
    return r
  }

  // ---- table
  function table(v) {
    const wrap = h('div', 'bv-scroll'), t = h('table', 'bv-table'), hr = h('tr')
    // the table scrolls in its own box (its header stays in sight): where it was stays across redraws,
    // folding a group, and leaving the page and coming back (Back, a swipe back)
    const pos = st.scroll?.[v.name]
    let settling = !!pos
    wrap.addEventListener('scroll', () => { if (!settling) (st.scroll ||= {})[v.name] = [wrap.scrollTop, wrap.scrollLeft] }, { passive: true })
    if (pos) {
      let n = 0
      const go = () => {
        wrap.scrollTop = pos[0]; wrap.scrollLeft = pos[1]
        // not on screen yet, or its rows not in: try again next frame (for half a second)
        if ((!wrap.isConnected || Math.abs(wrap.scrollTop - pos[0]) > 1) && n++ < 30) requestAnimationFrame(go)
        else setTimeout(() => { settling = false }, 50)
      }
      go()
    }
    const cols = v.columns.length ? v.columns : [{ id: 'file.name', label: 'Name', kind: 'file' }]
    for (const c of cols) {
      const th = h('th'), b = h('button', 'bv-th'), s = st.sort && st.sort.view === v.name && st.sort.id === c.id ? st.sort.dir : null
      th.dataset.colHead = c.id
      b.type = 'button'; b.setAttribute('aria-haspopup', 'menu')
      const ty = isTitle(c.id) ? null : savedFx(c.id) ? 'formula' : c.kind === 'formula' ? (rollupOf(parsed.config, c.id) ? 'rollup' : 'formula') : c.kind === 'file' ? 'file' : c.field?.type
      if (ty && TYPE_IC[ty]) b.append(Object.assign(h('span', 'bv-th-ic'), { innerHTML: TYPE_IC[ty] }))
      b.append(h('span', 'bv-th-t', c.label || c.id))
      b.title = (c.label || c.id) + (ty && TYPE_LABEL[ty] ? ' · ' + TYPE_LABEL[ty] : '')
      if (s) { b.append(Object.assign(h('span', 'bv-sort'), { innerHTML: s === 'DESC' ? IC.down : IC.up })); th.setAttribute('aria-sort', s === 'DESC' ? 'descending' : 'ascending') }
      b.onclick = () => { if (!b.dataset.dragged) headMenu(b, v, c) }
      // a double-click goes straight to renaming the column
      if (canSave()) b.ondblclick = e => { e.preventDefault(); if (!(pop && pop.anchor === b)) headMenu(b, v, c); if (pop?.anchor === b) renameCol(pop.el, pop, v, c) }
      if (canSave() && v.columns.length) b.onpointerdown = e => dragSort(e, b, [...hr.querySelectorAll('.bv-th')], (from, to) => moveCol(v, cols[from].id, to), () => wrap)
      th.append(b); hr.append(th)
      const w = colWidth(v, c.id)
      if (w) sizeCol(th, w)
      if (canSave()) th.append(resizer(th, t, v, c))
    }
    if (cols.every(c => colWidth(v, c.id))) t.classList.add('bv-allsized')
    const thead = h('thead'); thead.append(hr); t.append(thead)
    const tb = h('tbody')
    v.groups.forEach((g, gi) => {
      const head = v.groups.length > 1 || g.label
      if (head) {
        const gr = h('tr', 'bv-group'), gh = h('th'); gh.colSpan = cols.length
        gh.append(groupHead(v, g, gi)); gr.append(gh); tb.append(gr)
      }
      if (head && folded(v, g, gi)) return
      for (const row of g.rows) {
        const tr = h('tr'); tr.dataset.path = row.path
        if (data.deleteRow && !o.readOnly) tr.oncontextmenu = e => { if (e.target.closest('input, textarea, .bv-editing') || e.shiftKey) return; e.preventDefault(); rowMenu(tr.querySelector('.bv-row-more') || tr, row.path, { x: e.clientX, y: e.clientY }) }
        for (const c of cols) {
          const td = h('td'), k = keyOf(v, c.id)
          td.dataset.col = c.id
          if (colWidth(v, c.id)) sizeCell(td, colWidth(v, c.id))
          if (!isTitle(c.id) && k && !o.readOnly && !savedFx(c.id)) {
            td.classList.add('bv-edit'); if (isPick(c.field)) td.classList.add('bv-pickcell'); td.tabIndex = 0
            td.onclick = e => { if (e.target.closest('a, input, textarea, button')) return; edit(td, v, c.id, row, e) }
            td.onkeydown = e => { if (e.target === td && (e.key === 'Enter' || e.key === 'F2')) { e.preventDefault(); edit(td, v, c.id, row) } }
          }
          td.append(value(v, c.id, row)); tr.append(td)
        }
        tb.append(tr)
      }
    })
    t.append(tb)
    const tot = v.total ? totalsRow(v, cols) : null
    if (tot) { const tf = h('tfoot'); tf.append(tot); t.append(tf) }
    wrap.append(t)
    if (tot || !v.total || !canSave()) return wrap
    const out = document.createDocumentFragment()
    out.append(wrap, totalStrip(v, cols, wrap))
    return out
  }

  // ---- cards and list
  function cover(v, row) {
    if (!v.image || shared) return null
    const val = row.cells[v.image] ?? row.cells[propKey(v.image)], f = formatValue(val)
    let src = null
    if (f.kind === 'link') { const p = linkTo(f.links?.[0], row.path); src = p ? data.url(p) : null }
    else if (typeof val === 'string' && /^https?:\/\//i.test(val)) src = val
    else if (typeof val === 'string' && val) { const p = resolverFor(data)(val, row.path); src = p ? data.url(p) : null }
    if (!src) return null
    const img = h('img'); Object.assign(img, { src, alt: '', loading: 'lazy', decoding: 'async', draggable: false })
    return img
  }
  function placeholder(title) {
    const ph = h('div', 'bv-cover-ph bv-c-' + optionColor(title))
    ph.append(h('span', 'bv-mono', initials(title)))
    ph.setAttribute('aria-hidden', 'true')
    return ph
  }
  function props(v, row, max) {
    const dl = h('dl', 'bv-props'); let n = 0
    for (const c of v.columns) {
      if (isTitle(c.id) || c.id === v.image || n >= max) continue
      const f = formatValue(row.cells[c.id]); if (f.kind === 'empty') continue
      const d = h('div', 'bv-prop'), dd = h('dd'); dd.append(value(v, c.id, row, true)); d.append(h('dt', '', c.label || c.id), dd); dl.append(d); n++
    }
    return dl
  }
  // card body: select pills first (no labels needed), then label/value rows
  function cardProps(v, row, max) {
    const out = [], pills = h('div', 'bv-card-pills'), dl = h('dl', 'bv-props')
    let n = 0
    for (const c of v.columns) {
      if (isTitle(c.id) || c.id === v.image || n >= max) continue
      const f = formatValue(row.cells[c.id]); if (f.kind === 'empty') continue
      const el = value(v, c.id, row, true)
      if (el.classList.contains('bv-pills')) { for (const p of [...el.children]) { p.title = (c.label || c.id) + ': ' + p.textContent; pills.append(p) } }
      else { const d = h('div', 'bv-prop'), dd = h('dd'); dd.append(el); d.append(h('dt', '', c.label || c.id), dd); dl.append(d) }
      n++
    }
    if (pills.children.length) out.push(pills)
    if (dl.children.length) out.push(dl)
    return out
  }
  function grouped(v, make) {
    const out = h('div', 'bv-groups')
    v.groups.forEach((g, gi) => {
      const head = v.groups.length > 1 || g.label
      if (head) { const gh = h('div', 'bv-ghead'); gh.append(groupHead(v, g, gi)); out.append(gh) }
      if (!head || !folded(v, g, gi)) out.append(make(g.rows))
    })
    return out
  }
  function titleOf(v, row) {
    const id = v.columns.find(c => isTitle(c.id))?.id || 'file.name'
    return value(v, id, { ...row, cells: { ...row.cells, [id]: row.cells[id] ?? stemOf(row.path) } })
  }
  function cards(v) {
    const size = st.size[v.name] || sizeOf(v.cardSize), max = size === 's' ? 3 : 4
    return grouped(v, rs => {
      const grid = h('div', 'bv-cards bv-size-' + size)
      for (const row of rs) {
        const c = h('article', 'bv-cardi' + (v.image ? '' : ' bv-nocover')); c.dataset.path = row.path
        const title = titleOf(v, row), name = title.textContent
        if (v.image) {
          const cv = h('div', 'bv-cover'), img = cover(v, row)
          if (img) { img.onerror = () => img.replaceWith(placeholder(name)); cv.append(img) } else cv.append(placeholder(name))
          c.append(cv)
        }
        const body = h('div', 'bv-card-body')
        body.append(title, ...cardProps(v, row, max))
        c.append(body)
        grid.append(c)
      }
      return grid
    })
  }
  function list(v) {
    return grouped(v, rs => {
      const ul = h('ul', 'bv-list')
      for (const row of rs) { const li = h('li'); li.dataset.path = row.path; li.append(titleOf(v, row), props(v, row, 6)); ul.append(li) }
      return ul
    })
  }

  draw()
  load()
  return { refresh: load, destroy: stop }
}

// placeholder rows while the notes load
export function skeleton() {
  const s = h('div', 'bv-skel'); s.setAttribute('aria-busy', 'true'); s.setAttribute('aria-label', 'Loading')
  for (let i = 0; i < 4; i++) s.append(h('span'))
  return s
}
