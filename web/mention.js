// burrow "@" menu: type "@" at the start of a block or after a space to mention a person (@sam), a date
// (📅 2026-12-10), a reminder (⏰ 2026-12-10 09:00) or a page ([[Page]]). What's typed after the "@" filters
// it and is read as a date too ("tomorrow 3pm", "fri", "dec 10"). A click on a date or reminder changes it.
// Talks to the editor only through its public API; who can be mentioned comes from editor.linkOpts.people().
import { parseWhen, dateLabel, timeLabel, isoDate, reminderAt } from './md.js'

const TEXT = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'todo', 'quote', 'toggle', 'callout'])
const svg = d => `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const IC = {
  date: svg('<rect x="3.5" y="4.5" width="13" height="12" rx="2"/><path d="M3.5 8.5h13M7 3v3M13 3v3"/>'),
  remind: svg('<circle cx="10" cy="11" r="5.5"/><path d="M10 8.5V11l1.75 1.25M4 4.5l2-1.5M16 4.5l-2-1.5"/>'),
  page: svg('<path d="M5 2.75h6.25l3.75 3.75v10.75H5zM11 2.75V6.5h3.75"/>'),
}
const initials = n => String(n || '?').trim().split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase()
function inList(list, item) {
  const top = item.offsetTop - list.clientTop, bottom = top + item.offsetHeight
  if (top < list.scrollTop) list.scrollTop = top
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
}
const fold = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')

/** what the menu offers for a query: people, dates and reminders, pages. Pure but for `now`; tested. */
export function mentionItems(q, people, now = new Date()) {
  const f = fold(q).trim(), out = []
  const ps = (people || []).filter(p => !f || fold(p.username).startsWith(f) || fold(p.name).split(/\s+/).some(w => w.startsWith(f)) || fold(p.name).startsWith(f))
    .sort((a, b) => (b.access ? 1 : 0) - (a.access ? 1 : 0) || String(a.name).localeCompare(String(b.name)))
  for (const p of ps.slice(0, f ? 6 : 5)) out.push({ k: 'person', p, md: '@' + p.username })
  // "remind …": a reminder (tomorrow 9:00 when no time is given)
  const rm = /^rem(?:i(?:n(?:d(?: me)?)?)?)?\b\s*(.*)$/.exec(f)
  const when = rm ? (rm[1] ? parseWhen(rm[1], now) : null) : f ? parseWhen(f, now) : null
  const tomorrow = isoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))
  if (!f) {
    out.push({ k: 'date', date: isoDate(now) }, { k: 'date', date: tomorrow })
    out.push({ k: 'remind', date: tomorrow, time: '09:00' })
  } else if (rm) {
    const w = when || { date: tomorrow, time: null }
    out.push({ k: 'remind', date: w.date, time: w.time || '09:00' })
  } else if (when) {
    if (!when.time) out.push({ k: 'date', date: when.date })
    out.push({ k: 'remind', date: when.date, time: when.time || '09:00' })
  }
  for (const x of out) {
    if (x.k === 'date') x.md = '📅 ' + x.date
    if (x.k === 'remind') x.md = '⏰ ' + x.date + ' ' + x.time
  }
  return out
}

let uid = 0
export function attachMentions(editor) {
  const root = editor.root, mid = 'bw-at-' + ++uid
  const menu = document.createElement('div')
  menu.className = 'slash-menu mn-menu'; menu.id = mid; menu.setAttribute('role', 'listbox'); menu.setAttribute('aria-label', 'Mention')
  let st = null // { id, start, q, items, active, lastHit, seq }
  const blockEl = id => root.querySelector(`[data-id="${CSS.escape(String(id))}"]`)
  function textBefore(c) {
    const sel = getSelection()
    if (!sel.rangeCount || !sel.isCollapsed) return null
    const el = blockEl(c.id)?.querySelector('.bw-t'), r = document.createRange()
    if (!el) return null
    try { r.setStart(el, 0); r.setEnd(sel.anchorNode, sel.anchorOffset) } catch { return null }
    const f = r.cloneContents()
    f.querySelectorAll('br').forEach(br => br.replaceWith('\n'))
    // an atom (a chip, an embed) is one character, as the editor counts it
    f.querySelectorAll('.md-chip, .md-embed, .md-math').forEach(x => x.replaceWith('￼'))
    return f.textContent
  }
  function open(c) {
    st = { id: c.id, start: c.offset - 1, q: null, active: 0, lastHit: 0, seq: 0, pages: [] }
    document.body.append(menu)
    root.setAttribute('aria-expanded', 'true'); root.setAttribute('aria-controls', mid); root.setAttribute('aria-haspopup', 'listbox')
    sync()
  }
  function close() {
    if (!st) return
    st = null; menu.remove(); menu.replaceChildren()
    for (const a of ['aria-expanded', 'aria-controls', 'aria-activedescendant']) root.removeAttribute(a)
  }
  function sync() {
    if (!st) return
    const c = editor.caret()
    if (!c || c.id !== st.id || c.offset <= st.start) return close()
    const t = textBefore(c)
    if (t == null || t.length !== c.offset || t[st.start] !== '@') return close()
    const q = t.slice(st.start + 1)
    if (/^\s|\n|\s\s/.test(q) || q.length > 40) return close()
    if (q !== st.q) {
      st.q = q; st.active = 0; st.pages = []
      compute()
      // pages, when something is typed (they come later)
      const seq = ++st.seq, search = editor.linkOpts?.search
      if (q.trim() && search) Promise.resolve(search(q.trim())).then(r => { if (st && st.seq === seq) { st.pages = (r || []).slice(0, 4); compute(true) } }, () => {})
    }
    place()
  }
  function compute(keep) {
    const items = mentionItems(st.q, editor.linkOpts?.people?.() || [])
    for (const p of st.pages) items.push({ k: 'page', page: p })
    if (items.length) st.lastHit = st.q.length
    else if (st.q.length > st.lastHit + 3 && !keep) return close()
    const act = keep ? st.items?.[st.active] : null
    st.items = items
    st.active = act ? Math.max(0, items.findIndex(x => x.md === act.md && x.page === act.page)) : 0
    render()
    place()
  }
  const HEAD = { person: 'People', date: 'Date', remind: 'Reminder', page: 'Pages' }
  function render() {
    menu.replaceChildren()
    if (!st.items.length) {
      const e = document.createElement('div'); e.className = 'slash-empty'; e.textContent = st.q ? 'No people, dates or pages match' : 'Nobody to mention yet'
      menu.append(e); root.removeAttribute('aria-activedescendant'); return
    }
    let last = null
    st.items.forEach((it, n) => {
      const head = it.k === 'date' || it.k === 'remind' ? 'date' : it.k
      if (head !== last) {
        last = head
        const hd = document.createElement('div'); hd.className = 'mn-head'; hd.textContent = head === 'date' ? 'Date and reminder' : HEAD[head]; hd.setAttribute('role', 'presentation')
        menu.append(hd)
      }
      const o = document.createElement('div')
      o.className = 'slash-item'; o.id = `${mid}-${n}`; o.setAttribute('role', 'option'); o.dataset.n = n
      const icon = document.createElement('span'), txt = document.createElement('span'), nm = document.createElement('span'), hint = document.createElement('span')
      icon.className = 'slash-icon'; txt.className = 'slash-text'; nm.className = 'slash-name'; hint.className = 'slash-hint'
      if (it.k === 'person') {
        icon.classList.add('mn-av'); icon.textContent = initials(it.p.name)
        nm.textContent = it.p.name; hint.textContent = '@' + it.p.username + (it.p.access === false ? ' · can’t see this page' : '')
        if (it.p.access === false) o.classList.add('mn-noaccess')
      } else if (it.k === 'page') {
        icon.innerHTML = IC.page; nm.textContent = it.page.title; hint.textContent = (it.page.path || '').replace(/\/?[^/]*$/, '') || 'Page'
      } else {
        icon.innerHTML = IC[it.k]
        const label = dateLabel(it.date) + (it.k === 'remind' ? ' ' + timeLabel(it.time) : '')
        nm.textContent = it.k === 'remind' ? 'Remind me ' + (/^\d/.test(label) || /^[A-Z][a-z]{2} \d/.test(label) ? 'on ' : '') + label.replace(/^(Today|Tomorrow|Yesterday)/, s => s.toLowerCase()) : label
        hint.textContent = it.k === 'remind' ? 'Notifies you then' : it.date
      }
      txt.append(nm, hint); o.append(icon, txt); menu.append(o)
    })
    setActive(st.active)
  }
  function setActive(n, scroll = true) {
    const opts = [...menu.querySelectorAll('.slash-item')]
    if (!opts.length) return
    st.active = (n + opts.length) % opts.length
    for (const o of opts) o.setAttribute('aria-selected', String(+o.dataset.n === st.active))
    const a = opts[st.active]
    root.setAttribute('aria-activedescendant', a.id)
    if (scroll) inList(menu, a)
  }
  function place() {
    if (!st) return
    const vv = window.visualViewport, vw = vv ? vv.width : innerWidth, vh = vv ? vv.height : innerHeight, oy = vv ? vv.offsetTop : 0, ox = vv ? vv.offsetLeft : 0
    let r = editor.caretRect()
    if (!r || (!r.width && !r.height && !r.top)) r = blockEl(st.id)?.getBoundingClientRect()
    if (!r) return
    const m = 8, gap = 6, w = menu.offsetWidth, h = Math.min(menu.scrollHeight + 2, 340)
    const below = oy + vh - r.bottom - gap - m, above = r.top - oy - gap - m
    const up = h > below && above > below, mh = Math.min(h, up ? above : below)
    menu.style.maxHeight = mh + 'px'
    menu.style.top = (up ? r.top - gap - mh : r.bottom + gap) + 'px'
    menu.style.left = Math.max(ox + m, Math.min(r.left - 12, ox + vw - w - m)) + 'px'
  }
  function pick(n) {
    const it = st?.items[n]
    if (!it) return
    const { id, start } = st, c = editor.caret()
    const end = c && c.id === id ? c.offset : start + 1 + st.q.length
    close()
    editor.deleteText(id, start, end)
    const tok = editor.saveRange()
    if (it.k === 'page') {
      const m = editor.linkOpts?.makePageLink?.(it.page, '') || {}
      if (m.wikilink && editor.insertWikilink) return editor.insertWikilink(tok, m.wikilink, m.alias)
      return editor.applyLink(tok, m.href || it.page.href, m.text ?? it.page.title)
    }
    editor.insertInline(tok, it.md)
    if (it.k === 'person') editor.linkOpts?.mentioned?.(it.p)
  }
  function onInput(e) {
    if (st) return sync()
    if (editor.readOnly || e.isComposing || !(e.data || '').endsWith('@')) return
    const c = editor.caret(), b = c && editor.getBlock(c.id)
    if (!b || !TEXT.has(b.type) || e.target.closest?.('textarea, td, th, input')) return
    const t = textBefore(c)
    if (!t || t[t.length - 1] !== '@' || (t.length > 1 && !/[\s([{"'“‘]/.test(t[t.length - 2]))) return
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

  // ---------------------------------------------------------------- a date or reminder, clicked
  let pop = null
  function closePop() { if (pop) { pop.remove(); pop = null } }
  function openPop(x) {
    closePop()
    const remind = x.classList.contains('md-remind'), date = x.dataset.date, time = x.dataset.time || '09:00'
    pop = document.createElement('div')
    pop.className = 'mn-pop'; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', remind ? 'Reminder' : 'Date')
    const row = document.createElement('div'); row.className = 'mn-row'
    const di = Object.assign(document.createElement('input'), { type: 'date', value: date, className: 'mn-in' }); di.setAttribute('aria-label', 'Date')
    const ti = Object.assign(document.createElement('input'), { type: 'time', value: time, className: 'mn-in', hidden: !remind }); ti.setAttribute('aria-label', 'Time')
    row.append(di, ti)
    const note = document.createElement('p'); note.className = 'mn-note'
    const at = reminderAt(date, time)
    note.textContent = remind ? (at < new Date() ? 'This reminder’s time has passed.' : 'You’ll be notified then.') : ''
    note.hidden = !remind
    const btn = (text, cls, run) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'mn-btn' + (cls ? ' ' + cls : ''); b.textContent = text; b.addEventListener('click', run); return b }
    const raw = (r, d, t) => (r ? '⏰ ' : '📅 ') + d + (r ? ' ' + (t || '09:00') : '')
    const apply = (r, d, t) => { closePop(); if (d) editor.replaceAtom(x, raw(r, d, t)) }
    const acts = document.createElement('div'); acts.className = 'mn-acts'
    acts.append(
      btn(remind ? 'Turn into a date' : 'Remind me', '', () => apply(!remind, di.value || date, ti.value || '09:00')),
      btn('Remove', 'mn-danger', () => { closePop(); editor.replaceAtom(x, '') }))
    di.addEventListener('change', () => di.value && apply(remind, di.value, ti.value))
    ti.addEventListener('change', () => ti.value && apply(remind, di.value || date, ti.value))
    pop.append(row, note, acts)
    pop.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); closePop(); root.focus({ preventScroll: true }) } })
    document.body.append(pop)
    const r = x.getBoundingClientRect(), w = pop.offsetWidth, ht = pop.offsetHeight
    pop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px'
    pop.style.top = (r.bottom + 6 + ht > innerHeight - 8 ? r.top - 6 - ht : r.bottom + 6) + 'px'
  }
  function onClick(e) {
    const x = e.target.closest?.('.md-date, .md-remind')
    if (!x || !root.contains(x) || editor.readOnly || x.closest('.bw-editor') !== root) return
    e.preventDefault()
    openPop(x)
  }

  // a press on a date doesn't select it (the click opens its popover)
  const onPress = e => { const x = e.target.closest?.('.md-date, .md-remind'); if (x && root.contains(x) && !editor.readOnly && x.closest('.bw-editor') === root && !e.button) e.preventDefault() }
  const onSel = () => st && sync()
  const onDown = e => { if (st && !menu.contains(e.target)) close(); if (pop && !pop.contains(e.target)) closePop() }
  const onBlur = () => setTimeout(() => { if (st && !root.contains(document.activeElement)) close() })
  const onView = e => { if (st && !menu.contains(e.target)) place(); if (pop && !pop.contains(e.target)) closePop() }
  menu.addEventListener('mousedown', e => e.preventDefault())
  menu.addEventListener('pointermove', e => { const o = e.target.closest('.slash-item'); if (o && +o.dataset.n !== st.active) setActive(+o.dataset.n, false) })
  menu.addEventListener('click', e => { const o = e.target.closest('.slash-item'); if (o) pick(+o.dataset.n) })
  const L = [[root, 'input', onInput], [root, 'keydown', onKey, true], [root, 'focusout', onBlur], [root, 'click', onClick], [root, 'mousedown', onPress], [document, 'selectionchange', onSel],
    [document, 'mousedown', onDown, true], [window, 'resize', onView], [window, 'scroll', onView, true]]
  for (const [t, n, f, c] of L) t.addEventListener(n, f, !!c)
  return { close() { close(); closePop() }, destroy() { close(); closePop(); for (const [t, n, f, c] of L) t.removeEventListener(n, f, !!c) } }
}
