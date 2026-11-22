// Bases: renders a .base file's views (table, cards, list) from the notes' front matter.
// renderBase(host, {text, path, thisPath, viewName, readOnly, embed, data}); `data` is the shell's
// provider: props, paths, url, open, updateProp, createNote, rename, saveBase, subscribe, toast.
import { parseBase, toNotes, runView, formatValue, newNoteProps, editBase, makeResolver, optionColor, COLORS, PROP_TYPES } from './bases.js'
import { fmParse } from './md.js'

const h = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n }
const svg = d => `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`
const IC = {
  up: svg('<path d="M8 12.5v-9M4.5 7L8 3.5 11.5 7"/>'), down: svg('<path d="M8 3.5v9M4.5 9L8 12.5 11.5 9"/>'),
  plus: svg('<path d="M8 3v10M3 8h10"/>'), open: svg('<path d="M9.5 2.75h3.75v3.75M13.25 2.75L7.5 8.5"/><path d="M11.5 9.5v3a.75.75 0 0 1-.75.75h-7.5a.75.75 0 0 1-.75-.75v-7.5a.75.75 0 0 1 .75-.75h3"/>'),
  x: svg('<path d="M5 5l6 6M11 5l-6 6"/>'), warn: svg('<path d="M8 2.5l6 10.5H2z"/><path d="M8 6.75v2.75M8 11.25v.01"/>'),
  base: svg('<rect x="2" y="2.75" width="12" height="10.5" rx="1.25"/><path d="M2 6.25h12M2 9.75h12M6.25 6.25v7"/>'),
  cards: svg('<rect x="2.25" y="2.25" width="5" height="5" rx="1"/><rect x="8.75" y="2.25" width="5" height="5" rx="1"/><rect x="2.25" y="8.75" width="5" height="5" rx="1"/><rect x="8.75" y="8.75" width="5" height="5" rx="1"/>'),
  list: svg('<path d="M5.5 4h8M5.5 8h8M5.5 12h8"/><circle cx="2.75" cy="4" r=".5"/><circle cx="2.75" cy="8" r=".5"/><circle cx="2.75" cy="12" r=".5"/>'),
  check: svg('<path d="M3.5 8.5l3 3 6-7"/>'),
  more: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><circle cx="3.5" cy="8" r="1.15"/><circle cx="8" cy="8" r="1.15"/><circle cx="12.5" cy="8" r="1.15"/></svg>',
  filter: svg('<path d="M2.5 3.5h11L9.25 8.5v4.25l-2.5 1v-5.25z"/>'),
  back: svg('<path d="M10 3.5L5.5 8l4.5 4.5"/>'),
  clear: svg('<path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M5 4.5l.5 8.5h5l.5-8.5"/>'),
  wideFull: svg('<path d="M2.75 3.5v9M13.25 3.5v9M5.5 8h5"/>'),
  code: svg('<path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5"/>'),
  // the page-table width icons (editor.js WIDE_ICON): stretch out, and shrink in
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
}
const TYPE_LABEL = { text: 'Text', select: 'Select', multiselect: 'Multi-select', checkbox: 'Checkbox', date: 'Date', number: 'Number', link: 'Link' }
const COLOR_LABEL = { gray: 'Gray', brown: 'Brown', orange: 'Orange', yellow: 'Yellow', green: 'Green', blue: 'Blue', purple: 'Purple', pink: 'Pink', red: 'Red' }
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
function scrollParent(el) {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return document.scrollingElement
}
const ISO = /^\d{4}-\d{2}-\d{2}$/
const stemOf = p => String(p || '').split('/').pop().replace(/\.[^.]+$/, '')
const parentOf = p => { const i = String(p).lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i) }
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
  const st = memo.get(key) || { view: o.viewName || null, sort: null, filter: null, size: {}, width: {} }
  memo.set(key, st)
  if (o.viewName && !st.touched) st.view = o.viewName
  let rows = null, notes = null, err = null, newPath = null, alive = true, pop = null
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
  host.classList.add('bv')
  host.classList.toggle('bv-embed', !!o.embed)
  // the editor must not treat typing and clicks inside a view as edits to its own text
  for (const t of ['keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste', 'copy', 'cut', 'click', 'mousedown', 'change', 'focusin', 'focusout', 'dragstart', 'drop', 'compositionstart', 'compositionend'])
    host.addEventListener(t, e => e.stopPropagation())

  const unsub = data.subscribe?.(() => { if (!host.isConnected) return stop(); load() })
  function stop() { alive = false; unsub?.(); unshare(); pop?.close(false) }

  async function load() {
    try { const r = await data.props(); if (!alive) return; if (r !== rows) { rows = r; notes = toNotes(r, resolverFor(data)); fmCache.clear() } err = null }
    catch (e) { if (!alive) return; err = e }
    draw()
  }

  function run() {
    let cfg = parsed.config || {}
    const views = Array.isArray(cfg.views) && cfg.views.length ? cfg.views : [{ type: 'table', name: 'Table' }]
    let i = Math.max(0, views.findIndex(v => v && v.name === st.view))
    if (st.sort && st.sort.view === views[i].name) cfg = { ...cfg, views: views.map((v, j) => j === i ? { ...v, sort: [{ property: st.sort.id, direction: st.sort.dir }] } : v) }
    return runView(cfg, notes, { viewName: views[i].name, thisPath: o.thisPath || o.path, basePath: o.path, now: new Date(), resolve: resolverFor(data) })
  }
  // the local filter ("Status is any of …"), applied after the view runs
  function filtered(v) {
    const f = st.filter && st.filter.view === v.name ? st.filter : null, c = f && v.columns.find(x => x.id === f.id)
    if (!c || !f.values.length) return null
    const match = row => [row.cells[c.id]].flat().some(x => f.values.includes(formatValue(x).text))
    v.groups = v.groups.map(g => ({ ...g, rows: g.rows.filter(match) })).filter(g => g.rows.length)
    return { ...f, label: c.label || c.id, field: c.field }
  }

  function draw() {
    const fe = pop && pop.el.contains(document.activeElement) ? document.activeElement : null
    host.replaceChildren()
    host.classList.remove('bv-w-fit', 'bv-w-extra')
    if (err) return host.append(err.status === 403 ? stateCard('Bases aren’t shown in shared links.', 'This view lists other notes.')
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
    if (newPath) { const t = host.querySelector(`[data-path="${CSS.escape(newPath)}"] .bv-title`); newPath = null; if (t) renameInline(t) }
    // an open dropdown follows its anchor across redraws
    if (pop) {
      const a = pop.sel && host.querySelector(pop.sel)
      if (!a) pop.close(true)
      else { pop.anchor = a; host.append(pop.el); pop.place(); if (fe && pop.el.contains(fe)) fe.focus({ preventScroll: true }) }
    }
  }

  // toolbar: view tabs and the active filter on the left; the count, New and one "View options" menu on the right
  function head(r, v, flt) {
    const bar = h('div', 'bv-head'), tabs = h('div', 'bv-tabs')
    tabs.setAttribute('role', 'tablist')
    for (const x of r.views) {
      const b = h('button', 'bv-tab', x.name || 'View')
      b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(x.name === v.name))
      b.prepend(Object.assign(h('span', 'bv-tab-ic'), { innerHTML: IC[x.type] || IC.base }))
      b.onclick = () => { st.view = x.name; st.touched = true; pop?.close(true); draw() }
      tabs.append(b)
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
    if (!o.readOnly && data.createNote) right.append(btn('New', IC.plus, () => addRow(v), 'bv-new'))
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
    const out = [], ro = o.readOnly
    if (v.columns.some(c => isPick(c.field))) out.push(['filter'])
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
      viewItems(v).forEach(([sec, ...items], i) => {
        if (i) el.append(h('hr'))
        if (sec === 'filter') {
          const f = st.filter?.view === v.name ? st.filter : null
          el.append(mi(f ? 'Edit filter…' : 'Filter…', IC.filter, () => { P.close(false); filterMenu(b, v) }))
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
    }, { cls: 'bv-menu bv-vmenu', align: 'right', onClose: () => b.setAttribute('aria-expanded', 'false') })
    b.setAttribute('aria-expanded', 'true')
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
  const empty = () => stateCard('No notes match this view.', o.readOnly || !data.createNote ? 'Notes appear here when their properties match the base’s filters.' : 'Add one with New, or give a note the properties this base filters on.')
  function toast(e) { data.toast ? data.toast(e) : console.error(e) }

  async function addRow(v) {
    try {
      const props = newNoteProps(parsed.config || {}, v.name, o.thisPath || o.path) || {}
      newPath = await data.createNote(parentOf(o.path), props)
    } catch (e) { newPath = null; toast(e) }
  }

  // ---- popovers: one at a time, fixed over the page, anchored to a cell or button.
  // `sel` finds the anchor again after a redraw; close(commit, refocus).
  function openPop(anchor, sel, build, opt = {}) {
    pop?.close(true)
    const el = h('div', 'bv-pop ' + (opt.cls || ''))
    const P = { el, sel, anchor, closed: false }
    P.place = () => {
      const r = P.anchor.getBoundingClientRect(), vw = innerWidth, vh = innerHeight
      el.style.minWidth = Math.min(opt.cover ? Math.max(r.width + 2, 260) : r.width, vw - 16) + 'px'
      const w = el.offsetWidth, ht = el.offsetHeight
      let top = opt.cover ? r.top - 1 : r.bottom + 4, left = opt.cover ? r.left - 1 : opt.align === 'right' ? r.right - w : r.left
      if (top + ht > vh - 8) top = Math.max(8, (opt.cover ? r.bottom + 1 : r.top - 4) - ht)
      left = Math.max(8, Math.min(left, vw - w - 8))
      el.style.top = Math.round(top) + 'px'; el.style.left = Math.round(left) + 'px'
    }
    const outside = e => { if (!el.contains(e.target) && !P.anchor.contains(e.target)) P.close(true) }
    P.close = (commit = true, refocus = false) => {
      if (P.closed) return
      P.closed = true
      if (pop === P) pop = null
      document.removeEventListener('pointerdown', outside, true)
      removeEventListener('scroll', P.place, true); removeEventListener('resize', P.place)
      el.remove()
      opt.onClose?.(commit)
      if (refocus && P.anchor.isConnected) P.anchor.focus({ preventScroll: true })
    }
    pop = P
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
    openPop(b, `[data-col-head="${CSS.escape(c.id)}"] .bv-th`, (el, P) => {
      menuKeys(el, P)
      const sort = dir => () => { st.sort = dir ? { view: v.name, id: c.id, dir } : null; P.close(false, true); draw() }
      el.append(mi('Sort ascending', IC.up, sort('ASC'), s === 'ASC'), mi('Sort descending', IC.down, sort('DESC'), s === 'DESC'))
      if (s) el.append(mi('Clear sort', IC.x, sort(null)))
      if (c.field?.type && propKey(c.id) && canSave()) {
        el.append(h('div', 'bv-pop-sep'), h('div', 'bv-pop-label', 'Property type'))
        const set = t => async () => {
          P.close(false, true)
          try { await saveText(t => editBase(t, { type: 'property', id: c.id, key: 'type', value: t })); draw() } catch (e) { toast(e) }
        }
        const auto = h('span'); auto.append('Automatic', h('span', 'bv-mi-note', TYPE_LABEL[c.field.inferred] || 'Text'))
        el.append(mi(auto, TYPE_IC[c.field.inferred] || TYPE_IC.text, set(null), !c.field.configured))
        for (const t of PROP_TYPES) el.append(mi(TYPE_LABEL[t], TYPE_IC[t], set(t), c.field.configured && c.field.type === t))
      }
    }, { cls: 'bv-menu' })
    focusFirst(pop.el)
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
      box.append(linkEl('bv-title', f.text || stemOf(row.path), row.path)); return box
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
    if (f.kind === 'text' && /^https?:\/\/\S+$/i.test(f.text)) {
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

  // inline editor for one property cell
  function edit(td, v, id, row) {
    const k = keyOf(v, id)
    if (o.readOnly || !k || td.classList.contains('bv-editing')) return
    const p = fmProp(row.path, k)
    if (p === undefined) return toast(new Error('This note’s properties use YAML that can’t be edited here.'))
    const field = colOf(v, id)?.field
    if (isPick(field)) return pick(td, v, id, row, p, field.type === 'multiselect')
    const type = field?.configured ? { checkbox: 'bool', date: 'date', number: 'number', text: p?.type === 'list' ? 'list' : 'text' }[field.type] : p && p.type !== 'empty' ? p.type : colType(v, k)
    if (type === 'bool') return
    td.classList.add('bv-editing')
    const old = td.replaceChildren.bind(td), done = val => {
      td.classList.remove('bv-editing')
      if (val === undefined) return draw()
      save(row.path, k, val)
    }
    if (type === 'list') {
      const items = p && Array.isArray(p.value) ? [...p.value] : p && p.value ? [p.value] : []
      const wrap = h('div', 'bv-listedit'), inp = h('input', 'bv-input')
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
    const inp = h('input', 'bv-input')
    const raw = p ? (Array.isArray(p.value) ? p.value.join(', ') : String(p.value ?? '')) : ''
    inp.type = type === 'date' && (!raw || ISO.test(raw)) ? 'date' : 'text'
    if (type === 'number') inp.inputMode = 'decimal'
    inp.value = raw; inp.setAttribute('aria-label', label(v, id))
    let fin = false
    const finish = keep => { if (fin) return; fin = true; const t = inp.value.trim(); done(!keep || t === raw ? undefined : t || null) }
    inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); finish(true) } else if (e.key === 'Escape') { e.preventDefault(); finish(false) } }
    inp.onblur = () => finish(true)
    if (inp.type === 'date') inp.onchange = () => { if (document.activeElement !== inp) finish(true) }
    old(inp); inp.focus(); if (inp.type === 'text') inp.select()
  }

  // select / multi-select dropdown over a cell: search or create, pick, colour an option.
  // A pick on a select saves and closes; a multi-select saves once, when it closes.
  function pick(td, v, id, row, p, multi) {
    if (pop && pop.anchor === td) return
    const k = keyOf(v, id), c = colOf(v, id), lab = c.label || c.id
    const pv = p ? p.value : null
    let chosen = [pv].flat().map(optStr).filter(Boolean)
    if (!multi) chosen = chosen.slice(0, 1)
    const start = JSON.stringify(chosen), options = c.field.options.map(x => ({ ...x }))
    for (const x of chosen) if (!options.some(y => y.value === x)) options.push({ value: x, color: optionColor(x), count: 0 })
    let q = '', act = -1, coloring = null, recolored = false
    const canColor = canSave()
    const P = openPop(td, `[data-path="${CSS.escape(row.path)}"] [data-col="${CSS.escape(id)}"]`, (el, P) => {
      el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', lab)
      const field = h('div', 'bv-sel-field'), inp = h('input', 'bv-sel-input'), hint = h('div', 'bv-pop-label'), list = h('div', 'bv-sel-list')
      const lid = 'bv-l' + Math.random().toString(36).slice(2, 8)
      list.id = lid; list.setAttribute('role', 'listbox'); if (multi) list.setAttribute('aria-multiselectable', 'true')
      inp.setAttribute('role', 'combobox'); inp.setAttribute('aria-controls', lid); inp.setAttribute('aria-expanded', 'true'); inp.setAttribute('aria-label', lab)
      inp.autocomplete = 'off'; inp.spellcheck = false
      el.append(field, hint, list)
      let items = []
      field.append(inp)
      // pills go before the input; moving the input itself would drop its focus
      const paintField = () => {
        while (field.firstChild !== inp) field.firstChild.remove()
        inp.before(...chosen.map((x, i) => {
          const t = pill(x, colorIn({ options }, x)), b = h('button', 'bv-pill-x'); b.type = 'button'; b.tabIndex = -1; b.innerHTML = IC.x; b.setAttribute('aria-label', 'Remove ' + x)
          b.onpointerdown = e => e.preventDefault(); b.onclick = () => { chosen.splice(i, 1); if (!multi) return P.close(true, true); paintField(); paintList(); inp.focus() }
          t.append(b); return t
        }))
        inp.placeholder = chosen.length ? '' : multi ? 'Search or add options…' : 'Search or create an option…'
      }
      const rowEl = (i, main, on, opt) => {
        const r = h('div', 'bv-opt'); r.id = lid + '-' + i; r.setAttribute('role', 'option')
        r.append(main)
        if (opt) {
          const sel = chosen.includes(opt.value); r.setAttribute('aria-selected', String(sel))
          if (sel) r.append(Object.assign(h('span', 'bv-opt-check'), { innerHTML: IC.check }))
          if (canColor) {
            const m = h('button', 'bv-opt-more'); m.type = 'button'; m.tabIndex = -1; m.innerHTML = IC.more; m.setAttribute('aria-label', 'Colour for ' + opt.value); m.title = 'Colour'
            m.onpointerdown = e => e.preventDefault(); m.onclick = e => { e.stopPropagation(); coloring = opt; act = COLORS.indexOf(opt.color); paintList(); inp.focus() }
            r.append(m)
          }
        }
        r.onpointerdown = e => e.preventDefault()
        r.onpointermove = () => { if (act !== i) { act = i; mark() } }
        r.onclick = on
        return r
      }
      const mark = () => {
        list.querySelectorAll('.bv-opt').forEach((r, i) => r.classList.toggle('is-act', i === act))
        const a = list.children[act]; if (a?.classList.contains('bv-opt')) { inp.setAttribute('aria-activedescendant', a.id); a.scrollIntoView({ block: 'nearest' }) } else inp.removeAttribute('aria-activedescendant')
      }
      const paintList = () => {
        list.replaceChildren()
        if (coloring) {
          hint.replaceChildren()
          const bk = h('button', 'bv-pop-back'); bk.type = 'button'; bk.innerHTML = IC.back; bk.setAttribute('aria-label', 'Back to options'); bk.tabIndex = -1
          bk.onpointerdown = e => e.preventDefault(); bk.onclick = () => { coloring = null; act = -1; paintList(); inp.focus() }
          hint.append(bk, 'Colour for ', pill(coloring.value, coloring.color))
          items = COLORS.map(col => ({ col }))
          COLORS.forEach((col, i) => {
            const main = h('span', 'bv-swatch-row'); main.append(h('span', 'bv-swatch bv-c-' + col), COLOR_LABEL[col])
            const r = rowEl(i, main, () => recolor(coloring, col))
            r.setAttribute('aria-selected', String(col === coloring.color))
            if (col === coloring.color) r.append(Object.assign(h('span', 'bv-opt-check'), { innerHTML: IC.check }))
            list.append(r)
          })
          return mark()
        }
        const t = q.trim(), lq = t.toLowerCase()
        const hits = options.filter(x => !lq || x.value.toLowerCase().includes(lq))
        items = hits.map(opt => ({ opt }))
        if (t && !options.some(x => x.value.toLowerCase() === lq)) items.push({ create: t })
        hint.textContent = !options.length && !t ? 'Type to create the first option' : multi ? 'Select options or create one' : 'Select an option or create one'
        items.forEach((it, i) => {
          if (it.opt) list.append(rowEl(i, pill(it.opt.value, it.opt.color), () => choose(it), it.opt))
          else { const m = h('span', 'bv-opt-create'); m.append('Create ', pill(it.create, optionColor(it.create))); list.append(rowEl(i, m, () => choose(it))) }
        })
        if (!items.length) list.append(h('p', 'bv-pop-empty', 'No matching options.'))
        mark()
      }
      const choose = it => {
        let opt = it.opt
        if (it.create) { opt = { value: it.create, color: optionColor(it.create), count: 0 }; options.push(opt) }
        if (!multi) { chosen = [opt.value]; return P.close(true, true) }
        chosen = chosen.includes(opt.value) ? chosen.filter(x => x !== opt.value) : [...chosen, opt.value]
        q = ''; inp.value = ''
        paintField(); paintList(); act = options.indexOf(opt); mark(); inp.focus()
      }
      async function recolor(opt, col) {
        coloring = null; act = options.indexOf(opt)
        if (col !== opt.color) {
          const prev = opt.color; opt.color = col
          const keep = options.filter(x => x.configured || x === opt).map(x => ({ value: x.value, color: x.color }))
          try { await saveText(t => editBase(t, { type: 'property', id, key: 'options', value: keep })); opt.configured = true; recolored = true; c.field.options = options.map(x => ({ ...x })) }
          catch (e) { opt.color = prev; toast(e) }
        }
        if (!P.closed) { paintField(); paintList(); inp.focus() }
      }
      inp.oninput = () => { q = inp.value; coloring = null; paintList(); act = q.trim() ? 0 : -1; mark() }
      inp.onkeydown = e => {
        if (e.isComposing) return
        const n = items.length
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (n) { act = act < 0 ? (e.key === 'ArrowDown' ? 0 : n - 1) : (act + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; mark() } }
        else if (e.key === 'Enter') { e.preventDefault(); if (act >= 0 && items[act]) list.children[act].click(); else P.close(true, true) }
        else if (e.key === 'Escape') { e.preventDefault(); if (coloring) { coloring = null; act = -1; paintList() } else P.close(true, true) }
        else if (e.key === 'Tab') { e.preventDefault(); P.close(true, true) }
        else if (e.key === 'Backspace' && !inp.value && chosen.length && !coloring) { e.preventDefault(); chosen.pop(); paintField(); paintList(); if (!multi) mark() }
        else if (e.key === 'ArrowRight' && canColor && !coloring && items[act]?.opt && inp.selectionStart === inp.value.length) { e.preventDefault(); coloring = items[act].opt; act = COLORS.indexOf(coloring.color); paintList() }
        else if (e.key === 'ArrowLeft' && coloring) { e.preventDefault(); act = options.indexOf(coloring); coloring = null; paintList(); mark() }
      }
      paintField(); paintList()
      P.focus = inp
    }, {
      cover: true, cls: 'bv-sel',
      onClose: commit => {
        td.classList.remove('bv-open')
        const changed = commit && JSON.stringify(chosen) !== start
        if (changed) {
          row.cells[id] = multi ? [...chosen] : chosen[0] ?? null
          td.replaceChildren(value(v, id, row))
          save(row.path, k, multi ? [...chosen] : chosen[0] ?? null)
        } else if (recolored) draw()
      },
    })
    td.classList.add('bv-open')
    P.focus.focus({ preventScroll: true })
  }

  function renameInline(a) {
    if (!data.rename) return
    const path = a.closest('[data-path]').dataset.path, old = stemOf(path), inp = h('input', 'bv-input bv-rename')
    inp.value = old; inp.setAttribute('aria-label', 'Note name')
    let fin = false
    const finish = async keep => {
      if (fin) return; fin = true
      const t = inp.value.trim().replace(/[\\/]/g, '-')
      if (keep && t && t !== old) { try { await data.rename(path, (parentOf(path) ? parentOf(path) + '/' : '') + t + '.md') } catch (e) { toast(e) } }
      draw()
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
    else box.textContent = g.label
    return box
  }

  // ---- table
  function table(v) {
    const wrap = h('div', 'bv-scroll'), t = h('table', 'bv-table'), hr = h('tr')
    const cols = v.columns.length ? v.columns : [{ id: 'file.name', label: 'Name', kind: 'file' }]
    for (const c of cols) {
      const th = h('th'), b = h('button', 'bv-th'), s = st.sort && st.sort.view === v.name && st.sort.id === c.id ? st.sort.dir : null
      th.dataset.colHead = c.id
      b.type = 'button'; b.setAttribute('aria-haspopup', 'menu')
      const ty = isTitle(c.id) ? null : c.kind === 'formula' ? 'formula' : c.kind === 'file' ? 'file' : c.field?.type
      if (ty && TYPE_IC[ty]) b.append(Object.assign(h('span', 'bv-th-ic'), { innerHTML: TYPE_IC[ty] }))
      b.append(h('span', 'bv-th-t', c.label || c.id))
      b.title = (c.label || c.id) + (ty && TYPE_LABEL[ty] ? ' · ' + TYPE_LABEL[ty] : '')
      if (s) { b.append(Object.assign(h('span', 'bv-sort'), { innerHTML: s === 'DESC' ? IC.down : IC.up })); th.setAttribute('aria-sort', s === 'DESC' ? 'descending' : 'ascending') }
      b.onclick = () => headMenu(b, v, c)
      th.append(b); hr.append(th)
    }
    const thead = h('thead'); thead.append(hr); t.append(thead)
    const tb = h('tbody')
    for (const g of v.groups) {
      if (v.groups.length > 1 || g.label) {
        const gr = h('tr', 'bv-group'), gh = h('th'); gh.colSpan = cols.length
        gh.append(groupLabel(v, g), h('span', 'bv-group-n', String(g.rows.length))); gr.append(gh); tb.append(gr)
      }
      for (const row of g.rows) {
        const tr = h('tr'); tr.dataset.path = row.path
        for (const c of cols) {
          const td = h('td'), k = keyOf(v, c.id)
          td.dataset.col = c.id
          if (!isTitle(c.id) && k && !o.readOnly) {
            td.className = 'bv-edit' + (isPick(c.field) ? ' bv-pickcell' : ''); td.tabIndex = 0
            td.onclick = e => { if (e.target.closest('a, input, button')) return; edit(td, v, c.id, row) }
            td.onkeydown = e => { if (e.target === td && (e.key === 'Enter' || e.key === 'F2')) { e.preventDefault(); edit(td, v, c.id, row) } }
          }
          td.append(value(v, c.id, row)); tr.append(td)
        }
        tb.append(tr)
      }
    }
    t.append(tb); wrap.append(t)
    return wrap
  }

  // ---- cards and list
  function cover(v, row) {
    if (!v.image) return null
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
    for (const g of v.groups) {
      if (v.groups.length > 1 || g.label) { const gh = h('div', 'bv-ghead'); gh.append(groupLabel(v, g), h('span', 'bv-group-n', String(g.rows.length))); out.append(gh) }
      out.append(make(g.rows))
    }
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
