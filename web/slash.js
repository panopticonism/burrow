// burrow slash menu: type "/" at the start of a block or after a space to
// insert or convert blocks. Talks to the editor only through its public API.
const TEXT = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'todo', 'quote', 'toggle', 'callout'])
import { asSheet } from './touch.js'
// scroll an item into view within its own scrolling list, never the page around it
function inList(list, item) {
  const top = item.offsetTop - list.clientTop, bottom = top + item.offsetHeight
  if (top < list.scrollTop) list.scrollTop = top
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
}
const svg = d => `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const paths = d => d.replace(/(^|>)(M[^<]*)/g, '$1<path d="$2"/>')

// Callout styles: label, icon (24px grid, drawn at the same weight as the 20px menu icons)
const CO = {
  note: ['Note', 'Useful information', '<circle cx="12" cy="12" r="9"/>M12 8h.01M11 12h1v4h1'],
  tip: ['Tip', 'Helpful advice', 'M3 12h1M12 3v1M20 12h1M5.6 5.6l.7.7M18.4 5.6l-.7.7M9 16a5 5 0 1 1 6 0a3.5 3.5 0 0 0-1 3a2 2 0 0 1-4 0a3.5 3.5 0 0 0-1-3M9.7 17h4.6'],
  important: ['Important', 'Key information', 'M18 4a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-5l-5 3v-3H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3zM12 8v3M12 14v.01'],
  warning: ['Warning', 'Needs attention', 'M12 9v4M10.36 3.6L2.26 17.12a1.9 1.9 0 0 0 1.63 2.88h16.22a1.9 1.9 0 0 0 1.63-2.88L13.64 3.6a1.9 1.9 0 0 0-3.28 0zM12 16h.01'],
  caution: ['Caution', 'Risks or negative outcomes', 'M8.7 3h6.6L21 8.7v6.6L15.3 21H8.7L3 15.3V8.7zM12 8v4M12 16h.01'],
}
const coSvg = (d, size = 18) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths(d)}</svg>`
export const CALLOUTS = Object.fromEntries(Object.entries(CO).map(([k, [label, hint, d]]) => [k, { label, hint, icon: coSvg(d, 16), menuIcon: coSvg(d) }]))
const H = 'M3 4.5v11M3 10h6.5M9.5 4.5v11'
const ITEMS = [
  ['Text', 'Plain paragraph', 'p text paragraph plain', { type: 'p' }, 'M4 4.5h12M10 4.5v11'],
  ['Heading 1', 'Large section heading', 'h1 # title', { type: 'h1' }, H + 'M13.5 8.5l2-1.5v8.5'],
  ['Heading 2', 'Medium section heading', 'h2 ## subtitle', { type: 'h2' }, H + 'M12.8 8.6a2 2 0 0 1 3.9.6c0 1.9-3.9 3.6-3.9 6.3h4'],
  ['Heading 3', 'Small section heading', 'h3 ###', { type: 'h3' }, H + 'M12.8 7.5h3.8l-2.1 2.8a2.3 2.3 0 1 1-1.7 4.2'],
  ['Heading 4', 'Minor heading', 'h4 ####', { type: 'h4' }, H + 'M15.6 7.5v8M15.6 7.5l-3.3 5.3h4.6'],
  ['Heading 5', 'Smaller heading', 'h5 #####', { type: 'h5' }, H + 'M16.4 7.5h-3.3l-.4 3.2a2.3 2.3 0 1 1-.2 3.5'],
  ['Heading 6', 'Smallest heading', 'h6 ######', { type: 'h6' }, H + 'M16.2 7.8a2.4 2.4 0 0 0-3.5 2.1v3.1a2 2 0 1 0 .3-1.6'],
  ['Bulleted list', 'Simple list with bullets', 'ul bullet - * unordered', { type: 'ul' }, 'M8 5.5h9M8 10h9M8 14.5h9<circle cx="4" cy="5.5" r=".6"/><circle cx="4" cy="10" r=".6"/><circle cx="4" cy="14.5" r=".6"/>'],
  ['Numbered list', 'List with numbers', 'ol 1. number ordered', { type: 'ol' }, 'M8.5 5.5h8.5M8.5 10h8.5M8.5 14.5h8.5M3.5 4.5l1-.6v3.4M3 12.6a1 1 0 0 1 2 .3c0 .8-2 1.4-2 2.6h2.2'],
  ['To-do list', 'Track tasks with checkboxes', 'todo check checkbox [] task', { type: 'todo' }, '<rect x="3.5" y="3.5" width="13" height="13" rx="3"/>M7 10.2l2.1 2.1L13.2 8'],
  ['Toggle', 'Collapsible section', 'toggle collapse details fold >', { type: 'toggle' }, 'M7.5 5.5l5 4.5-5 4.5z'],
  ['Quote', 'Capture a quotation', 'quote blockquote cite " >', { type: 'quote' }, 'M4.5 4.5v11M9 7h7M9 10h7M9 13h4.5'],
  ['Divider', 'Separate sections with a line', 'hr --- divider line separator rule', { type: 'hr' }, 'M3 10h14'],
  ['Code', 'Monospace code block', 'code ``` snippet pre', { type: 'code', lang: '', text: '' }, 'M7 6l-4 4 4 4M13 6l4 4-4 4M11 4.5l-2 11'],
  ['Diagram', 'Mermaid flowchart or chart', 'mermaid diagram chart flow graph sequence', { type: 'code', lang: 'mermaid', text: '' }, '<rect x="2.5" y="3" width="6" height="5" rx="1.2"/><rect x="11.5" y="12" width="6" height="5" rx="1.2"/>M5.5 8v4.5a1 1 0 0 0 1 1h5'],
  ['Math', 'LaTeX formula, shown typeset', 'math latex katex tex equation formula $$', { type: 'math', text: '' }, 'M15 4.5H6l5 5.5-5 5.5h9'],
  ['Table', 'Rows and columns', 'table grid rows columns cells', { type: 'table', rows: [['', ''], ['', '']] }, '<rect x="3" y="4" width="14" height="12" rx="2"/>M3 8h14M3 12h14M9 4v12'],
  ...[['note', 'info information callout alert admonition ! [!'], ['tip', 'hint idea callout alert admonition success ! [!'],
    ['important', 'callout alert admonition attention key ! [!'], ['warning', 'warn callout alert admonition attention ! [!'],
    ['caution', 'danger error stop callout alert admonition ! [!']].map(([k, alias]) =>
    [CALLOUTS[k].label, CALLOUTS[k].hint + ' callout', alias, { type: 'callout', kind: k }, null, k]),
  ['Page', 'A new page inside this one', 'page new subpage sub child note doc', { action: 'page' }, 'M11.5 3H6a1.5 1.5 0 0 0-1.5 1.5v11A1.5 1.5 0 0 0 6 17h8a1.5 1.5 0 0 0 1.5-1.5V7zM11.5 3v4h4M10 9.5v5M7.5 12h5'],
  ['File', 'Upload a PDF, image or any file here', 'file upload pdf image photo attachment picture document attach', { action: 'file' }, 'M11.5 3H6a1.5 1.5 0 0 0-1.5 1.5v11A1.5 1.5 0 0 0 6 17h8a1.5 1.5 0 0 0 1.5-1.5V7zM11.5 3v4h4M10 14.5v-5M7.75 11.75L10 9.5l2.25 2.25'],
  ['Database', 'A table of pages, inside this page', 'database base table db inline collection rows', { action: 'database' }, '<rect x="3" y="3.5" width="14" height="13" rx="2"/>M3 8h14M3 12.3h14M8 8v8.5'],
  ['Link to page', 'Link to another note', 'link page note wiki reference [[ internal', { action: 'link' }, 'M8.6 11.4a3.2 3.2 0 0 0 4.6 0l2.6-2.6a3.2 3.2 0 0 0-4.6-4.6l-.9.9M11.4 8.6a3.2 3.2 0 0 0-4.6 0l-2.6 2.6a3.2 3.2 0 0 0 4.6 4.6l.9-.9'],
].map(([name, hint, alias, props, icon, kind], i) => ({ i, name, hint, props, kind, terms: [name.toLowerCase(), ...alias.split(' ')],
  icon: kind ? CALLOUTS[kind].menuIcon : svg(paths(icon)) }))

