// burrow comments: threads on a piece of a page's text, in a panel at the right. The server keeps them beside
// the page (never in its markdown); each thread remembers the words it's on and a little context around them,
// and is found in the page again whenever the page changes. Found ones are highlighted with the CSS Custom
// Highlight API, which marks text without touching the editor's DOM. Talks to the shell through `ctx`.

const CONTEXT = 64
let C = null // {ctx, path, threads, open, draft, active, showResolved, panel, ranges, seq}

const RTF = typeof Intl !== 'undefined' && new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' })
function rel(t) {
  const s = (Date.now() - t) / 1000
  if (s < 45) return 'just now'
  for (const [u, n] of [['year', 31557600], ['month', 2629800], ['day', 86400], ['hour', 3600], ['minute', 60]]) if (s >= n || u === 'minute') return RTF.format(-Math.round(s / n), u)
}
const when = t => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

// ---------------------------------------------------------------- the page's text
// The editor's text as one string, blocks and cells apart by "\n", with where each text node starts. Nested
// editors (synced blocks), properties, base views and atoms (embeds, checkboxes) aren't part of it.
function model(root) {
  const nodes = [], w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let text = '', blk = null
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const p = n.parentElement
    if (!p || p.closest('.bw-editor') !== root || p.closest('.bw-props, .bv, .md-embed, .bw-src, .md-math-src, .bw-hint, .md-bid')) continue
    const ce = p.closest('[contenteditable="false"]')
    if (ce && ce !== root && root.contains(ce) && !ce.closest('.md-math, .katex')) continue
    const b = p.closest('td, th, .bw-co-title, .bw-b')
    if (b !== blk) { if (text && !text.endsWith('\n')) text += '\n'; blk = b }
    nodes.push({ node: n, start: text.length })
    text += n.nodeValue
  }
  return { text, nodes }
}
// a boundary point (node, offset) -> an offset in the model's text
function offsetOf(m, node, off) {
  if (node.nodeType === 3) { const x = m.nodes.find(n => n.node === node); if (x) return x.start + Math.min(off, node.nodeValue.length) }
  const r = document.createRange()
  try { r.setStart(node, off) } catch { return null }
  for (const n of m.nodes) if (r.comparePoint(n.node, 0) >= 0) return n.start
  return m.text.length
}
// an offset range of the model's text -> a DOM Range
function rangeOf(m, a, z) {
  const at = o => {
    let k = m.nodes.length - 1
    for (let i = 0; i < m.nodes.length; i++) if (m.nodes[i].start > o) { k = i - 1; break }
    const n = m.nodes[Math.max(0, k)]
    return n ? [n.node, Math.min(o - n.start, n.node.nodeValue.length)] : null
  }
  const s = at(a), e = at(z)
  if (!s || !e) return null
  const r = document.createRange()
  try { r.setStart(...s); r.setEnd(...e) } catch { return null }
  return r
}
// where a thread's words are now: the occurrence whose surroundings match its context best
function locate(m, t) {
  const q = t.quote
  if (!q) return null
  let best = null, score = -1
  const common = (a, b, back) => { let n = 0; while (n < a.length && n < b.length && (back ? a[a.length - 1 - n] === b[b.length - 1 - n] : a[n] === b[n])) n++; return n }
  for (let i = m.text.indexOf(q); i >= 0; i = m.text.indexOf(q, i + 1)) {
    const s = common(m.text.slice(Math.max(0, i - CONTEXT), i), t.prefix || '', true) + common(m.text.slice(i + q.length, i + q.length + CONTEXT), t.suffix || '', false)
    if (s > score) { score = s; best = [i, i + q.length] }
  }
  return best
}

