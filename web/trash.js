// Trash page: deleted pages, folders and files to preview, restore or delete
// forever. Lazy-loaded by app.js, which passes its helpers as `ctx`.
// Every view has its own URL (see trashRoute in app.js); moving between them
// pushes a history entry, so the browser's Back and Forward work.

import { parentOf } from './util.js'
let T = null

// ---------- formatting and routes (pure) ----------
const DAY = 864e5
const day0 = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return +d }
export function dayName(t, now = Date.now()) {
  const d = Math.round((day0(now) - day0(t)) / DAY), x = new Date(t)
  if (d === 0) return 'Today'
  if (d === 1) return 'Yesterday'
  return x.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: x.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' })
}
const hm = t => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
const isNote = p => /\.md$/i.test(p)
const base = p => p.slice(p.lastIndexOf('/') + 1)
const noMd = n => n.replace(/\.md$/i, '')
// What a row calls the item: notes without .md.
export const display = it => (!it.is_dir && isNote(it.name) ? noMd(it.name) : it.name)
const itemsText = n => n + (n === 1 ? ' item' : ' items')
const UNKNOWN = 'Original location unknown'
// Who deleted it, when not you: an account by name ("by Maja", from the server's label), else a shared link.
export const byText = it => (!it.label || it.label === 'You' ? null : /^by /.test(it.label) ? it.label : 'by a shared link')
const UNKNOWN_TIP = 'Deleted before Burrow recorded where items came from. It will be restored at the top level.'
const folderOf = it => (it.legacy ? UNKNOWN : T.ctx.folder(it.path) || 'All notes')
// yours to delete for good (in a shared folder that's for whoever shared it)
const own = it => it.own !== false
// Whole days left before retention erases an item (null: kept until deleted).
export function daysLeft(it, days, now = Date.now()) {
  if (!days) return null
  return Math.max(0, Math.ceil((it.deleted_at + days * DAY - now) / DAY))
}
export const leftText = n => (n == null ? '' : n <= 0 ? 'Deleted forever today' : `Deleted forever in ${n} day${n === 1 ? '' : 's'}`)
const match = (it, q) => !q || (display(it) + '\n' + it.path).toLowerCase().includes(q)
// Items matching the search, newest first (the server's order), in day groups.
export function groups(list, q, now = Date.now()) {
  q = (q || '').trim().toLowerCase()
  const out = []
  for (const it of list) {
    if (!match(it, q)) continue
    const d = dayName(it.deleted_at, now), g = out[out.length - 1]
    if (g && g.day === d) g.items.push(it); else out.push({ day: d, items: [it] })
  }
  return out
}
const enc = encodeURIComponent
// route {id: null} | {id} | {id, folder: true, inner?} ⇄ '#/.trash…'
export function hashOf(r) {
  if (!r || r.id == null) return '#/.trash'
  let h = '#/.trash/' + enc(r.id)
  if (r.folder) h += '/' + (r.inner ? r.inner.split('/').map(enc).join('/') : '')
  return h
}
const parentRoute = r => (r.inner ? { id: r.id, folder: true } : { id: null })
const routeFor = it => (it.is_dir ? { id: it.id, folder: true } : { id: it.id })

// ---------- page ----------
export const isOpen = () => !!T
export function close() {
  if (!T) return
  T.viewer?.destroy()
  T.root.remove()
  T = null
}
// one trash for your notes and one for each Burrow that shares with you
export function places() {
  if (!T) return
  const l = T.ctx.places(), { el } = T.ctx
  T.placesEl.hidden = !l.length
  T.placesEl.replaceChildren(...l.map(p => el('button', { type: 'button', text: p.text, 'aria-pressed': String(p.on), onclick: () => p.on || p.go() })))
}
export function refresh() { if (T) load(true) }

