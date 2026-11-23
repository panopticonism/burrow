// Trash page (#/.trash): deleted pages, folders and files to preview, restore
// or delete forever. Lazy-loaded by app.js, which passes its helpers as `ctx`.

let T = null

// ---------- formatting (pure) ----------
const day0 = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return +d }
export function dayName(t, now = Date.now()) {
  const d = Math.round((day0(now) - day0(t)) / 864e5), x = new Date(t)
  if (d === 0) return 'Today'
  if (d === 1) return 'Yesterday'
  return x.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: x.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' })
}
const hm = t => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
const isNote = p => /\.md$/i.test(p)
const base = p => p.slice(p.lastIndexOf('/') + 1)
const parentOf = p => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
// What a row calls the item: notes without .md.
export const display = it => (it.is_dir ? it.name : isNote(it.name) ? it.name.replace(/\.md$/i, '') : it.name)
const itemsText = n => n + (n === 1 ? ' item' : ' items')
const folderOf = it => parentOf(it.path) || 'All notes'
// Items matching the search, newest first (the server's order), in day groups.
export function groups(list, q, now = Date.now()) {
  q = (q || '').trim().toLowerCase()
  const out = []
  for (const it of list) {
    if (q && !(display(it) + '\n' + it.path).toLowerCase().includes(q)) continue
    const d = dayName(it.deleted_at, now), g = out[out.length - 1]
    if (g && g.day === d) g.items.push(it); else out.push({ day: d, items: [it] })
  }
  return out
}

// ---------- page ----------
export const isOpen = () => !!T
export function close() {
  if (!T) return
  T.viewer?.destroy()
  T.root.remove()
  T = null
}
export function refresh() { if (T) load(true) }

export function open(ctx, host) {
  close()
  const { el, I } = ctx
  const x = T = { ctx, host, list: null, seq: 0, pseq: 0, focus: null, prev: null, viewer: null, listTop: 0 }
  x.search = el('input.tr-search', { type: 'search', placeholder: 'Search the trash', 'aria-label': 'Search the trash', autocomplete: 'off', spellcheck: 'false' })
  x.search.addEventListener('input', () => draw())
  x.search.addEventListener('keydown', e => {
    if (e.key === 'Escape' && x.search.value) { e.preventDefault(); x.search.value = ''; draw() }
    else if (e.key === 'ArrowDown') { const r = rows()[0]; if (r) { e.preventDefault(); r.focus() } }
  })
  x.emptyBtn = el('button.btn.small.danger', { type: 'button', text: 'Empty trash', disabled: true, onclick: askEmpty })
  x.searchWrap = el('label.tr-search-wrap', { hidden: true }, el('span.tr-search-ico', { html: I.search }), x.search)
  x.listEl = el('div.tr-list')
  x.listView = el('div.tr-listview', {},
    el('header.tr-head', {},
      el('div.tr-titles', {}, el('h1.tr-h1', { text: 'Trash', tabindex: '-1' }), el('p.tr-sub', { text: 'Deleted pages and files stay here until you delete them forever.' })),
      el('div.tr-tools', {}, x.searchWrap, x.emptyBtn)),
    x.listEl)
  x.prevView = el('div.tr-prev', { hidden: true, tabindex: '-1' })
  x.root = el('section.trash', { 'aria-label': 'Trash' }, x.listView, x.prevView)
  x.root.addEventListener('keydown', onKey)
  x.listEl.addEventListener('click', onClick)
  x.listEl.addEventListener('contextmenu', onContext)
  x.listEl.addEventListener('focusin', e => { const r = e.target.closest('.tr-row'); if (r) rove(r) })
  host.replaceChildren(x.root)
  load()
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
  let list
  try { list = await api('GET', '/api/trash') }
  catch (e) {
    if (T !== x || seq !== x.seq) return
    x.listEl.replaceChildren(el('div.tr-state', {}, el('p', { text: 'Couldn’t load the trash. ' + e.message }), el('button.btn.small', { type: 'button', text: 'Try again', onclick: () => load() })))
    return
  }
  if (T !== x || seq !== x.seq) return
  x.list = Array.isArray(list) ? list : []
  x.ctx.count(x.list)
  draw()
  // A previewed item that left the trash (restored or deleted elsewhere): back to the list.
  if (x.prev && !byId(x.prev.it.id)) showList()
}

