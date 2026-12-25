// The three ways to show a view: table (with totals and column widths), cards and list, in groups.
// B is the view they work on (renderBase in bases-view.js).
import { h } from './util.js'
import { isTitle, IC, optStr, isPick, colorIn, propKey, TYPE_IC, TYPE_LABEL, resolverFor, initials, stemOf, sizeOf } from './bases-shared.js'
import { summarize, formatValue, editBase, SUMMARIES, rollupOf, optionColor } from './bases.js'
import { monthTitle } from './journal.js'

export function layouts(B) {
  const { canSave, parsed, st, draw, o, data, shared, change, savedFx, rowMenu } = B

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
      if (e.pointerType === 'touch' || (B.pop && B.pop.anchor === b)) return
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
    strip.onpointerleave = () => { if (!(B.pop && B.pop.anchor === b)) b.hidden = true }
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
    el.append(B.mi('None', IC.x, set(null), !cur))
    for (const group of [kind && SUMMARIES[kind], SUMMARIES.any].filter(Boolean)) {
      el.append(h('hr'))
      for (const fn of group) el.append(B.mi(fn, null, set(fn), cur === fn))
    }
  }
  function totalMenu(b, v, c, onClose) {
    if (B.pop && B.pop.anchor === b) return B.pop.close(false)
    B.openPop(b, `.bv-totals [data-col="${CSS.escape(c.id)}"] .bv-total`, (el, P) => { B.menuKeys(el, P); totalItems(el, P, v, c) }, { cls: 'bv-menu', onClose })
    B.focusFirst(B.pop.el)
  }

  // a group's heading: the value as a pill for select properties
  function groupLabel(v, g) {
    const f = v.groupField, box = h('span', 'bv-group-l')
    const strs = g.value == null ? [] : [g.value].flat().map(optStr)
    if (isPick(f) && strs.length && strs.every(Boolean)) { box.classList.add('bv-pills'); for (const s of strs) box.append(B.pill(s, colorIn(f, s))) }
    else if (g.value == null) { box.classList.add('bv-group-none'); box.textContent = 'No ' + (B.label(v, v.groupBy?.property) || 'value').toLowerCase() }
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
    r.setAttribute('aria-valuemin', String(MIN_W))
    r.setAttribute('aria-valuenow', String(colWidth(v, c.id) || MIN_W))
    r.onfocus = () => r.setAttribute('aria-valuenow', String(Math.round(th.getBoundingClientRect().width)))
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
    t.setAttribute('aria-label', v.name)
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
      th.setAttribute('aria-label', c.label || c.id)
      b.type = 'button'; b.setAttribute('aria-haspopup', 'menu')
      const ty = isTitle(c.id) ? null : savedFx(c.id) ? 'formula' : c.kind === 'formula' ? (rollupOf(parsed.config, c.id) ? 'rollup' : 'formula') : c.kind === 'file' ? 'file' : c.field?.type
      if (ty && TYPE_IC[ty]) b.append(Object.assign(h('span', 'bv-th-ic'), { innerHTML: TYPE_IC[ty] }))
      b.append(h('span', 'bv-th-t', c.label || c.id))
      b.title = (c.label || c.id) + (ty && TYPE_LABEL[ty] ? ' · ' + TYPE_LABEL[ty] : '')
      if (s) { b.append(Object.assign(h('span', 'bv-sort'), { innerHTML: s === 'DESC' ? IC.down : IC.up })); th.setAttribute('aria-sort', s === 'DESC' ? 'descending' : 'ascending') }
      b.onclick = () => { if (!b.dataset.dragged) B.headMenu(b, v, c) }
      // a double-click goes straight to renaming the column
      if (canSave()) b.ondblclick = e => { e.preventDefault(); if (!(B.pop && B.pop.anchor === b)) B.headMenu(b, v, c); if (B.pop?.anchor === b) B.renameCol(B.pop.el, B.pop, v, c) }
      if (canSave() && v.columns.length) b.onpointerdown = e => B.dragSort(e, b, [...hr.querySelectorAll('.bv-th')], (from, to) => B.moveCol(v, cols[from].id, to), () => wrap)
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
          const td = h('td'), k = B.keyOf(v, c.id)
          td.dataset.col = c.id
          if (colWidth(v, c.id)) sizeCell(td, colWidth(v, c.id))
          if (!isTitle(c.id) && k && !o.readOnly && !savedFx(c.id)) {
            td.classList.add('bv-edit'); if (isPick(c.field)) td.classList.add('bv-pickcell'); td.tabIndex = 0
            td.onclick = e => { if (e.target.closest('a, input, textarea, button')) return; B.edit(td, v, c.id, row, e) }
            td.onkeydown = e => { if (e.target === td && (e.key === 'Enter' || e.key === 'F2')) { e.preventDefault(); B.edit(td, v, c.id, row) } }
          }
          td.append(B.value(v, c.id, row)); tr.append(td)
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
    if (f.kind === 'link') { const p = B.linkTo(f.links?.[0], row.path); src = p ? data.url(p) : null }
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
      const d = h('div', 'bv-prop'), dd = h('dd'); dd.append(B.value(v, c.id, row, true)); d.append(h('dt', '', c.label || c.id), dd); dl.append(d); n++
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
      const el = B.value(v, c.id, row, true)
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
    return B.value(v, id, { ...row, cells: { ...row.cells, [id]: row.cells[id] ?? stemOf(row.path) } })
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

  Object.assign(B, { totalItems, table, cards, list })
}