export function open(ctx, host, route) {
  close()
  const { el, I } = ctx
  const x = T = { ctx, host, list: null, days: 0, seq: 0, pseq: 0, focus: null, prev: null, viewer: null, listTop: 0, route: null }
  x.search = el('input.tr-search', { type: 'search', placeholder: 'Search the trash', 'aria-label': 'Search the trash', autocomplete: 'off', spellcheck: 'false' })
  x.search.addEventListener('input', () => draw())
  x.search.addEventListener('keydown', e => {
    if (e.key === 'Escape' && x.search.value) { e.preventDefault(); x.search.value = ''; draw() }
    else if (e.key === 'ArrowDown') { const r = rows()[0]; if (r) { e.preventDefault(); r.focus() } }
  })
  x.emptyBtn = el('button.btn.small.danger', { type: 'button', text: 'Empty trash', disabled: true, onclick: askEmpty })
  x.searchWrap = el('label.tr-search-wrap', { hidden: true }, el('span.tr-search-ico', { html: I.search }), x.search)
  const kept = `Deleted pages and files stay here until ${ctx.guest ? 'whoever shared them deletes' : 'you delete'} them forever.`
  x.sub = el('p.tr-sub', { text: kept })
  x.kept = kept
  x.summary = el('p.tr-summary', { hidden: true, 'aria-live': 'polite' })
  x.listEl = el('div.tr-list')
  x.placesEl = el('div.tr-places', { role: 'group', 'aria-label': 'Whose trash' })
  x.listView = el('div.tr-listview', {},
    el('header.tr-head', {},
      el('div.tr-titles', {}, el('h1.tr-h1', { text: 'Trash', tabindex: '-1' }), x.sub),
      el('div.tr-tools', {}, x.searchWrap, ctx.guest ? null : x.emptyBtn)),
    x.placesEl, x.summary, x.listEl)
  x.prevView = el('div.tr-prev', { hidden: true, tabindex: '-1' })
  x.root = el('section.trash', { 'aria-label': 'Trash' }, x.listView, x.prevView)
  x.root.addEventListener('keydown', onKey)
  x.listEl.addEventListener('click', onClick)
  x.listEl.addEventListener('contextmenu', onContext)
  x.listEl.addEventListener('focusin', e => { const r = e.target.closest('.tr-row'); if (r) rove(r) })
  host.replaceChildren(x.root)
  places()
  x.ready = load()
  show(route || { id: null })
}

// ---------- navigation ----------
// Move to `target` (a route or a '#/.trash…' hash): a new history entry that
// remembers where it came from, or `replace` the current one.
export function go(target, replace) {
  const h = typeof target === 'string' ? target : hashOf(target)
  if (location.hash !== h) {
    if (replace) history.replaceState(history.state, '', h)
    else history.pushState({ trFrom: location.hash }, '', h)
  }
  // pushState fires no hashchange: show it ourselves (app.js parses the hash).
  if (T) show(parseCurrent())
}
function parseCurrent() {
  const rest = location.hash.slice('#/.trash'.length)
  const dec = v => { try { return decodeURIComponent(v) } catch { return v } }
  const segs = rest.slice(1).split('/')
  if (!segs[0]) return { id: null }
  if (segs.length === 1) return { id: dec(segs[0]) }
  return { id: dec(segs[0]), folder: true, inner: segs.slice(1).map(dec).join('/') || null }
}
// The in-page Back button and Esc: the browser's Back when the previous entry is
// this view's parent, otherwise replace this entry with the parent.
function back() {
  const x = T
  if (!x || !x.route || x.route.id == null) return
  const p = hashOf(parentRoute(x.route))
  if (history.state && history.state.trFrom === p) history.back()
  else go(p, true)
}

export async function show(route) {
  const x = T
  if (!x) return
  x.route = route
  if (!x.list) await x.ready
  if (T !== x || x.route !== route) return
  if (route.id == null) return showList()
  const it = x.list && byId(route.id)
  if (!it) return x.list ? showMissing() : showList()
  // A folder's URL ends in "/": put a hand-typed one in that form.
  const canon = route.inner && it.is_dir ? route : routeFor(it)
  if (hashOf(canon) !== location.hash) history.replaceState(history.state, '', hashOf(canon))
  preview(it, it.is_dir ? canon.inner || null : null)
}

const rows = () => (T ? [...T.listEl.querySelectorAll('.tr-row')] : [])
const byId = id => T && T.list && T.list.find(it => it.id === id)
function rove(r) {
  if (!T) return
  T.focus = r.dataset.id
  // One tab stop for the list: the active row and its buttons.
  for (const o of rows()) {
    const on = o === r
    o.tabIndex = on ? 0 : -1
    for (const b of o.querySelectorAll('button')) b.tabIndex = on ? 0 : -1
  }
}

