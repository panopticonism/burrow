// Quick switcher (⌘P / ⌘O): jump to a note, file or folder by fuzzy name.
// Lazy-loaded (and preloaded on idle) by app.js, which passes its helpers as
// `ctx`. Everything runs over the tree the app already holds: no network on open.

import { coarse } from './touch.js'

// ---------- fuzzy scorer (pure; tests/switcher.test.mjs) ----------
// One folded char per UTF-16 unit, so match indices line up with the original.
const FOLD = { æ: 'a', ø: 'o', å: 'a', ß: 's', œ: 'o', đ: 'd', ł: 'l', þ: 't' }
export function fold(s) {
  let o = ''
  for (const ch of s) {
    const l = ch.toLowerCase(), f = FOLD[l] || l.normalize('NFD')[0] || l
    o += ch.length === 2 ? f.padEnd(2, f).slice(0, 2) : f[0]
  }
  return o
}
const SEP = /[\s_\-.\/\\()[\],:+&]/
const isUp = c => c !== c.toLowerCase() && c === c.toUpperCase()
const isDigit = c => c >= '0' && c <= '9'
function bonus(s, i) {
  if (i === 0) return 10
  const p = s[i - 1], c = s[i]
  if (SEP.test(p)) return 8
  if (isUp(c) && !isUp(p)) return 7
  if (isDigit(c) !== isDigit(p)) return 4
  return 0
}
const MATCH = 16, RUN = 12, GAP_OPEN = 3, GAP_EXT = 0.2, LEAD = 0.1

// Best-scoring subsequence of `q` in `text`: {score, idx: [matched indices]}
// or null. Contiguous runs, word starts and camelCase humps score higher;
// gaps and a late start cost a little.
export function fuzzy(q, text) {
  const qs = fold(q.replace(/\s+/g, '')), ts = fold(text), m = qs.length, n = ts.length
  if (!m || m > n) return null
  // quick reject: plain subsequence
  for (let i = 0, j = 0; ; i++) { if (j === m) break; if (i === n) return null; if (ts[i] === qs[j]) j++ }
  const NEG = -1e9, S = [], B = []
  for (let j = 0; j < m; j++) {
    const row = new Float64Array(n).fill(NEG), back = new Int32Array(n).fill(-1), prev = S[j - 1]
    let g = NEG, gk = -1 // max over k <= i-2 of prev[k] + GAP_EXT*k
    for (let i = j; i < n; i++) {
      if (j > 0 && i >= 2 && prev[i - 2] > NEG && prev[i - 2] + GAP_EXT * (i - 2) > g) { g = prev[i - 2] + GAP_EXT * (i - 2); gk = i - 2 }
      if (ts[i] !== qs[j]) continue
      const own = MATCH + bonus(text, i)
      if (j === 0) { row[i] = own - Math.min(3, LEAD * i); continue }
      const run = prev[i - 1] > NEG ? prev[i - 1] + RUN : NEG
      const gap = g > NEG ? g - GAP_OPEN - GAP_EXT * (i - 1) : NEG
      if (run >= gap && run > NEG) { row[i] = run + own; back[i] = i - 1 }
      else if (gap > NEG) { row[i] = gap + own; back[i] = gk }
    }
    S.push(row); B.push(back)
  }
  let best = NEG, at = -1
  for (let i = 0; i < n; i++) if (S[m - 1][i] > best) { best = S[m - 1][i]; at = i }
  if (at < 0) return null
  const idx = new Array(m)
  for (let j = m - 1; j >= 0; j--) { idx[j] = at; at = B[j][at] }
  return { score: best, idx }
}

// `fq` appears in `ft` (the folded `t`) starting at a word.
function wordAt(t, ft, fq) {
  for (let i = ft.indexOf(fq); i >= 0; i = ft.indexOf(fq, i + 1)) if (bonus(t, i) >= 7) return true
  return false
}

// Items: {title, path, kind: 'note'|'file'|'dir', parent}. `path` is what the
// path match runs on (notes without .md). Returns the matches best first:
// {item, score, on: 'title'|'path', idx}.
export function rank(q, items, limit = 50) {
  const fq = fold(q.trim()).replace(/\s+/g, ' '), out = []
  if (!fq) return out
  for (const it of items) {
    const ft = fold(it.title)
    let r = null
    const t = fuzzy(q, it.title)
    if (t) {
      let s = t.score + 40
      if (ft === fq) s += 200
      else if (ft.startsWith(fq)) s += 60
      else if (wordAt(it.title, ft, fq)) s += 25
      r = { item: it, score: s, on: 'title', idx: t.idx }
    }
    const p = it.parent ? fuzzy(q, it.path) : null
    if (p) {
      const bstart = it.path.length - it.title.length
      const s = p.score + 3 * p.idx.filter(i => i >= bstart).length
      if (!r || s > r.score) r = { item: it, score: s, on: 'path', idx: p.idx }
    }
    if (!r) continue
    r.score -= 0.02 * it.path.length + (it.kind === 'dir' ? 6 : it.kind === 'file' ? 3 : 0)
    out.push(r)
  }
  out.sort((a, b) => b.score - a.score || a.item.path.length - b.item.path.length || a.item.path.localeCompare(b.item.path))
  return out.slice(0, limit)
}

