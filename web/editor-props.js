// The properties panel: the page's front matter above its first block, one row per property, typed and
// edited in place. Its methods join the Editor's (installProps); `this` is the editor.
import { coarse } from './touch.js'
import { optionColor, sanitizeHref } from './md.js'
import { convertProp, fmAdd, fmKeyOk, fmParse, fmRemove, fmRename, fmSet, fmWithInner, orderFm, wikiTarget } from './fm.js'
import { openMenu, openPicker, pill } from './picker.js'
import { h } from './util.js'

let autosize, isTextField

const pi = d => `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
export const PICON = {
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
export const CHEV = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>'

class PropsPanel {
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
    const sel = this.selOf(p, all), hint = p.type === 'empty' ? this.typeHint.get(p.key) || this.propFields.hints?.get(p.key) : null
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
    const j = m => JSON.stringify([[...m], [...(m.hints || [])]])
    this.propDb = db
    if (j(next) === j(this.propFields)) return
    this.propFields = next
    if (this.doc.frontmatter != null && !this.propEditing && !this.propDraft) this.renderProps()
  }

  selValue(v, p, sel, all) {
    const key = p.key, chosen = (p.type === 'list' ? p.value : [p.value]).map(x => String(x ?? '').trim()).filter(Boolean)
    const colorOf = x => sel.options.find(o => o.value === x)?.color || optionColor(x)
    const box = h(this.ro ? 'div' : 'button', 'bw-psel')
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
    // a database's saved formula: worked out and written by Burrow, shown read-only
    const fx = this.propFields.get(key)?.computed
    if (fx != null) {
      const t = h('span', 'bw-prop-computed', p.type === 'list' ? p.value.join(', ') : p.type === 'empty' ? '' : String(p.value))
      const b = h('span', 'bw-prop-fx', 'ƒ'); b.title = 'Worked out by the database’s formula: ' + fx
      v.append(t, b); return
    }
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
      if (pick) requestAnimationFrame(() => this.root.querySelector(`:scope > .bw-props .bw-prop[data-key="${CSS.escape(nk)}"] .bw-psel`)?.click())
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
}

export function installProps(Editor, deps) {
  ({ autosize, isTextField } = deps)
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(PropsPanel.prototype))) if (k !== 'constructor') Object.defineProperty(Editor.prototype, k, d)
}
