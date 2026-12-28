// Small DOM and formatting helpers shared by the app's modules.

export const h = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n }

// Said by a screen reader, shown nowhere: for what changes away from the focus.
let sayEl = null, sayT = 0
export function say(text) {
  if (!sayEl?.isConnected) {
    sayEl = h('div', 'say')
    sayEl.setAttribute('aria-live', 'polite')
    document.body.append(sayEl)
  }
  clearTimeout(sayT)
  sayT = setTimeout(() => { sayEl.textContent = text }, 300) // once it has settled, and after the element is known
}

export const parentOf = p => { const i = String(p).lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i) }

export const initials = n => String(n || '?').trim().split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase()

// Scroll `list` just enough to show `item`.
export function inList(list, item) {
  const top = item.offsetTop - list.clientTop, bottom = top + item.offsetHeight
  if (top < list.scrollTop) list.scrollTop = top
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
}

export function scrollParent(el) {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return document.scrollingElement
}

const RTF = typeof Intl !== 'undefined' && new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' })
const UNITS = [['year', 31557600], ['month', 2629800], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]]

// "just now", "5 min. ago", "yesterday"…; weeks only when asked.
export function rel(t, weeks = false) {
  const s = (Date.now() - t) / 1000
  if (s < 45) return 'just now'
  for (const [u, n] of UNITS) if ((weeks || u !== 'week') && (s >= n || u === 'minute')) return RTF.format(-Math.round(s / n), u)
}

/** `paths` without those inside another of them. */
export const outermost = paths => paths.filter(p => !paths.some(q => p.startsWith(q + '/')))
/** The items from `a` to `b` (either way round) in `list`; only `b` when `a` isn't in it. */
export function between(list, a, b) {
  const i = list.indexOf(a), j = list.indexOf(b)
  return j < 0 ? [] : i < 0 ? [b] : list.slice(Math.min(i, j), Math.max(i, j) + 1)
}