function draw() {
  const x = T, { el, I } = x.ctx
  if (!x.list) return
  const had = x.listEl.contains(document.activeElement), idx = rows().findIndex(r => r.dataset.id === x.focus)
  x.emptyBtn.disabled = !x.list.length
  x.searchWrap.hidden = !x.list.length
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

function icon(it) {
  const { I, nodeIcon } = T.ctx
  return it.is_dir ? I.folder : nodeIcon({ path: it.name, dir: false })
}

function row(it, el, I) {
  const name = display(it), when = hm(it.deleted_at), from = folderOf(it)
  const who = it.label || ''
  const aria = [name, it.is_dir ? 'folder, ' + itemsText(it.items || 0) : isNote(it.name) ? 'page' : 'file', 'from ' + from, 'deleted ' + dayName(it.deleted_at) + ' ' + when, who && 'by ' + (who === 'You' ? 'you' : 'a shared link')].filter(Boolean).join(', ')
  return el('div.tr-row', { role: 'listitem', tabindex: '-1', 'data-id': it.id, 'aria-label': aria },
    el('span.tr-ico', { html: icon(it) }),
    el('span.tr-main', {},
      el('span.tr-name', { text: name, title: name }),
      el('span.tr-meta', {},
        el('span.tr-from', { text: from, title: it.legacy ? 'Deleted before Burrow recorded where items came from. Restores to the top level.' : it.path }),
        it.is_dir && el('span', { text: itemsText(it.items || 0) })),
      el('span.tr-mwhen', { text: [when, who].filter(Boolean).join(' · ') })),
    el('span.tr-when', {}, el('span.tr-time', { text: when }), who && el('span.tr-by', { text: who })),
    el('span.tr-acts', {},
      el('button.btn.small.tr-restore', { type: 'button', text: 'Restore', 'data-act': 'restore', tabindex: '-1', 'aria-label': 'Restore ' + name }),
      el('button.more.tr-more', { type: 'button', title: 'More actions', 'aria-label': 'More actions for ' + name, html: I.more, 'data-act': 'more', tabindex: '-1' })))
}

function menuFor(it, anchor, at) {
  T.ctx.menu([
    ...(it.is_dir || isNote(it.name) ? [['Preview', () => preview(it)]] : []),
    ['Restore', () => restore(it)],
    null,
    ['Delete forever', () => askDelete(it), 'danger'],
  ], anchor, at)
}

function onClick(e) {
  const r = e.target.closest('.tr-row'), it = r && byId(r.dataset.id)
  if (!it) return
  rove(r)
  const act = e.target.closest('[data-act]')
  if (act && act.dataset.act === 'restore') return restore(it, act)
  if (act && act.dataset.act === 'more') { e.stopPropagation(); return menuFor(it, act) }
  preview(it)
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
  if (x.prev && e.key === 'Escape' && !e.defaultPrevented) {
    // Inside a folder's note: back to the folder; otherwise back to the list.
    e.preventDefault()
    return x.prev.inner ? preview(x.prev.it) : showList()
  }
  const r = e.target.closest && e.target.closest('.tr-row')
  if (!r || e.target !== r) return
  const all = rows(), i = all.indexOf(r), it = byId(r.dataset.id)
  const go = n => { const t = all[Math.max(0, Math.min(all.length - 1, n))]; if (t) { t.focus(); t.scrollIntoView({ block: 'nearest' }) } }
  if (e.key === 'ArrowDown') go(i + 1)
  else if (e.key === 'ArrowUp') { if (i === 0) x.search.focus(); else go(i - 1) }
  else if (e.key === 'Home') go(0)
  else if (e.key === 'End') go(all.length - 1)
  else if (e.key === 'Enter' || e.key === ' ') { if (it) preview(it) }
  // Delete, or the Mac keyboard's delete key (Backspace).
  else if (e.key === 'Delete' || e.key === 'Backspace') { if (it) askDelete(it) }
  else return
  e.preventDefault()
}

// ---------- actions ----------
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
  await ctx.restored()
  if (T !== x) return
  if (x.prev) showList()
  load(true)
}

