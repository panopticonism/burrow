// A base's views: their tabs, options, filter, width and card size.
// B is the view they work on (renderBase in bases-view.js).
import { h, scrollParent } from './util.js'
import { IC, isPick, widthOf, sizeOf, WIDTHS, TYPE_IC, SIZES } from './bases-shared.js'
import { editBase } from './bases.js'

export function tabs(B) {
  const { canSave, parsed, st, draw, btn, saveText, toast, o, data, addRow, shared, host, change } = B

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
      b.onclick = () => { if (b.dataset.dragged) return; st.view = x.name; st.touched = true; B.pop?.close(true); draw() }
      if (canViews) {
        b.oncontextmenu = e => { e.preventDefault(); tabMenu(b, r, i) }
        b.onkeydown = e => { if (e.key === 'F2') { e.preventDefault(); renameTab(b, r, i) } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); tabMenu(b, r, i) } }
        b.onpointerdown = e => B.dragSort(e, b, tabEls, (from, to) => moveView(r, from, to), () => tabs)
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
    if (B.pop && B.pop.anchor === b) return B.pop.close(false)
    const curW = widthOf(v, st.width[v.name] ?? v.width), curS = st.size[v.name] || sizeOf(v.cardSize)
    B.openPop(b, '.bv-more', (el, P) => {
      B.menuKeys(el, P)
      viewItems(v).forEach(([sec, ...items], i, all) => {
        if (i && !(sec === 'props' && all[i - 1][0] === 'filter')) el.append(h('hr'))
        if (sec === 'props') el.append(B.mi('Properties', IC.props, () => { P.close(false); B.propsPanel(b, v) }))
        else if (sec === 'filter') {
          const f = st.filter?.view === v.name ? st.filter : null
          el.append(B.mi(f ? 'Edit filter' : 'Filter', IC.filter, () => { P.close(false); filterMenu(b, v) }))
        } else if (sec === 'width') {
          el.append(h('div', 'bv-pop-label', 'Width'))
          for (const w of items) el.append(B.mi(WIDTHS[w][0], w === 'fit' ? IC.wideOff : w === 'extra' ? IC.wideOn : IC.wideFull, () => { P.close(false); setWidth(v, w) }, w === curW, 'menuitemradio'))
        } else if (sec === 'size') {
          el.append(h('div', 'bv-pop-label', 'Card size'))
          for (const [k, name] of [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']]) el.append(B.mi(name, null, () => { P.close(false); setSize(v, k) }, k === curS, 'menuitemradio'))
        } else for (const it of items) {
          if (it === 'open') el.append(B.mi('Open as page', IC.open, () => { P.close(false); data.open(o.path) }))
          if (it === 'source') el.append(B.mi('Show source', IC.code, () => { P.close(false); host.closest('.viewer')?.querySelector('.fv-src')?.click() }))
        }
      })
    }, { cls: 'bv-menu bv-vmenu', align: 'right' })
    B.focusFirst(B.pop.el)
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
    x.onclick = () => { st.filter = null; B.pop?.close(false); draw(); host.querySelector('.bv-more')?.focus({ preventScroll: true }) }
    c.append(m, x)
    return c
  }

  function templateMenu(b, v) {
    if (B.pop && B.pop.anchor === b) return B.pop.close(false)
    B.openPop(b, '.bv-new-more', (el, P) => {
      B.menuKeys(el, P)
      const ts = data.templates()
      el.append(h('div', 'bv-pop-label', ts.length ? 'New from a template' : 'No templates yet'))
      for (const t of ts) el.append(B.mi(t.name, TYPE_IC.file, () => { P.close(false); addRow(v, t.path) }))
      if (data.newTemplate) {
        if (ts.length) el.append(h('hr'))
        el.append(B.mi('New template', IC.plus, () => { P.close(false); data.newTemplate() }))
        const note = h('p', 'bv-pop-empty', 'Templates are the pages in this database’s Templates folder.')
        el.append(note)
      }
    }, { cls: 'bv-menu', align: 'right' })
    B.focusFirst(B.pop.el)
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
    if (B.pop && B.pop.anchor === b) return B.pop.close(false)
    B.openPop(b, '.bv-tab-add', (el, P) => {
      B.menuKeys(el, P)
      el.append(h('div', 'bv-pop-label', 'New view'))
      for (const ty of ['table', 'cards', 'list']) el.append(B.mi(VIEW_LABEL[ty], IC[ty === 'table' ? 'base' : ty], () => {
        P.close(false)
        // "Table 2" when the base already has a table, and so on
        const n = (parsed.config?.views || []).filter(x => (x?.type || 'table') === ty).length, label = VIEW_LABEL[ty]
        const taken = viewNames()
        let name = n ? '' : freeName(label)
        for (let k = n + 1; !name; k++) if (!taken.includes(`${label} ${k}`)) name = `${label} ${k}`
        const view = { type: ty, name, ...(v.columns.length ? { order: B.colIds(v) } : {}) }
        change(t => editBase(t, { type: 'view-add', view }), () => goView(name)).then(() => tabFocus(name))
      }))
    }, { cls: 'bv-menu' })
    B.focusFirst(B.pop.el)
  }
  const tabFocus = name => host.querySelector(`.bv-tab[data-view="${CSS.escape(name)}"]`)?.focus({ preventScroll: true })
  function tabMenu(anchor, r, i) {
    if (B.pop && B.pop.anchor === anchor) return B.pop.close(false)
    const x = r.views[i], n = r.views.length
    B.openPop(anchor, anchor.classList.contains('bv-tab-more') ? '.bv-tab-more' : `.bv-tab[data-view="${CSS.escape(x.name)}"]`, (el, P) => {
      B.menuKeys(el, P)
      el.append(B.mi('Rename', IC.rename, () => { P.close(false); renameTab(host.querySelector(`.bv-tab[data-view="${CSS.escape(x.name)}"]`), r, i) }),
        B.mi('Duplicate', IC.copy, () => {
          P.close(false)
          const name = freeName(x.name + ' copy')
          change(t => editBase(t, { type: 'view-duplicate', view: i, name }), () => goView(name)).then(() => tabFocus(name))
        }))
      el.append(h('hr'), h('div', 'bv-pop-label', 'Layout'))
      for (const ty of ['table', 'cards', 'list']) el.append(B.mi(VIEW_LABEL[ty], IC[ty === 'table' ? 'base' : ty], () => {
        P.close(false, true)
        if (ty !== x.type) change(t => editBase(t, { type: 'set', view: i, key: 'type', value: ty }))
      }, ty === x.type, 'menuitemradio'))
      if (n > 1) {
        el.append(h('hr'))
        if (i > 0) el.append(B.mi('Move left', IC.left, () => { P.close(false); moveView(r, i, i - 1) }))
        if (i < n - 1) el.append(B.mi('Move right', IC.right, () => { P.close(false); moveView(r, i, i + 1) }))
        el.append(h('hr'))
        const del = B.mi('Delete view', IC.trash, async () => {
          P.close(false)
          const ok = await B.confirmDlg({ title: `Delete the “${x.name}” view?`, body: 'The notes stay as they are. Only this view is removed from the base.', ok: 'Delete view' })
          if (!ok) return tabFocus(x.name)
          const next = r.views[i + 1]?.name ?? r.views[i - 1]?.name
          change(t => editBase(t, { type: 'view-delete', view: i }), () => goView(next)).then(() => tabFocus(next))
        })
        del.classList.add('bv-mi-danger'); el.append(del)
      }
    }, { cls: 'bv-menu' })
    B.focusFirst(B.pop.el)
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

  // ---- filter: one property, "is any of" a set of options; local to this view, not saved
  function filterMenu(b, v) {
    if (B.pop && B.pop.anchor === b) return B.pop.close(false)
    const cands = v.columns.filter(c => isPick(c.field))
    let id = st.filter?.view === v.name ? st.filter.id : cands.length === 1 ? cands[0].id : null
    B.openPop(b, b.classList.contains('bv-more') ? '.bv-more' : '.bv-fchip-main', (el, P) => {
      B.menuKeys(el, P)
      const paint = () => {
        el.replaceChildren()
        const c = cands.find(x => x.id === id)
        if (!c) {
          el.append(h('div', 'bv-pop-label', 'Filter by'))
          for (const x of cands) el.append(B.mi(x.label || x.id, TYPE_IC[x.field.type], () => { id = x.id; paint(); B.focusFirst(el) }))
          return
        }
        const cur = st.filter?.view === v.name && st.filter.id === c.id ? st.filter.values : []
        const lab = h('div', 'bv-pop-label')
        if (cands.length > 1) { const bk = h('button', 'bv-pop-back'); bk.type = 'button'; bk.innerHTML = IC.back; bk.setAttribute('aria-label', 'Other properties'); bk.onclick = () => { id = null; paint(); B.focusFirst(el) }; lab.append(bk) }
        lab.append(`${c.label || c.id} is any of`); el.append(lab)
        for (const x of c.field.options) {
          const on = cur.includes(x.value)
          el.append(B.mi(B.pill(x.value, x.color), null, () => {
            const vals = on ? cur.filter(y => y !== x.value) : [...cur, x.value]
            st.filter = vals.length ? { view: v.name, id: c.id, values: vals } : null
            const at = [...el.querySelectorAll('.bv-mi')].indexOf(document.activeElement)
            draw(); paint(); el.querySelectorAll('.bv-mi')[at]?.focus()
          }, on))
        }
        if (!c.field.options.length) el.append(h('p', 'bv-pop-empty', 'No options yet.'))
        if (cur.length) { el.append(h('div', 'bv-pop-sep'), B.mi('Clear filter', IC.x, () => { st.filter = null; P.close(false, true); draw() })) }
      }
      paint()
    }, { cls: 'bv-menu bv-fmenu', align: b.classList.contains('bv-more') ? 'right' : null })
    B.focusFirst(B.pop.el)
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
    if (B.alive) draw()
  }
  async function setSize(v, k) {
    const sc = scrollParent(host), top0 = host.getBoundingClientRect().top
    st.size[v.name] = k; draw()
    if (sc) sc.scrollTop += host.getBoundingClientRect().top - top0
    host.querySelector('.bv-more')?.focus({ preventScroll: true })
    if (!canSave()) return
    try { await saveText(t => editBase(t, { type: 'set', view: v.name, key: 'cardSize', value: SIZES[k] })) } catch (e) { toast(e) }
    if (st.size[v.name] === k) delete st.size[v.name]
    if (B.alive) draw()
  }

  Object.assign(B, { head })
}