function rank(it, q) {
  const n = it.terms[0]
  if (n.startsWith(q) || n.replace(/ /g, '').startsWith(q)) return 0
  if (it.terms.some(t => t.startsWith(q)) || n.split(/[ -]/).some(w => w.startsWith(q))) return 1
  if (q.length > 1 && it.terms.some(t => t.includes(q))) return 2
  return -1
}
export function filterItems(query) {
  const q = query.trim().toLowerCase()
  if (!q) return ITEMS.slice()
  return ITEMS.map(it => [it, rank(it, q)]).filter(x => x[1] >= 0).sort((a, b) => a[1] - b[1] || a[0].i - b[0].i).map(x => x[0])
}

let uid = 0
export function attachSlashMenu(editor) {
  const root = editor.root, mid = 'bw-slash-' + ++uid
  const menu = document.createElement('div')
  menu.className = 'slash-menu'; menu.id = mid; menu.setAttribute('role', 'listbox'); menu.setAttribute('aria-label', 'Insert block')
  let st = null // { id, start, q, items, active, lastHit }

  const blockEl = id => root.querySelector(`[data-id="${CSS.escape(String(id))}"]`)
  // Plain text of the block from its start up to the caret (offset chars long).
  function textBefore(c) {
    const sel = getSelection()
    if (!sel.rangeCount || !sel.isCollapsed) return null
    const el = blockEl(c.id), r = document.createRange()
    try { r.setStart(el || root, 0); r.setEnd(sel.anchorNode, sel.anchorOffset) } catch { return null }
    // Count each <br> as one character, the way editor.caret() does.
    const f = r.cloneContents()
    f.querySelectorAll('br').forEach(br => br.replaceWith('\n'))
    const s = f.textContent
    return s.slice(Math.max(0, s.length - c.offset))
  }

  function open(c) {
    st = { id: c.id, start: c.offset - 1, q: null, active: 0, lastHit: 0 }
    document.body.append(menu)
    root.setAttribute('aria-expanded', 'true'); root.setAttribute('aria-controls', mid); root.setAttribute('aria-haspopup', 'listbox')
    sync()
  }
  function close() {
    if (!st) return
    st = null; menu.remove(); menu.replaceChildren()
    for (const a of ['aria-expanded', 'aria-controls', 'aria-activedescendant']) root.removeAttribute(a)
  }

  // Re-read the query from the document; close if the caret left the "/query".
  function sync() {
    if (!st) return
    const c = editor.caret()
    if (!c || c.id !== st.id || c.offset <= st.start) return close()
    const t = textBefore(c)
    if (t == null || t[st.start] !== '/') return close()
    const q = t.slice(st.start + 1)
    if (/^\s|\n/.test(q)) return close()
    if (q !== st.q) {
      const items = filterItems(q)
      if (items.length) st.lastHit = q.length
      else if (q.length > st.lastHit + 2) return close()
      st.q = q; st.items = items; st.active = 0
      render()
    }
    place()
  }

  function render() {
    menu.replaceChildren()
    if (!st.items.length) {
      const e = document.createElement('div'); e.className = 'slash-empty'; e.textContent = 'No matching blocks'
      menu.append(e); root.removeAttribute('aria-activedescendant'); return
    }
    st.items.forEach((it, n) => {
      const o = document.createElement('div')
      o.className = 'slash-item'; o.id = `${mid}-${it.i}`; o.setAttribute('role', 'option'); o.dataset.n = n
      o.innerHTML = `<span class="slash-icon"${it.kind ? ` data-kind="${it.kind}"` : ''}>${it.icon}</span><span class="slash-text"><span class="slash-name"></span><span class="slash-hint"></span></span>`
      o.querySelector('.slash-name').textContent = it.name; o.querySelector('.slash-hint').textContent = it.hint
      menu.append(o)
    })
    setActive(st.active)
  }
  function setActive(n, scroll = true) {
    const opts = menu.children
    if (!st.items.length) return
    st.active = (n + opts.length) % opts.length
    for (const o of opts) o.setAttribute('aria-selected', String(+o.dataset.n === st.active))
    const a = opts[st.active]
    root.setAttribute('aria-activedescendant', a.id)
    if (scroll) inList(menu, a)
  }

  function place() {
    const vv = window.visualViewport, vw = vv ? vv.width : innerWidth, vh = vv ? vv.height : innerHeight, oy = vv ? vv.offsetTop : 0, ox = vv ? vv.offsetLeft : 0
    let r = editor.caretRect()
    if (!r || (!r.width && !r.height && !r.top)) r = blockEl(st.id)?.getBoundingClientRect()
    if (!r) return
    const m = 8, gap = 6
    const w = menu.offsetWidth, h = Math.min(menu.scrollHeight + 2, 320)
    const below = oy + vh - r.bottom - gap - m, above = r.top - oy - gap - m
    const up = h > below && above > below
    const mh = Math.min(h, up ? above : below)
    menu.style.maxHeight = mh + 'px'
    menu.style.top = (up ? r.top - gap - mh : r.bottom + gap) + 'px'
    menu.style.left = Math.max(ox + m, Math.min(r.left - 12, ox + vw - w - m)) + 'px'
    menu.classList.toggle('slash-up', up)
  }

  function pick(n) {
    const it = st?.items[n]
    if (!it) return
    const { id, start } = st, c = editor.caret()
    const end = c && c.id === id ? c.offset : start + 1 + st.q.length
    close()
    editor.deleteText(id, start, end)
    if (it.props.action === 'link') return editor.links?.openPicker?.()
    if (it.props.action === 'file') {
      // the system's file picker (on a phone: photos, camera or files); what's chosen is uploaded into
      // the page's folder and embedded where the slash was, as a paste or a drop would be
      if (!editor.canUpload) return
      const at = editor.anchorAtSel(), inp = document.createElement('input')
      inp.type = 'file'; inp.multiple = true; inp.hidden = true
      inp.onchange = () => { const fl = [...(inp.files || [])]; inp.remove(); if (fl.length) editor.uploadFiles(fl, at) }
      inp.addEventListener('cancel', () => inp.remove())
      document.body.append(inp)
      return inp.click()
    }
    if (it.props.action === 'database') {
      const empty = !(editor.getBlock(id)?.text || '').trim()
      return editor.linkOpts?.newDatabase?.(t => { const p = { type: 'p', text: '![[' + t + ']]' }; return !!(empty ? editor.replaceBlock(id, p) : editor.insertAfter(id, p)) })
    }
    if (it.props.action === 'page') { const tok = editor.saveRange(); return editor.linkOpts?.newPage?.(t => editor.insertWikilink(tok, t)) }
    const text = TEXT.has(it.props.type), empty = !(editor.getBlock(id)?.text || '').trim()
    const props = { ...it.props, ...(it.props.rows && { rows: it.props.rows.map(r => r.slice()) }) }
    const nid = text || empty ? editor.replaceBlock(id, props) : editor.insertAfter(id, props)
    if (props.type === 'hr') return editor.focus(editor.insertAfter(nid, { type: 'p', text: '' }), 'start')
    editor.focus(nid, text ? 'end' : 'start')
    // Make sure code/diagram land in the textarea and tables in the first cell.
    const sel = props.type === 'code' || props.type === 'math' ? 'textarea' : props.type === 'table' ? 'td, th' : null, el = sel && blockEl(nid)
    if (el && !el.contains(document.activeElement)) el.querySelector(sel)?.focus()
  }

  function onInput(e) {
    if (st) return sync()
    if (editor.readOnly || e.isComposing || !(e.data || '').endsWith('/')) return
    const c = editor.caret(), b = c && editor.getBlock(c.id)
    if (!b || !TEXT.has(b.type) || e.target.closest?.('textarea, td, th, input')) return
    const t = textBefore(c)
    if (!t || t[t.length - 1] !== '/' || (t.length > 1 && !/\s/.test(t[t.length - 2]))) return
    open(c)
  }
  function onKey(e) {
    if (!st || e.isComposing) return
    const k = e.key, mod = e.metaKey || e.ctrlKey || e.altKey
    if (k === 'ArrowDown' || k === 'ArrowUp') { if (mod) return; setActive(st.active + (k === 'ArrowDown' ? 1 : -1)) }
    else if ((k === 'Enter' || k === 'Tab') && !mod && !e.shiftKey) { if (!st.items.length) return close(); pick(st.active) }
    else if (k === 'Escape') close()
    else return
    e.preventDefault(); e.stopPropagation()
  }
  const onSel = () => st && sync()
  const onDown = e => { if (st && !menu.contains(e.target)) close() }
  const onBlur = () => setTimeout(() => { if (st && !root.contains(document.activeElement)) close() })
  const onView = e => st && !menu.contains(e.target) && place()
  menu.addEventListener('mousedown', e => e.preventDefault())
  menu.addEventListener('pointermove', e => { const o = e.target.closest('.slash-item'); if (o && +o.dataset.n !== st.active) setActive(+o.dataset.n, false) })
  menu.addEventListener('click', e => { const o = e.target.closest('.slash-item'); if (o) pick(+o.dataset.n) })

  const L = [[root, 'input', onInput], [root, 'keydown', onKey, true], [root, 'focusout', onBlur], [document, 'selectionchange', onSel],
    [document, 'mousedown', onDown, true], [window, 'resize', onView], [window, 'scroll', onView, true]]
  for (const [t, n, f, c] of L) t.addEventListener(n, f, !!c)
  return { close, destroy() { close(); for (const [t, n, f, c] of L) t.removeEventListener(n, f, !!c) } }
}