async function load(quiet) {
  const x = T, { el, api } = x.ctx, seq = ++x.seq
  if (!quiet || !x.list) x.listEl.replaceChildren(el('p.tr-note', { text: 'Loading…' }))
  let r
  try { r = await api('GET', '/api/trash') }
  catch (e) {
    if (T !== x || seq !== x.seq) return
    x.listEl.replaceChildren(el('div.tr-state', {}, el('p', { text: 'Couldn’t load the trash. ' + e.message }), el('button.btn.small', { type: 'button', text: 'Try again', onclick: () => { x.ready = load(); show(x.route || { id: null }) } })))
    return
  }
  if (T !== x || seq !== x.seq) return
  x.list = x.ctx.items(r)
  x.days = (r && !Array.isArray(r) && +r.retention_days) || 0
  x.sub.textContent = x.days
    ? `Deleted pages and files are kept for ${x.days} day${x.days === 1 ? '' : 's'}, then deleted forever.`
    : x.kept
  x.ctx.count(x.list)
  draw()
  // The previewed item left the trash (restored or deleted elsewhere).
  if (quiet && x.prev && !byId(x.prev.it.id)) showMissing()
}

function summary() {
  const x = T, n = x.list.length, q = x.search.value.trim().toLowerCase()
  if (!n) return ''
  if (q) {
    const m = x.list.filter(it => match(it, q)).length
    return `${m} of ${itemsText(n)}`
  }
  return itemsText(n) + ' · ' + x.ctx.fmtSize(x.list.reduce((a, it) => a + (it.size || 0), 0))
}

function draw() {
  const x = T, { el, I } = x.ctx
  if (!x.list) return
  const had = x.listEl.contains(document.activeElement), idx = rows().findIndex(r => r.dataset.id === x.focus)
  x.emptyBtn.disabled = !x.list.some(own)
  x.searchWrap.hidden = !x.list.length
  x.summary.textContent = summary()
  x.summary.hidden = !x.list.length
  if (!x.list.length) {
    x.listEl.replaceChildren(el('div.tr-empty', {}, el('h2', { text: 'Trash is empty' }), el('p', { text: 'When you delete a page, folder or file, it waits here so you can bring it back.' })))
    if (had) x.root.querySelector('.tr-h1').focus()
    return
  }
  const gs = groups(x.list, x.search.value)
  if (!gs.length) { x.listEl.replaceChildren(el('p.tr-note', { text: 'Nothing in the trash matches “' + x.search.value.trim() + '”.' })); return }
  x.listEl.replaceChildren(...gs.map((g, gi) => {
    const hid = 'tr-day-' + gi
    return el('section.tr-group', { 'aria-labelledby': hid },
      el('h2.tr-day', { id: hid, text: g.day }),
      el('div.tr-rows', { role: 'list' }, g.items.map(it => row(it, el, I))))
  }))
  const all = rows()
  // Keep the roving focus on the same item, or the one that took its place.
  const r = all.find(o => o.dataset.id === x.focus) || all[Math.max(0, Math.min(idx, all.length - 1))] || all[0]
  rove(r)
  if (had) r.focus()
}

// Icon kind, for the tint: note | dir | image | pdf | file.
function kindOf(it) {
  if (it.is_dir) return 'dir'
  if (isNote(it.name)) return 'note'
  const k = T.ctx.fileKind(it.name)
  return k === 'image' || k === 'pdf' ? k : 'file'
}
function icon(it) {
  const { I, nodeIcon } = T.ctx
  return it.is_dir ? I.folder : nodeIcon({ path: it.name, dir: false })
}

function row(it, el, I) {
  const x = T, name = display(it), when = hm(it.deleted_at), from = folderOf(it)
  const by = byText(it)
  const size = x.ctx.fmtSize(it.size || 0) + (it.is_dir ? ' · ' + itemsText(it.items || 0) : '')
  const left = leftText(daysLeft(it, x.days))
  const aria = [name, it.is_dir ? 'folder' : isNote(it.name) ? 'page' : 'file', it.legacy ? 'original location unknown' : 'from ' + from,
    'deleted ' + dayName(it.deleted_at) + ' ' + when, by, size, left].filter(Boolean).join(', ')
  return el('div.tr-row', { role: 'listitem', tabindex: '-1', 'data-id': it.id, 'aria-label': aria },
    el('span.tr-ico.k-' + kindOf(it), { html: icon(it) }),
    el('span.tr-main', {},
      el('span.tr-name', { text: name, title: name }),
      el('span.tr-meta', {},
        el('span.tr-from' + (it.legacy ? '.unknown' : ''), { text: from, title: it.legacy ? UNKNOWN_TIP : from }),
        by && el('span', { text: by }),
        left && el('span.tr-left' + (daysLeft(it, x.days) <= 3 ? '.soon' : ''), { text: left })),
      el('span.tr-mwhen', { text: when + ' · ' + size })),
    el('span.tr-when', {}, el('span.tr-time', { text: when }), el('span.tr-size', { text: size })),
    el('span.tr-acts', {},
      el('button.btn.small.tr-restore', { type: 'button', text: 'Restore', 'data-act': 'restore', tabindex: '-1', 'aria-label': 'Restore ' + name }),
      el('button.more.tr-more', { type: 'button', title: 'More actions', 'aria-label': 'More actions for ' + name, html: I.more, 'data-act': 'more', tabindex: '-1' })))
}