// ---------- overlay ----------
let X = null

export const isOpen = () => !!X
export function close(restore = true) {
  if (!X) return
  const x = X; X = null
  x.dlg.close(); x.dlg.remove()
  if (restore) x.restore()
}

// Where focus was, to put it back on Esc (the editor caret included).
function focusKeeper() {
  const a = document.activeElement, s = getSelection(), r = s.rangeCount ? s.getRangeAt(0).cloneRange() : null
  return () => {
    if (!a || !a.isConnected || a === document.body) return
    a.focus({ preventScroll: true })
    if (r && a.isContentEditable && a.contains(r.startContainer)) { const s2 = getSelection(); s2.removeAllRanges(); s2.addRange(r) }
  }
}

function itemsFrom(ctx) {
  const out = []
  for (const n of ctx.nodes().values()) {
    const b = n.path.slice(n.path.lastIndexOf('/') + 1), parent = n.path.includes('/') ? n.path.slice(0, n.path.lastIndexOf('/')) : ''
    const note = !n.dir && /\.md$/i.test(n.path), title = note ? b.replace(/\.md$/i, '') : b
    out.push({ node: n, title, parent, kind: n.dir ? 'dir' : note ? 'note' : 'file', path: parent ? parent + '/' + title : title })
  }
  return out
}

// Text with the chars at `idx` (offsets into `s`, from `off`) in <mark>.
function marked(ctx, s, idx, off = 0) {
  const set = new Set(idx.map(i => i - off).filter(i => i >= 0 && i < s.length)), out = []
  let i = 0
  while (i < s.length) {
    const on = set.has(i); let j = i + 1
    while (j < s.length && set.has(j) === on) j++
    out.push(on ? ctx.el('mark', { text: s.slice(i, j) }) : s.slice(i, j))
    i = j
  }
  return out
}

