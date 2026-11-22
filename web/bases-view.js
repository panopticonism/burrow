// Bases: renders a .base file's views (table, cards, list) from the notes' front matter.
// renderBase(host, {text, path, thisPath, viewName, readOnly, embed, data}); `data` is the shell's
// provider: props, paths, url, open, updateProp, createNote, rename, saveBase, subscribe, toast.
import { parseBase, toNotes, runView, formatValue, newNoteProps, editBase, makeResolver } from './bases.js'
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

// one resolver per tree listing (data.paths() returns the same array until the tree changes)
let rPaths = null, rFn = null
const resolverFor = data => { const ps = data.paths(); if (ps !== rPaths) { rPaths = ps; rFn = makeResolver(ps) } return rFn }

// per base + context: the picked view and a local sort survive re-renders (editor re-renders embeds)
const memo = new Map()

export function renderBase(host, o) {
  const data = o.data, key = [o.path, o.thisPath, o.viewName].join('\n')
  const st = memo.get(key) || { view: o.viewName || null, sort: null }
  memo.set(key, st)
  if (o.viewName && !st.touched) st.view = o.viewName
  let rows = null, notes = null, err = null, newPath = null, alive = true
  const parsed = parseBase(o.text || '')
  host.classList.add('bv')
  host.classList.toggle('bv-embed', !!o.embed)
  // the editor must not treat typing and clicks inside a view as edits to its own text
  for (const t of ['keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste', 'copy', 'cut', 'click', 'mousedown', 'change', 'focusin', 'focusout', 'dragstart', 'drop', 'compositionstart', 'compositionend'])
    host.addEventListener(t, e => e.stopPropagation())

  const unsub = data.subscribe?.(() => { if (!host.isConnected) return stop(); load() })
  function stop() { alive = false; unsub?.() }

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

  function draw() {
    host.replaceChildren()
    if (err) return host.append(err.status === 403 ? stateCard('Bases aren’t shown in shared links.', 'This view lists other notes.')
      : stateCard('Couldn’t load this base.', err.message, ['Try again', () => { err = null; draw(); load() }]))
    if (!notes) return host.append(skeleton())
    let r
    try { r = run() } catch (e) { return host.append(stateCard('Couldn’t show this base.', e.message)) }
    const v = r.view, errors = [...(parsed.errors || []), ...(r.errors || [])]
    host.append(head(r, v))
    if (errors.length) {
      const d = h('details', 'bv-errors'), s = h('summary')
      s.innerHTML = IC.warn; s.append(errors.length === 1 ? '1 problem in this base' : errors.length + ' problems in this base')
      const ul = h('ul'); for (const e of errors) ul.append(h('li', '', typeof e === 'string' ? e : e.message || String(e)))
      d.append(s, ul); host.append(d)
    }
    const shown = v.groups.reduce((a, g) => a + g.rows.length, 0)
    if (!shown) return host.append(empty())
    const body = v.type === 'cards' ? cards(v) : v.type === 'list' ? list(v) : table(v)
    host.append(body)
    if (newPath) { const t = host.querySelector(`[data-path="${CSS.escape(newPath)}"] .bv-title`); newPath = null; if (t) renameInline(t) }
  }

  function head(r, v) {
    const bar = h('div', 'bv-head'), tabs = h('div', 'bv-tabs')
    tabs.setAttribute('role', 'tablist')
    for (const x of r.views) {
      const b = h('button', 'bv-tab', x.name || 'View')
      b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(x.name === v.name))
      b.prepend(Object.assign(h('span', 'bv-tab-ic'), { innerHTML: IC[x.type] || IC.base }))
      b.onclick = () => { st.view = x.name; st.touched = true; draw() }
      tabs.append(b)
    }
    const shown = v.groups.reduce((a, g) => a + g.rows.length, 0)
    const n = h('span', 'bv-count', (v.total > shown ? `${shown} of ${v.total}` : String(shown)) + (v.total === 1 ? ' note' : ' notes'))
    bar.append(tabs, h('span', 'bv-grow'), n)
    if (st.sort && st.sort.view === v.name && !o.readOnly && data.saveBase) {
      const s = btn('Save sort', null, async () => {
        try {
          const text = editBase(o.text, { type: 'sort', view: v.name, sort: [{ property: st.sort.id, direction: st.sort.dir }] })
          await data.saveBase(text, o.path); o.text = text; Object.assign(parsed, parseBase(text)); st.sort = null; draw()
        } catch (e) { toast(e) }
      })
      s.title = 'Save this sort to the base file'; bar.append(s)
    }
    if (!o.readOnly && data.createNote) bar.append(btn('New', IC.plus, () => addRow(v), 'bv-new'))
    if (o.embed && data.open) { const a = btn('Open', IC.open, () => data.open(o.path)); a.title = 'Open the full base'; bar.append(a) }
    return bar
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
  function value(v, id, row) {
    const val = row.cells[id], f = formatValue(val), box = h('span', 'bv-val bv-k-' + f.kind)
    if (isTitle(id)) {
      box.append(linkEl('bv-title', f.text || stemOf(row.path), row.path)); return box
    }
    if (f.kind === 'bool') {
      const k = keyOf(v, id), c = h('input', 'bv-check'); c.type = 'checkbox'; c.checked = val === true
      c.disabled = !!o.readOnly || !k; c.setAttribute('aria-label', label(v, id))
      c.onchange = () => save(row.path, k, c.checked)
      box.append(c); return box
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
  const label = (v, id) => v.columns.find(c => c.id === id)?.label || id
  const keyOf = (v, id) => { const c = v.columns.find(x => x.id === id); return c && 'editable' in c ? (c.editable ? c.prop : null) : propKey(id) }

  async function save(path, k, val) {
    try { await data.updateProp(path, k, val) } catch (e) { toast(e); draw() }
  }

  // inline editor for one property cell
  function edit(td, v, id, row) {
    const k = keyOf(v, id)
    if (o.readOnly || !k || td.classList.contains('bv-editing')) return
    const p = fmProp(row.path, k)
    if (p === undefined) return toast(new Error('This note’s properties use YAML that can’t be edited here.'))
    const type = p && p.type !== 'empty' ? p.type : colType(v, k)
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

  // ---- table
  function table(v) {
    const wrap = h('div', 'bv-scroll'), t = h('table', 'bv-table'), hr = h('tr')
    const cols = v.columns.length ? v.columns : [{ id: 'file.name', label: 'Name' }]
    for (const c of cols) {
      const th = h('th'), b = h('button', 'bv-th', c.label || c.id), s = st.sort && st.sort.view === v.name && st.sort.id === c.id ? st.sort.dir : null
      b.type = 'button'
      b.title = 'Sort by ' + (c.label || c.id)
      if (s) { b.append(Object.assign(h('span', 'bv-sort'), { innerHTML: s === 'DESC' ? IC.down : IC.up })); th.setAttribute('aria-sort', s === 'DESC' ? 'descending' : 'ascending') }
      b.onclick = () => { st.sort = !s ? { view: v.name, id: c.id, dir: 'ASC' } : s === 'ASC' ? { view: v.name, id: c.id, dir: 'DESC' } : null; draw() }
      th.append(b); hr.append(th)
    }
    const thead = h('thead'); thead.append(hr); t.append(thead)
    const tb = h('tbody')
    for (const g of v.groups) {
      if (v.groups.length > 1 || g.label) {
        const gr = h('tr', 'bv-group'), gh = h('th'); gh.colSpan = cols.length
        gh.append(h('span', 'bv-group-l', g.label || 'None'), h('span', 'bv-group-n', String(g.rows.length))); gr.append(gh); tb.append(gr)
      }
      for (const row of g.rows) {
        const tr = h('tr'); tr.dataset.path = row.path
        for (const c of cols) {
          const td = h('td'), k = keyOf(v, c.id)
          if (!isTitle(c.id) && k && !o.readOnly) {
            td.className = 'bv-edit'; td.tabIndex = 0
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
    const img = h('img'); Object.assign(img, { src, alt: '', loading: 'lazy', decoding: 'async' })
    img.onerror = () => img.parentNode?.classList.add('bv-noimg')
    return img
  }
  function props(v, row, max) {
    const dl = h('dl', 'bv-props'); let n = 0
    for (const c of v.columns) {
      if (isTitle(c.id) || c.id === v.image || n >= max) continue
      const f = formatValue(row.cells[c.id]); if (f.kind === 'empty') continue
      const d = h('div', 'bv-prop'), dd = h('dd'); dd.append(value(v, c.id, row)); d.append(h('dt', '', c.label || c.id), dd); dl.append(d); n++
    }
    return dl
  }
  function grouped(v, make) {
    const out = h('div', 'bv-groups')
    for (const g of v.groups) {
      if (v.groups.length > 1 || g.label) { const gh = h('div', 'bv-ghead'); gh.append(h('span', 'bv-group-l', g.label || 'None'), h('span', 'bv-group-n', String(g.rows.length))); out.append(gh) }
      out.append(make(g.rows))
    }
    return out
  }
  function titleOf(v, row) {
    const id = v.columns.find(c => isTitle(c.id))?.id || 'file.name'
    return value(v, id, { ...row, cells: { ...row.cells, [id]: row.cells[id] ?? stemOf(row.path) } })
  }
  function cards(v) {
    return grouped(v, rs => {
      const grid = h('div', 'bv-cards')
      for (const row of rs) {
        const c = h('article', 'bv-cardi'); c.dataset.path = row.path
        const cv = h('div', 'bv-cover'), img = cover(v, row)
        if (img) cv.append(img); else cv.classList.add('bv-noimg')
        if (v.image) c.append(cv)
        c.append(titleOf(v, row), props(v, row, 4))
        c.onclick = e => { if (!e.target.closest('a, input, button')) data.open(row.path) }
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