function menuFor(it, anchor, at) {
  T.ctx.menu([
    ...(it.is_dir || isNote(it.name) ? [['Preview', () => go(routeFor(it))]] : []),
    ['Restore', () => restore(it)],
    ...(own(it) ? [null, ['Delete forever', () => askDelete(it), 'danger']] : []),
  ], anchor, at)
}

function onClick(e) {
  const r = e.target.closest('.tr-row'), it = r && byId(r.dataset.id)
  if (!it) return
  rove(r)
  const act = e.target.closest('[data-act]')
  if (act && act.dataset.act === 'restore') return restore(it, act)
  if (act && act.dataset.act === 'more') { e.stopPropagation(); return menuFor(it, act) }
  go(routeFor(it))
}
function onContext(e) {
  const r = e.target.closest('.tr-row'), it = r && byId(r.dataset.id)
  if (!it) return
  e.preventDefault(); rove(r)
  const byKey = !e.clientX && !e.clientY
  menuFor(it, r.querySelector('.tr-more') || r, byKey ? null : { x: e.clientX, y: e.clientY })
}

function onKey(e) {
  const x = T
  if (!x) return
  if (x.route && x.route.id != null && e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); return back() }
  const r = e.target.closest && e.target.closest('.tr-row')
  if (!r || e.target !== r) return
  const all = rows(), i = all.indexOf(r), it = byId(r.dataset.id)
  const to = n => { const t = all[Math.max(0, Math.min(all.length - 1, n))]; if (t) { t.focus(); t.scrollIntoView({ block: 'nearest' }) } }
  if (e.key === 'ArrowDown') to(i + 1)
  else if (e.key === 'ArrowUp') { if (i === 0) x.search.focus(); else to(i - 1) }
  else if (e.key === 'Home') to(0)
  else if (e.key === 'End') to(all.length - 1)
  else if (e.key === 'Enter' || e.key === ' ') { if (it) go(routeFor(it)) }
  // Delete, or the Mac keyboard's delete key (Backspace).
  else if (e.key === 'Delete' || e.key === 'Backspace') { if (it && own(it)) askDelete(it) }
  else return
  e.preventDefault()
}

// ---------- actions ----------
// Leaving a preview after the item left the trash: the list, replacing this entry.
function leavePreview() { if (T && T.route && T.route.id != null) go({ id: null }, true) }

async function restore(it, btn) {
  const x = T, { ctx } = x
  if (btn) { btn.disabled = true; btn.textContent = 'Restoring…' }
  let r
  try { r = await ctx.api('POST', '/api/trash/restore', { id: it.id }) }
  catch (e) {
    ctx.toastErr(e, e.status === 404 ? 'That item isn’t in the trash anymore.' : e.status === 409 ? 'Couldn’t restore “' + display(it) + '”: something is in the way of its folder.' : 'Couldn’t restore “' + display(it) + '”: ' + e.message)
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = btn.dataset.label || 'Restore' }
    if (T === x) load(true)
    return
  }
  const now = display({ ...it, name: base(r.path) }), renamed = r.path !== it.path
  ctx.toast(renamed ? `Restored “${display(it)}” as “${now}”` : `Restored “${display(it)}”`, null, { label: 'Open', run: () => ctx.open(r.path, it.is_dir) })
  if (T === x) { x.list = x.list.filter(o => o.id !== it.id); leavePreview() }
  await ctx.restored()
  if (T === x) load(true)
}

