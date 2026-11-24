// scroll an item into view within its own scrolling list, never the page around it
function inList(list, item) {
  const top = item.offsetTop - list.clientTop, bottom = top + item.offsetHeight
  if (top < list.scrollTop) list.scrollTop = top
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
}
// burrow links: hover card, ⌘K / [[ picker, click-to-open. Talks to the editor only through its public API.
const svg = d => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`
const IC = {
  page: svg('M4 1.75h5.25l3 3v9.5H4zM9 1.75V5h3.25'),
  url: svg('M6.75 9.25a2.75 2.75 0 0 0 3.9 0l2-2a2.75 2.75 0 0 0-3.9-3.9l-.6.6M9.25 6.75a2.75 2.75 0 0 0-3.9 0l-2 2a2.75 2.75 0 0 0 3.9 3.9l.6-.6'),
  open: svg('M9.5 2.75h3.75V6.5M13 3 7.5 8.5M11.5 9.5v3.75h-8.75V4.5H6.5'),
  edit: svg('M10.5 2.75l2.75 2.75-7.5 7.5H3v-2.75zM9 4.25 11.75 7'),
  copy: svg('M5.5 5.5h7.75v7.75H5.5zM10.5 5.5V2.75H2.75v7.75H5.5'),
  check: svg('M3.5 8.5l3 3 6-7'),
  unlink: svg('M9.5 4.5l1-1a2.6 2.6 0 0 1 3.7 3.7l-1 1M6.5 11.5l-1 1a2.6 2.6 0 0 1-3.7-3.7l1-1M2.5 2.5l11 11'),
}
const SCHEME = /^([a-z][a-z0-9+.-]*:|\/\/)/i
export const isInternal = h => !!h && !SCHEME.test(h)
// A typed string that looks like a URL -> the href to use, else null.
export function asUrl(q) {
  q = q.trim()
  if (!q || /\s/.test(q)) return null
  if (/^(https?:\/\/\S|mailto:\S)/i.test(q)) return q
  if (/^[^@/]+@[\w-]+(\.[\w-]+)+$/.test(q)) return 'mailto:' + q
  if (/^(www\.|[\w-]+(\.[\w-]+)*\.[a-z]{2,}(:\d+)?([/?#]|$))/i.test(q) && !/\.md$/i.test(q)) return 'https://' + q
  return null
}
const short = (s, n = 40) => (s = s.replace(/^(https?:\/\/|mailto:)/i, '').replace(/\/$/, '')).length > n ? s.slice(0, n * .6) + '…' + s.slice(-n * .4 + 1) : s
function pageTitle(h) {
  const p = h.replace(/[?#].*$/s, '').split('/').filter(Boolean).pop() || h
  try { return decodeURIComponent(p).replace(/\.md$/i, '') } catch { return p }
}

let uid = 0
export function attachLinks(editor, opts = {}) {
  const root = editor.root, id = 'bw-lk-' + ++uid, doc = document
  const mk = (cls, tag = 'div') => { const e = doc.createElement(tag); e.className = cls; return e }
  const card = mk('lk-pop'), pick = mk('lk-pick'), inp = mk('lk-in', 'input'), list = mk('lk-list')
  card.setAttribute('role', 'toolbar'); card.setAttribute('aria-label', 'Link')
  pick.setAttribute('role', 'dialog'); pick.setAttribute('aria-label', 'Add link')
  list.id = id; list.setAttribute('role', 'listbox')
  Object.assign(inp, { type: 'text', spellcheck: false, autocomplete: 'off' })
  for (const [k, v] of [['role', 'combobox'], ['aria-controls', id], ['aria-autocomplete', 'list'], ['aria-expanded', 'true'], ['aria-label', 'Link or page']]) inp.setAttribute(k, v)
  pick.append(inp, list)

  // anchor rect: below this, flipped above when it doesn't fit, clamped to the viewport
  function place(el, r) {
    if (!r) return
    const vv = window.visualViewport, vw = vv ? vv.width : innerWidth, vh = vv ? vv.height : innerHeight, ox = vv ? vv.offsetLeft : 0, oy = vv ? vv.offsetTop : 0
    const w = el.offsetWidth, h = el.offsetHeight, up = r.bottom + 6 + h > oy + vh - 8 && r.top - oy > vh - r.bottom
    el.style.top = Math.max(oy + 8, up ? r.top - 6 - h : r.bottom + 6) + 'px'
    el.style.left = Math.max(ox + 8, Math.min(r.left, ox + vw - w - 8)) + 'px'
  }
  const linkIn = n => { const a = (n?.nodeType === 1 ? n : n?.parentElement)?.closest('a[href], a[data-wikilink]'); return a && root.contains(a) ? a : null }
  // Wikilinks (later step): <a data-wikilink="Target"> or href "wikilink:Target"; routed to opts.navigateWiki.
  const wikiOf = a => a.dataset.wikilink ?? (/^wikilink:/i.test(a.getAttribute('href')) ? decodeURIComponent(a.getAttribute('href').slice(9)) : null)
  function openHref(h, a) {
    const w = a && wikiOf(a)
    if (w != null ? opts.navigateWiki?.(w) : isInternal(h) && opts.navigate?.(h)) return
    if (w == null) window.open(h, '_blank', 'noopener,noreferrer')
  }

  // ---------------------------------------------------------- hover card
  let cur = null, showT = 0, hideT = 0, kbTok = null // cur: the <a> the card is for
  function btn(ic, label, fn) {
    const b = mk('lk-btn', 'button'); b.type = 'button'; b.innerHTML = IC[ic]; b.title = label; b.setAttribute('aria-label', label)
    b.onclick = e => { e.stopPropagation(); fn(b) }; return b
  }
  function show(a) {
    clearTimeout(showT); clearTimeout(hideT)
    if (!a.isConnected || pick.isConnected) return
    cur = a
    const h = a.getAttribute('href'), w = wikiOf(a), int = w != null || isInternal(h), ro = editor.readOnly, dest = mk('lk-dest', 'span')
    dest.innerHTML = int ? IC.page : IC.url; dest.append(w ?? (int ? pageTitle(h) : short(h))); dest.title = w ?? h
    card.replaceChildren(dest, btn('open', 'Open', () => { hide(); openHref(h, a) }))
    // Edit/Remove only where the editor owns the text (blocks, table cells),
    // not on property chips in the front matter panel.
    const inBody = !!a.closest('.bw-t, .bw-cell')
    if (!ro) card.append(
      ...(inBody ? [btn('edit', 'Edit link', () => edit(a))] : []),
      btn('copy', 'Copy link', b => { navigator.clipboard?.writeText(w != null ? `[[${w}]]` : h).then(() => { b.innerHTML = IC.check; b.title = 'Copied'; setTimeout(() => { b.innerHTML = IC.copy; b.title = 'Copy link' }, 1200) }, () => {}) }),
      ...(inBody ? [btn('unlink', 'Remove link', () => { hide(); editor.unlink(a) })] : []))
    doc.body.append(card)
    const rs = a.getClientRects()
    place(card, rs[rs.length - 1] || a.getBoundingClientRect())
  }
  function hide(back) {
    clearTimeout(showT); clearTimeout(hideT)
    const inside = card.contains(doc.activeElement)
    cur = null; card.remove()
    if (inside && back && kbTok) editor.restoreRange(kbTok)
    kbTok = null
  }
  const soon = a => { clearTimeout(showT); showT = setTimeout(() => show(a), 350) }
  const later = () => { clearTimeout(showT); clearTimeout(hideT); hideT = setTimeout(() => !card.contains(doc.activeElement) && hide(), 200) }
  function edit(a) {
    hide()
    const host = a.closest('.bw-cell') || root, t = [...a.childNodes].find(n => n.nodeType === 3) || a, s = getSelection()
    host.focus({ preventScroll: true })
    s.collapse(t, t.nodeType === 3 ? Math.ceil(t.length / 2) : 0)
    openPicker()
  }

  // ---------------------------------------------------------- picker
  let P = null // { tok, rng, had, empty, mode, rows, act, seq, pre }
  function openPicker({ mode } = {}) {
    if (editor.readOnly) return
    const s = getSelection(), n = s.rangeCount && s.anchorNode
    const host = n && (n.nodeType === 1 ? n : n.parentElement)?.closest('.bw-t, .bw-cell')
    if (!host || !root.contains(host)) return
    hide(); close()
    const rng = s.getRangeAt(0).cloneRange(), tok = editor.saveRange(), had = editor.linkAtRange(tok)
    P = { tok, rng, had, empty: s.isCollapsed, mode, act: 0, seq: 0, pre: had ? had.href : '' }
    inp.value = P.pre
    inp.placeholder = mode === 'pages' ? 'Search pages' : 'Paste a link or search pages'
    doc.body.append(pick)
    pos(); inp.focus({ preventScroll: true }); inp.select()
    update()
  }
  function pos() {
    if (!P) return
    const r = P.rng.collapsed || !P.rng.getClientRects().length ? editor.caretRect() || P.rng.getBoundingClientRect() : P.rng.getBoundingClientRect()
    place(pick, r)
  }
  function close(restore) {
    if (!P) return
    const { tok } = P
    P = null; pick.remove()
    if (restore) editor.restoreRange(tok)
  }
  async function update() {
    const q = inp.value.trim(), seq = ++P.seq, rows = [], url = P.mode !== 'pages' && asUrl(q)
    if (url) rows.push({ k: 'url', href: url, name: 'Link to ' + short(url, 60), ic: 'url' })
    let pages = []
    try { pages = (await opts.search?.(q === P.pre ? '' : q)) || [] } catch {}
    if (!P || seq !== P.seq) return
    for (const p of pages.slice(0, 8)) rows.push({ k: 'page', page: p, href: p.href, title: p.title, name: p.title, sub: (p.path || '').replace(/\/?[^/]*$/, ''), ic: 'page' })
    if (P.had) rows.push({ k: 'rm', name: 'Remove link', ic: 'unlink' })
    P.rows = rows; P.act = 0
    list.replaceChildren(...rows.map((r, i) => {
      const o = mk('lk-row' + (r.k === 'rm' ? ' lk-rm' : '')), t = mk('lk-txt', 'span'), nm = mk('lk-name', 'span')
      o.id = id + '-' + i; o.dataset.i = i; o.setAttribute('role', 'option')
      o.innerHTML = IC[r.ic]; nm.textContent = r.name; t.append(nm)
      if (r.sub) { const s = mk('lk-sub', 'span'); s.textContent = r.sub; t.append(s) }
      o.append(t); return o
    }))
    if (!rows.length) { const e = mk('lk-empty'); e.textContent = q ? 'No pages match. Paste a link instead.' : 'No other pages yet. Paste a link.'; list.append(e) }
    setAct(0); pos()
  }
  function setAct(i) {
    const n = P.rows.length
    if (!n) return inp.removeAttribute('aria-activedescendant')
    P.act = (i + n) % n
    for (const o of list.children) o.setAttribute('aria-selected', String(+o.dataset.i === P.act))
    inp.setAttribute('aria-activedescendant', id + '-' + P.act)
    inList(list, list.children[P.act])
  }
  function choose(i) {
    const r = P?.rows[i]
    if (!r) return
    const { tok, empty, had, rng } = P
    close()
    if (r.k === 'rm') { editor.restoreRange(tok); const a = linkIn(getSelection().anchorNode); return a && editor.unlink(a) }
    if (r.k !== 'page') return editor.applyLink(tok, r.href)
    // Page picks are pluggable: opts.makePageLink -> {href, text} (default) or {wikilink, alias}.
    const m = opts.makePageLink?.(r.page, empty ? '' : rng.toString()) || {}
    if (m.wikilink && editor.insertWikilink) return editor.insertWikilink(tok, m.wikilink, m.alias)
    editor.applyLink(tok, m.href || r.href, m.text ?? (empty && !had ? (m.wikilink && m.alias) || r.title : undefined))
  }
  inp.addEventListener('input', () => P && update())
  inp.addEventListener('keydown', e => {
    if (!P || e.isComposing) return
    const k = e.key
    if (k === 'ArrowDown' || k === 'ArrowUp') setAct(P.act + (k === 'ArrowDown' ? 1 : -1))
    else if (k === 'Enter') choose(P.act)
    else if (k === 'Escape') close(true)
    else return
    e.preventDefault(); e.stopPropagation()
  })
  pick.addEventListener('focusout', e => { if (P && !pick.contains(e.relatedTarget)) close() })
  list.addEventListener('mousedown', e => e.preventDefault())
  list.addEventListener('pointermove', e => { const o = e.target.closest('.lk-row'); if (o && +o.dataset.i !== P.act) setAct(+o.dataset.i) })
  list.addEventListener('click', e => { const o = e.target.closest('.lk-row'); if (o) choose(+o.dataset.i) })

  // ---------------------------------------------------------- wiring
  card.addEventListener('pointerenter', () => clearTimeout(hideT))
  card.addEventListener('pointerleave', later)
  card.addEventListener('focusout', e => !card.contains(e.relatedTarget) && later())
  card.addEventListener('mousedown', e => e.target.closest('button') && e.preventDefault())
  card.addEventListener('keydown', e => {
    const b = [...card.querySelectorAll('button')], i = b.indexOf(doc.activeElement)
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') b[(i + (e.key === 'ArrowRight' ? 1 : -1) + b.length) % b.length].focus()
    else if (e.key === 'Escape') hide(true)
    else return
    e.preventDefault(); e.stopPropagation()
  })
  const onOver = e => { const a = linkIn(e.target); if (a) { clearTimeout(hideT); if (a !== cur) soon(a) } }
  const onOut = e => { if (linkIn(e.target) && !linkIn(e.relatedTarget) && !card.contains(e.relatedTarget)) cur ? later() : clearTimeout(showT) }
  function onClick(e) {
    const a = linkIn(e.target)
    if (!a || e.button) return
    e.preventDefault() // never follow the raw href; we route it
    // A plain click opens the link. Alt-click places the caret
    // instead, and finishing a drag-selection over a link doesn't open it.
    if (!editor.readOnly && (e.altKey || !getSelection().isCollapsed)) return
    // A touch screen has no Alt: while you're typing (the keyboard is up), a tap on a link puts the caret in
    // it and shows its card (Open, Edit, Copy, Remove) instead of leaving the page. Reading, a tap opens it.
    if (!editor.readOnly && typing && touchy()) return
    e.stopPropagation(); hide(); openHref(a.getAttribute('href'), a)
  }
  // was the text being edited when this tap began (before the tap itself moves the focus)?
  let typing = false
  const touchy = () => matchMedia('(hover: none) and (pointer: coarse)').matches
  const onPress = e => { typing = e.pointerType === 'touch' && !!root.contains(doc.activeElement) && doc.activeElement.isContentEditable }
  function onSel() {
    if (P || card.contains(doc.activeElement)) return
    const s = getSelection(), a = s.rangeCount && s.isCollapsed && root.contains(s.anchorNode) ? linkIn(s.anchorNode) : null
    if (a) { if (a !== cur) soon(a) } else if (cur && !cur.matches(':hover') && !card.matches(':hover')) hide()
  }
  function onInput(e) {
    if (cur && !cur.matches(':hover')) hide()
    if (P || editor.readOnly || e.isComposing || !(e.data || '').endsWith('[')) return
    const c = editor.caret(), s = getSelection()
    if (!c || c.offset < 2 || !s.anchorNode || s.anchorNode.parentElement?.closest('.bw-cell')) return
    const r = doc.createRange()
    try { r.setStart(s.anchorNode, 0); r.setEnd(s.anchorNode, s.anchorOffset) } catch { return }
    if (!r.toString().endsWith('[[')) return
    editor.deleteText(c.id, c.offset - 2, c.offset)
    openPicker({ mode: 'pages' })
  }
  function onKey(e) {
    const ro = editor.readOnly
    if (e.key === 'Alt') root.classList.add('lk-alt')
    if (e.key === 'Escape' && cur) { hide(true); return }
    if (e.key === 'Enter' && e.altKey && cur && root.contains(e.target)) {
      e.preventDefault(); e.stopPropagation(); clearTimeout(hideT)
      kbTok = ro ? null : editor.saveRange(); card.querySelector('button')?.focus()
    }
  }
  const onUp = e => { if (!e.altKey) root.classList.remove('lk-alt') }
  const onBlurW = () => root.classList.remove('lk-alt')
  const onDown = e => { if (P && !pick.contains(e.target)) close(); if (cur && !card.contains(e.target)) hide() }
  const onScroll = e => { if (e.target instanceof Node && (pick.contains(e.target) || card.contains(e.target))) return; if (cur) hide(); pos() }
  const onFocus = e => { const a = editor.readOnly && linkIn(e.target); if (a) soon(a) }
  const onFocusOut = e => { if (editor.readOnly && cur && !card.contains(e.relatedTarget)) later() }
  const L = [[root, 'pointerdown', onPress, true], [root, 'pointerover', onOver], [root, 'pointerout', onOut], [root, 'click', onClick, true], [root, 'input', onInput], [root, 'focusin', onFocus], [root, 'focusout', onFocusOut],
    [doc, 'keydown', onKey, true], [doc, 'keyup', onUp, true], [window, 'blur', onBlurW], [doc, 'selectionchange', onSel], [doc, 'mousedown', onDown, true],
    [window, 'scroll', onScroll, true], [window, 'resize', onScroll]]
  for (const [t, n, f, c] of L) t.addEventListener(n, f, !!c)
  return {
    openPicker, close() { close(); hide() },
    destroy() { close(); hide(); for (const [t, n, f, c] of L) t.removeEventListener(n, f, !!c) },
  }
}
