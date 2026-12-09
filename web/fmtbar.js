// burrow format bar: a small toolbar over selected text, as in Notion. Bold, italic, underline, strikethrough,
// code and link act like their shortcuts (through the editor's own key handlers); the colour button opens text
// colours and highlights (editor.applyColor). Mouse and trackpad only: touch screens have their own selection
// menu and the keyboard bar. Talks to the editor through its public API.

const svg = d => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const IC = {
  b: svg('<path d="M4.5 2.75h4.25a2.6 2.6 0 0 1 0 5.2H4.5zM4.5 7.95h5a2.65 2.65 0 0 1 0 5.3h-5z" stroke-width="1.7"/>'),
  i: svg('<path d="M6.5 2.75h6M3.5 13.25h6M9.5 2.75l-3 10.5"/>'),
  u: svg('<path d="M4.25 2.5v5a3.75 3.75 0 0 0 7.5 0v-5M3.5 14h9"/>'),
  s: svg('<path d="M2.5 8h11M11 4.6c-.5-1.2-1.7-1.85-3.2-1.85-1.9 0-3.1 1-3.1 2.35 0 .85.45 1.5 1.3 1.95M5 11.2c.5 1.3 1.75 2.05 3.3 2.05 2 0 3.3-1.05 3.3-2.5 0-.4-.08-.75-.25-1.05"/>'),
  code: svg('<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/>'),
  link: svg('<path d="M6.9 9.1a2.6 2.6 0 0 0 3.7 0l2.1-2.1a2.6 2.6 0 0 0-3.7-3.7l-.7.7M9.1 6.9a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.7-.7"/>'),
  chev: svg('<path d="M4.5 6.5 8 10l3.5-3.5"/>'),
  comment: svg('<path d="M2.75 3.75a1 1 0 0 1 1-1h8.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5h-.25a1 1 0 0 1-1-1z"/>'),
}
export const COLOR_NAMES = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']
const LABEL = { '': 'Default', gray: 'Gray', brown: 'Brown', orange: 'Orange', yellow: 'Yellow', green: 'Green', blue: 'Blue', purple: 'Purple', pink: 'Pink', red: 'Red' }
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const keyName = (k, shift) => (isMac ? '⌘' : 'Ctrl+') + (shift ? (isMac ? '⇧' : 'Shift+') : '') + k

const h = (tag, cls, text) => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text != null) e.textContent = text
  return e
}