// Small menu for a callout's style, in the slash menu's look. The editor keeps
// focus; keys are read while the menu is open. Returns close().
// The callout style menu. opts.onFold adds a "Foldable" switch (opts.foldable: its state);
// opts.active 'fold' starts with the switch highlighted.
export function openKindMenu(anchor, current, onPick, opts = {}) {
  const menu = document.createElement('div'), list = document.createElement('div')
  menu.className = 'slash-menu slash-kinds'
  list.setAttribute('role', 'listbox'); list.setAttribute('aria-label', 'Callout type')
  menu.append(list)
  const kinds = Object.keys(CALLOUTS), items = []
  kinds.forEach((k, n) => {
    const o = document.createElement('div')
    o.className = 'slash-item'; o.setAttribute('role', 'option'); o.dataset.n = n
    o.innerHTML = `<span class="slash-icon" data-kind="${k}">${CALLOUTS[k].menuIcon}</span><span class="slash-name"></span>`
    o.querySelector('.slash-name').textContent = CALLOUTS[k].label
    if (k === current) o.classList.add('slash-current')
    list.append(o)
    items.push(o)
  })
  let on = !!opts.foldable, sw = null
  if (opts.onFold) {
    const sep = document.createElement('div')
    sep.className = 'slash-sep'; sep.setAttribute('role', 'separator')
    sw = document.createElement('div')
    sw.className = 'slash-item slash-switch'; sw.setAttribute('role', 'switch'); sw.dataset.n = kinds.length
    sw.innerHTML = '<span class="slash-name">Foldable</span><span class="slash-track" aria-hidden="true"><span class="slash-knob"></span></span>'
    sw.title = 'Let readers collapse this callout'
    menu.append(sep, sw)
    items.push(sw)
  }
  const sync = () => sw?.setAttribute('aria-checked', String(on))
  sync()
  let active = opts.active === 'fold' && sw ? kinds.length : Math.max(0, kinds.indexOf(current))
  const setActive = n => { active = (n + items.length) % items.length; items.forEach((o, j) => o.setAttribute('aria-selected', String(j === active))) }
  setActive(active)
  document.body.append(menu)
  const r = anchor.getBoundingClientRect(), vv = window.visualViewport, vh = vv ? vv.height + vv.offsetTop : innerHeight, vw = vv ? vv.width + vv.offsetLeft : innerWidth
  const h = menu.offsetHeight, up = r.bottom + 6 + h > vh - 8 && r.top - 6 - h > 8
  menu.style.top = (up ? r.top - 6 - h : r.bottom + 6) + 'px'
  menu.style.left = Math.max(8, Math.min(r.left - 4, vw - menu.offsetWidth - 8)) + 'px'
  menu.classList.toggle('slash-up', up)
  asSheet(menu) // a phone: a bottom sheet
  const pick = n => {
    if (n === kinds.length && sw) {
      // the editor re-renders and reopens the menu; if it doesn't, show the new state here
      on = !on
      opts.onFold(on)
      if (!done) sync()
      return
    }
    close(); onPick(kinds[n])
  }
  const onKey = e => {
    const k = e.key
    if (k === 'ArrowDown' || k === 'ArrowUp') setActive(active + (k === 'ArrowDown' ? 1 : -1))
    else if (k === 'Enter' || k === ' ' || (k === 'Tab' && active < kinds.length)) pick(active)
    else if (k === 'Escape') close()
    else return close()
    e.preventDefault(); e.stopPropagation()
  }
  const onDown = e => { if (!menu.contains(e.target)) close() }
  const onView = e => { if (!menu.contains(e.target) && !menu.classList.contains('as-sheet')) close() }
  menu.addEventListener('mousedown', e => e.preventDefault())
  menu.addEventListener('pointermove', e => { const o = e.target.closest('.slash-item'); if (o) setActive(+o.dataset.n) })
  menu.addEventListener('click', e => { const o = e.target.closest('.slash-item'); if (o) pick(+o.dataset.n) })
  const L = [[document, 'keydown', onKey, true], [document, 'mousedown', onDown, true], [window, 'resize', onView], [window, 'scroll', onView, true]]
  for (const [t, n, f, c] of L) t.addEventListener(n, f, !!c)
  let done = false
  function close() {
    if (done) return
    done = true
    menu.remove()
    for (const [t, n, f, c] of L) t.removeEventListener(n, f, !!c)
  }
  return close
}