async function askDelete(it) {
  const x = T, { ctx } = x, name = display(it)
  const what = it.is_dir ? `The folder and ${itemsText(it.items || 0)} inside it are erased from the server, with their version history.` : 'It’s erased from the server, with its version history.'
  if (!await ctx.askConfirm({ title: `Delete “${name}” forever?`, body: what + ' This can’t be undone.', ok: 'Delete forever', danger: true })) return
  try { await ctx.api('POST', '/api/trash/delete', { id: it.id }) }
  catch (e) { ctx.toastErr(e, e.status === 404 ? 'That item isn’t in the trash anymore.' : 'Couldn’t delete “' + name + '”: ' + e.message); if (T === x) load(true); return }
  ctx.toast(`Deleted “${name}” forever`)
  if (T !== x) return
  x.list = x.list.filter(o => o.id !== it.id)
  leavePreview()
  load(true)
}

async function askEmpty() {
  const x = T, { ctx } = x, n = x.list ? x.list.filter(own).length : 0
  if (!n) return
  if (!await ctx.askConfirm({ title: 'Empty the trash?', body: `${n === 1 ? 'The item' : `All ${n} items`} in the trash will be erased from the server, with ${n === 1 ? 'its' : 'their'} version history. This can’t be undone.${n < x.list.length ? ' What was deleted in folders others share with you stays.' : ''}`, ok: 'Empty trash', danger: true })) return
  try { await ctx.api('POST', '/api/trash/empty', {}) }
  catch (e) { ctx.toastErr(e, 'Couldn’t empty the trash: ' + e.message); if (T === x) load(true); return }
  ctx.toast('Trash emptied')
  if (T === x) load(true)
}

// ---------- views ----------
function showList() {
  const x = T
  if (!x) return
  x.viewer?.destroy(); x.viewer = null
  const back = !!x.prev
  x.prev = null; x.pseq++
  x.prevView.hidden = true; x.prevView.replaceChildren()
  x.listView.hidden = false
  x.ctx.crumbs([{ text: 'Trash' }])
  if (back) {
    // Back from a preview: where the list was, on the same row.
    x.ctx.scroller().scrollTop = x.listTop
    const r = rows().find(o => o.dataset.id === x.focus)
    if (r) r.focus({ preventScroll: true })
  }
}

function showView(...kids) {
  const x = T
  if (!x.prev) x.listTop = x.ctx.scroller().scrollTop
  x.viewer?.destroy(); x.viewer = null
  x.pseq++
  x.prevView.replaceChildren(...kids.filter(Boolean))
  x.listView.hidden = true; x.prevView.hidden = false
  x.ctx.scroller().scrollTop = 0
  // Focus the view itself (no ring on Back after a click); Tab reaches Back next.
  x.prevView.focus({ preventScroll: true })
}

function showMissing() {
  const x = T, { el } = x.ctx
  x.prev = { it: { id: x.route && x.route.id }, missing: true }
  x.ctx.crumbs([{ text: 'Trash', hash: hashOf({ id: null }) }, { text: 'Not found' }])
  showView(el('div.tr-missing', {},
    el('h2', { text: 'This item is no longer in the trash' }),
    el('p', { text: 'It was restored or deleted forever.' }),
    el('a.btn.small', { href: hashOf({ id: null }), onclick: e => { e.preventDefault(); go({ id: null }) } }, 'Back to the trash')))
}