export function open(ctx, query = '') {
  if (X) { if (!coarse()) { X.input.focus(); X.input.select() } return }
  const { el, I } = ctx
  const restore = focusKeeper()
  const input = el('input.sw-input', {
    type: 'text', placeholder: 'Jump to a note, file or folder', 'aria-label': 'Find a note', autocomplete: 'off', spellcheck: 'false',
    role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'sw-list', 'aria-autocomplete': 'list', value: query,
  })
  const list = el('div.sw-list', { id: 'sw-list', role: 'listbox', 'aria-label': 'Matches' })
  const canCreate = ctx.canCreate()
  const k = (keys, text) => el('span.sw-hint', {}, ...keys.map(t => el('kbd', { text: t })), text)
  const foot = el('footer.sw-foot', { 'aria-hidden': 'true' },
    k(['↑', '↓'], 'Move'), k(['↵'], 'Open'), canCreate && k(['⇧', '↵'], 'Create'), el('span.grow'), k(['esc'], 'Close'))
  const dlg = el('dialog.sw', { 'aria-label': 'Quick switcher' },
    el('div.sw-head', {}, el('span.sw-ico', { html: I.search }), input), list, foot)
  const x = X = { dlg, input, list, restore, rows: [], sel: 0, items: itemsFrom(ctx), mx: -1, my: -1 }
  // pages shared with you from connected Burrows, once they're in (asked over the network)
  if (ctx.remotePages) ctx.remotePages().then(ps => {
    if (X !== x || !ps.length) return
    for (const p of ps) {
      const b = p.path.slice(p.path.lastIndexOf('/') + 1), note = !p.dir && /\.md$/i.test(p.path), title = note ? b.replace(/\.md$/i, '') : b
      const where = p.parent ? p.from + ' · ' + p.parent : p.from
      x.items.push({ node: { path: p.path, dir: p.dir }, title, parent: where, kind: p.dir ? 'dir' : note ? 'note' : 'file', path: where + '/' + title, remote: { id: p.id, path: p.path } })
    }
    if (input.value.trim()) draw()
  })

  function row(o, i) {
    const r = el('div.sw-item' + (o.cls ? '.' + o.cls : ''), { role: 'option', id: 'sw-o' + i, 'aria-selected': 'false' },
      el('span.sw-ico', { html: o.icon }), el('span.sw-title', {}, o.title), o.side && el('span.sw-path', {}, el('bdi', {}, o.side)), o.kbd && el('kbd.sw-kbd', { text: o.kbd }))
    r.addEventListener('mousemove', e => {
      // only a real pointer move changes the selection, not a list drawn under a resting cursor
      if (e.clientX === x.mx && e.clientY === x.my) return
      x.mx = e.clientX; x.my = e.clientY
      if (x.sel !== i) select(i, false)
    })
    r.addEventListener('mousedown', e => e.preventDefault())
    r.addEventListener('click', e => run(i, e.shiftKey))
    return r
  }
  function entry(it, idx, on) {
    const n = it.node, t = it.title
    let title = [t], side = it.parent ? [it.parent] : null
    if (idx && on === 'title') title = marked(ctx, t, idx)
    else if (idx && on === 'path') { title = marked(ctx, t, idx, it.path.length - t.length); side = marked(ctx, it.parent, idx) }
    return { icon: ctx.nodeIcon(n), title, side, cls: it.kind, node: n, remote: it.remote }
  }
  function draw() {
    const q = input.value.trim(), opts = []
    if (!q) {
      const cur = ctx.cur(), seen = new Set()
      for (const p of ctx.recent()) {
        const n = ctx.nodes().get(p)
        if (!n || n.dir || seen.has(p) || (cur && cur.path === p)) continue
        seen.add(p)
        const it = x.items.find(i => i.node === n)
        if (it) opts.push(entry(it))
      }
    } else {
      for (const r of rank(q, x.items, 60)) opts.push(entry(r.item, r.idx, r.on))
      const exact = x.items.some(i => i.kind === 'note' && i.title.toLowerCase() === q.toLowerCase() && i.parent === ctx.dir())
      if (canCreate && !exact) opts.push({ icon: I.plus, title: ['Create “', el('strong', { text: q }), '”'], side: ctx.dir() ? ['in ', ctx.dir()] : null, kbd: ctx.isMac ? '⇧↵' : 'Shift+↵', create: true, cls: 'act' })
      opts.push({ icon: I.search, title: ['Search in all notes for “', el('strong', { text: q }), '”'], kbd: ctx.isMac ? '⌘⇧F' : 'Ctrl+Shift+F', search: true, cls: 'act' })
    }
    x.opts = opts
    x.rows = opts.map(row)
    const nodes = []
    if (!q) nodes.push(el('div.sw-group', { role: 'presentation', text: x.rows.length ? 'Recently opened' : 'Nothing opened yet. Type to find a note.' }))
    else if (!opts.some(o => o.node)) nodes.push(el('div.sw-group.none', { role: 'presentation', text: 'No names match. Try the full search for text inside notes.' }))
    list.replaceChildren(...nodes, ...x.rows)
    select(0, true)
  }
  function select(i, scroll) {
    if (!x.rows.length) { input.removeAttribute('aria-activedescendant'); return }
    x.sel = (i + x.rows.length) % x.rows.length
    x.rows.forEach((r, j) => r.setAttribute('aria-selected', String(j === x.sel)))
    input.setAttribute('aria-activedescendant', x.rows[x.sel].id)
    if (scroll) x.rows[x.sel].scrollIntoView({ block: 'nearest' })
  }
  function run(i, shift) {
    const o = x.opts[i], q = input.value.trim()
    if (shift && canCreate && q) { close(false); return ctx.create(q) }
    if (!o) return
    if (o.search) { close(false); return ctx.search(q) }
    if (o.create) { close(false); return ctx.create(q) }
    close(false)
    if (o.remote) return ctx.openRemote(o.remote.id, o.remote.path)
    ctx.go(o.node)
  }

  input.addEventListener('input', draw)
  dlg.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); select(x.sel + 1, true) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); select(x.sel - 1, true) }
    else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); run(x.sel, e.shiftKey) }
    else if (e.key === 'Escape') { e.preventDefault(); close() }
    else if (e.key === 'Tab') e.preventDefault()
  })
  dlg.addEventListener('cancel', e => { e.preventDefault(); close() })
  dlg.addEventListener('mousedown', e => { if (e.target === dlg) close() })
  document.body.append(dlg)
  dlg.showModal()
  if (coarse() && document.activeElement === input) input.blur() // showModal() focuses it: no keyboard until it's tapped
  draw()
  if (!coarse()) { input.focus(); input.select() }
}
