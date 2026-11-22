// Version history: a side panel with a line + word diff. Lazy-loaded by app.js.

// ---------- diff (pure; tests/history.test.mjs) ----------
const CAP = 1200 // edit distance past which the middle is shown as one replace
function myers(a, b) {
  const n = a.length, m = b.length, max = Math.min(n + m, CAP), off = max + 1
  if (!n || !m) return []
  const v = new Int32Array(2 * max + 3), trace = []
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d, off + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1, y = x - k
      while (x < n && y < m && a[x] === b[y]) x++, y++
      v[off + k] = x
      if (x >= n && y >= m) return back(trace, d, n, m)
    }
  }
  return []
}
function back(trace, D, x, y) {
  const out = []
  for (let d = D; d > 0; d--) {
    const t = trace[d], k = x - y
    const down = k === -d || (k !== d && t[k - 1 + d] < t[k + 1 + d])
    const pk = down ? k + 1 : k - 1, px = t[pk + d], sx = down ? px : px + 1
    while (x > sx) out.push([--x, --y])
    x = px; y = px - pk
  }
  while (x > 0) out.push([--x, --y])
  return out.reverse()
}
// matched [i, j] pairs of a common subsequence of two int arrays
function lcs(a, b) {
  const n = a.length, m = b.length, out = [], tail = []
  let s = 0, ea = n, eb = m
  while (s < n && s < m && a[s] === b[s]) out.push([s, s]), s++
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) tail.push([--ea, --eb])
  // items on one side only can never match: leave them out of Myers
  const inA = new Set(a.slice(s, ea)), inB = new Set(b.slice(s, eb)), ia = [], ib = []
  for (let i = s; i < ea; i++) if (inB.has(a[i])) ia.push(i)
  for (let j = s; j < eb; j++) if (inA.has(b[j])) ib.push(j)
  for (const [x, y] of myers(ia.map(i => a[i]), ib.map(j => b[j]))) out.push([ia[x], ib[y]])
  return out.concat(tail.reverse())
}
const ids = (xs, map) => xs.map(s => { let i = map.get(s); if (i === undefined) map.set(s, i = map.size); return i })
const split = t => { const l = t.split('\n'); if (l[l.length - 1] === '') l.pop(); return l }
const TOK = /[\p{L}\p{N}_]+|\s+|[^]/gu

// Changed words of two lines: {a, b} as [changed 0|1, text] runs, or null when too different to be worth it.
export function diffWords(a, b) {
  const ta = a.match(TOK) || [], tb = b.match(TOK) || [], m = new Map(), pairs = lcs(ids(ta, m), ids(tb, m))
  let same = 0
  for (const [x] of pairs) same += ta[x].length
  if (same < 0.4 * Math.max(a.length, b.length)) return null
  const runs = (t, keep) => {
    const out = []
    t.forEach((s, i) => { const c = keep.has(i) ? 0 : 1, l = out[out.length - 1]; if (l && l[0] === c) l[1] += s; else out.push([c, s]) })
    // a lone space between two changes reads as part of them
    for (let i = out.length - 2; i > 0; i--) if (!out[i][0] && out[i - 1][0] && out[i + 1][0] && /^\s+$/.test(out[i][1])) out.splice(i - 1, 3, [1, out[i - 1][1] + out[i][1] + out[i + 1][1]])
    return out
  }
  return { a: runs(ta, new Set(pairs.map(p => p[0]))), b: runs(tb, new Set(pairs.map(p => p[1]))) }
}

// Line diff from `oldT` to `newT`: rows {t: '=' | '-' | '+', text, w?}; eol / nl flag line-ending-only changes.
export function diffText(oldT, newT) {
  const na = oldT.replace(/\r\n/g, '\n'), nb = newT.replace(/\r\n/g, '\n'), A = split(na), B = split(nb), map = new Map()
  const rows = []
  let i = 0, j = 0
  const gap = (ie, je) => {
    const del = [], ins = []
    for (; i < ie; i++) del.push({ t: '-', text: A[i] })
    for (; j < je; j++) ins.push({ t: '+', text: B[j] })
    for (let k = 0; k < Math.min(del.length, ins.length); k++) {
      const w = diffWords(del[k].text, ins[k].text)
      if (w) del[k].w = w.a, ins[k].w = w.b
    }
    rows.push(...del, ...ins)
  }
  for (const [x, y] of lcs(ids(A, map), ids(B, map))) { gap(x, y); rows.push({ t: '=', text: A[x] }); i++; j++ }
  gap(A.length, B.length)
  const crlf = s => s.includes('\r\n')
  return { rows, changed: rows.some(r => r.t !== '='), eol: crlf(oldT) !== crlf(newT), nl: na.endsWith('\n') !== nb.endsWith('\n') }
}