async function askDelete(it) {
  const x = T, { ctx } = x, name = display(it)
  const what = it.is_dir ? `The folder and ${itemsText(it.items || 0)} inside it are erased from the server, with their version history.` : 'It’s erased from the server, with its version history.'
  if (!await ctx.askConfirm({ title: `Delete “${name}” forever?`, body: what + ' This can’t be undone.', ok: 'Delete forever', danger: true })) return
  try { await ctx.api('POST', '/api/trash/delete', { id: it.id }) }
  catch (e) { ctx.toastErr(e, e.status === 404 ? 'That item isn’t in the trash anymore.' : 'Couldn’t delete “' + name + '”: ' + e.message); if (T === x) load(true); return }
  ctx.toast(`Deleted “${name}” forever`)
  if (T !== x) return
  if (x.prev) showList()
  load(true)
}

async function askEmpty() {
  const x = T, { ctx } = x, n = x.list ? x.list.length : 0
  if (!n) return
  if (!await ctx.askConfirm({ title: 'Empty the trash?', body: `${n === 1 ? 'The item' : `All ${n} items`} in the trash will be erased from the server, with ${n === 1 ? 'its' : 'their'} version history. This can’t be undone.`, ok: 'Empty trash', danger: true })) return
  try { await ctx.api('POST', '/api/trash/empty', {}) }
  catch (e) { ctx.toastErr(e, 'Couldn’t empty the trash: ' + e.message); if (T === x) load(true); return }
  ctx.toast('Trash emptied')
  if (T === x) load(true)
}

// ---------- preview ----------
function showList() {
  const x = T
  if (!x) return
  x.viewer?.destroy(); x.viewer = null
  const back = !!x.prev
  x.prev = null; x.pseq++
  x.prevView.hidden = true; x.prevView.replaceChildren()
  x.listView.hidden = false
  if (back) {
    x.ctx.scroller().scrollTop = x.listTop
    const r = rows().find(o => o.dataset.id === x.focus) || rows()[0]
    if (r) r.focus({ preventScroll: true })
  }
}