// `inner`: a note inside a trashed folder (its path inside the folder).
async function preview(it, inner) {
  const x = T, { el, I, api, fileKind, typeLabel, fmtSize, KIND_ICON } = x.ctx
  const name = display(it)
  const restoreBtn = el('button.btn.small.primary', { type: 'button', 'data-label': it.is_dir ? 'Restore folder' : 'Restore', text: it.is_dir ? 'Restore folder' : 'Restore', onclick: e => restore(it, e.currentTarget) })
  const more = own(it) && el('button.icon-btn.tr-pmore', { type: 'button', title: 'More actions', 'aria-label': 'More actions for ' + name, html: I.more, onclick: e => x.ctx.menu([['Restore', () => restore(it)], null, ['Delete forever', () => askDelete(it), 'danger']], e.currentTarget) })
  const backLabel = inner ? 'Back to ' + name : 'Back to the trash'
  const backBtn = el('button.icon-btn.tr-back', { type: 'button', title: backLabel, 'aria-label': backLabel, html: I.back, onclick: back })
  const title = inner ? noMd(base(inner)) : name
  const crumbs = [{ text: 'Trash', hash: hashOf({ id: null }) }, { text: name, hash: hashOf(routeFor(it)) }]
  if (inner) {
    const dirs = parentOf(inner).split('/').filter(Boolean)
    dirs.forEach(d => crumbs.push({ text: d }))
    crumbs.push({ text: title })
  }
  const left = leftText(daysLeft(it, x.days))
  const meta = [`Deleted ${dayName(it.deleted_at).replace(/^(Today|Yesterday)$/, s => s.toLowerCase())} at ${hm(it.deleted_at)}`,
    byText(it), it.legacy ? 'original location unknown' : 'from ' + folderOf(it), left].filter(Boolean).join(' · ')
  const head = el('header.tr-phead', {}, backBtn,
    el('span.tr-pico.k-' + (inner ? 'note' : kindOf(it)), { html: inner ? I.page : icon(it) }),
    el('div.tr-ptitles', {}, inner && el('p.tr-pcrumbs', { text: [name, ...parentOf(inner).split('/').filter(Boolean)].join(' / ') }), el('h1.tr-pname', { text: title, title }), el('p.tr-pmeta', { text: meta, title: it.legacy ? UNKNOWN_TIP : null })),
    el('div.tr-pacts', {}, restoreBtn, more || null))
  const body = el('div.tr-pbody', {}, el('p.tr-note', { text: 'Loading…' }))
  const plainFile = !it.is_dir && !isNote(it.name)
  const ro = !plainFile && el('p.tr-ro', {}, el('span', { html: I.noEdit }), it.is_dir && !inner ? 'This folder is in the trash. Restore it to work with what’s inside.' : 'In the trash: read-only. Restore it to edit.')
  x.ctx.crumbs(crumbs)
  showView(head, ro, body)
  x.prev = { it, inner }
  const seq = x.pseq
  const stale = () => T !== x || seq !== x.pseq
  const fail = e => { if (stale()) return; if (e.status === 404 || e.status === 400) showMissing(); else body.replaceChildren(el('p.tr-note', { text: 'Couldn’t load the preview. ' + e.message })) }
  if (it.is_dir && !inner) {
    let nodes
    try { nodes = await api('GET', '/api/trash/tree?id=' + enc(it.id)) } catch (e) { return fail(e) }
    if (stale()) return
    body.replaceChildren(folderList(it, nodes || []))
    return
  }
  if (plainFile) {
    const k = fileKind(it.name)
    body.replaceChildren(el('div.tr-card', {},
      el('span.tr-card-ico.k-' + kindOf(it), { html: I[KIND_ICON[k]] }),
      el('p.tr-card-name', { text: it.name }),
      el('p.muted', { text: [typeLabel(it.name), fmtSize(it.size)].filter(Boolean).join(' · ') }),
      el('p.muted', { text: 'Files in the trash can’t be opened. Restore it to view or download it.' })))
    return
  }
  let r
  try { r = await api('GET', '/api/trash/note?id=' + enc(it.id) + (inner ? '&path=' + enc(inner) : '')) } catch (e) { return fail(e) }
  if (stale()) return
  if (!r.content.trim()) { body.replaceChildren(el('p.tr-note', { text: 'This page is empty.' })); return }
  const host = el('div.tr-doc')
  body.replaceChildren(host)
  x.viewer = x.ctx.makeViewer(host)
  x.viewer.load(r.content)
}

function folderList(it, nodes) {
  const { el, I, nodeIcon } = T.ctx
  const out = []
  const walk = (ns, depth) => ns.forEach(n => {
    const note = !n.dir && isNote(n.path)
    const label = note ? noMd(n.name) : n.name
    const kids = [el('span.tr-fico', { html: n.dir ? I.folder : nodeIcon(n) }), el('span.tr-fname', { text: label })]
    const route = { id: it.id, folder: true, inner: n.path }
    const r = note
      ? el('a.tr-frow.note', { href: hashOf(route), onclick: e => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); go(route) } }, ...kids)
      : el('div.tr-frow' + (n.dir ? '.dir' : '.file'), {}, ...kids)
    r.style.setProperty('--depth', depth)
    out.push(r)
    if (n.children) walk(n.children, depth + 1)
  })
  walk(nodes, 0)
  if (!out.length) return el('p.tr-note', { text: 'This folder is empty.' })
  return el('div.tr-flist', { 'aria-label': 'Contents of ' + display(it) }, out)
}