// Unchanged runs longer than 2c+1 lines fold to {skip: rows}, keeping c lines of context around changes.
export function collapse(rows, c = 3) {
  const out = []
  for (let i = 0; i < rows.length;) {
    if (rows[i].t !== '=') { out.push(rows[i++]); continue }
    let e = i
    while (e < rows.length && rows[e].t === '=') e++
    const lo = i ? i + c : i, hi = e < rows.length ? e - c : e
    if (hi - lo > 1) out.push(...rows.slice(i, lo), { skip: rows.slice(lo, hi) }, ...rows.slice(hi, e))
    else out.push(...rows.slice(i, e))
    i = e
  }
  return out
}

// ---------- panel ----------
let P = null
const PAGE = 60
const bytes = s => new TextEncoder().encode(s).length
const day0 = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return +d }
const RTF = typeof Intl !== 'undefined' && new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' })
function rel(t) {
  const s = (Date.now() - t) / 1000
  if (s < 45) return 'just now'
  for (const [u, n] of [['minute', 60], ['hour', 3600], ['day', 86400], ['month', 2629800], ['year', 31557600]].reverse()) if (s >= n || u === 'minute') return RTF.format(-Math.round(s / n), u)
}
function dayName(t) {
  const d = Math.round((day0(Date.now()) - day0(t)) / 864e5), x = new Date(t)
  return d === 0 ? 'Today' : d === 1 ? 'Yesterday' : x.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: x.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })
}
const hm = t => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
const when = t => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })
function delta(n) {
  const a = Math.abs(n), s = a < 1000 ? a + ' B' : (a / 1024).toFixed(a < 10240 ? 1 : 0) + ' KB'
  return n ? (n > 0 ? '+' : '−') + s : 'no change'
}

export const isOpen = () => !!P
export function toggle(ctx) { P ? close() : open(ctx) }
export function close() {
  if (!P) return
  P.viewer?.destroy(); P.io?.disconnect(); P.root.remove()
  const b = P.ctx.btn(); if (b) { b.classList.remove('pressed'); b.setAttribute('aria-expanded', 'false'); b.focus() }
  P = null
}
// The page changed (opened another, closed, reloaded): follow it or close.
export function noteChanged() {
  if (!P) return
  const c = P.ctx.cur()
  if (!c || c.file) return close()
  if (c.path !== P.path) { P.path = c.path; P.cache.clear(); P.sel = null; showPrev(false); load() }
  else load(true)
}
let savedT = 0
export function saved() { if (P) { clearTimeout(savedT); savedT = setTimeout(() => load(true), 400) } }

function open(ctx) {
  const c = ctx.cur(), { el } = ctx
  if (!c || c.file) return
  const x = { ctx, path: c.path, cache: new Map(), sel: null, mode: 'changes', list: [], shown: PAGE, seq: 0, rseq: 0 }
  x.listEl = el('div.hp-list', { role: 'listbox', 'aria-label': 'Versions' })
  x.title = el('div.hp-ptitle')
  x.seg = el('div.hp-seg', { role: 'group', 'aria-label': 'Preview' }, ...[['changes', 'Changes'], ['full', 'Full text']].map(([m, t]) =>
    el('button', { type: 'button', text: t, 'data-m': m, 'aria-pressed': String(m === x.mode), onclick: () => { x.mode = m; syncSeg(); render() } })))
  x.restore = el('button.btn.small.primary', { type: 'button', text: 'Restore', onclick: askRestore })
  x.confirm = el('div.hp-confirm', { hidden: true, role: 'alertdialog', 'aria-label': 'Restore this version?' })
  x.view = el('div.hp-view', { tabindex: '-1' })
  x.prev = el('section.hp-prev', {},
    el('header.hp-phead', {}, el('button.icon-btn.hp-back', { type: 'button', title: 'Back to versions', 'aria-label': 'Back to versions', html: ctx.I.back, onclick: () => showPrev(false) }),
      x.title, el('div.hp-acts', {}, x.seg, x.restore)), x.confirm, x.view)
  x.root = el('aside.hp', { role: 'dialog', 'aria-label': 'Version history' },
    el('header.hp-head', {}, el('h2', { text: 'History' }), el('span.hp-sub'), el('button.icon-btn', { type: 'button', title: 'Close', 'aria-label': 'Close history', html: ctx.I.close, onclick: close })),
    el('div.hp-body', {}, x.listEl, x.prev))
  x.root.addEventListener('keydown', onKey)
  P = x
  ctx.mount().append(x.root)
  const b = ctx.btn(); if (b) { b.classList.add('pressed'); b.setAttribute('aria-expanded', 'true') }
  empty('Pick a version to compare it with the current text.')
  load()
}