// `inner`: a note inside a trashed folder (its path inside the folder).
async function preview(it, inner) {
  const x = T, { el, I, api, fileKind, typeLabel, fmtSize, KIND_ICON } = x.ctx
  if (!x.prev) x.listTop = x.ctx.scroller().scrollTop
  x.viewer?.destroy(); x.viewer = null
  x.prev = { it, inner }
  const seq = ++x.pseq
  const name = display(it)
  const restoreBtn = el('button.btn.small.primary', { type: 'button', 'data-label': it.is_dir ? 'Restore folder' : 'Restore', text: it.is_dir ? 'Restore folder' : 'Restore', onclick: e => restore(it, e.currentTarget) })
  const more = el('button.icon-btn.tr-pmore', { type: 'button', title: 'More actions', 'aria-label': 'More actions for ' + name, html: I.more, onclick: e => x.ctx.menu([['Restore', () => restore(it)], null, ['Delete forever', () => askDelete(it), 'danger']], e.currentTarget) })
  const backBtn = el('button.icon-btn.tr-back', { type: 'button', title: inner ? 'Back to ' + name : 'Back to the trash', 'aria-label': inner ? 'Back to ' + name : 'Back to the trash', html: I.back, onclick: () => (inner ? preview(it) : showList()) })
  const title = inner ? base(inner).replace(/\.md$/i, '') : name
  const crumbs = inner ? [name, ...parentOf(inner).split('/').filter(Boolean)].join(' / ') : null
  const meta = [`Deleted ${dayName(it.deleted_at).replace(/^(Today|Yesterday)$/, s => s.toLowerCase())} at ${hm(it.deleted_at)}`, it.label && (it.label === 'You' ? 'by you' : 'by a shared link'), 'from ' + folderOf(it)].filter(Boolean).join(' · ')
  const head = el('header.tr-phead', {}, backBtn,
    el('span.tr-pico', { html: inner ? I.page : icon(it) }),
    el('div.tr-ptitles', {}, crumbs && el('p.tr-pcrumbs', { text: crumbs }), el('h1.tr-pname', { text: title, title }), el('p.tr-pmeta', { text: meta })),
    el('div.tr-pacts', {}, restoreBtn, more))
  const body = el('div.tr-pbody', {}, el('p.tr-note', { text: 'Loading…' }))
  const plainFile = !it.is_dir && !isNote(it.name)
  const ro = !plainFile && el('p.tr-ro', {}, el('span', { html: I.lock }), it.is_dir && !inner ? 'This folder is in the trash. Restore it to work with what’s inside.' : 'In the trash: read-only. Restore it to edit.')
  x.prevView.replaceChildren(...[head, ro, body].filter(Boolean))
  x.listView.hidden = true; x.prevView.hidden = false
  x.ctx.scroller().scrollTop = 0
  // Focus the preview itself (no ring on Back after a click); Tab reaches Back next.
  x.prevView.focus({ preventScroll: true })
  const stale = () => T !== x || seq !== x.pseq
  const fail = e => { if (!stale()) body.replaceChildren(el('p.tr-note', { text: e.status === 404 ? 'This isn’t in the trash anymore.' : 'Couldn’t load the preview. ' + e.message })) }
  if (it.is_dir && !inner) {
    let nodes
    try { nodes = await api('GET', '/api/trash/tree?id=' + encodeURIComponent(it.id)) } catch (e) { return fail(e) }
    if (stale()) return
    body.replaceChildren(folderList(it, nodes || []))
    return
  }
  if (!it.is_dir && !isNote(it.name)) {
    const k = fileKind(it.name)
    body.replaceChildren(el('div.tr-card', {},
      el('span.tr-card-ico', { html: I[KIND_ICON[k]] }),
      el('p.tr-card-name', { text: it.name }),
      el('p.muted', { text: [typeLabel(it.name), fmtSize(it.size)].filter(Boolean).join(' · ') }),
      el('p.muted', { text: 'Files in the trash can’t be opened. Restore it to view or download it.' })))
    return
  }
  let r
  try { r = await api('GET', '/api/trash/note?id=' + encodeURIComponent(it.id) + (inner ? '&path=' + encodeURIComponent(inner) : '')) } catch (e) { return fail(e) }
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
    const label = n.dir ? n.name : note ? n.name.replace(/\.md$/i, '') : n.name
    const kids = [el('span.tr-fico', { html: n.dir ? I.folder : nodeIcon(n) }), el('span.tr-fname', { text: label })]
    const r = note
      ? el('button.tr-frow.note', { type: 'button', onclick: () => preview(it, n.path) }, ...kids)
      : el('div.tr-frow' + (n.dir ? '.dir' : '.file'), {}, ...kids)
    r.style.setProperty('--depth', depth)
    out.push(r)
    if (n.children) walk(n.children, depth + 1)
  })
  walk(nodes, 0)
  if (!out.length) return el('p.tr-note', { text: 'This folder is empty.' })
  return el('div.tr-flist', { 'aria-label': 'Contents of ' + display(it) }, out)
}