// ---------------------------------------------------------------- highlights
const HL = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function'
function paint() {
  if (!C) return
  const ed = C.ctx.editor()
  C.ranges = new Map()
  if (!ed || !ed.root.isConnected) return clearHl()
  const m = model(ed.root)
  for (const t of C.threads) {
    if (t.resolved && t.id !== C.active) continue
    const at = locate(m, t), r = at && rangeOf(m, ...at)
    if (r) C.ranges.set(t.id, { r, at })
  }
  if (C.draft?.at) { const r = rangeOf(m, ...C.draft.at); if (r) C.ranges.set('', { r, at: C.draft.at }) }
  if (!HL) return
  const all = [...C.ranges].filter(([id]) => id !== C.active && id !== '').map(([, x]) => x.r)
  CSS.highlights.set('bw-comment', new Highlight(...all))
  const act = [...C.ranges].filter(([id]) => id === C.active || id === '').map(([, x]) => x.r)
  CSS.highlights.set('bw-comment-active', new Highlight(...act))
}
function clearHl() { if (HL) { CSS.highlights.delete('bw-comment'); CSS.highlights.delete('bw-comment-active') } }

// ---------------------------------------------------------------- loading
/** a page was opened (or closed: path null). Loads its comments and shows them. */
export async function pageOpened(ctx, path) {
  const seq = (C?.seq || 0) + 1
  const open = C?.open && !!path
  if (C?.panel && !path) C.panel.remove()
  C = { ctx, path, threads: [], open: false, draft: null, active: null, showResolved: false, panel: C?.panel || null, ranges: new Map(), seq, available: false }
  clearHl()
  pill(false); lastRange = null
  setBtn()
  if (!path) return
  let r
  try { r = await ctx.api('GET', '/api/comments?path=' + encodeURIComponent(path)) }
  catch { if (C.seq === seq) { C.available = false; setBtn(); if (C.panel) { C.panel.remove(); C.panel = null } } return }
  if (C.seq !== seq) return
  C.available = true
  C.threads = r.threads || []
  setBtn()
  paint()
  if (open) show(); else if (C.panel) { C.panel.remove(); C.panel = null }
}
/** the page's text changed (typing, undo): find the threads again */
let paintT = 0
export function changed() { if (!C) return; clearTimeout(paintT); paintT = setTimeout(() => { paint(); if (C?.open) draw() }, 120) }
export const available = () => !!C?.available
export const isOpen = () => !!C?.open

function setBtn() {
  const b = C?.ctx.btn()
  if (!b) return
  b.hidden = !C.available
  const n = C.threads.filter(t => !t.resolved).length
  b.querySelector('.cm-count')?.remove()
  if (n) b.append(Object.assign(document.createElement('span'), { className: 'cm-count', textContent: n > 99 ? '99+' : String(n) }))
  b.title = n ? `Comments (${n} open)` : 'Comments'
  b.setAttribute('aria-label', b.title)
  b.classList.toggle('pressed', !!C.open)
  b.setAttribute('aria-expanded', String(!!C.open))
}

async function send(body) {
  const { ctx } = C, path = C.path
  const r = await ctx.api('POST', '/api/comments', { path, ...body })
  if (!C || C.path !== path) return r
  C.threads = r.threads || []
  setBtn(); paint(); draw()
  return r
}

// ---------------------------------------------------------------- starting a comment
/** "Comment" on the selected text: a draft at the top of the panel, its text highlighted. `range`: the text
 * to use when the selection is gone (a tap on the touch button can clear it first). */
export function startFromSelection(range) {
  if (!C?.available) return false
  const ed = C.ctx.editor(), s = getSelection()
  const r = s.rangeCount && !s.isCollapsed ? s.getRangeAt(0) : range
  if (!ed || !r || r.collapsed || !ed.root.contains(r.commonAncestorContainer)) return false
  const m = model(ed.root)
  let a = offsetOf(m, r.startContainer, r.startOffset), z = offsetOf(m, r.endContainer, r.endOffset)
  if (a == null || z == null) return false
  // not the line breaks at its ends
  while (a < z && /\s/.test(m.text[a])) a++
  while (z > a && /\s/.test(m.text[z - 1])) z--
  if (z <= a) return false
  C.draft = { at: [a, z], quote: m.text.slice(a, z), prefix: m.text.slice(Math.max(0, a - CONTEXT), a), suffix: m.text.slice(z, z + CONTEXT), text: '' }
  C.active = null
  s.removeAllRanges()
  pill(false)
  paint()
  show()
  setTimeout(() => C?.panel?.querySelector('.cm-draft textarea')?.focus(), 0)
  return true
}

