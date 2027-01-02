// Full search (⌘⇧F): every note's text, with the query syntax the server
// parses (words, "phrases", -exclude, in:Folder, tag:x, key:value). Lazy-loaded
// (and preloaded on idle) by app.js, which passes its helpers as `ctx`.
// Note text only ever reaches the DOM as text nodes.

import { coarse } from './touch.js'
import { svgIcon } from './icons.js'

// ---------- query tokens (pure) ----------
// The query string is the single source of truth: filter pickers append
// tokens to it, and the chips are parsed back out of it.
const unq = v => (v.startsWith('"') ? v.slice(1, v.endsWith('"') && v.length > 1 ? -1 : undefined) : v)
const NOT_PROPS = new Set(['http', 'https', 'mailto'])
function classify(t) {
  const neg = t.startsWith('-') && t.length > 1, body = neg ? t.slice(1) : t
  const m = /^([A-Za-z_][\w-]*):([\s\S]*)$/.exec(body)
  if (m) {
    const key = m[1].toLowerCase(), value = unq(m[2])
    if (key === 'in') return { kind: 'in', neg, value }
    if (key === 'tag') return { kind: 'tag', neg, value: value.replace(/^#/, '') }
    if (!NOT_PROPS.has(key)) return { kind: 'prop', neg, key: m[1], value }
  }
  if (neg) return { kind: 'not', value: unq(body) }
  return { kind: 'word', value: unq(t) }
}
// [{start, end, text, kind: word|not|in|tag|prop, value, key?}]
export function tokens(q) {
  const out = []
  let i = 0
  while (i < q.length) {
    if (/\s/.test(q[i])) { i++; continue }
    const start = i
    let quoted = false
    while (i < q.length && (quoted || !/\s/.test(q[i]))) { if (q[i] === '"') quoted = !quoted; i++ }
    const text = q.slice(start, i)
    out.push({ start, end: i, text, ...classify(text) })
  }
  return out
}
export const quoteVal = v => (/[\s"]/.test(v) || !v ? '"' + v.replace(/"/g, '') + '"' : v)
export const withToken = (q, tok) => (q.trim() ? q.trim() + ' ' : '') + tok + ' '
export const withoutToken = (q, t) => (q.slice(0, t.start) + q.slice(t.end)).replace(/\s{2,}/g, ' ').trim()

// ---------- overlay ----------
let X = null
const mem = { q: '', scroll: 0 } // reopened in the same session: same query and scroll
const ARROW = svgIcon('<path d="M2.5 4.5 6 8l3.5-3.5"/>', { stroke: 1.5, box: 12 })
const TAG = svgIcon('<path d="M6.25 2.25 5 13.75M11 2.25 9.75 13.75M2.75 5.75h11M2.25 10.25h11"/>')
const PROP = svgIcon('<path d="M2.75 4.5h4M2.75 8h4M2.75 11.5h4"/><path d="M9.25 4.5h4M9.25 8h4M9.25 11.5h2.5"/>')
const EXAMPLES = [
  ['"quick switcher"', 'These words, in this order'],
  ['-draft', 'Leave out notes with this word'],
  ['in:"Search demo"', 'Only this folder and its subfolders'],
  ['tag:project/burrow', 'Tagged, in properties or as #tag'],
  ['status:done', 'A property with this value'],
  ['owner:', 'Notes that have this property'],
]

export const isOpen = () => !!X
export function close(restore = true) {
  if (!X) return
  const x = X; X = null
  clearTimeout(x.timer); clearTimeout(x.spin)
  mem.q = x.input.value; mem.scroll = x.body.scrollTop
  x.closePick()
  x.dlg.close(); x.dlg.remove()
  if (restore) x.restore()
}

function focusKeeper() {
  const a = document.activeElement, s = getSelection(), r = s.rangeCount ? s.getRangeAt(0).cloneRange() : null
  return () => {
    if (!a || !a.isConnected || a === document.body) return
    a.focus({ preventScroll: true })
    if (r && a.isContentEditable && a.contains(r.startContainer)) { const s2 = getSelection(); s2.removeAllRanges(); s2.addRange(r) }
  }
}

// `s` with the half-open UTF-16 `ranges` in <mark>.
function marked(el, s, ranges) {
  const out = []
  let at = 0
  for (const [a, b] of Array.isArray(ranges) ? ranges.filter(r => Array.isArray(r) && Number.isInteger(r[0]) && Number.isInteger(r[1])) : []) {
    if (a < at || b <= a || a >= s.length) continue
    if (a > at) out.push(s.slice(at, a))
    out.push(el('mark', { text: s.slice(a, Math.min(b, s.length)) }))
    at = Math.min(b, s.length)
  }
  if (at < s.length) out.push(s.slice(at))
  return out
}

export function open(ctx, query) {
  if (X) {
    if (query != null) { X.input.value = query; X.run() }
    if (!coarse()) X.input.focus(); return
  }
  const { el, I } = ctx
  const restore = focusKeeper()
  const input = el('input.sx-input', {
    type: 'text', placeholder: 'Search all notes', 'aria-label': 'Search all notes', autocomplete: 'off', spellcheck: 'false',
    role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'sx-list', 'aria-autocomplete': 'list', enterkeyhint: 'search',
    value: query ?? mem.q,
  })
  const closeBtn = el('button.icon-btn.sx-close', { type: 'button', title: 'Close', 'aria-label': 'Close search', html: I.close, onclick: () => close() })
  const fbtn = (icon, text, fn) => el('button.sx-fbtn', { type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', onclick: e => fn(e.currentTarget) },
    el('span.sx-fico', { html: icon }), text, el('span.sx-chev', { html: ARROW }))
  const chips = el('div.sx-chips', { 'aria-label': 'Active filters' })
  const filters = el('div.sx-filters', {},
    fbtn(I.folder, 'Folder', pickFolder), fbtn(TAG, 'Tag', pickTag), fbtn(PROP, 'Property', pickProp), chips)
  const list = el('div.sx-list', { id: 'sx-list', role: 'listbox', 'aria-label': 'Results' })
  const extra = el('div') // below the results: the syntax examples
  const body = el('div.sx-body', {}, list, extra)
  const k = (keys, text) => el('span.sw-hint', {}, ...keys.map(t => el('kbd', { text: t })), text)
  const foot = el('footer.sx-foot', { 'aria-hidden': 'true' }, k(['↑', '↓'], 'Move'), k(['↵'], 'Open'), el('span.grow'), el('span.sx-took'), k(['esc'], 'Close'))
  const dlg = el('dialog.sx', { 'aria-label': 'Search' },
    el('div.sx-top', {}, el('div.sx-head', {}, el('span.sx-ico', { html: I.search }), input, closeBtn), filters),
    el('div.sx-bar', { 'aria-hidden': 'true' }), body, foot)
  const x = X = { dlg, input, body, restore, items: [], sel: -1, seq: 0, timer: 0, spin: 0, pick: null, mx: -1, my: -1, closePick, run, firstScroll: query == null ? mem.scroll : 0 }
  x.facets = ctx.api('GET', '/api/search/facets').catch(() => null)

  // ----- results -----
  function item(node, open) {
    const i = x.items.length
    node.id = 'sx-o' + i
    node.setAttribute('role', 'option'); node.setAttribute('aria-selected', 'false')
    node.addEventListener('mousemove', e => {
      if (e.clientX === x.mx && e.clientY === x.my) return
      x.mx = e.clientX; x.my = e.clientY
      if (x.sel !== i) select(i, false)
    })
    node.addEventListener('mousedown', e => e.preventDefault())
    node.addEventListener('click', open)
    x.items.push({ node, open })
    return node
  }
  function select(i, scroll) {
    if (!x.items.length) { x.sel = -1; input.removeAttribute('aria-activedescendant'); return }
    x.sel = (i + x.items.length) % x.items.length
    x.items.forEach((it, j) => it.node.setAttribute('aria-selected', String(j === x.sel)))
    input.setAttribute('aria-activedescendant', x.items[x.sel].node.id)
    if (scroll) {
      const n = x.items[x.sel].node, g = n.closest('.sx-res')
      // keep the note's title in view while moving through its lines
      ;(g && g.offsetHeight < body.clientHeight ? g : n).scrollIntoView({ block: 'nearest' })
      if (x.sel === 0) body.scrollTop = 0
    }
  }
  function remember(q) {
    q = q.trim(); if (!q) return
    ctx.lsSet('searches', [q, ...ctx.lsGet('searches', []).filter(s => s !== q)].slice(0, 10))
  }
  function go(path, at) {
    remember(input.value)
    close(false)
    ctx.openAt(path, at)
  }
  function drawResults(q, r) {
    const res = Array.isArray(r.results) ? r.results : []
    x.items = []
    const out = []
    const total = r.total ?? res.length
    if (res.length) {
      out.push(el('div.sx-count', { role: 'presentation' },
        el('span', { text: `${total} note${total === 1 ? '' : 's'}` }),
        res.length < total && el('span.sx-faint', { text: ` · showing the best ${res.length}` })))
    }
    for (const h of res) {
      const parent = h.path.includes('/') ? h.path.slice(0, h.path.lastIndexOf('/')) : ''
      const title = h.title || h.path.slice(h.path.lastIndexOf('/') + 1).replace(/\.md$/i, '')
      const tags = Array.isArray(h.tags) ? h.tags : []
      const g = el('div.sx-res', { role: 'group', 'aria-label': title })
      g.append(item(el('div.sx-item.sx-title', {},
        el('span.sx-ico', { html: I.page }),
        el('span.sx-name', {}, marked(el, title, h.titleRanges)),
        parent && el('span.sx-path', { text: parent }),
        tags.length > 0 && el('span.sx-tags', {}, tags.slice(0, 2).map(t => el('span.sx-tag', { text: '#' + t, title: '#' + t })), tags.length > 2 && el('span.sx-tag.more', { text: '+' + (tags.length - 2), title: tags.slice(2).map(t => '#' + t).join(' ') }))),
      () => go(h.path, null)))
      for (const m of h.matches || []) {
        g.append(item(el('div.sx-item.sx-line', {}, el('span.sx-snip', {}, marked(el, m.text || '', m.ranges))), () => go(h.path, { line: m.line, text: m.text })))
      }
      const more = (h.count || 0) - (h.matches || []).length
      if (more > 0 && (h.matches || []).length) g.append(el('div.sx-more', { text: `+${more} more match${more === 1 ? '' : 'es'}` }))
      out.push(g)
    }
    if (!res.length) {
      const fl = tokens(q).some(t => t.kind !== 'word')
      out.push(el('div.sx-none', {},
        el('p.sx-none-title', {}, 'No notes match ', el('strong', { text: '“' + q + '”' })),
        el('p.sx-faint', { text: fl ? 'Check the spelling, or remove a filter.' : 'Check the spelling, or try fewer words.' })))
    }
    list.replaceChildren(...out)
    foot.querySelector('.sx-took').textContent = r.tookMs != null ? (r.tookMs < 1 ? 'under 1 ms' : `${r.tookMs} ms`) : ''
    select(0, false)
    if (x.firstScroll) { body.scrollTop = x.firstScroll; x.firstScroll = 0 } else body.scrollTop = 0
  }
  function drawEmpty() {
    x.items = []
    const recent = ctx.lsGet('searches', []).slice(0, 5)
    const ex = el('div.sx-help', {}, ...EXAMPLES.map(([t, d]) => el('div.sx-ex', {},
      el('button.sx-chip.code', { type: 'button', text: t, onclick: () => { input.value = withToken(input.value, t); if (!coarse()) input.focus(); run() } }),
      el('span', { text: d }))))
    const rec = recent.length > 0 && el('section.sx-sec', {},
      el('h3', { text: 'Recent searches', role: 'presentation' }),
      ...recent.map(q => item(el('div.sx-item.sx-recent', {}, el('span.sx-ico', { html: I.clock }), el('span.sx-name', { text: q })), () => { input.value = q + ' '; if (!coarse()) input.focus(); run() })))
    list.replaceChildren(...[rec].filter(Boolean))
    extra.replaceChildren(el('section.sx-sec', {}, el('h3', { text: 'Search syntax' }), ex))
    foot.querySelector('.sx-took').textContent = ''
    select(0, false)
    if (!recent.length) { x.sel = -1; input.removeAttribute('aria-activedescendant') }
  }
  function drawError(e) {
    x.items = []
    list.replaceChildren(el('div.sx-none', {},
      el('p.sx-none-title', { text: 'Search didn’t work' }),
      el('p.sx-faint', { text: (e && e.message ? e.message + '. ' : '') + 'Check your connection, then try again.' }),
      el('button.btn.small', { type: 'button', text: 'Try again', onclick: () => run() })))
  }
  function loading(on) {
    clearTimeout(x.spin)
    // only show it when a search is slow: no flash on every keystroke
    if (on) x.spin = setTimeout(() => dlg.classList.add('loading'), 160)
    else dlg.classList.remove('loading')
  }
  async function run() {
    clearTimeout(x.timer); x.dirty = false
    drawChips()
    const q = input.value.trim(), seq = ++x.seq
    dlg.classList.toggle('idle', !q)
    if (!q) { loading(false); drawEmpty(); return }
    extra.replaceChildren()
    loading(true)
    let r
    try { r = await ctx.api('GET', '/api/search?q=' + encodeURIComponent(q) + '&limit=50') }
    catch (e) { if (seq === x.seq && X === x) { loading(false); drawError(e) } return }
    if (seq !== x.seq || X !== x) return
    loading(false)
    drawResults(q, r || {})
    // then what's shared with you from connected Burrows (slower: asked over the network)
    if (ctx.remoteSearch) ctx.remoteSearch(q).then(gs => { if (seq === x.seq && X === x && Array.isArray(gs) && gs.length) drawRemote(gs) })
  }
  function drawRemote(gs) {
    list.querySelector('.sx-none')?.remove()
    for (const g of gs) {
      const res = (Array.isArray(g.results) ? g.results : []).filter(h => typeof h?.path === 'string' && (h.title == null || typeof h.title === 'string'))
      list.append(el('div.sx-count.sx-remote', { role: 'presentation' }, el('span', { text: 'From ' + (g.from || 'another Burrow') }), g.name && el('span.sx-faint', { text: ' · ' + g.name })))
      for (const h of res) {
        const parent = h.path.includes('/') ? h.path.slice(0, h.path.lastIndexOf('/')) : ''
        const title = h.title || h.path.slice(h.path.lastIndexOf('/') + 1).replace(/\.md$/i, '')
        const go = () => { remember(input.value); close(false); ctx.openRemote(g.id, h.path) }
        const grp = el('div.sx-res', { role: 'group', 'aria-label': title })
        grp.append(item(el('div.sx-item.sx-title', {}, el('span.sx-ico', { html: I.page }), el('span.sx-name', {}, marked(el, title, h.titleRanges)), parent && el('span.sx-path', { text: parent })), go))
        for (const m of (Array.isArray(h.matches) ? h.matches : []).filter(m => typeof m?.text === 'string').slice(0, 2)) grp.append(item(el('div.sx-item.sx-line', {}, el('span.sx-snip', {}, marked(el, m.text || '', m.ranges))), go))
        list.append(grp)
      }
    }
    if (x.sel < 0 && x.items.length) select(0, false)
  }
  function schedule() { clearTimeout(x.timer); x.dirty = true; drawChips(); x.timer = setTimeout(run, 120) }

  // ----- chips -----
  function drawChips() {
    const ts = tokens(input.value).filter(t => t.kind !== 'word')
    chips.replaceChildren(...ts.map(t => {
      const what = t.kind === 'in' ? t.value || 'All notes'
        : t.kind === 'tag' ? (t.value ? '#' + t.value : 'any tag')
        : t.kind === 'prop' ? (t.value ? t.key + ': ' + t.value : t.key)
        : '“' + t.value + '”'
      const text = t.kind === 'not' ? 'not ' + what
        : t.neg ? (t.kind === 'in' ? 'not in ' : t.kind === 'prop' && !t.value ? 'no ' : 'not ') + what
        : t.kind === 'prop' && !t.value ? 'has ' + what : t.kind === 'tag' && !t.value ? 'has a tag' : what
      const icon = t.kind === 'in' ? I.folder : t.kind === 'tag' ? TAG : t.kind === 'prop' ? PROP : null
      return el('span.sx-chip.' + t.kind + (t.neg ? '.not' : ''), {},
        icon && el('span.sx-fico', { html: icon }), el('span.sx-chip-t', { text }),
        el('button.sx-chip-x', { type: 'button', 'aria-label': 'Remove filter ' + text, title: 'Remove', html: I.close, onclick: () => {
          input.value = withoutToken(input.value, t)
          input.value = input.value ? input.value + ' ' : ''
          if (!coarse()) input.focus(); run()
        } }))
    }))
    chips.hidden = !ts.length
  }

  // ----- filter pickers (our menu style; the list lives in the dialog) -----
  function closePick(focus) {
    if (!x.pick) return
    const p = x.pick; x.pick = null
    try { p.menu.hidePopover?.() } catch {}
    p.menu.remove(); p.anchor.setAttribute('aria-expanded', 'false'); p.anchor.classList.remove('pressed')
    if (focus && !coarse()) input.focus()
  }
  // load: a function returning (a promise of) [{label, count?, icon?, pick | sub}]
  async function picker(anchor, title, load, opt = {}) {
    if (x.pick && x.pick.anchor === anchor && !opt.replace) return closePick(true)
    closePick()
    const filter = el('input.sx-pick-filter', { type: 'text', placeholder: 'Filter ' + title.toLowerCase(), 'aria-label': 'Filter ' + title.toLowerCase(), autocomplete: 'off', spellcheck: 'false' })
    const box = el('div.sx-pick-list', { role: 'listbox', 'aria-label': title })
    const menu = el('div.menu.dd-menu.sx-pick', { popover: 'manual', tabindex: '-1' },
      opt.back && el('button.menu-item.sx-pick-back', { type: 'button', tabindex: '-1', onclick: opt.back.go }, el('span', { html: I.back }), el('span', { text: opt.back.label })),
      filter, box)
    const p = x.pick = { menu, anchor, sel: 0, rows: [], vis: [] }
    anchor.setAttribute('aria-expanded', 'true'); anchor.classList.add('pressed')
    dlg.append(menu)
    try { menu.showPopover() } catch {}
    box.replaceChildren(el('p.sx-pick-note', { text: 'Loading…' }))
    place(); if (!coarse()) filter.focus()
    let all
    try { all = await load() } catch { all = null }
    if (x.pick !== p) return
    const mark = (i, scroll) => {
      if (!p.rows.length) return
      p.sel = (i + p.rows.length) % p.rows.length
      p.rows.forEach((r, j) => r.setAttribute('aria-selected', String(j === p.sel)))
      if (scroll) p.rows[p.sel].scrollIntoView({ block: 'nearest' })
    }
    const choose = o => (o.sub ? o.sub() : (closePick(true), o.pick()))
    const draw = () => {
      const f = filter.value.trim().toLowerCase()
      p.vis = (all || []).filter(o => !f || o.label.toLowerCase().includes(f)).slice(0, 200)
      p.rows = p.vis.map((o, i) => {
        const b = el('button.menu-item.sx-pick-item', { type: 'button', role: 'option', tabindex: '-1', 'aria-selected': 'false', onclick: () => choose(o) },
          o.icon && el('span.sx-fico', { html: o.icon }), el('span.sx-pick-t', { text: o.label }),
          o.count != null && el('span.sx-pick-n', { text: String(o.count) }),
          o.sub && el('span.sx-pick-sub', { html: I.chev }))
        b.addEventListener('mousemove', () => mark(i, false))
        b.addEventListener('mousedown', e => e.preventDefault())
        return b
      })
      box.replaceChildren(...(p.rows.length ? p.rows : [el('p.sx-pick-note', { text: all == null ? 'Couldn’t load these. Try again in a moment.' : all.length ? 'Nothing matches.' : opt.empty || 'None in your notes yet.' })]))
      mark(0, false)
    }
    filter.addEventListener('input', draw)
    menu.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') mark(p.sel + 1, true)
      else if (e.key === 'ArrowUp') mark(p.sel - 1, true)
      else if (e.key === 'Enter') { const o = p.vis[p.sel]; if (o) choose(o) }
      else if ((e.key === 'Backspace' && !filter.value || e.key === 'ArrowLeft' && !filter.value) && opt.back) opt.back.go()
      else if (e.key === 'Escape') closePick(true)
      else if (e.key === 'Tab') closePick(true)
      else return
      e.preventDefault(); e.stopPropagation()
    })
    // a short list needs no filter field; focus then sits on the menu itself
    filter.hidden = (all || []).length < 8
    draw(); place()
    if (filter.hidden) menu.focus()
    function place() {
      const r = anchor.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight
      menu.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px'
      menu.style.top = (r.bottom + 4 + h > innerHeight - 8 ? Math.max(8, r.top - h - 4) : r.bottom + 4) + 'px'
    }
  }
  const add = tok => { input.value = withToken(input.value, tok); if (!coarse()) input.focus(); run() }
  function pickFolder(btn) {
    picker(btn, 'Folders', () => [...ctx.nodes().values()].filter(n => n.dir).map(n => n.path).sort((a, b) => a.localeCompare(b))
      .map(p => ({ label: p, icon: I.folder, pick: () => add('in:' + quoteVal(p)) })))
  }
  function pickTag(btn) {
    picker(btn, 'Tags', async () => {
      const f = await x.facets
      if (!f) throw new Error('no facets')
      return (f.tags || []).map(t => ({ label: '#' + t.tag, count: t.count, pick: () => add('tag:' + quoteVal(t.tag)) }))
    })
  }
  function pickProp(btn) {
    const keys = async () => {
      const f = await x.facets
      if (!f) throw new Error('no facets')
      // the syntax only has room for plain keys (key:value)
      return (f.props || []).filter(pr => /^[A-Za-z_][\w-]*$/.test(pr.key) && !/^(in|tags?|https?|mailto)$/i.test(pr.key)).map(pr => ({ label: pr.key, count: pr.count, sub: () => values(pr) }))
    }
    const values = pr => picker(btn, pr.key, () => [
      { label: 'Has “' + pr.key + '”', pick: () => add(pr.key + ':') },
      ...(pr.values || []).map(v => ({ label: String(v.value), count: v.count, pick: () => add(pr.key + ':' + quoteVal(String(v.value))) })),
    ], { replace: true, back: { label: 'All properties', go: () => picker(btn, 'Properties', keys, { replace: true }) } })
    picker(btn, 'Properties', keys)
  }

  // ----- keys -----
  input.addEventListener('input', schedule)
  dlg.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); if (x.pick) closePick(true); else close(); return }
    if (e.target !== input) return
    if (e.key === 'ArrowDown') { e.preventDefault(); select(x.sel + 1, true) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); select(x.sel - 1, true) }
    else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      // typed faster than the debounce: search now, then open the best hit
      if (x.dirty) run().then(() => { const it = X === x && x.items[x.sel]; if (it) it.open() })
      else { const it = x.items[x.sel]; if (it) it.open() }
    }
  })
  dlg.addEventListener('cancel', e => { e.preventDefault(); if (x.pick) closePick(true); else close() })
  dlg.addEventListener('pointerdown', e => {
    if (x.pick && !x.pick.menu.contains(e.target) && !x.pick.anchor.contains(e.target)) closePick()
    if (e.target === dlg) close()
  })
  document.body.append(dlg)
  dlg.showModal()
  if (coarse() && document.activeElement === input) input.blur() // showModal() focuses it: no keyboard until it's tapped
  run()
  if (!coarse()) { input.focus(); if (query == null) input.select() }
  else { const n = input.value.length; input.setSelectionRange(n, n) }
}
