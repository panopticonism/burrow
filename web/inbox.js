// burrow inbox: mentions of you (in pages and comments) and your reminders, from the server, in a popover at
// the sidebar's Inbox button (a sheet on a phone). Polls for new ones; tells the server this browser's time
// zone (reminders fire in it); turns Web Push on or off for this device. Talks to the shell through `ctx`:
// {el, I, api, toastErr, placePop, closePop, popEl(), openPage(path), openUrl(url), badge(n)}.
import { dateLabel, timeLabel } from './md.js'
import { rel, initials } from './util.js'

let ctx = null, unread = 0, timer = 0, tzSent = false, key = null

const whenLabel = w => { const [d, t] = String(w || '').split(' '); return d ? dateLabel(d) + (t ? ' ' + timeLabel(t) : '') : '' }
// "⏰ 2026-12-10 15:00" and "📅 2026-12-10" as the page shows them ("⏰ Tomorrow 3:00 PM")
const pretty = t => String(t).replace(/(⏰|📅)\uFE0F? ?(\d{4}-\d{2}-\d{2})(?: ([01]\d|2[0-3]):([0-5]\d))?/gu, (m, e, d, h, mi) => e + ' ' + dateLabel(d) + (e === '⏰' && h ? ' ' + timeLabel(h + ':' + mi) : ''))

export function start(c) {
  ctx = c
  clearInterval(timer)
  refresh()
  timer = setInterval(() => { if (document.visibilityState === 'visible') refresh() }, 60_000)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh() })
}
export function stop() { clearInterval(timer); ctx = null }

async function refresh() {
  if (!ctx) return null
  let r
  try { r = await ctx.api('GET', '/api/inbox') } catch { return null }
  key = r.pushKey || null
  setUnread(r.unread || 0)
  // reminders fire in this browser's time zone
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (!tzSent && tz && tz !== r.tz) { tzSent = true; ctx.api('POST', '/api/inbox', { op: 'tz', tz }).catch(() => { tzSent = false }) } else if (tz === r.tz) tzSent = true
  if (isOpen()) draw(r.items || [])
  return r
}

function setUnread(n) {
  unread = n
  ctx?.badge(n)
  try { if (navigator.setAppBadge) n ? navigator.setAppBadge(n) : navigator.clearAppBadge() } catch {}
}

let panel = null
const isOpen = () => !!panel && ctx?.popEl() === panel
export async function toggle(anchor) {
  if (!ctx) return
  if (isOpen()) return ctx.closePop()
  const { el } = ctx
  panel = el('div.menu.ib', { role: 'dialog', 'aria-label': 'Inbox' })
  panel.append(el('div.ib-head', {}, el('h2', { text: 'Inbox' })), el('div.ib-list', {}, el('p.ib-empty', { text: 'Loading…' })), el('div.ib-foot'))
  panel.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); ctx.closePop(); anchor.focus() } })
  ctx.placePop(panel, anchor)
  at = anchor
  place()
  const r = await refresh()
  if (r && isOpen()) draw(r.items || [])
  pushRow()
}

// Beside the sidebar, its bottom level with the Inbox button's (the button is at the sidebar's foot), so the
// sidebar's own buttons stay visible; above the button when there's no room beside it (a narrow window). A
// phone shows it as a sheet (placePop did that).
let at = null
function place() {
  if (!isOpen() || panel.classList.contains('as-sheet') || !at) return
  const side = at.closest('aside') || at, s = side.getBoundingClientRect(), b = at.getBoundingClientRect()
  const w = panel.offsetWidth, h = panel.offsetHeight, m = 8
  if (s.right + m + w <= innerWidth - m) {
    panel.style.left = s.right + m + 'px'
    panel.style.top = Math.max(m, Math.min(b.bottom - h, innerHeight - h - m)) + 'px'
  } else {
    panel.style.left = Math.max(m, Math.min(b.left, innerWidth - w - m)) + 'px'
    panel.style.top = Math.max(m, b.top - h - 6) + 'px'
  }
}
addEventListener('resize', () => place())