function onKey(e) {
  if (e.key === 'Escape') { e.stopPropagation(); if (!P.confirm.hidden) return hideConfirm(); return close() }
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && P.listEl.contains(e.target)) {
    e.preventDefault()
    const vs = P.list.slice(0, P.shown), i = vs.findIndex(v => v.id === P.sel)
    const n = vs[Math.max(0, Math.min(vs.length - 1, i < 0 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1)))]
    if (n) select(n.id, true)
  } else if (e.key === 'Enter' && P.listEl.contains(e.target) && P.sel) { e.preventDefault(); showPrev(true); P.view.focus() }
}

async function load(quiet) {
  const x = P, { el, api } = x.ctx, seq = ++x.seq
  if (!quiet) x.listEl.replaceChildren(el('p.hp-note', { text: 'Loading…' }))
  let list
  try { list = await api('GET', '/api/history?path=' + encodeURIComponent(x.path)) }
  catch (e) { if (P === x && seq === x.seq) x.listEl.replaceChildren(el('p.hp-note', { text: e.status === 403 ? 'History isn’t available here.' : 'Couldn’t load history. ' + e.message })); return }
  if (P !== x || seq !== x.seq) return
  x.list = list || []
  if (x.sel && !x.list.some(v => v.id === x.sel)) { x.sel = null; showPrev(false); empty('Pick a version to compare it with the current text.') }
  drawList()
  if (x.sel && x.mode === 'changes') render()
}

function drawList() {
  const x = P, { el } = x.ctx, vs = x.list.slice(0, x.shown), cur = bytes(x.ctx.text())
  x.root.querySelector('.hp-sub').textContent = x.list.length ? x.list.length + (x.list.length === 1 ? ' version' : ' versions') : ''
  const kids = [el('div.hp-now', {}, el('span.hp-time', { text: 'Current version' }), x.list[0] && el('span.hp-delta', { text: delta(cur - x.list[0].size) }))]
  if (!x.list.length) kids.push(el('p.hp-note', { text: 'No earlier versions yet. Burrow keeps one as you edit, at most every five minutes.' }))
  let last = null
  vs.forEach((v, i) => {
    const t = v.ts, d = dayName(t), older = x.list[i + 1]
    if (d !== last) kids.push(el('h3.hp-day', { text: last = d }))
    const on = v.id === x.sel
    kids.push(el('div.hp-item', { role: 'option', id: 'hv-' + v.id, 'data-id': v.id, 'aria-selected': String(on), tabindex: on || (!x.sel && !i) ? '0' : '-1', onclick: () => { select(v.id); showPrev(true) } },
      el('span.hp-l1', {}, el('span.hp-time', { text: hm(t) }), el('span.hp-rel', { text: rel(t) }),
        el('span.hp-delta' + (older ? (v.size > older.size ? '.up' : v.size < older.size ? '.down' : '') : ''), { text: older ? delta(v.size - older.size) : (v.size < 1000 ? v.size + ' B' : delta(v.size).slice(1)) })),
      el('span.hp-by', { text: v.label || v.by })))
  })
  if (x.list.length > x.shown) {
    const more = el('button.hp-more', { type: 'button', text: 'Show older versions (' + (x.list.length - x.shown) + ')', onclick: () => { x.shown += PAGE; drawList() } })
    kids.push(more)
    x.io?.disconnect()
    if (typeof IntersectionObserver === 'function') { x.io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) more.click() }, { root: x.listEl }); x.io.observe(more) }
  }
  const focused = x.listEl.contains(document.activeElement), st = x.listEl.scrollTop
  x.listEl.replaceChildren(...kids.filter(Boolean))
  x.listEl.scrollTop = st
  if (focused) (x.listEl.querySelector('[tabindex="0"]') || x.listEl).focus()
}

async function select(id, focus) {
  const x = P, v = x.list.find(v => v.id === id)
  if (!v) return
  x.sel = id; hideConfirm()
  for (const n of x.listEl.querySelectorAll('.hp-item')) { const on = n.dataset.id === id; n.setAttribute('aria-selected', String(on)); n.tabIndex = on ? 0 : -1; if (on && focus) { n.focus(); n.scrollIntoView({ block: 'nearest' }) } }
  x.title.replaceChildren(x.ctx.el('strong', { text: when(v.ts) }), x.ctx.el('span', { text: v.label || v.by }))
  render()
}

async function content(id) {
  const x = P
  if (!x.cache.has(id)) x.cache.set(id, x.ctx.api('GET', '/api/history/version?path=' + encodeURIComponent(x.path) + '&id=' + encodeURIComponent(id)).then(r => r.content, e => { x.cache.delete(id); throw e }))
  return x.cache.get(id)
}