/** a click in the page: on commented text, its thread opens */
export function clicked(e) {
  if (!C?.available || !C.threads.length) return
  const s = getSelection()
  if (s.rangeCount && !s.isCollapsed) return
  const ed = C.ctx.editor()
  if (!ed) return
  // on a touch screen, a tap while editing places the caret: it doesn't open the panel over the page
  if (touch() && !ed.readOnly) return
  let at = s.rangeCount && ed.root.contains(s.anchorNode) ? [s.anchorNode, s.anchorOffset] : null
  if (!at && document.caretRangeFromPoint) { const p = document.caretRangeFromPoint(e.clientX, e.clientY); if (p) at = [p.startContainer, p.startOffset] }
  if (!at) return
  const m = model(ed.root), o = offsetOf(m, ...at)
  if (o == null) return
  const hit = [...C.ranges].find(([id, x]) => id && o >= x.at[0] && o <= x.at[1])
  if (!hit) return
  focusThread(hit[0], false)
}

function focusThread(id, scroll = true) {
  C.active = id
  const t = C.threads.find(x => x.id === id)
  if (t?.resolved) C.showResolved = true
  paint()
  show()
  const card = C.panel?.querySelector(`[data-thread="${CSS.escape(id)}"]`)
  card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  if (scroll) C.ranges.get(id)?.r.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

// ---------------------------------------------------------------- touch screens
// The selection bar isn't shown on touch screens, so: while editing, the keyboard bar (kbbar.js) has a Comment
// button; on a page that can't be edited there's no keyboard bar, so a Comment button shows at the bottom of
// the screen while text is selected (the phone's own menu shows by the selection, above it).
const touch = () => typeof matchMedia === 'function' && matchMedia('(hover: none) and (pointer: coarse)').matches
let pillEl = null, lastRange = null
function pill(on) {
  if (!on) { if (pillEl) pillEl.hidden = true; return }
  if (!pillEl) {
    const { el, I } = C.ctx
    pillEl = el('button.cm-pill', { type: 'button', html: I.comment + '<span>Comment</span>', 'aria-label': 'Comment on the selected text' })
    pillEl.addEventListener('pointerdown', e => e.preventDefault())
    pillEl.addEventListener('mousedown', e => e.preventDefault())
    pillEl.addEventListener('click', () => startFromSelection(lastRange))
    document.body.append(pillEl)
  }
  pillEl.hidden = false
}
function onSelection() {
  if (!C?.available || !touch()) return pill(false)
  const ed = C.ctx.editor(), s = getSelection()
  const r = s.rangeCount && !s.isCollapsed ? s.getRangeAt(0) : null
  if (!ed || !r || !ed.root.contains(r.commonAncestorContainer)) return pill(false)
  lastRange = r.cloneRange()
  // a page being edited has the button in the keyboard bar
  pill(ed.readOnly && !C.draft)
}
if (typeof document !== 'undefined') document.addEventListener('selectionchange', onSelection)

// ---------------------------------------------------------------- the panel
export function toggle(ctx) {
  if (!C || !C.available) return
  C.open ? hide() : show()
}
export function hide() {
  if (!C) return
  C.open = false; C.draft = null; C.active = null
  C.panel?.remove(); C.panel = null
  document.body.classList.remove('cm-open')
  paint(); setBtn()
}
function show() {
  const { ctx } = C
  if (!C.panel) {
    const { el, I } = ctx
    C.panel = el('aside.cm', { role: 'complementary', 'aria-label': 'Comments' })
    C.panel.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (C.draft) { C.draft = null; paint(); draw(); return }
        if (e.target.matches('textarea')) { e.target.blur(); return }
        hide(); ctx.editor()?.root.focus()
      }
    })
    C.head = el('header.cm-head', {}, el('h2', { text: 'Comments' }), el('span.cm-sub'),
      el('button.icon-btn', { type: 'button', title: 'Close', 'aria-label': 'Close comments', html: I.close, onclick: () => hide() }))
    C.list = el('div.cm-list')
    C.panel.append(C.head, C.list)
    ctx.mount().append(C.panel)
  }
  C.open = true
  document.body.classList.add('cm-open')
  setBtn()
  draw()
}

