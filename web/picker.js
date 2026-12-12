// The select / multi-select option picker, shared by database tables and a page's properties:
// search or create an option, pick one (select) or several (multi-select), colour an option.
// Styles: bases.css (.bv-pop, .bv-sel, .bv-pill, .bv-opt…).
import { optionColor, COLORS } from './md.js'
import { asSheet } from './touch.js'

const h = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n }
const svg = d => `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`
const IC = {
  x: svg('<path d="M5 5l6 6M11 5l-6 6"/>'),
  check: svg('<path d="M3.5 8.5l3 3 6-7"/>'),
  more: '<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>',
  back: svg('<path d="M10 3.5L5.5 8l4.5 4.5"/>'),
}
export const COLOR_LABEL = { gray: 'Gray', brown: 'Brown', orange: 'Orange', yellow: 'Yellow', green: 'Green', blue: 'Blue', purple: 'Purple', pink: 'Pink', red: 'Red' }
const coarse = () => matchMedia('(hover: none) and (pointer: coarse)').matches // no auto-focus on phones (it pops up the keyboard)

/** an option's coloured pill */
export function pill(text, color) { const p = h('span', 'bv-pill bv-c-' + (color || optionColor(text)), text); p.title = text; return p }

/**
 * Fill a popover `el` (whose controller P has close(commit, refocus) and gets P.focus) with the picker.
 * cfg: {label, multi, options: [{value, color, configured?}], chosen: [values], canColor,
 *       recolor: async (opt, color, options) => void (throws to undo)}.
 * Returns {chosen, recolored}, live: read them when the popover closes.
 */