export function attachFmtBar(editor) {
  const root = editor.root
  // a page that can't be edited still gets the bar when its text can be commented on (with only that button)
  const canComment = () => !!editor.linkOpts?.comment && (editor.linkOpts.canComment?.() ?? true)
  if ((editor.readOnly && !editor.linkOpts?.comment) || typeof matchMedia !== 'function' || matchMedia('(hover: none) and (pointer: coarse)').matches) return { destroy() {} }
  const bar = h('div', 'fmtbar')
  bar.setAttribute('role', 'toolbar')
  bar.setAttribute('aria-label', 'Format text')
  bar.hidden = true
  let menu = null, down = false, timer = 0

  // a button never takes the focus or the selection
  const btn = (icon, label, run, cls = '') => {
    const b = h('button', 'fmtbar-btn' + cls)
    b.type = 'button'; b.innerHTML = icon
    b.title = label; b.setAttribute('aria-label', label.replace(/ \(.*\)$/, ''))
    b.addEventListener('mousedown', e => e.preventDefault())
    b.addEventListener('click', e => { e.preventDefault(); run(b) })
    return b
  }
  // press the shortcut on what has the focus (the page, a table cell or a callout title)
  const key = (k, shift = false) => {
    const t = document.activeElement
    if (!t || !(t === root || root.contains(t))) return
    t.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: 'Key' + k.toUpperCase(), metaKey: isMac, ctrlKey: !isMac, shiftKey: shift, bubbles: true, cancelable: true }))
  }
  const after = () => setTimeout(update, 0)
  const colorBtn = btn('<span class="fmtbar-a">A</span>' + IC.chev, 'Colour', b => (menu ? closeMenu() : openMenu(b)), ' fmtbar-color')
  bar.append(
    btn(IC.b, `Bold (${keyName('B')})`, () => { key('b'); after() }),
    btn(IC.i, `Italic (${keyName('I')})`, () => { key('i'); after() }),
    btn(IC.u, `Underline (${keyName('U')})`, () => { key('u'); after() }),
    btn(IC.s, `Strikethrough (${keyName('S', true)})`, () => { key('s', true); after() }),
    btn(IC.code, `Code (${keyName('E')})`, () => { key('e'); after() }),
    btn(IC.link, `Link (${keyName('K')})`, () => { hide(); key('k') }),
    h('span', 'fmtbar-sep'),
    colorBtn)
  const cmSep = h('span', 'fmtbar-sep fmtbar-cmsep'), cmBtn = btn(IC.comment + '<span class="fmtbar-cmt">Comment</span>', `Comment (${keyName('M', true)})`, () => { hide(); editor.linkOpts.comment() }, ' fmtbar-comment')
  if (editor.linkOpts?.comment) bar.append(cmSep, cmBtn)
  document.body.append(bar)

  function openMenu(anchor) {
    closeMenu()
    const cur = editor.selColor()
    const m = menu = h('div', 'menu fmtbar-menu')
    m.setAttribute('role', 'menu')
    m.addEventListener('mousedown', e => e.preventDefault())
    const row = (k, title) => {
      m.append(h('div', 'fmtbar-label', title))
      const r = h('div', 'fmtbar-swatches')
      for (const v of ['', ...COLOR_NAMES]) {
        const s = h('button', 'fmtbar-sw ' + (k === 'c' ? 'fmtbar-sw-text' : 'fmtbar-sw-hl') + (v ? '' : ' fmtbar-sw-none'), k === 'c' ? 'A' : '')
        s.dataset.color = v
        s.type = 'button'
        // the swatch shows the colour itself (the editor's palette variables)
        if (v) s.style.setProperty(k === 'c' ? 'color' : 'background', `var(--${k === 'c' ? 'tc' : 'mk'}-${v})`)
        const name = (v ? LABEL[v] : 'Default') + (k === 'c' ? ' text' : ' highlight')
        s.title = v ? name : k === 'c' ? 'Default text colour' : 'No highlight'
        s.setAttribute('aria-label', s.title)
        s.setAttribute('role', 'menuitemradio')
        s.setAttribute('aria-checked', String(cur[k] === v))
        s.addEventListener('click', e => { e.preventDefault(); editor.applyColor(k, v); closeMenu(); after() })
        r.append(s)
      }
      m.append(r)
    }
    row('c', 'Text')
    row('h', `Highlight (${keyName('H', true)} for yellow)`)
    document.body.append(m)
    const a = anchor.getBoundingClientRect(), w = m.offsetWidth, ht = m.offsetHeight
    let y = a.bottom + 6
    if (y + ht > innerHeight - 8) y = Math.max(8, a.top - ht - 6)
    m.style.left = Math.max(8, Math.min(a.left, innerWidth - w - 8)) + 'px'
    m.style.top = y + 'px'
    colorBtn.classList.add('pressed')
  }
  function closeMenu() { menu?.remove(); menu = null; colorBtn.classList.remove('pressed') }
  function hide() { bar.hidden = true; closeMenu() }

  // where the selection is: shown for text in the page's blocks, cells and callout titles, not code or formulas
  function update() {
    clearTimeout(timer)
    if (down || !root.isConnected) return hide()
    const s = getSelection(), a = document.activeElement, ro = editor.readOnly
    if (ro && !canComment()) return hide()
    if (!s.rangeCount || s.isCollapsed || (!ro && !(a === root || (root.contains(a) && a.matches('.bw-cell, .bw-co-title'))))) return hide()
    // read only: just the comment button; a page with comments off: no comment button
    bar.classList.toggle('fmtbar-ro', ro)
    cmBtn.hidden = cmSep.hidden = !canComment()
    const r = s.getRangeAt(0)
    if (!root.contains(r.commonAncestorContainer) && r.commonAncestorContainer !== root) return hide()
    const el = n => (n.nodeType === 1 ? n : n.parentElement)
    if (el(r.startContainer)?.closest('.bw-src, .md-math-src, .bw-props, .bv') || el(r.endContainer)?.closest('.bw-src, .md-math-src, .bw-props, .bv')) return hide()
    if (![...root.querySelectorAll('.bw-t, .bw-cell, .bw-co-title')].some(t => r.intersectsNode(t)) || !r.toString().trim()) return hide()
    const rects = [...r.getClientRects()].filter(x => x.width > 0)
    if (!rects.length) return hide()
    const top = Math.min(...rects.map(x => x.top)), bottom = Math.max(...rects.map(x => x.bottom))
    const left = Math.min(...rects.map(x => x.left)), right = Math.max(...rects.map(x => x.right))
    const wasHidden = bar.hidden
    bar.hidden = false
    const w = bar.offsetWidth, ht = bar.offsetHeight
    let y = top - ht - 8
    if (y < 8) y = bottom + 8
    if (y + ht > innerHeight - 8 || bottom < 0 || top > innerHeight) return hide()
    bar.style.left = Math.round(Math.max(8, Math.min((left + right) / 2 - w / 2, innerWidth - w - 8))) + 'px'
    bar.style.top = Math.round(y) + 'px'
    if (wasHidden) closeMenu()
  }
  const later = () => { clearTimeout(timer); timer = setTimeout(update, 120) }
  const onDown = e => {
    if (bar.contains(e.target) || menu?.contains(e.target)) return
    if (root.contains(e.target)) { down = true; hide() } else hide()
  }
  const onUp = () => { if (down) { down = false; later() } }
  const onKey = e => {
    if (e.key === 'Escape' && !bar.hidden) { hide(); return }
    if (!['Shift', 'Meta', 'Control', 'Alt'].includes(e.key) && !e.shiftKey && !(e.metaKey || e.ctrlKey)) hide()
  }
  const onScroll = () => { if (!bar.hidden) { closeMenu(); update() } }
  document.addEventListener('mousedown', onDown, true)
  document.addEventListener('mouseup', onUp, true)
  document.addEventListener('selectionchange', later)
  root.addEventListener('keydown', onKey, true)
  document.addEventListener('scroll', onScroll, true)
  addEventListener('resize', hide)
  return {
    destroy() {
      clearTimeout(timer)
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('mouseup', onUp, true)
      document.removeEventListener('selectionchange', later)
      root.removeEventListener('keydown', onKey, true)
      document.removeEventListener('scroll', onScroll, true)
      removeEventListener('resize', hide)
      closeMenu(); bar.remove()
    },
  }
}