function syncSeg() { for (const b of P.seg.children) b.setAttribute('aria-pressed', String(b.dataset.m === P.mode)) }
function showPrev(on) { if (P) P.root.classList.toggle('hp-show', on) }
function empty(msg) { P.viewer?.destroy(); P.viewer = null; P.title.replaceChildren(); P.restore.hidden = true; P.seg.hidden = true; P.view.replaceChildren(P.ctx.el('p.hp-note', { text: msg })) }

async function render() {
  const x = P, { el } = x.ctx, id = x.sel, seq = ++x.rseq
  if (!id) return
  x.seg.hidden = false; x.restore.hidden = false
  let t
  try { t = await content(id) } catch (e) { if (P === x && x.sel === id) x.view.replaceChildren(el('p.hp-note', { text: 'Couldn’t load this version. ' + e.message })); return }
  if (P !== x || x.sel !== id || x.rseq !== seq) return
  const now = x.ctx.text(), same = t === now
  x.restore.disabled = same
  x.restore.title = same ? 'This is the current text' : ''
  x.viewer?.destroy(); x.viewer = null
  if (x.mode === 'full') {
    const host = el('div.hp-doc')
    x.view.replaceChildren(host)
    x.viewer = x.ctx.makeViewer(host)
    x.viewer.load(t)
    return
  }
  const d = diffText(t, now)
  const notes = [d.eol && 'Line endings differ (CRLF / LF).', d.nl && 'The newline at the end of the file differs.'].filter(Boolean).map(s => el('p.hp-note', { text: s }))
  if (!d.changed) return x.view.replaceChildren(el('p.hp-note', { text: same ? 'Same as the current text.' : 'The text is the same as now.' }), ...notes)
  const line = r => el('div.hp-ln.' + (r.t === '-' ? 'del' : r.t === '+' ? 'add' : 'eq'), {},
    el('span.hp-sign', { text: r.t === '=' ? '' : r.t === '-' ? '−' : '+', 'aria-hidden': 'true' }),
    el('span.hp-tx', {}, r.t === '=' ? '' : el('span.sr', { text: r.t === '-' ? 'Removed: ' : 'Added: ' }), r.w ? r.w.map(([c, s]) => c ? el('mark', { text: s }) : s) : r.text || '​'))
  const items = collapse(d.rows).map(r => r.skip
    ? el('button.hp-skip', { type: 'button', text: 'Show ' + r.skip.length + ' unchanged ' + (r.skip.length === 1 ? 'line' : 'lines'), onclick: e => e.currentTarget.replaceWith(...r.skip.map(line)) })
    : line(r))
  x.view.replaceChildren(el('p.hp-legend', {}, 'From this version to now: ', el('span.del', { text: 'removed since' }), ' · ', el('span.add', { text: 'added since' })), ...notes, el('div.hp-diff', {}, items))
}

function askRestore() {
  const x = P, { el } = x.ctx, v = x.list.find(v => v.id === x.sel)
  if (!v) return
  const go = el('button.btn.small.primary', { type: 'button', text: 'Restore', onclick: () => doRestore(v, go) })
  x.confirm.replaceChildren(el('p', { text: 'Replace the page with the version from ' + when(v.ts) + '? The current text is kept in history, so you can undo this.' }),
    el('div.hp-cbtns', {}, el('button.btn.small', { type: 'button', text: 'Cancel', onclick: hideConfirm }), go))
  x.confirm.hidden = false; x.restore.disabled = true
  go.focus()
}
function hideConfirm() { if (P && !P.confirm.hidden) { P.confirm.hidden = true; P.restore.disabled = false; P.restore.focus() } }

async function doRestore(v, btn) {
  const x = P, { ctx } = x
  btn.disabled = true; btn.textContent = 'Restoring…'
  try {
    await ctx.flush()
    const c = ctx.cur()
    if (!c || c.path !== x.path) return
    await ctx.api('POST', '/api/history/restore', { path: x.path, id: v.id, version: c.version })
    await ctx.reload()
    ctx.toast('Restored version from ' + when(v.ts))
    if (P !== x) return
    x.confirm.hidden = true; x.sel = null; showPrev(false)
    empty('Restored. The text from before is now the newest version in the list.')
    load(true)
  } catch (e) {
    ctx.toastErr(e, e.status === 409 ? 'This page changed in the meantime. Check the latest text and try again.' : 'Couldn’t restore: ' + e.message)
    if (e.status === 409) ctx.reload()
    if (P === x) { btn.disabled = false; btn.textContent = 'Restore' }
  }
}
