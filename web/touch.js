// burrow touch: phone-only helpers shared by the shell, the editor and bases. Nothing here runs on a
// desktop with a mouse (every entry point checks the media queries first).
//  - keyboard inset: --kb on :root is how much of the layout viewport the on-screen keyboard covers
//    (iOS doesn't resize the layout viewport for it, so position: fixed; bottom: 0 sits behind it)
//  - bottom sheets: on a phone, menus and panels open as a sheet along the bottom edge, over a scrim
//    that swallows the tap that dismisses them (so it can't land in the text below and raise the keyboard)
//  - drawer swipes (see swipeDrawer)

export const coarse = () => typeof matchMedia === 'function' && matchMedia('(hover: none) and (pointer: coarse)').matches
// a phone: touch first and narrow (the layout's own mobile breakpoint)
export const phone = () => typeof matchMedia === 'function' && matchMedia('(max-width: 759px) and (hover: none) and (pointer: coarse)').matches

// ---- keyboard inset
// What the keyboard covers, in CSS px: the part of the layout viewport below the visual one. Pure, tested.
export function keyboardInset(innerH, vvHeight, vvTop) {
  if (!(innerH > 0) || !(vvHeight > 0)) return 0
  const k = Math.round(innerH - vvHeight - (vvTop || 0))
  return k > 0 ? k : 0
}
let kbWired = false
function wireKeyboard() {
  if (kbWired || typeof window === 'undefined') return
  kbWired = true
  const vv = window.visualViewport
  if (!vv) return
  const root = document.documentElement
  let last = -1
  const upd = () => {
    const kb = keyboardInset(innerHeight, vv.height, vv.offsetTop)
    // With the keyboard up the app is sized to what's visible (--vvh, see app.css) and the page stays put:
    // iOS pans the whole page up to show the caret otherwise, pushing the top bar off-screen. The note's
    // own scroll area keeps the caret in view instead (the editor and the keyboard bar do that).
    root.style.setProperty('--vvh', Math.round(vv.height) + 'px')
    if (kb + vv.offsetTop > 80 && (vv.offsetTop > 0 || scrollY > 0)) requestAnimationFrame(() => scrollTo(0, 0))
    if (kb === last) return
    last = kb
    root.style.setProperty('--kb', kb + 'px')
    // the bottom safe area belongs to the home indicator, which the keyboard covers
    root.classList.toggle('kb-open', kb + vv.offsetTop > 80)
    dispatchEvent(new CustomEvent('burrow:keyboard', { detail: kb }))
  }
  vv.addEventListener('resize', upd)
  vv.addEventListener('scroll', upd)
  upd()
}
export const keyboardHeight = () => { wireKeyboard(); return parseFloat(document.documentElement.style.getPropertyValue('--kb')) || 0 }
if (typeof window !== 'undefined' && window.visualViewport && coarse()) wireKeyboard()

