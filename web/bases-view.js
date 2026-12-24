// Bases: renders a .base file's views (table, cards, list) from the notes' front matter.
// renderBase(host, {text, path, thisPath, viewName, readOnly, embed, data}); `data` is the shell's
// provider: props, paths, url, open, updateProp, createNote, rename, saveBase, subscribe, toast.
import { setRowName, resolverFor, widthOf, IC, stemOf, propKey, TYPE_IC } from './bases-shared.js'
import { parseBase, computedCols, toNotes, runView, formatValue, newNoteProps } from './bases.js'
import { h, scrollParent, parentOf } from './util.js'
import { fmKeyOk } from './fm.js'
import { popovers } from './bases-pop.js'
import { columns } from './bases-columns.js'
import { tabs } from './bases-tabs.js'
import { cells } from './bases-cells.js'
import { layouts } from './bases-layouts.js'

// saved formulas are brought up to date when a base is shown (TODAY() moves on), at most once a minute
const fxAt = new Map()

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
  if (data.title) setRowName(data.title)
  const st = memo.get(key) || { view: o.viewName || null, sort: null, filter: null, size: {}, width: {} }
  memo.set(key, st)
  if (o.viewName && !st.touched) st.view = o.viewName
  const B = { rows: null, notes: null, alive: true, pop: null } // what the parts below work on
  let err = null, newPath = null, loading = false
  const parsed = parseBase(o.text || '')
  // a fresh copy of the text (mounting fetches it) also updates views of the same base already shown
  const sync = text => {
    if (!host.isConnected && B.rows) return unshare()
    if (text === o.text) return
    o.text = text; Object.assign(parsed, parseBase(text)); if (B.alive) draw()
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
    B.alive = false; unsub?.(); unshare(); B.pop?.close(false)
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
        if (!B.alive) return
        byView.set(k, { raw: r.rows || [], notes: toNotes(r.rows || []), truncated: !!r.truncated })
        err = null
      } catch (e) { if (!B.alive) return; err = e }
      return draw()
    }
    // the same rows as shown (a change elsewhere, or nothing new): nothing to draw
    const had = B.rows, hadErr = err
    try { const r = await data.props(); if (!B.alive) return; if (r !== B.rows) { B.rows = r; B.notes = toNotes(r, resolverFor(data)); B.fmCache.clear() } err = null; refreshFx() }
    catch (e) { if (!B.alive) return; err = e }
    if (B.rows === had && !err && !hadErr && host.childElementCount) return
    if (busy()) { stale = true; return }
    draw()
  }

  function run() {
    let cfg = parsed.config || {}
    const views = Array.isArray(cfg.views) && cfg.views.length ? cfg.views : [{ type: 'table', name: 'Table' }]
    let i = Math.max(0, views.findIndex(v => v && v.name === st.view))
    if (st.sort && st.sort.view === views[i].name) cfg = { ...cfg, views: views.map((v, j) => j === i ? { ...v, sort: [{ property: st.sort.id, direction: st.sort.dir }] } : v) }
    return runView(cfg, B.notes, { viewName: views[i].name, thisPath: o.thisPath || o.path, basePath: o.path, now: new Date(), resolve: resolverFor(data), prefiltered: shared })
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
    if (!a || !host.contains(a) || B.pop?.el.contains(a)) return null
    const q = CSS.escape
    if (a.matches('.bv-th')) return `[data-col-head="${q(a.closest('th').dataset.colHead)}"] .bv-th`
    if (a.matches('.bv-rs')) return `[data-col-head="${q(a.closest('th').dataset.colHead)}"] .bv-rs`
    if (a.matches('.bv-tab')) return `.bv-tab[data-view="${q(a.dataset.view)}"]`
    if (a.matches('td[data-col]')) return `[data-path="${q(a.closest('tr').dataset.path)}"] td[data-col="${q(a.dataset.col)}"]`
    for (const c of ['bv-more', 'bv-new-more', 'bv-tab-add', 'bv-tab-more', 'bv-fchip-main', 'bv-new']) if (a.classList.contains(c)) return '.' + c
    return null
  }
  function draw() {
    const fe = B.pop && B.pop.el.contains(document.activeElement) ? document.activeElement : null
    const fk = focusKey(document.activeElement)
    host.replaceChildren()
    host.classList.remove('bv-w-fit', 'bv-w-extra')
    if (shared && !err) {
      const got = byView.get(viewKey())
      if (!got) { host.append(skeleton()); if (!loading) { loading = true; load().finally(() => { loading = false }) } return }
      B.rows = got.raw; B.notes = got.notes
    }
    if (err) return host.append(shared && (err.status === 422 || err.status === 404 || err.status === 403) ? unavailable()
      : err.status === 403 ? stateCard('Bases aren’t shown in shared links.', 'This view lists other notes.')
      : stateCard('Couldn’t load this base.', err.message, ['Try again', () => { err = null; draw(); load() }]))
    if (!B.notes) return host.append(skeleton())
    let r
    try { r = run() } catch (e) { return host.append(stateCard('Couldn’t show this base.', e.message)) }
    const v = r.view, errors = [...(parsed.errors || []), ...(r.errors || [])], flt = filtered(v)
    const w = widthOf(v, st.width[v.name] ?? v.width)
    if (w !== 'full') host.classList.add('bv-w-' + w)
    host.append(B.head(r, v, flt))
    if (errors.length) {
      const d = h('details', 'bv-errors'), s = h('summary')
      s.innerHTML = IC.warn; s.append(errors.length === 1 ? '1 problem in this base' : errors.length + ' problems in this base')
      const ul = h('ul'); for (const e of errors) ul.append(h('li', '', typeof e === 'string' ? e : e.message || String(e)))
      d.append(s, ul); host.append(d)
    }
    const shown = v.groups.reduce((a, g) => a + g.rows.length, 0)
    if (!shown) host.append(flt ? stateCard('No notes match this filter.', `Nothing here has ${flt.label} set to ${flt.values.join(' or ')}.`, ['Clear filter', () => { st.filter = null; draw() }]) : empty())
    else host.append(v.type === 'cards' ? B.cards(v) : v.type === 'list' ? B.list(v) : B.table(v))
    if (shared && byView.get(viewKey())?.truncated) host.append(h('p', 'bv-trunc', `Showing the first ${B.notes.length.toLocaleString()} rows`))
    if (newPath) { const t = host.querySelector(`[data-path="${CSS.escape(newPath)}"] .bv-title`); newPath = null; const fx = () => data.computeRows?.()?.catch(() => {}); if (t && data.rename) B.renameInline(t, fx); else fx() }
    if (fk && (!document.activeElement || document.activeElement === document.body)) host.querySelector(fk)?.focus({ preventScroll: true })
    // an open dropdown follows its anchor across redraws
    if (B.pop) {
      const a = B.pop.sel && host.querySelector(B.pop.sel)
      if (!a) B.pop.close(true)
      else { B.pop.anchor = a; if (a.hasAttribute('aria-haspopup')) a.setAttribute('aria-expanded', 'true'); host.append(B.pop.el); B.pop.repaint?.(r.view); B.pop.place(); if (fe && fe.isConnected && B.pop.el.contains(fe)) fe.focus({ preventScroll: true }) }
    }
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
    if (!B.alive) return ok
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

  // ---- a row's menu (its ⋯, or a right-click on the row): open, duplicate, delete its page
  function rowMenu(anchor, path, at) {
    if (B.pop && B.pop.anchor === anchor && !at) return B.pop.close(false)
    B.openPop(anchor, `[data-path="${CSS.escape(path)}"] .bv-row-more`, (el, P) => {
      B.menuKeys(el, P)
      if (data.open) el.append(B.mi('Open', TYPE_IC.file, () => { P.close(false); data.open(path) }))
      if (data.duplicateRow) el.append(B.mi('Duplicate', IC.copy, () => { P.close(false); data.duplicateRow(path) }))
      if (data.deleteRow) { el.append(h('hr')); const d = B.mi('Delete', IC.trash, () => { P.close(false); data.deleteRow(path).catch?.(toast) }); d.classList.add('bv-danger'); el.append(d) }
    }, { cls: 'bv-menu' })
    if (at) { B.pop.el.style.left = Math.round(Math.min(at.x, innerWidth - B.pop.el.offsetWidth - 8)) + 'px'; B.pop.el.style.top = Math.round(Math.min(at.y, innerHeight - B.pop.el.offsetHeight - 8)) + 'px' }
    B.focusFirst(B.pop.el)
  }

  // A redraw that comes in (a save, a change elsewhere) while a cell is edited, or in the middle of a click,
  // waits: it would take the cell or the clicked one away. settle() does it once both are over.
  let stale = false, down = false
  const onDown = () => { down = true }, onUp = () => setTimeout(() => { down = false; settle() })
  document.addEventListener('pointerdown', onDown, true)
  document.addEventListener('pointerup', onUp, true)
  document.addEventListener('pointercancel', onUp, true)
  const busy = () => down || !!host.querySelector('.bv-editing')
  function settle() { if (stale && B.alive && !busy()) { stale = false; draw() } }

  Object.assign(B, { canSave, parsed, st, draw, btn, saveText, toast, o, data, addRow, shared, host, change, savedFx, rowMenu, settle })
  for (const part of [popovers, columns, tabs, cells, layouts]) part(B)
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