export function buildPicker(el, P, cfg) {
  const { label, multi, canColor } = cfg
  const options = cfg.options.map(x => ({ ...x }))
  const S = { chosen: [...cfg.chosen], recolored: false }
  for (const x of S.chosen) if (!options.some(y => y.value === x)) options.push({ value: x, color: optionColor(x), count: 0 })
  let q = '', act = -1, coloring = null
  el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', label)
  const field = h('div', 'bv-sel-field'), inp = h('input', 'bv-sel-input'), hint = h('div', 'bv-pop-label'), list = h('div', 'bv-sel-list')
  const lid = 'bv-l' + Math.random().toString(36).slice(2, 8)
  list.id = lid; list.setAttribute('role', 'listbox'); if (multi) list.setAttribute('aria-multiselectable', 'true')
  inp.setAttribute('role', 'combobox'); inp.setAttribute('aria-controls', lid); inp.setAttribute('aria-expanded', 'true'); inp.setAttribute('aria-label', label)
  inp.autocomplete = 'off'; inp.spellcheck = false
  el.append(field, hint, list)
  let items = []
  field.append(inp)
  const colorOf = v => options.find(x => x.value === v)?.color || optionColor(v)
  // pills go before the input; moving the input itself would drop its focus
  const paintField = () => {
    while (field.firstChild !== inp) field.firstChild.remove()
    inp.before(...S.chosen.map((x, i) => {
      const t = pill(x, colorOf(x)), b = h('button', 'bv-pill-x'); b.type = 'button'; b.tabIndex = -1; b.innerHTML = IC.x; b.setAttribute('aria-label', 'Remove ' + x)
      b.onpointerdown = e => e.preventDefault(); b.onclick = () => { S.chosen.splice(i, 1); if (!multi) return P.close(true, true); paintField(); paintList(); if (!coarse()) inp.focus() }
      t.append(b); return t
    }))
    inp.placeholder = S.chosen.length ? '' : multi ? 'Search or add options…' : 'Search or create an option…'
  }
  const rowEl = (i, main, on, opt) => {
    const r = h('div', 'bv-opt'); r.id = lid + '-' + i; r.setAttribute('role', 'option')
    r.append(main)
    if (opt) {
      const sel = S.chosen.includes(opt.value); r.setAttribute('aria-selected', String(sel))
      if (sel) r.append(Object.assign(h('span', 'bv-opt-check'), { innerHTML: IC.check }))
      if (canColor) {
        const m = h('button', 'bv-opt-more'); m.type = 'button'; m.tabIndex = -1; m.innerHTML = IC.more; m.setAttribute('aria-label', 'Colour for ' + opt.value); m.title = 'Colour'
        m.onpointerdown = e => e.preventDefault(); m.onclick = e => { e.stopPropagation(); coloring = opt; act = COLORS.indexOf(opt.color); paintList(); if (!coarse()) inp.focus() }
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
      bk.onpointerdown = e => e.preventDefault(); bk.onclick = () => { coloring = null; act = -1; paintList(); if (!coarse()) inp.focus() }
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
    if (!multi) { S.chosen = [opt.value]; return P.close(true, true) }
    S.chosen = S.chosen.includes(opt.value) ? S.chosen.filter(x => x !== opt.value) : [...S.chosen, opt.value]
    q = ''; inp.value = ''
    paintField(); paintList(); act = options.indexOf(opt); mark(); if (!coarse()) inp.focus()
  }
  async function recolor(opt, col) {
    coloring = null; act = options.indexOf(opt)
    if (col !== opt.color) {
      const prev = opt.color; opt.color = col
      try { await cfg.recolor(opt, col, options); opt.configured = true; S.recolored = true }
      catch { opt.color = prev }
    }
    if (!P.closed) { paintField(); paintList(); if (!coarse()) inp.focus() }
  }
  inp.oninput = () => { q = inp.value; coloring = null; paintList(); act = q.trim() ? 0 : -1; mark() }
  inp.onkeydown = e => {
    if (e.isComposing) return
    const n = items.length
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (n) { act = act < 0 ? (e.key === 'ArrowDown' ? 0 : n - 1) : (act + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; mark() } }
    else if (e.key === 'Enter') { e.preventDefault(); if (act >= 0 && items[act]) list.children[act].click(); else P.close(true, true) }
    else if (e.key === 'Escape') { e.preventDefault(); if (coloring) { coloring = null; act = -1; paintList() } else P.close(true, true) }
    else if (e.key === 'Tab') { e.preventDefault(); P.close(true, true) }
    else if (e.key === 'Backspace' && !inp.value && S.chosen.length && !coloring) { e.preventDefault(); S.chosen.pop(); paintField(); paintList(); if (!multi) mark() }
    else if (e.key === 'ArrowRight' && canColor && !coloring && items[act]?.opt && inp.selectionStart === inp.value.length) { e.preventDefault(); coloring = items[act].opt; act = COLORS.indexOf(coloring.color); paintList() }
    else if (e.key === 'ArrowLeft' && coloring) { e.preventDefault(); act = options.indexOf(coloring); coloring = null; paintList(); mark() }
  }
  paintField(); paintList()
  P.focus = inp
  return S
}

let open = null
/**
 * The picker in its own popover over `anchor` (a page's property value): a bottom sheet on phones.
 * onClose(chosen | null when cancelled, recolored) runs once, when it closes.
 */
export function openPicker(anchor, cfg, onClose) {
  open?.close(true)
  const el = h('div', 'bv-pop bv-sel')
  const P = { el, closed: false }
  const place = () => {
    if (asSheet(el)) return
    const r = anchor.getBoundingClientRect(), vw = innerWidth, vh = innerHeight
    el.style.minWidth = Math.min(Math.max(r.width + 2, 260), vw - 16) + 'px'
    const w = el.offsetWidth, ht = el.offsetHeight
    let top = r.top - 1, left = r.left - 1
    if (top + ht > vh - 8) top = Math.max(8, r.bottom + 1 - ht)
    left = Math.max(8, Math.min(left, vw - w - 8))
    el.style.top = Math.round(top) + 'px'; el.style.left = Math.round(left) + 'px'
  }
  const outside = e => { if (!el.contains(e.target)) { if (anchor.contains(e.target)) e.preventDefault(); P.close(true) } }
  let S = null
  P.close = (commit = true, refocus = false) => {
    if (P.closed) return
    P.closed = true
    if (open === P) open = null
    document.removeEventListener('pointerdown', outside, true)
    removeEventListener('scroll', place, true); removeEventListener('resize', place)
    el.remove()
    onClose(commit ? S.chosen : null, S.recolored)
    if (refocus && anchor.isConnected) anchor.focus({ preventScroll: true })
  }
  open = P
  S = buildPicker(el, P, cfg)
  document.body.append(el)
  place()
  document.addEventListener('pointerdown', outside, true)
  addEventListener('scroll', place, true); addEventListener('resize', place)
  if (!coarse()) P.focus.focus({ preventScroll: true })
  return P
}

/**
 * A small menu over `anchor` (a property's type): {label, note, items: [{label, icon (svg), checked, on}]}.
 * A bottom sheet on phones. Arrow keys move, Enter picks, Escape closes.
 */
export function openMenu(anchor, { label, note, items }) {
  open?.close(true)
  const el = h('div', 'bv-pop bv-menu')
  el.setAttribute('role', 'menu'); el.setAttribute('aria-label', label || 'Menu')
  const P = { el, closed: false }
  const place = () => {
    if (asSheet(el)) return
    const r = anchor.getBoundingClientRect(), vw = innerWidth, vh = innerHeight
    const w = el.offsetWidth, ht = el.offsetHeight
    let top = r.bottom + 4, left = r.left
    if (top + ht > vh - 8) top = Math.max(8, r.top - 4 - ht)
    left = Math.max(8, Math.min(left, vw - w - 8))
    el.style.top = Math.round(top) + 'px'; el.style.left = Math.round(left) + 'px'
  }
  const outside = e => { if (!el.contains(e.target)) { if (anchor.contains(e.target)) e.preventDefault(); P.close() } }
  P.close = (refocus = false) => {
    if (P.closed) return
    P.closed = true
    if (open === P) open = null
    document.removeEventListener('pointerdown', outside, true)
    removeEventListener('scroll', place, true); removeEventListener('resize', place)
    el.remove()
    anchor.setAttribute('aria-expanded', 'false')
    if (refocus && anchor.isConnected) anchor.focus({ preventScroll: true })
  }
  if (label) el.append(h('div', 'bv-pop-label', label))
  const btns = items.map(it => {
    const b = h('button', 'bv-mi')
    b.type = 'button'
    // it.sep: starts a group of plain actions (Move up, …) after the choices
    if (it.sep || it.action) b.setAttribute('role', 'menuitem')
    else { b.setAttribute('role', 'menuitemradio'); b.setAttribute('aria-checked', String(!!it.checked)) }
    if (it.sep) b.classList.add('bv-mi-sep')
    if (it.icon) b.append(Object.assign(h('span', 'bv-mi-ic'), { innerHTML: it.icon }))
    b.append(h('span', 'bv-mi-t', it.label))
    if (it.checked) b.append(Object.assign(h('span', 'bv-mi-check'), { innerHTML: IC.check }))
    b.onclick = () => { P.close(true); if (!it.checked) it.on() }
    return b
  })
  el.append(...btns)
  if (note) el.append(h('p', 'bv-pop-empty', note))
  el.addEventListener('keydown', e => {
    const i = btns.indexOf(document.activeElement)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); btns[(i + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length]?.focus() }
    else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); P.close(true) }
  })
  open = P
  anchor.setAttribute('aria-expanded', 'true')
  document.body.append(el)
  place()
  document.addEventListener('pointerdown', outside, true)
  addEventListener('scroll', place, true); addEventListener('resize', place)
  ;(btns.find(b => b.getAttribute('aria-checked') === 'true') || btns[0])?.focus({ preventScroll: true })
  return P
}
