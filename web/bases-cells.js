// A row's values: showing them, and editing them in place.
// B is the view they work on (renderBase in bases-view.js).
import { resolverFor, stemOf, TYPE_IC, fmOf, isTitle, rowTitle, IC, isPick, optStr, colorIn, propKey, ISO, rowName } from './bases-shared.js'
import { relationRows, optionColor, formatValue, editBase } from './bases.js'
import { h, parentOf } from './util.js'
import { coarse } from './touch.js'
import { fmParse } from './fm.js'
import { buildPicker } from './picker.js'

export function cells(B) {
  const { canSave, draw, saveText, toast, o, data, shared, rowMenu, settle } = B

  // the pages of a relation cell: the related database's rows, searchable, ticked when linked.
  // Saved once, when it closes, as a list of [[links]]; links it can't place are kept as they were.
  function relPick(td, v, id, row, p, field) {
    if (B.pop && B.pop.anchor === td) return
    if (!field.database) return toast(new Error('Choose this relation’s database first: open the column’s menu and pick Relation.'))
    const k = keyOf(v, id), res = resolverFor(data)
    const raw = p ? [p.value].flat().filter(x => x != null && x !== '').map(String) : []
    const cands = relationRows(field.database, B.notes).filter(n => n.path !== row.path).sort((a, b) => stemOf(a.path).localeCompare(stemOf(b.path)))
    const at = x => { const m = /^\[\[([^\]|#]+)/.exec(x.trim()); return m ? res(m[1], row.path) : null }
    const chosen = new Set(raw.map(at).filter(Boolean)), start = [...chosen].sort().join('\n')
    const others = raw.filter(x => !at(x) || !cands.some(n => n.path === at(x)))
    const md = (data.paths?.() || []).filter(x => /\.md$/i.test(x)), base = x => stemOf(x).toLowerCase()
    const linkFor = path => { const b = base(path), one = md.filter(x => base(x) === b).length <= 1; return '[[' + (one ? stemOf(path) : path.replace(/\.md$/i, '')) + ']]' }
    B.openPop(td, `[data-path="${CSS.escape(row.path)}"] [data-col="${CSS.escape(id)}"]`, (el, P) => {
      B.menuKeys(el, P)
      const inp = h('input', 'bv-pop-input'), list = h('div', 'bv-pop-list')
      inp.placeholder = 'Find a page in ' + B.dbName(field.database); inp.autocomplete = 'off'; inp.spellcheck = false
      const head = h('div', 'bv-pop-form'); head.append(inp); el.append(head, list)
      const paint = () => {
        const q = inp.value.trim().toLowerCase()
        const hits = cands.filter(n => !q || stemOf(n.path).toLowerCase().includes(q)).sort((a, b) => (chosen.has(b.path) - chosen.has(a.path)) || 0).slice(0, 60)
        list.replaceChildren(...hits.map(n => B.mi(stemOf(n.path), TYPE_IC.file, () => { chosen.has(n.path) ? chosen.delete(n.path) : chosen.add(n.path); const f = document.activeElement === inp; paint(); f && inp.focus() }, chosen.has(n.path))))
        if (!hits.length) list.append(h('p', 'bv-pop-empty', cands.length ? 'No page matches.' : B.dbName(field.database) + ' has no pages yet.'))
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
    if (!coarse()) B.pop.focus.focus({ preventScroll: true })
  }

  // ---- cells
  const fmCache = new Map()
  function fmProp(path, k) {
    let p = fmCache.get(path)
    if (!p) { const row = B.rows.find(x => x.path === path); p = row ? fmParse(fmOf(row)) : { ok: false, props: [] }; fmCache.set(path, p) }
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
    if (isDate) cal = B.calendar(td, raw, iso => { inp.value = iso; finish(true) }, () => finish(true))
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
    if (B.pop && B.pop.anchor === td) return
    const k = keyOf(v, id), c = colOf(v, id), lab = c.label || c.id
    const pv = p ? p.value : null
    let chosen = [pv].flat().map(optStr).filter(Boolean)
    if (!multi) chosen = chosen.slice(0, 1)
    const start = JSON.stringify(chosen)
    let S = null
    const P = B.openPop(td, `[data-path="${CSS.escape(row.path)}"] [data-col="${CSS.escape(id)}"]`, (el, P) => {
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

  Object.assign(B, { fmCache, pill, value, linkTo, label, keyOf, edit, renameInline })
}