function draw() {
  if (!C?.panel) return
  const { el } = C.ctx
  // a box being typed in keeps its text and caret across the redraw (not one just sent)
  const keepFocus = C.panel.contains(document.activeElement) && document.activeElement.matches('textarea:not([data-sending])') ? { sel: document.activeElement.dataset.key, v: document.activeElement.value, s: document.activeElement.selectionStart } : null
  const open = C.threads.filter(t => !t.resolved), done = C.threads.filter(t => t.resolved)
  C.head.querySelector('.cm-sub').textContent = open.length ? open.length + ' open' : ''
  const pos = t => C.ranges.get(t.id)?.at[0] ?? Infinity
  const kids = []
  if (C.draft) kids.push(draftCard())
  const byPos = list => [...list].sort((a, b) => pos(a) - pos(b))
  const here = byPos(open).filter(t => C.ranges.has(t.id)), gone = open.filter(t => !C.ranges.has(t.id))
  for (const t of here) kids.push(card(t))
  if (gone.length) {
    kids.push(el('h3.cm-section', { text: 'On text that’s no longer on the page' }))
    for (const t of gone) kids.push(card(t, true))
  }
  if (!C.draft && !open.length) kids.push(el('p.cm-empty', { text: done.length ? 'No open comments.' : 'No comments yet. Select some text and click the comment button above it to start one.' }))
  if (done.length) {
    kids.push(el('button.cm-toggle', { type: 'button', text: (C.showResolved ? 'Hide' : 'Show') + ' resolved (' + done.length + ')', 'aria-expanded': String(C.showResolved), onclick: () => { C.showResolved = !C.showResolved; draw() } }))
    if (C.showResolved) for (const t of byPos(done)) kids.push(card(t, !C.ranges.has(t.id)))
  }
  C.list.replaceChildren(...kids)
  if (keepFocus) {
    const ta = C.list.querySelector(`textarea[data-key="${CSS.escape(keepFocus.sel)}"]`)
    if (ta) { ta.value = keepFocus.v; ta.focus(); ta.setSelectionRange(keepFocus.s, keepFocus.s) }
  }
}

// a text box that grows with what's typed; ⌘/Ctrl+Enter sends it
function box(key, placeholder, value, onSend, onCancel) {
  const { el } = C.ctx
  const ta = el('textarea.cm-input', { rows: '1', placeholder, 'aria-label': placeholder, 'data-key': key })
  ta.value = value || ''
  const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 240) + 'px' }
  ta.addEventListener('input', () => { fit(); go.disabled = !ta.value.trim() })
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (ta.value.trim()) submit() }
    else if (e.key === 'Escape' && onCancel) { e.preventDefault(); e.stopPropagation(); onCancel() }
  })
  let busy = false
  const submit = async () => {
    if (busy) return
    busy = true; go.disabled = true; ta.dataset.sending = ''
    try { await onSend(ta.value.trim()) } catch (e) { delete ta.dataset.sending; C.ctx.toastErr(e, 'Couldn’t save the comment.'); go.disabled = false } finally { busy = false }
  }
  const go = el('button.btn.small.primary.cm-send', { type: 'button', text: key === 'draft' ? 'Comment' : key.startsWith('edit') ? 'Save' : 'Reply', disabled: !String(value || '').trim(), onclick: submit })
  const acts = el('div.cm-acts', {}, onCancel && el('button.btn.small', { type: 'button', text: 'Cancel', onclick: onCancel }), go)
  setTimeout(fit, 0)
  return el('div.cm-box', {}, ta, acts)
}