function draw(items) {
  const { el, I } = ctx
  const head = panel.querySelector('.ib-head')
  head.replaceChildren(...[el('h2', { text: 'Inbox' }), el('span.grow'),
    unread > 0 && el('button.ib-link', { type: 'button', text: 'Mark all as read', onclick: async () => { try { const r = await ctx.api('POST', '/api/inbox', { op: 'read-all' }); setUnread(r.unread || 0); items.forEach(i => { i.read = true }); draw(items) } catch (e) { ctx.toastErr(e) } } })].filter(Boolean))
  const list = panel.querySelector('.ib-list')
  queueMicrotask(place)
  if (!items.length) return list.replaceChildren(el('p.ib-empty', { text: 'Nothing yet. When someone mentions you with @, shares something with you from another Burrow, accepts your invite, or a reminder you set is due, it shows up here.' }))
  list.replaceChildren(...items.map(n => {
    const who = n.who || 'Someone'
    const line = n.kind === 'reminder'
      ? [el('strong', { text: 'Reminder' }), ' in ', el('strong', { text: n.title })]
      : n.kind === 'backup' ? [el('strong', { text: 'The backup failed' })]
      : n.kind === 'share' ? [el('strong', { text: who }), ' shared ', el('strong', { text: n.title }), ' with you']
      : n.kind === 'claimed' ? [el('strong', { text: who }), ' added ', el('strong', { text: n.title }), ' to their space']
      : n.kind === 'accepted' ? [el('strong', { text: who }), ' accepted your invite to ', el('strong', { text: n.title })]
      : [el('strong', { text: who }), n.kind === 'comment' ? ' mentioned you in a comment on ' : ' mentioned you in ', el('strong', { text: n.title })]
    const icon = n.kind === 'reminder' || n.kind === 'backup' ? el('span.ib-ic.ib-alarm', { html: n.kind === 'backup' ? I.warn : I.alarm }) : el('span.ib-ic.ib-av', { text: initials(who.split(' · ')[0]) })
    // n.url: on a connected Burrow (opens at /r/<id>…)
    const row = el('button.ib-row' + (n.read ? '' : '.ib-unread'), { type: 'button', title: n.page || n.url ? 'Open ' + n.title : 'This page is no longer available' },
      icon,
      el('span.ib-body', {},
        el('span.ib-line', {}, ...line),
        n.text && el('span.ib-text', { text: pretty(n.text) }),
        el('span.ib-meta', {}, n.kind === 'reminder' && n.when ? whenLabel(n.when) + ' · ' : '', el('time', { text: rel(n.at, true), datetime: new Date(n.at).toISOString(), title: new Date(n.at).toLocaleString() }))),
      !n.read && el('span.ib-dot', { 'aria-label': 'Unread' }))
    row.addEventListener('click', async () => {
      if (!n.read) { n.read = true; ctx.api('POST', '/api/inbox', { op: 'read', id: n.id }).then(r => setUnread(r.unread || 0), () => {}) }
      if (n.url && (n.kind === 'backup' || /^\/r\/[0-9a-f]+(#|$)/.test(n.url))) { ctx.closePop(); ctx.openUrl(n.url); return }
      if (!n.page) return draw(items)
      ctx.closePop()
      ctx.openPage(n.page)
    })
    return row
  }))
}

// ---------------------------------------------------------------- push on this device
const b64bytes = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); const b = atob(s + '='.repeat((4 - s.length % 4) % 4)); return Uint8Array.from(b, c => c.charCodeAt(0)) }
const ios = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true

async function pushState() {
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return 'insecure'
  if (!('PushManager' in window) || typeof Notification === 'undefined') return ios() && !standalone() ? 'ios-tab' : 'unsupported'
  if (Notification.permission === 'denied') return 'denied'
  const reg = await navigator.serviceWorker.getRegistration()
  const sub = reg && await reg.pushManager.getSubscription()
  if (!sub || Notification.permission !== 'granted') return 'off'
  try { return (await ctx.api('POST', '/api/inbox', { op: 'push-has', endpoint: sub.endpoint })).on ? 'on' : 'off' } catch { return 'off' }
}

async function pushOn() {
  if (!key) throw new Error('This server can’t send notifications.')
  if (await Notification.requestPermission() !== 'granted') throw new Error('Notifications weren’t allowed. You can allow them in the browser’s site settings.')
  const reg = await navigator.serviceWorker.ready
  let sub = await reg.pushManager.getSubscription()
  // made for another server key (a reset server): start over
  if (sub && sub.options?.applicationServerKey) {
    const a = new Uint8Array(sub.options.applicationServerKey), b = b64bytes(key)
    if (a.length !== b.length || a.some((x, i) => x !== b[i])) { await sub.unsubscribe(); sub = null }
  }
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64bytes(key) })
  const j = sub.toJSON()
  await ctx.api('POST', '/api/inbox', { op: 'push-on', endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth })
}

async function pushOff() {
  const reg = await navigator.serviceWorker.getRegistration(), sub = reg && await reg.pushManager.getSubscription()
  if (!sub) return
  await ctx.api('POST', '/api/inbox', { op: 'push-off', endpoint: sub.endpoint }).catch(() => {})
  await sub.unsubscribe().catch(() => {})
}

async function pushRow() {
  if (!isOpen()) return
  const { el } = ctx, foot = panel.querySelector('.ib-foot')
  const s = await pushState()
  if (!isOpen()) return
  const label = el('span.ib-push', { text: 'Notifications on this device' })
  const MSG = {
    insecure: 'Need a secure (https) address',
    unsupported: 'Not supported in this browser',
    'ios-tab': 'Add Burrow to your Home Screen first (Share → Add to Home Screen), then open it from there',
    denied: 'Blocked in the browser’s site settings',
  }
  if (MSG[s]) { foot.replaceChildren(label, el('span.ib-push-note', { text: MSG[s] })); return place() }
  const on = s === 'on'
  const sw = el('button.ib-switch', { type: 'button', role: 'switch', 'aria-checked': String(on), 'aria-label': 'Notifications on this device' })
  sw.addEventListener('click', async () => {
    sw.disabled = true
    try { on ? await pushOff() : await pushOn() } catch (e) { ctx.toastErr(e, e?.status ? 'Couldn’t change notifications.' : e?.message) }
    sw.disabled = false
    pushRow()
  })
  foot.replaceChildren(label, sw)
  place()
}
