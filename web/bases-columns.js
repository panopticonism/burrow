// A view's columns: their menu, adding, renaming and deleting them, relations, rollups, formulas, and the
// Properties panel.
// B is the view they work on (renderBase in bases-view.js).
import { IC, TYPE_IC, propKey, TYPE_LABEL, stemOf, resolverFor, rowName } from './bases-shared.js'
import { h } from './util.js'
import { editBase, PROP_TYPES, rollupOf, propUses, removePropFromBase, removeFormulaFromBase, renamePropInBase, normType, relationRows, ROLLUPS, rollupFormula, sheetOf, sheetToExpr, SHEET_FUNCTIONS, evaluate, formatValue } from './bases.js'
import { fmKeyOk } from './fm.js'
import { asSheet, coarse } from './touch.js'

export function columns(B) {
  const { canSave, parsed, st, draw, toast, o, data, host, change, savedFx } = B

  // ---- column header menu: sort, and the property's type
  function headMenu(b, v, c) {
    if (B.pop && B.pop.anchor === b) return B.pop.close(false)
    const s = st.sort && st.sort.view === v.name && st.sort.id === c.id ? st.sort.dir : null
    const sel = `[data-col-head="${CSS.escape(c.id)}"] .bv-th`
    B.openPop(b, sel, (el, P) => {
      B.menuKeys(el, P)
      const sort = dir => () => { st.sort = dir ? { view: v.name, id: c.id, dir } : null; P.close(false, true); draw() }
      el.append(B.mi('Sort ascending', IC.up, sort('ASC'), s === 'ASC'), B.mi('Sort descending', IC.down, sort('DESC'), s === 'DESC'))
      if (s) el.append(B.mi('Clear sort', IC.x, sort(null)))
      if (canSave() && v.total) {
        const cur = v.summaries?.[c.id], it = B.mi('Calculate', TYPE_IC.rollup, () => { el.replaceChildren(); B.totalItems(el, P, v, c); P.place(); B.focusFirst(el) })
        if (cur) it.append(h('span', 'bv-mi-note', cur))
        el.append(h('hr'), it)
      }
      if (canSave()) {
        const ids = colIds(v), i = ids.indexOf(c.id)
        el.append(h('hr'), B.mi('Rename', IC.rename, () => renameCol(el, P, v, c)))
        const at = i < 0 ? ids.length : i
        el.append(B.mi('Insert column left', IC.plus, () => { P.close(false); addColMenu(b, v, at, sel) }))
        el.append(B.mi('Insert column right', IC.plus, () => { P.close(false); addColMenu(b, v, at + 1, sel) }))
        if (i > 0) el.append(B.mi('Move left', IC.left, () => { P.close(false, true); moveCol(v, c.id, i - 1) }))
        if (i >= 0 && i < ids.length - 1) el.append(B.mi('Move right', IC.right, () => { P.close(false, true); moveCol(v, c.id, i + 1) }))
        if (ids.length > 1) el.append(B.mi('Hide', IC.hide, () => {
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
        el.append(B.mi(auto, TYPE_IC[c.field.inferred] || TYPE_IC.text, set(null), !c.field.configured && !savedFx(c.id)))
        // the database list takes this menu's place (no closing and reopening)
        const pickDb = () => { el.replaceChildren(); dbList(el, P, c.field.database, d => relink(c, d, v)); P.place(); B.focusFirst(el) }
        for (const t of PROP_TYPES) el.append(B.mi(TYPE_LABEL[t], TYPE_IC[t], t === 'relation' ? (c.field.type === 'relation' ? () => P.close(false, true) : pickDb) : set(t), c.field.configured && c.field.type === t && !savedFx(c.id)))
        // a formula takes the column's place in this view; the pages keep their values
        if (data.computeRows) el.append(B.mi(TYPE_LABEL.formula, TYPE_IC.formula, () => { P.close(false); formulaMenu(b, v, { sel, replace: c.id, name: c.label || c.id }) }, !!savedFx(c.id)))
        if (c.field.type === 'relation') {
          // which database it points at, and a way to change it
          el.append(h('hr'), h('div', 'bv-pop-label', 'Related database'))
          const db = c.field.database, it = B.mi(db ? dbName(db) : 'Choose a database', IC.base, pickDb)
          if (db) it.append(h('span', 'bv-mi-note', 'Change'))
          el.append(it)
        }
      }
      const ru = /^formula\./.test(c.id) && canSave() ? rollupOf(parsed.config, c.id) : null
      if (ru) el.append(h('hr'), B.mi('Edit rollup', TYPE_IC.rollup, () => { P.close(false); rollupMenu(b, v, { sel, id: c.id, ru }) }))
      else if (savedFx(c.id) && canSave() && data.computeRows) el.append(h('hr'), B.mi('Edit formula', TYPE_IC.formula, () => { P.close(false); formulaMenu(b, v, { sel, replace: c.id, name: c.label || c.id }) }))
      else if (/^formula\./.test(c.id) && canSave() && parsed.config?.formulas?.[c.id.slice(8)] != null) el.append(h('hr'), B.mi('Edit formula', TYPE_IC.formula, () => { P.close(false); formulaMenu(b, v, { sel, id: c.id }) }))
      // Delete: a property column deletes the property, from the base and every row (after asking),
      // as deleting it inside a page does; a formula column deletes the formula. What every file has
      // (folder, size…) can only be hidden. (Hide is this view only.)
      const whole = !!(propKey(c.id) && data.removeRows), fx = /^formula\./.test(c.id)
      if (canSave() && colIds(v).length > 1 && (whole || fx)) {
        const d = B.mi(whole ? 'Delete property' : 'Delete column', IC.trash, () => { P.close(false); whole ? deleteProperty(v, c) : deleteFormula(c) })
        d.classList.add('bv-danger'); el.append(h('hr'), d)
      }
    }, { cls: 'bv-menu' })
    B.pop.el.querySelector('.bv-mi')?.focus() // not the ticked type: that scrolls a phone's sheet past the top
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
    if (B.pop && B.pop.anchor === b) return B.pop.close(false)
    B.openPop(b, sel, (el, P) => {
      B.menuKeys(el, P)
      const inp = h('input', 'bv-pop-input'), list = h('div', 'bv-pop-list'), shown = new Set(colIds(v))
      inp.placeholder = 'Property name'; inp.setAttribute('aria-label', 'Name of the new property'); inp.autocomplete = 'off'; inp.spellcheck = false
      const head = h('div', 'bv-pop-form'); head.append(inp)
      el.append(head, list)
      const cands = allCols(v).filter(c => !shown.has(c.id))
      const taken = new Set([...allCols(v).flatMap(c => [c.id, c.label]), ...shown].map(x => String(x).toLowerCase()))
      const free = base => { let n = base; for (let k = 2; taken.has(n.toLowerCase()); k++) n = base + ' ' + k; return n }
      const focusCol = id => host.querySelector(`[data-col-head="${CSS.escape(id)}"] .bv-th`)?.focus({ preventScroll: true })
      const add = (id, ty, db) => {
        if (ty === 'relation' && db === undefined) { el.replaceChildren(); dbList(el, P, null, d => add(id, ty, d)); P.place(); return B.focusFirst(el) }
        // a relation without a typed name is named after its database
        if (id == null) id = free(ty === 'relation' && db ? dbName(db) : TYPE_LABEL[ty] || 'Property')
        P.close(false, true)
        const ids = colIds(v); ids.splice(Math.min(at, ids.length), 0, id)
        change(t => {
          const x = editBase(t, { type: 'order', view: v.name, order: ids })
          return ty === 'relation' ? setRelation(x, id, db) : ty ? editBase(x, { type: 'property', id, key: 'type', value: ty }) : x
        }, () => { if (propKey(id)) data.addRows?.(propKey(id), ty) }).then(() => focusCol(id))
      }
      const exItem = c => { const it = B.mi(c.label, colIcon(c), () => add(c.id)); if (c.label !== c.id) it.append(h('span', 'bv-mi-note', c.id)); return it }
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
        if (asSheet(el)) { list.replaceChildren(B.mi('Back', IC.back, () => { paint(); list.querySelector('.bv-ex')?.focus() }), h('hr'), ...exList()); list.querySelector('.bv-mi')?.focus(); return }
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
          const ex = B.mi('Already in your notes', IC.props, () => openSide(ex, true))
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
          for (const ty of PROP_TYPES) list.append(B.mi(TYPE_LABEL[ty], TYPE_IC[ty], () => add(q || (ty === 'relation' ? null : free(TYPE_LABEL[ty])), ty)))
          list.append(B.mi('Rollup', TYPE_IC.rollup, () => { P.close(false); rollupMenu(b, v, { sel, at, name: q }) }))
          list.append(B.mi('Formula', TYPE_IC.formula, () => { P.close(false); formulaMenu(b, v, { sel, at, name: q }) }))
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
    if (!coarse()) B.pop.focus.focus()
  }

  // ---- relations and rollups
  // databases a relation can point at: bases in a folder of their own name
  const databases = () => (data.paths?.() || []).filter(p => /\.base$/i.test(p) && p.includes('/') && stemOf(p) === p.split('/').slice(-2, -1)[0]).sort((a, b) => dbName(a).localeCompare(dbName(b)))
  const dbName = p => stemOf(p)
  const setRelation = (t, id, db) => editBase(editBase(t, { type: 'property', id, key: 'type', value: 'relation' }), { type: 'property', id, key: 'database', value: db })
  // the relation columns of this base: [{name, database}]
  const relations = () => Object.entries(parsed.config?.properties || {}).filter(([id, pc]) => pc && normType(pc.type) === 'relation' && propKey(id)).map(([id, pc]) => ({ name: propKey(id), database: pc.database != null ? String(pc.database) : null }))
  function dbList(el, P, current, pick) {
    const dbs = databases()
    el.append(h('div', 'bv-pop-label', 'Relate to pages of'))
    if (!dbs.length) el.append(h('p', 'bv-pop-empty', 'There are no databases yet.'))
    for (const d of dbs) {
      const where = d === o.path ? 'this database' : d.split('/').slice(0, -2).join(' › ') || 'top level'
      const it = B.mi(dbName(d), IC.base, () => { P.close(false, true); if (d !== current) pick(d) }, d === current)
      it.insertBefore(h('span', 'bv-mi-note', where), it.querySelector('.bv-mi-check'))
      el.append(it)
    }
  }
  // a relation pointed at another database: its links (to pages of the old one) are emptied in this database's
  // pages, after asking when there are any, and then the column points at the new one
  async function relink(c, db, v) {
    const k = propKey(c.id), had = new Map()
    for (const n of [...relationRows(o.path, B.notes), ...v.groups.flatMap(g => g.rows).map(r => ({ path: r.path, props: B.notes.find(n => n.path === r.path)?.props || {} }))])
      if (k && !had.has(n.path)) { const x = Object.keys(n.props).find(key => key.toLowerCase() === k.toLowerCase()); if (x && [n.props[x]].flat().some(y => y != null && y !== '')) had.set(n.path, x) }
    const name = c.label || c.id
    if (had.size) {
      const ok = await B.confirmDlg({ title: `Relate ${name} to ${dbName(db)}?`, body: `In this column, ${had.size === 1 ? 'one page links' : had.size + ' pages link'} to pages of ${c.field.database ? dbName(c.field.database) : 'another database'}. Changing the database removes those links.`, ok: 'Change database' })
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
    B.openPop(anchor, e.sel, (el, P) => {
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
        for (const n of relationRows(r?.database, B.notes)) for (const k of Object.keys(n.props)) keys.set(k, (keys.get(k) || 0) + 1)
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
    if (!coarse()) B.pop.focus?.focus()
  }
  // A formula column, typed the spreadsheet way (=Price * Qty, =DAYS(Due, Start)) or as an Obsidian
  // formula. The spreadsheet text is saved beside the formula it becomes, for editing it again.
  function formulaMenu(anchor, v, e) {
    const F = parsed.config?.formulas || {}, name0 = e.id ? e.id.slice(8) : null
    // a property turned into a formula can't use itself
    const cols = allCols(v).filter(c => c.id !== e.id && c.id !== e.replace).map(c => ({ id: c.id, label: c.label || c.id }))
    B.openPop(anchor, e.sel, (el, P) => {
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
        const p0 = v.groups?.find(g => g.rows.length)?.rows[0]?.path, first = B.notes && p0 ? B.notes.find(n => n.path === p0) : null
        if (!first) { out.textContent = ''; return }
        const res = evaluate(r.expr, first, { formulas: F, notes: B.notes, thisPath: o.thisPath || o.path, basePath: o.path, resolve: resolverFor(data) })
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
    if (!coarse()) B.pop.focus?.focus()
  }

  // ---- Properties panel: every property, a switch to show it, drag (or Alt+↑/↓) to reorder the shown ones
  function propsPanel(b, v) {
    let q = ''
    B.openPop(b, '.bv-more', (el, P) => {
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
    if (!coarse()) B.pop.focus.focus()
  }

  Object.assign(B, { headMenu, colIds, moveCol, renameCol, dbName, propsPanel })
}