// ---- bottom sheets
let scrim = null, mo = null, dropT = 0
const sheets = () => [...document.querySelectorAll('.as-sheet')].filter(e => e.isConnected)
function dropScrim(s) {
  clearTimeout(dropT)
  s.remove()
  if (scrim === s) scrim = null
  if (!sheets().length) { mo?.disconnect(); mo = null }
}
// noted on the window, before any menu's own (document) outside-press handler closes the sheet
let pressWired = false
const wirePress = () => {
  if (pressWired) return
  pressWired = true
  addEventListener('pointerdown', e => { if (scrim && e.target === scrim) scrim.pressed = true }, true)
}
function syncScrim() {
  const open = sheets()
  if (open.length) {
    clearTimeout(dropT)
    if (!scrim) {
      scrim = document.createElement('div')
      scrim.className = 'sheet-scrim'
      scrim.setAttribute('aria-hidden', 'true')
      scrim.contentEditable = 'false'
      const s = scrim
      // a press on the scrim closes the sheet (the menus' own outside-press handlers see it); the click that
      // follows must land here too, not in the text below (that would raise the keyboard): swallow it, then go
      s.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); if (s.classList.contains('out')) dropScrim(s) })
      s.addEventListener('touchmove', e => e.preventDefault(), { passive: false }) // no scrolling the page behind
    }
    scrim.pressed = false
    // just under the lowest sheet, in the same container (a sheet inside a <dialog> stays above it)
    const host = open[0].parentNode
    if (scrim.parentNode !== host || scrim.nextSibling !== open[0]) host.insertBefore(scrim, open[0])
    scrim.classList.remove('out')
  } else if (scrim && scrim.isConnected && !scrim.classList.contains('out')) {
    const s = scrim
    s.classList.add('out')
    // closed by a press on the scrim: wait for its click (a slow tap still lands here); closed from inside the
    // sheet: nothing more to catch, so let taps through at once and just fade
    if (!s.pressed) s.style.pointerEvents = 'none'
    dropT = setTimeout(() => dropScrim(s), s.pressed ? 1500 : 220)
  }
}
// Turn a positioned popover into a bottom sheet (only on a phone; returns whether it did). Its own placing code
// may keep setting left/top: the sheet's CSS overrides them.
export function asSheet(el) {
  if (!el || !phone()) return false
  wireKeyboard()
  if (!el.classList.contains('as-sheet')) {
    el.classList.add('as-sheet')
    for (const p of ['left', 'top', 'right', 'bottom', 'width', 'minWidth', 'maxHeight']) el.style[p] = ''
  }
  wirePress()
  if (!mo) { mo = new MutationObserver(syncScrim); mo.observe(document.body, { childList: true, subtree: true }) }
  syncScrim()
  return true
}

// ---- drawer swipes
// Pure: decide what a finished horizontal drag does to the drawer. dx/dy: total movement; open: the drawer's state;
// startX: where it began; edge: how wide the left edge zone is (0 = no edge swipe). Returns 'open' | 'close' | null.
export function drawerSwipe({ dx, dy, open, startX, edge = 24, width = 260, vx = 0 }) {
  if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.5) return null
  const far = Math.abs(dx) > width * 0.35 || Math.abs(vx) > 0.5
  if (open) return dx < 0 && far ? 'close' : null
  return edge > 0 && startX <= edge && dx > 0 && far ? 'open' : null
}
// Follow the finger: swipe the open drawer (or its scrim) left to close it; in the installed app (no browser
// back-swipe to fight with) a swipe in from the left edge opens it.
export function swipeDrawer(shell, side, { open, close, isOpen }) {
  if (!coarse() || !side) return
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
  let t = null
  shell.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || !phone()) return (t = null)
    const p = e.touches[0], o = isOpen()
    const edge = standalone() ? 20 : 0
    if (!o && !(edge && p.clientX <= edge)) return (t = null)
    if (o && !side.contains(e.target) && !e.target.closest?.('.scrim')) return (t = null)
    t = { x: p.clientX, y: p.clientY, t: e.timeStamp, open: o, edge, w: side.offsetWidth, axis: null, dx: 0, dy: 0 }
  }, { passive: true })
  shell.addEventListener('touchmove', e => {
    if (!t) return
    const p = e.touches[0]
    t.dx = p.clientX - t.x; t.dy = p.clientY - t.y
    if (!t.axis && (Math.abs(t.dx) > 8 || Math.abs(t.dy) > 8)) t.axis = Math.abs(t.dx) > Math.abs(t.dy) * 1.2 ? 'x' : 'y'
    if (t.axis !== 'x') return
    if (e.cancelable) e.preventDefault()
    const off = t.open ? Math.min(0, t.dx) : Math.min(0, -t.w + Math.max(0, t.dx))
    side.style.transition = 'none'
    side.style.transform = `translateX(${off}px)`
  }, { passive: false })
  const end = e => {
    if (!t) return
    const s = t; t = null
    side.style.transition = ''; side.style.transform = ''
    if (s.axis !== 'x') return
    const act = drawerSwipe({ dx: s.dx, dy: s.dy, open: s.open, startX: s.x, edge: s.edge, width: s.w, vx: s.dx / Math.max(1, e.timeStamp - s.t) })
    if (act === 'open') open(); else if (act === 'close') close()
  }
  shell.addEventListener('touchend', end)
  shell.addEventListener('touchcancel', end)
}
