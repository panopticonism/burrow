// A view's popovers, menus, confirm dialog, calendar and drag to reorder.
// B is the view they work on (renderBase in bases-view.js).
import { h } from './util.js'
import { asSheet } from './touch.js'
import { IC, ISO, svg } from './bases-shared.js'

export function popovers(B) {
  const { host } = B

  // ---- popovers: one at a time, fixed over the page, anchored to a cell or button.
  // `sel` finds the anchor again after a redraw; close(commit, refocus).
  function openPop(anchor, sel, build, opt = {}) {
    B.pop?.close(true)
    const el = h('div', 'bv-pop ' + (opt.cls || ''))
    const P = { el, sel, anchor, closed: false }
    P.place = () => {
      if (asSheet(el)) return // a phone: every menu, panel and picker is a bottom sheet
      const r = P.anchor.getBoundingClientRect(), vw = innerWidth, vh = innerHeight
      // panels become a full-width sheet on small screens
      if (opt.sheet && vw <= 720) {
        Object.assign(el.style, { left: '8px', width: vw - 16 + 'px', minWidth: '0', top: Math.round(Math.min(r.bottom + 4, vh - el.offsetHeight - 8)) + 'px' })
        return
      }
      el.style.minWidth = Math.min(opt.cover ? Math.max(r.width + 2, 260) : r.width, vw - 16) + 'px'
      const w = el.offsetWidth, ht = el.offsetHeight
      let top = opt.cover ? r.top - 1 : r.bottom + 4, left = opt.cover ? r.left - 1 : opt.align === 'right' ? r.right - w : r.left
      if (top + ht > vh - 8) top = Math.max(8, (opt.cover ? r.bottom + 1 : r.top - 4) - ht)
      left = Math.max(8, Math.min(left, vw - w - 8))
      el.style.top = Math.round(top) + 'px'; el.style.left = Math.round(left) + 'px'
    }
    const outside = e => { if (!el.contains(e.target) && !P.anchor.contains(e.target) && !P.side?.contains(e.target)) P.close(true) }
    P.close = (commit = true, refocus = false) => {
      if (P.closed) return
      P.closed = true
      P.side?.remove(); P.side = null
      if (B.pop === P) B.pop = null
      document.removeEventListener('pointerdown', outside, true)
      removeEventListener('scroll', P.place, true); removeEventListener('resize', P.place)
      el.remove()
      if (P.anchor.hasAttribute('aria-haspopup')) P.anchor.setAttribute('aria-expanded', 'false')
      opt.onClose?.(commit)
      if (refocus && P.anchor.isConnected) P.anchor.focus({ preventScroll: true })
    }
    B.pop = P
    if (anchor.hasAttribute('aria-haspopup')) anchor.setAttribute('aria-expanded', 'true')
    build(el, P)
    host.append(el)
    P.place()
    document.addEventListener('pointerdown', outside, true)
    addEventListener('scroll', P.place, true); addEventListener('resize', P.place)
    return P
  }
  // a keyboard-navigable menu of buttons
  function menuKeys(el, P) {
    el.setAttribute('role', 'menu')
    el.addEventListener('keydown', e => {
      const items = [...el.querySelectorAll('.bv-mi')], i = items.indexOf(document.activeElement)
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus() }
      else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); items[e.key === 'Home' ? 0 : items.length - 1]?.focus() }
      else if (e.key === 'Escape') { e.preventDefault(); P.close(false, true) }
      else if (e.key === 'Tab') { e.preventDefault(); P.close(false, true) }
    })
  }
  function mi(content, icon, on, checked, role = 'menuitem') {
    const b = h('button', 'bv-mi')
    b.type = 'button'; b.setAttribute('role', checked == null ? role : role === 'menuitem' ? 'menuitemcheckbox' : role)
    if (checked != null) b.setAttribute('aria-checked', String(!!checked))
    if (icon) b.append(Object.assign(h('span', 'bv-mi-ic'), { innerHTML: icon }))
    const t = h('span', 'bv-mi-t'); t.append(content); b.append(t)
    if (checked) b.append(Object.assign(h('span', 'bv-mi-check'), { innerHTML: IC.check }))
    b.onclick = on
    return b
  }
  const focusFirst = el => (el.querySelector('.bv-mi[aria-checked="true"]') || el.querySelector('.bv-mi'))?.focus()
  // a confirm dialog in the app's .dlg look: Enter confirms, Esc or Cancel declines
  function confirmDlg({ title, body, ok }) {
    return new Promise(res => {
      let yes = false
      const d = h('dialog', 'dlg dlg-confirm'), hd = h('header'), x = h('button', 'icon-btn'), bd = h('div', 'dlg-body')
      d.setAttribute('aria-label', title); d.tabIndex = -1
      x.type = 'button'; x.title = 'Close'; x.setAttribute('aria-label', 'Close'); x.innerHTML = IC.x; x.onclick = () => d.close()
      hd.append(h('h2', '', title), x)
      const acts = h('div', 'confirm-actions'), no = h('button', 'btn', 'Cancel'), go = h('button', 'btn danger-solid', ok)
      no.type = go.type = 'button'; no.onclick = () => d.close(); go.onclick = () => { yes = true; d.close() }
      acts.append(no, go); bd.append(h('p', 'confirm-text', body), acts); d.append(hd, bd)
      d.addEventListener('close', () => { d.remove(); res(yes) })
      d.addEventListener('mousedown', e => { if (e.target === d) d.close() })
      document.body.append(d); d.showModal(); go.focus()
    })
  }

  // drag to reorder: header cells (columns) and view tabs. A press that moves 5px starts a drag; a drop
  // bar shows where it lands. `items` are the elements in order, `axis` x; done(from, to) on drop.
  function dragSort(e, src, items, done, frame) {
    if (e.button !== 0 || e.pointerType === 'touch') return
    const x0 = e.clientX, from = items.indexOf(src)
    let on = false, to = from, bar = null
    const move = ev => {
      if (!on) {
        if (Math.abs(ev.clientX - x0) < 5) return
        on = true; src.setPointerCapture?.(ev.pointerId)
        bar = h('div', 'bv-dropbar'); host.append(bar)
        src.classList.add('bv-dragsrc'); host.classList.add('bv-dragging')
      }
      const rs = items.map(x => x.getBoundingClientRect())
      let g = rs.findIndex(r => ev.clientX < r.left + r.width / 2)
      if (g < 0) g = rs.length
      to = g
      const x = g < rs.length ? rs[g].left : rs.at(-1).right, fr = (frame?.() || src).getBoundingClientRect()
      Object.assign(bar.style, { left: Math.round(x - 1) + 'px', top: Math.round(fr.top) + 'px', height: Math.round(fr.height) + 'px' })
      bar.hidden = g === from || g === from + 1
    }
    const end = ev => {
      src.removeEventListener('pointermove', move); src.removeEventListener('pointerup', end); src.removeEventListener('pointercancel', end)
      if (!on) return
      bar?.remove(); src.classList.remove('bv-dragsrc'); host.classList.remove('bv-dragging')
      src.dataset.dragged = '1'; setTimeout(() => delete src.dataset.dragged, 0)
      const dest = to > from ? to - 1 : to
      if (ev.type === 'pointerup' && dest !== from) done(from, dest)
    }
    src.addEventListener('pointermove', move); src.addEventListener('pointerup', end); src.addEventListener('pointercancel', end)
  }

  // A month calendar under a date cell, for the text field in it (which keeps the keyboard): a day saves
  // it (pick), Today and Clear too; done: closed from outside. -> {show(iso), close()}
  function calendar(td, iso, pick, done) {
    const loc = navigator.language || undefined
    const first = (() => { try { const l = new Intl.Locale(loc || 'en'); return ((l.getWeekInfo?.() || l.weekInfo)?.firstDay ?? 1) % 7 } catch { return 1 } })()
    const p2 = n => String(n).padStart(2, '0'), ymd = d => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
    const parse = t => ISO.test(t || '') ? new Date(+t.slice(0, 4), +t.slice(5, 7) - 1, +t.slice(8, 10)) : null
    let sel = parse(iso), month = sel || new Date(), body = null
    const paint = () => {
      if (!body) return
      const y = month.getFullYear(), m = month.getMonth(), today = ymd(new Date())
      const head = h('div', 'bv-cal-head'), prev = h('button', 'bv-cal-nav'), next = h('button', 'bv-cal-nav')
      prev.type = next.type = 'button'
      prev.innerHTML = svg('<path d="M10 3.5L5.5 8l4.5 4.5"/>'); prev.setAttribute('aria-label', 'Previous month')
      next.innerHTML = svg('<path d="M6 3.5L10.5 8 6 12.5"/>'); next.setAttribute('aria-label', 'Next month')
      prev.onclick = () => { month = new Date(y, m - 1, 1); paint() }
      next.onclick = () => { month = new Date(y, m + 1, 1); paint() }
      head.append(prev, h('span', 'bv-cal-title', new Intl.DateTimeFormat(loc, { month: 'long', year: 'numeric' }).format(new Date(y, m, 1))), next)
      const grid = h('div', 'bv-cal-grid')
      grid.setAttribute('role', 'grid')
      const wd = new Intl.DateTimeFormat(loc, { weekday: 'narrow' })
      for (let i = 0; i < 7; i++) grid.append(h('span', 'bv-cal-wd', wd.format(new Date(2024, 0, 7 + ((first + i) % 7)))))
      const start = new Date(y, m, 1 - ((new Date(y, m, 1).getDay() - first + 7) % 7))
      for (let i = 0; i < 42; i++) {
        const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i), key = ymd(d)
        if (i === 35 && d.getMonth() !== m) break
        const b = h('button', 'bv-cal-day', String(d.getDate()))
        b.type = 'button'
        b.setAttribute('aria-label', new Intl.DateTimeFormat(loc, { dateStyle: 'full' }).format(d))
        if (d.getMonth() !== m) b.classList.add('bv-cal-out')
        if (key === today) b.classList.add('bv-cal-today')
        if (sel && key === ymd(sel)) { b.classList.add('bv-cal-sel'); b.setAttribute('aria-selected', 'true') }
        b.onclick = () => pick(key)
        grid.append(b)
      }
      const foot = h('div', 'bv-cal-foot'), t = h('button', 'bv-cal-btn', 'Today'), c = h('button', 'bv-cal-btn', 'Clear')
      t.type = c.type = 'button'
      t.onclick = () => pick(today)
      c.onclick = () => pick('')
      foot.append(t, c)
      body.replaceChildren(head, grid, foot)
      P.place()
    }
    const P = openPop(td, null, el => {
      body = el
      // the field keeps the focus (and the keyboard): nothing in here takes it
      el.addEventListener('mousedown', e => e.preventDefault())
    }, { cls: 'bv-calpop', onClose: () => done() })
    paint()
    return {
      show(t) { const d = parse(t); if (d) { sel = d; month = d; paint() } },
      close() { if (!P.closed) P.close(false) },
    }
  }

  Object.assign(B, { openPop, menuKeys, mi, focusFirst, confirmDlg, dragSort, calendar })
}