function quote(text, gone) {
  const { el } = C.ctx
  return el('blockquote.cm-quote' + (gone ? '.cm-gone' : ''), { text: text.length > 160 ? text.slice(0, 157) + '…' : text, title: gone ? 'This text is no longer on the page' : text })
}

function draftCard() {
  const { el } = C.ctx, d = C.draft
  return el('div.cm-card.cm-draft.cm-on', {}, quote(d.quote),
    box('draft', 'Add a comment…', d.text, async text => {
      const r = await send({ op: 'new', quote: d.quote, prefix: d.prefix, suffix: d.suffix, text })
      C.draft = null
      C.active = r.thread || null
      paint(); draw()
    }, () => { C.draft = null; paint(); draw() }))
}

function card(t, gone = false) {
  const { el, I } = C.ctx, on = C.active === t.id
  const msgs = t.messages.map((m, i) => message(t, m, i))
  const resolveBtn = el('button.icon-btn.cm-resolve', {
    type: 'button', html: t.resolved ? I.undo || '↺' : I.check, title: t.resolved ? 'Reopen' : 'Resolve', 'aria-label': t.resolved ? 'Reopen this thread' : 'Resolve this thread',
    onclick: async e => { e.stopPropagation(); try { await send({ op: t.resolved ? 'reopen' : 'resolve', thread: t.id }); if (!t.resolved && C.active === t.id) C.active = null; paint(); draw() } catch (err) { C.ctx.toastErr(err) } },
  })
  const c = el('div.cm-card' + (on ? '.cm-on' : '') + (t.resolved ? '.cm-done' : ''), { 'data-thread': t.id, tabindex: '-1',
    onclick: e => { if (e.target.closest('button, textarea, a')) return; if (C.active !== t.id) focusThread(t.id) } },
    el('div.cm-top', {}, quote(t.quote, gone), resolveBtn),
    t.resolved && el('p.cm-resolved', { text: 'Resolved by ' + t.resolved.who + ' · ' + rel(t.resolved.at) }),
    ...msgs)
  if (on) c.append(box('reply:' + t.id, t.resolved ? 'Reply to reopen…' : 'Reply…', '', async text => { await send({ op: 'reply', thread: t.id, text }) }))
  return c
}

function message(t, m, i) {
  const { el, I } = C.ctx
  const head = el('div.cm-mhead', {}, el('strong', { text: m.who }), el('time', { text: rel(m.at), title: when(m.at) + (m.edited ? ' · edited ' + when(m.edited) : ''), datetime: new Date(m.at).toISOString() }), m.edited && el('span.cm-edited', { text: 'edited' }))
  const body = el('p.cm-text', { text: m.text })
  const msg = el('div.cm-msg', { 'data-msg': m.id }, head, body)
  if (m.mine || m.canDelete) {
    const tools = el('span.cm-tools')
    if (m.mine) tools.append(el('button.cm-tool', { type: 'button', text: 'Edit', onclick: e => { e.stopPropagation(); edit() } }))
    if (m.canDelete) tools.append(el('button.cm-tool', { type: 'button', text: 'Delete', onclick: async e => {
      e.stopPropagation()
      const whole = i === 0
      if (!(await C.ctx.confirm({ title: whole ? 'Delete this thread?' : 'Delete this reply?', body: whole ? 'The comment and its replies are removed for everyone.' : 'The reply is removed for everyone.', ok: 'Delete' }))) return
      try { await send({ op: 'delete', thread: t.id, message: m.id }) } catch (err) { C.ctx.toastErr(err) }
    } }))
    head.append(tools)
  }
  const edit = () => {
    const b = box('edit:' + m.id, 'Edit comment', m.text, async text => { await send({ op: 'edit', thread: t.id, message: m.id, text }) }, () => draw())
    body.replaceWith(b)
    b.querySelector('textarea').focus()
  }
  return msg
}
