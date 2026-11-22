// burrow block editor. One contenteditable per text block; structural edits
// re-render the list, plain typing only syncs the block's text.
import { parse, serialize, inlineToHtml, htmlToInline, escapeInline, escapeHtml, sanitizeHref, olNumbers, mk, LIST, TEXT } from './md.js'

const PH = {
  p: 'Type # for a heading, - for a list, [] for a to-do…', h1: 'Heading 1', h2: 'Heading 2', h3: 'Heading 3',
  ul: 'List', ol: 'List', todo: 'To-do', quote: 'Quote', toggle: 'Toggle',
}
const SHORT = { '#': 'h1', '##': 'h2', '###': 'h3', '-': 'ul', '*': 'ul', '1.': 'ol', '[]': 'todo', '[ ]': 'todo', '[x]': 'todo', '>': 'toggle', '"': 'quote', '“': 'quote' }

const h = (tag, cls, text) => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text != null) e.textContent = text
  return e
}
const sel = () => getSelection()

// ---- caret helpers: plain-text offset <-> DOM position (<br> counts as 1)
function plainLen(node, dropTrailingBr = true) {
  let n = 0, last = null
  const rec = x => { for (const c of x.childNodes) { last = c; if (c.nodeType === 3) n += c.nodeValue.length; else if (c.nodeName === 'BR') n++; else if (c.nodeType === 1) rec(c) } }
  rec(node)
  return n - (dropTrailingBr && last?.nodeName === 'BR' ? 1 : 0)
}
function caretOffset(el, end = false) {
  const s = sel()
  if (!s.rangeCount) return 0
  const r = s.getRangeAt(0), pre = document.createRange()
  pre.selectNodeContents(el)
  try { pre.setEnd(end ? r.endContainer : r.startContainer, end ? r.endOffset : r.startOffset) } catch { return 0 }
  const tmp = h('div')
  tmp.append(pre.cloneContents())
  return plainLen(tmp, false)
}
function setCaret(el, off) {
  let node = el, pos = el.childNodes.length
  const rec = x => {
    for (let i = 0; i < x.childNodes.length; i++) {
      const c = x.childNodes[i]
      if (c.nodeType === 3) { if (off <= c.nodeValue.length) { node = c; pos = off; return true } off -= c.nodeValue.length } else if (c.nodeName === 'BR') { if (off === 0) { node = x; pos = i; return true } off-- } else if (c.nodeType === 1 && rec(c)) return true
    }
    return false
  }
  rec(el)
  const r = document.createRange()
  r.setStart(node, pos)
  r.collapse(true)
  const s = sel()
  s.removeAllRanges()
  s.addRange(r)
}
function removeLeading(el, n) {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let t
  while (n > 0 && (t = w.nextNode())) { const k = Math.min(n, t.nodeValue.length); t.nodeValue = t.nodeValue.slice(k); n -= k }
}
const tmpDiv = html => { const d = h('div'); d.innerHTML = html; return d }
const lenOf = md => plainLen(tmpDiv(inlineToHtml(md)))
const htmlNoTrail = md => { const x = inlineToHtml(md); return md.endsWith('\n') ? x.slice(0, -4) : x }
const joinInline = (a, b) => htmlToInline(tmpDiv(htmlNoTrail(a) + inlineToHtml(b)))
const collapsed = () => { const s = sel(); return !s.rangeCount || s.getRangeAt(0).collapsed }

function caretRect(el) {
  const s = sel()
  if (!s.rangeCount || !el.textContent) return null
  const r = s.getRangeAt(0).cloneRange()
  r.collapse(true)
  let rect = r.getClientRects()[0]
  if (!rect) {
    const off = caretOffset(el), z = document.createTextNode('​')
    r.insertNode(z)
    const zr = document.createRange()
    zr.selectNodeContents(z)
    rect = zr.getBoundingClientRect()
    const p = z.parentNode
    z.remove()
    p.normalize()
    setCaret(el, off)
  }
  return rect
}
function onEdgeLine(el, top) {
  const r = caretRect(el)
  if (!r) return true
  const b = el.getBoundingClientRect(), lh = parseFloat(getComputedStyle(el).lineHeight) || 24
  return top ? r.top < b.top + lh * 0.75 : r.bottom > b.bottom - lh * 0.75
}
function caretFromPoint(x, y) {
  if (document.caretPositionFromPoint) { const p = document.caretPositionFromPoint(x, y); return p && [p.offsetNode, p.offset] }
  const r = document.caretRangeFromPoint?.(x, y)
  return r && [r.startContainer, r.startOffset]
}
const autosize = ta => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px' }

// ---- mermaid (lazy)
let mermaidP = null, mermaidQ = Promise.resolve(), mermaidTheme = null, mSeq = 0
const dark = () => matchMedia('(prefers-color-scheme: dark)').matches
function loadMermaid() {
  if (window.mermaid) return Promise.resolve(window.mermaid)
  return (mermaidP ||= new Promise((res, rej) => {
    const s = document.createElement('script')
    s.src = '/assets/mermaid.min.js'
    s.onload = () => window.mermaid ? res(window.mermaid) : rej(new Error('mermaid did not load'))
    s.onerror = () => { mermaidP = null; s.remove(); rej(new Error('Could not load the diagram renderer')) }
    document.head.append(s)
  }))
}
const errHtml = msg => `<div class="bw-diagram-err">${escapeHtml(String(msg || 'Diagram error').split('\n').slice(0, 6).join('\n'))}</div>`
function renderMermaid(src, theme) {
  const job = async () => {
    let m
    try { m = await loadMermaid() } catch (e) { return errHtml(e.message) }
    if (mermaidTheme !== theme) { m.initialize({ startOnLoad: false, securityLevel: 'strict', theme }); mermaidTheme = theme }
    const id = 'bwm' + (++mSeq)
    try {
      if (!(await m.parse(src, { suppressErrors: true }))) {
        let msg = 'Syntax error in diagram'
        try { await m.parse(src) } catch (e) { msg = e?.message || msg }
        return errHtml(msg)
      }
      return (await m.render(id, src)).svg
    } catch (e) {
      return errHtml(e?.message)
    } finally {
      for (const x of [id, 'd' + id]) { const e = document.getElementById(x); if (e && e.parentNode === document.body) e.remove() }
    }
  }
  const p = mermaidQ.then(job, job)
  mermaidQ = p.catch(() => {})
  return p
}

export class Editor {
  constructor(rootEl, { readOnly = false, onChange = () => {} } = {}) {
    this.root = rootEl
    this.ro = !!readOnly
    this.onChange = onChange
    this.blocks = [mk('p')]
    this.els = new Map()
    this.mcache = new Map()
    this.mtok = new Map()
    this.timers = new Map()
    this.lastCell = null
    rootEl.classList.add('bw-editor')
    for (const t of ['input', 'keydown', 'paste', 'click', 'mousedown', 'change', 'focusin', 'focusout']) rootEl.addEventListener(t, this)
    try { document.execCommand('styleWithCSS', false, false) } catch {}
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => this.redrawDiagrams())
    this.render()
  }

  // ---------------------------------------------------------- public API
  load(markdown) {
    this.blocks = parse(markdown)
    if (!this.blocks.length) this.blocks.push(mk('p'))
    this.render()
  }
  markdown() { return serialize(this.blocks) }
  setReadOnly(v) { this.ro = !!v; this.render() }
  focusStart() {
    const i = this.visible().find(() => true)
    if (i != null) this.focus(this.blocks[i].id, 'start')
  }

  // ------------------------------------------------------------- helpers
  changed() { this.onChange() }
  get(id) { return this.blocks.find(b => b.id === id) }
  idx(b) { return this.blocks.indexOf(b) }
  hiddenFlags() {
    let hide = -1
    return this.blocks.map(b => {
      if (hide >= 0 && b.indent > hide) return true
      hide = b.type === 'toggle' && !b.open ? b.indent : -1
      return false
    })
  }
  visible() { const f = this.hiddenFlags(); return this.blocks.map((_, i) => i).filter(i => !f[i]) }
  prevVisible(i) { const v = this.visible().filter(j => j < i); return v.length ? v.at(-1) : -1 }
  nextVisible(i) { return this.visible().find(j => j > i) ?? -1 }
  subtreeEnd(i) { let j = i + 1; while (j < this.blocks.length && this.blocks[j].indent > this.blocks[i].indent) j++; return j }
  shift(i, d) {
    const b = this.blocks[i]
    if (d > 0 && (i === 0 || b.indent > this.blocks[i - 1].indent)) return false
    if (d < 0 && b.indent === 0) return false
    const end = this.subtreeEnd(i)
    for (let k = i; k < end; k++) this.blocks[k].indent = Math.max(0, this.blocks[k].indent + d)
    // indenting into a collapsed toggle opens it
    let min = b.indent
    for (let k = i - 1; k >= 0 && min > 0; k--) {
      const a = this.blocks[k]
      if (a.indent < min) { min = a.indent; if (a.type === 'toggle') a.open = true }
    }
    return true
  }
  // index of the block after i, creating an empty paragraph if there is none
  after(i) {
    const n = this.nextVisible(i)
    if (n >= 0) return n
    const at = this.subtreeEnd(i)
    this.blocks.splice(at, 0, mk('p', '', this.blocks[i].indent))
    return at
  }

  // ----------------------------------------------------------- rendering
  render(focus) {
    const { root, ro } = this
    root.textContent = ''
    this.els.clear()
    const nums = olNumbers(this.blocks), hidden = this.hiddenFlags()
    this.blocks.forEach((b, i) => {
      const el = this.renderBlock(b, nums[i])
      if (hidden[i]) el.hidden = true
      root.append(el)
      this.els.set(b.id, el)
      if (!ro && !hidden[i] && b.type === 'toggle' && b.open && !(this.blocks[i + 1]?.indent > b.indent)) {
        const hint = h('div', 'bw-hint', 'Empty toggle. Click to add a block.')
        hint.dataset.for = b.id
        hint.style.setProperty('--indent', b.indent + 1)
        root.append(hint)
      }
    })
    root.classList.toggle('bw-ro', ro)
    root.classList.toggle('bw-blank', this.blocks.length === 1 && this.blocks[0].type === 'p' && !this.blocks[0].text)
    for (const ta of root.querySelectorAll('textarea')) autosize(ta)
    if (focus) this.focus(focus.id, focus.at)
  }

  renderBlock(b, num) {
    const ro = this.ro, w = h('div', 'bw-b bw-' + b.type)
    w.dataset.id = b.id
    w.style.setProperty('--indent', b.indent)
    if (TEXT.has(b.type)) {
      if (b.type === 'ul') { w.dataset.d = b.indent % 3; w.append(h('span', 'bw-mark bw-bullet')) }
      if (b.type === 'ol') w.append(h('span', 'bw-mark bw-num', (num || 1) + '.'))
      if (b.type === 'todo') {
        const c = h('input', 'bw-check')
        c.type = 'checkbox'
        c.checked = !!b.checked
        c.disabled = ro
        c.setAttribute('aria-label', 'Done')
        w.append(c)
        w.classList.toggle('bw-done', !!b.checked)
      }
      if (b.type === 'toggle') {
        const t = h('button', 'bw-mark bw-tog')
        t.type = 'button'
        t.tabIndex = -1
        t.setAttribute('aria-expanded', String(!!b.open))
        t.setAttribute('aria-label', b.open ? 'Collapse' : 'Expand')
        w.classList.toggle('bw-open', !!b.open)
        w.append(t)
      }
      const t = h('div', 'bw-t')
      t.innerHTML = inlineToHtml(b.text)
      t.dataset.ph = PH[b.type]
      if (!ro) { t.contentEditable = 'true'; t.spellcheck = true }
      w.append(t)
    } else if (b.type === 'code') this.renderCode(w, b)
    else if (b.type === 'table') this.renderTable(w, b)
    else if (b.type === 'hr') { if (!ro) w.tabIndex = 0; w.append(h('hr')) }
    return w
  }

  renderCode(w, b) {
    const head = h('div', 'bw-code-head'), lang = h('input', 'bw-lang')
    lang.value = b.lang || ''
    lang.placeholder = 'plain text'
    lang.spellcheck = false
    lang.disabled = this.ro
    lang.setAttribute('aria-label', 'Language')
    head.append(lang)
    const ta = h('textarea', 'bw-src')
    ta.value = b.text
    ta.spellcheck = false
    ta.readOnly = this.ro
    ta.rows = 1
    w.append(head, ta)
    if (b.lang === 'mermaid') {
      w.classList.add('bw-mermaid')
      const d = h('div', 'bw-diagram')
      w.append(d)
      this.drawMermaid(b, d)
    }
  }

  renderTable(w, b) {
    const ncol = Math.max(1, b.align?.length || 0, ...b.rows.map(r => r.length))
    b.align = Array.from({ length: ncol }, (_, c) => b.align?.[c] || null)
    const wrap = h('div', 'bw-table-wrap'), t = h('table')
    b.rows.forEach((r, ri) => {
      const tr = h('tr')
      for (let c = 0; c < ncol; c++) {
        r[c] ??= ''
        const td = h(ri ? 'td' : 'th', 'bw-cell')
        td.dataset.r = ri
        td.dataset.c = c
        td.innerHTML = inlineToHtml(r[c])
        if (!this.ro) td.contentEditable = 'true'
        if (b.align[c]) td.style.textAlign = b.align[c]
        tr.append(td)
      }
      t.append(tr)
    })
    wrap.append(t)
    w.append(wrap)
    if (!this.ro) {
      const ctl = h('div', 'bw-table-ctl')
      for (const [label, act] of [['+ Row', 'addRow'], ['+ Column', 'addCol'], ['− Row', 'delRow'], ['− Column', 'delCol']]) {
        const btn = h('button', 'bw-tbtn', label)
        btn.type = 'button'
        btn.tabIndex = -1
        btn.dataset.act = act
        ctl.append(btn)
      }
      w.append(ctl)
    }
  }

  drawMermaid(b, el) {
    const theme = dark() ? 'dark' : 'default', key = theme + '\n' + b.text
    const c = this.mcache.get(b.id)
    if (c && c.key === key) { el.innerHTML = c.html; return }
    if (!b.text.trim()) { el.innerHTML = '<div class="bw-diagram-empty">Empty diagram. Click to edit.</div>'; return }
    if (c) el.innerHTML = c.html
    else if (!el.firstChild) el.innerHTML = '<div class="bw-diagram-empty">Rendering diagram…</div>'
    const tok = (this.mtok.get(b.id) || 0) + 1
    this.mtok.set(b.id, tok)
    renderMermaid(b.text, theme).then(html => {
      if (this.mtok.get(b.id) !== tok) return
      this.mcache.set(b.id, { key, html })
      const cur = this.els.get(b.id)?.querySelector('.bw-diagram')
      if (cur) cur.innerHTML = html
    })
  }
  redrawDiagrams() {
    for (const b of this.blocks) if (b.type === 'code' && b.lang === 'mermaid') {
      const d = this.els.get(b.id)?.querySelector('.bw-diagram')
      if (d) this.drawMermaid(b, d)
    }
  }

  focus(id, at = 'start') {
    if (this.ro) return
    const el = this.els.get(id), b = this.get(id)
    if (!el || !b) return
    if (TEXT.has(b.type)) {
      const t = el.querySelector('.bw-t')
      t.focus()
      setCaret(t, at === 'end' ? plainLen(t) : at === 'start' ? 0 : at)
    } else if (b.type === 'code') {
      if (at === 'lang') return el.querySelector('.bw-lang').focus()
      const ta = el.querySelector('textarea')
      el.classList.add('bw-editing')
      ta.focus()
      autosize(ta)
      const p = at === 'end' ? ta.value.length : typeof at === 'number' ? at : 0
      ta.setSelectionRange(p, p)
    } else if (b.type === 'table') {
      const cells = el.querySelectorAll('.bw-cell')
      const cell = typeof at === 'object' ? el.querySelector(`.bw-cell[data-r="${at.r}"][data-c="${at.c}"]`) : at === 'end' ? cells[cells.length - 1] : cells[0]
      if (!cell) return
      cell.focus()
      setCaret(cell, at === 'start' ? 0 : plainLen(cell))
    } else el.focus()
  }
  focusIdx(i, at) { if (i >= 0) this.focus(this.blocks[i].id, at) }
  // vertical navigation keeps the caret's x position when possible
  focusVert(i, x, up) {
    const b = this.blocks[i]
    if (!TEXT.has(b.type)) return this.focus(b.id, up ? 'end' : 'start')
    const t = this.els.get(b.id).querySelector('.bw-t'), r = t.getBoundingClientRect()
    t.focus()
    const p = caretFromPoint(x, up ? r.bottom - 6 : r.top + 6)
    if (p && t.contains(p[0])) {
      const rg = document.createRange()
      rg.setStart(p[0], p[1])
      sel().removeAllRanges()
      sel().addRange(rg)
    } else setCaret(t, up ? plainLen(t) : 0)
  }

  // -------------------------------------------------------------- events
  handleEvent(e) { this['on' + e.type]?.(e) }

  ctx(e) {
    const w = e.target.closest?.('.bw-b')
    if (!w || !this.root.contains(w)) return null
    const b = this.get(w.dataset.id)
    return b ? { w, b, i: this.idx(b), t: e.target } : null
  }

  oninput(e) {
    const c = this.ctx(e)
    if (!c || this.ro) return
    const { b, t } = c
    if (t.classList.contains('bw-t')) {
      if (t.innerHTML === '<br>') t.textContent = ''
      b.text = htmlToInline(t)
      if (b.type === 'p' && this.shortcut(b, t)) return
      this.root.classList.remove('bw-blank')
    } else if (t.classList.contains('bw-cell')) {
      b.rows[+t.dataset.r][+t.dataset.c] = htmlToInline(t).replace(/\n/g, ' ')
    } else if (t.classList.contains('bw-src')) {
      b.text = t.value
      autosize(t)
      if (b.lang === 'mermaid') {
        clearTimeout(this.timers.get(b.id))
        this.timers.set(b.id, setTimeout(() => {
          const d = this.els.get(b.id)?.querySelector('.bw-diagram')
          if (d) this.drawMermaid(b, d)
        }, 400))
      }
    } else if (t.classList.contains('bw-lang')) {
      const was = b.lang === 'mermaid'
      b.lang = t.value.trim().replace(/[\s`]/g, '')
      if (was !== (b.lang === 'mermaid')) this.render({ id: b.id, at: 'lang' })
    } else return
    this.changed()
  }

  shortcut(b, t) {
    const plain = t.textContent.replace(/ /g, ' ')
    const m = /^(#{1,3}|[-*]|1\.|\[ ?\]|\[x\]|>|"|“|---|```) /i.exec(plain)
    if (!m || caretOffset(t) !== m[0].length) return false
    removeLeading(t, m[0].length)
    const k = m[1].toLowerCase(), rest = htmlToInline(t)
    if (k === '---') {
      b.type = 'hr'
      b.text = ''
      const p = mk('p', rest, b.indent)
      this.blocks.splice(this.idx(b) + 1, 0, p)
      this.render({ id: p.id, at: 'start' })
    } else if (k === '```') {
      Object.assign(b, { type: 'code', lang: '', text: t.textContent })
      this.render({ id: b.id, at: 'start' })
    } else {
      b.type = SHORT[k]
      b.text = rest
      if (b.type === 'todo') b.checked = k === '[x]'
      if (b.type === 'toggle') b.open = true
      this.render({ id: b.id, at: 0 })
    }
    this.changed()
    return true
  }

  onkeydown(e) {
    if (this.ro || e.isComposing) return
    const c = this.ctx(e)
    if (!c) return
    const t = c.t
    if (t.classList.contains('bw-t')) return this.keyText(e, c)
    if (t.classList.contains('bw-cell')) return this.keyCell(e, c)
    if (t.classList.contains('bw-src')) return this.keyCode(e, c)
    if (t.classList.contains('bw-lang')) {
      if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); this.focus(c.b.id, 'start') }
      return
    }
    if (c.b.type === 'hr' && t === c.w) this.keyHr(e, c)
  }

  // formatting shortcuts shared by text blocks and table cells
  keyFormat(e, t) {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return false
    const k = e.key.toLowerCase()
    const cmd = k === 'b' && !e.shiftKey ? 'bold' : k === 'i' && !e.shiftKey ? 'italic' : k === 's' && e.shiftKey ? 'strikeThrough' : null
    if (cmd) { e.preventDefault(); document.execCommand(cmd, false, null); this.sync(t); return true }
    if (k === 'e') { e.preventDefault(); this.inlineCode(t); return true }
    if (k === 'k') { e.preventDefault(); this.link(t); return true }
    return false
  }

  sync(t) {
    const w = t.closest('.bw-b'), b = w && this.get(w.dataset.id)
    if (!b) return
    if (t.classList.contains('bw-cell')) b.rows[+t.dataset.r][+t.dataset.c] = htmlToInline(t).replace(/\n/g, ' ')
    else b.text = htmlToInline(t)
    this.changed()
  }

  inlineCode(t) {
    const s = sel()
    if (!s.rangeCount) return
    const r = s.getRangeAt(0)
    if (!t.contains(r.commonAncestorContainer)) return
    const start = caretOffset(t), end = caretOffset(t, true)
    let n = r.commonAncestorContainer
    while (n && n !== t && n.nodeName !== 'CODE') n = n.parentNode
    if (n && n !== t) n.replaceWith(document.createTextNode(n.textContent))
    else {
      if (r.collapsed) return
      const code = h('code', null, r.toString())
      r.deleteContents()
      r.insertNode(code)
    }
    this.sync(t)
    t.innerHTML = inlineToHtml(htmlToInline(t))
    setCaret(t, end > start ? end : start)
  }

  link(t) {
    const s = sel()
    if (!s.rangeCount) return
    const r = s.getRangeAt(0)
    if (!t.contains(r.commonAncestorContainer)) return
    let a = r.startContainer
    while (a && a !== t && a.nodeName !== 'A') a = a.parentNode
    if (a && a !== t) {
      const off = caretOffset(t)
      a.replaceWith(...a.childNodes)
      this.sync(t)
      setCaret(t, off)
      return
    }
    const saved = r.cloneRange()
    let url = (prompt('Link URL') || '').trim()
    if (!url) return t.focus()
    if (!/^([a-z][a-z0-9+.-]*:|[/#.?])/i.test(url)) url = (/^[^\s@]+@[^\s@]+$/.test(url) ? 'mailto:' : 'https://') + url
    t.focus()
    s.removeAllRanges()
    s.addRange(saved)
    if (!sanitizeHref(url)) return
    if (saved.collapsed) {
      const el = h('a', null, url)
      el.href = url
      saved.insertNode(el)
      setCaret(t, caretOffset(t) + url.length)
    } else document.execCommand('createLink', false, url)
    this.sync(t)
  }

  keyText(e, { b, i, t }) {
    if (this.keyFormat(e, t)) return
    const mod = e.metaKey || e.ctrlKey
    if (mod && e.key === 'Enter') {
      e.preventDefault()
      const off = caretOffset(t)
      if (b.type === 'todo') b.checked = !b.checked
      else { b.type = 'todo'; b.checked = false }
      this.render({ id: b.id, at: off })
      return this.changed()
    }
    if (e.altKey || mod) return
    const s = sel(), coll = collapsed()
    switch (e.key) {
      case 'Enter':
        if (e.shiftKey) { if (/^h|toggle/.test(b.type)) e.preventDefault(); return }
        e.preventDefault()
        return this.enter(b, i, t)
      case 'Backspace':
        if (coll && caretOffset(t) === 0) { e.preventDefault(); this.backspace(b, i) }
        return
      case 'Delete':
        if (coll && caretOffset(t) >= plainLen(t)) { e.preventDefault(); this.del(b, i, t) }
        return
      case 'Tab': {
        e.preventDefault()
        const off = caretOffset(t)
        if (this.shift(i, e.shiftKey ? -1 : 1)) { this.render({ id: b.id, at: off }); this.changed() }
        return
      }
      case 'ArrowUp': case 'ArrowDown': {
        if (e.shiftKey || !coll) return
        const up = e.key === 'ArrowUp'
        if (!onEdgeLine(t, up)) return
        const j = up ? this.prevVisible(i) : this.nextVisible(i)
        if (j < 0) return
        e.preventDefault()
        const x = caretRect(t)?.left ?? t.getBoundingClientRect().left
        return this.focusVert(j, x, up)
      }
      case 'ArrowLeft': case 'ArrowRight': {
        if (e.shiftKey || !coll || !s.rangeCount) return
        const left = e.key === 'ArrowLeft'
        if (left ? caretOffset(t) !== 0 : caretOffset(t) < plainLen(t)) return
        const j = left ? this.prevVisible(i) : this.nextVisible(i)
        if (j < 0) return
        e.preventDefault()
        this.focusIdx(j, left ? 'end' : 'start')
      }
    }
  }

  enter(b, i, t) {
    const plain = t.textContent.replace(/ /g, ' ').trim()
    let m
    if (b.type === 'p' && (m = /^```([\w+#.-]*)$/.exec(plain))) {
      Object.assign(b, { type: 'code', lang: m[1], text: '' })
      this.render({ id: b.id, at: 'start' })
      return this.changed()
    }
    if (b.type === 'p' && /^\|(?:[^|]*\|)+$/.test(plain)) {
      const bare = /^\|+$/.test(plain), n = bare ? Math.max(1, plain.length - 1) : plain.slice(1, -1).split('|').length
      const head = bare ? Array(n).fill('') : plain.slice(1, -1).split('|').map(x => escapeInline(x.trim()))
      Object.assign(b, { type: 'table', text: '', rows: [head, Array(n).fill('')], align: Array(n).fill(null) })
      this.render({ id: b.id, at: { r: bare ? 0 : 1, c: 0 } })
      return this.changed()
    }
    const empty = !plain && !t.querySelector('img')
    if (empty && (LIST.has(b.type) || b.type === 'quote' || b.type === 'toggle')) {
      if (!(LIST.has(b.type) && this.shift(i, -1))) b.type = 'p'
      this.render({ id: b.id, at: 0 })
      return this.changed()
    }
    const s = sel()
    if (s.rangeCount && !s.getRangeAt(0).collapsed) s.getRangeAt(0).deleteContents()
    if (!empty && caretOffset(t) === 0) {
      const nb = mk(LIST.has(b.type) ? b.type : 'p', '', b.indent)
      this.blocks.splice(i, 0, nb)
      this.render({ id: b.id, at: 0 })
      return this.changed()
    }
    const r = document.createRange()
    r.selectNodeContents(t)
    const cur = s.getRangeAt(0)
    r.setStart(cur.startContainer, cur.startOffset)
    const tail = h('div')
    tail.append(r.extractContents())
    b.text = htmlToInline(t)
    const rest = htmlToInline(tail), hasKids = this.blocks[i + 1]?.indent > b.indent
    let type = LIST.has(b.type) ? b.type : 'p', indent = b.indent, at = i + 1
    if (b.type === 'toggle') {
      if (b.open) indent++
      else { type = 'toggle'; at = this.subtreeEnd(i) }
    } else if (hasKids) indent++
    const nb = mk(type, rest, indent)
    this.blocks.splice(at, 0, nb)
    this.render({ id: nb.id, at: 'start' })
    this.changed()
  }

  backspace(b, i) {
    if (b.type !== 'p') {
      b.type = 'p'
      this.render({ id: b.id, at: 0 })
      return this.changed()
    }
    if (b.indent > 0 && this.shift(i, -1)) {
      this.render({ id: b.id, at: 0 })
      return this.changed()
    }
    const pi = this.prevVisible(i)
    if (pi < 0) return
    const p = this.blocks[pi]
    if (TEXT.has(p.type)) {
      const at = lenOf(p.text)
      p.text = joinInline(p.text, b.text)
      this.blocks.splice(i, 1)
      this.render({ id: p.id, at })
    } else if (p.type === 'hr') {
      this.blocks.splice(pi, 1)
      this.render({ id: b.id, at: 0 })
    } else {
      if (!b.text) this.blocks.splice(i, 1)
      this.render({ id: p.id, at: 'end' })
      if (b.text) return
    }
    this.changed()
  }

  del(b, i, t) {
    const ni = this.nextVisible(i)
    if (ni < 0) return
    const n = this.blocks[ni], at = plainLen(t)
    if (TEXT.has(n.type)) b.text = joinInline(b.text, n.text)
    else if (n.type !== 'hr') return
    this.blocks.splice(ni, 1)
    this.render({ id: b.id, at })
    this.changed()
  }

  keyCode(e, { b, i, t }) {
    const mod = e.metaKey || e.ctrlKey
    if (e.key === 'Tab' && !mod) {
      e.preventDefault()
      if (!e.shiftKey) t.setRangeText('  ', t.selectionStart, t.selectionEnd, 'end')
      else {
        const ls = t.value.lastIndexOf('\n', t.selectionStart - 1) + 1, n = /^ {0,2}/.exec(t.value.slice(ls))[0].length
        if (n) t.setRangeText('', ls, ls + n, 'end')
      }
      t.dispatchEvent(new Event('input', { bubbles: true }))
    } else if (e.key === 'Escape' || (mod && e.key === 'Enter')) {
      e.preventDefault()
      const n = this.after(i)
      this.render({ id: this.blocks[n].id, at: 'start' })
    } else if (e.key === 'Backspace' && !t.value) {
      e.preventDefault()
      Object.assign(b, { type: 'p', text: '' })
      delete b.lang
      this.render({ id: b.id, at: 0 })
      this.changed()
    } else if ((e.key === 'ArrowUp' || e.key === 'ArrowLeft') && t.selectionStart === 0 && t.selectionEnd === 0 && !e.shiftKey) {
      const j = this.prevVisible(i)
      if (j >= 0) { e.preventDefault(); this.focusIdx(j, 'end') }
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowRight') && t.selectionStart === t.value.length && !e.shiftKey) {
      const n = this.nextVisible(i)
      if (n >= 0) { e.preventDefault(); this.focusIdx(n, 'start') }
    }
  }

  keyCell(e, { b, i, t }) {
    if (this.keyFormat(e, t)) return
    const r = +t.dataset.r, c = +t.dataset.c, nr = b.rows.length, nc = b.rows[0].length
    const go = (rr, cc) => this.focus(b.id, { r: rr, c: cc })
    const addRow = () => { b.rows.push(Array(nc).fill('')); this.render(); this.changed() }
    if (e.key === 'Tab') {
      e.preventDefault()
      if (e.shiftKey) {
        if (c > 0) go(r, c - 1); else if (r > 0) go(r - 1, nc - 1); else this.focusIdx(this.prevVisible(i), 'end')
      } else if (c < nc - 1) go(r, c + 1)
      else { if (r === nr - 1) addRow(); go(r + 1, 0) }
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (e.shiftKey || e.metaKey || e.ctrlKey) return
      if (r === nr - 1) addRow()
      go(r + 1, c)
    } else if (e.key === 'ArrowUp' && !e.shiftKey && onEdgeLine(t, true)) {
      e.preventDefault()
      if (r > 0) go(r - 1, c); else this.focusIdx(this.prevVisible(i), 'end')
    } else if (e.key === 'ArrowDown' && !e.shiftKey && onEdgeLine(t, false)) {
      e.preventDefault()
      if (r < nr - 1) go(r + 1, c)
      else {
        const n = this.nextVisible(i)
        if (n >= 0) this.focusIdx(n, 'start')
        else { const j = this.after(i); this.render({ id: this.blocks[j].id, at: 'start' }) }
      }
    }
  }

  keyHr(e, { i }) {
    const k = e.key
    if (k === 'Backspace' || k === 'Delete') {
      e.preventDefault()
      const p = this.prevVisible(i), n = this.nextVisible(i)
      const target = p >= 0 ? [this.blocks[p].id, 'end'] : n >= 0 ? [this.blocks[n].id, 'start'] : null
      this.blocks.splice(i, 1)
      if (!this.blocks.length) this.blocks.push(mk('p'))
      this.render(target ? { id: target[0], at: target[1] } : { id: this.blocks[0].id })
      this.changed()
    } else if (k === 'Enter') {
      e.preventDefault()
      const nb = mk('p', '', this.blocks[i].indent)
      this.blocks.splice(i + 1, 0, nb)
      this.render({ id: nb.id })
      this.changed()
    } else if (k === 'ArrowUp' || k === 'ArrowLeft') {
      e.preventDefault()
      this.focusIdx(this.prevVisible(i), 'end')
    } else if (k === 'ArrowDown' || k === 'ArrowRight') {
      e.preventDefault()
      this.focusIdx(this.nextVisible(i), 'start')
    }
  }

  onpaste(e) {
    if (this.ro) return
    const t = e.target.closest?.('.bw-t, .bw-cell')
    if (!t || !this.root.contains(t)) return
    e.preventDefault()
    const text = (e.clipboardData?.getData('text/plain') || '').replace(/\r\n?/g, '\n')
    if (!text) return
    const s = sel(), r = s.rangeCount ? s.getRangeAt(0) : null
    if (r && !r.collapsed && /^(https?:\/\/|mailto:)\S+$/i.test(text.trim())) {
      document.execCommand('createLink', false, text.trim())
      return this.sync(t)
    }
    if (t.classList.contains('bw-cell') || !text.trim().includes('\n')) {
      document.execCommand('insertText', false, text.replace(/\s*\n\s*/g, ' '))
      return this.sync(t)
    }
    this.pasteBlocks(t, text)
  }

  pasteBlocks(t, text) {
    const b = this.get(t.closest('.bw-b').dataset.id)
    const s = sel()
    if (s.rangeCount) s.getRangeAt(0).deleteContents()
    const items = parse(text)
    if (!items.length) return
    const rg = document.createRange()
    rg.selectNodeContents(t)
    if (s.rangeCount) rg.setStart(s.getRangeAt(0).startContainer, s.getRangeAt(0).startOffset)
    const tail = h('div')
    tail.append(rg.extractContents())
    const after = htmlToInline(tail)
    b.text = htmlToInline(t)
    for (const x of items) x.indent += b.indent
    let at = this.idx(b) + 1, last = b
    if (items[0].type === 'p' && items[0].text) b.text = joinInline(b.text, items.shift().text)
    else if (b.type === 'p' && !b.text) { this.blocks.splice(at - 1, 1); at-- }
    this.blocks.splice(at, 0, ...items)
    if (items.length) last = items.at(-1)
    let pos = 'end'
    if (after) {
      if (TEXT.has(last.type)) { pos = lenOf(last.text); last.text = joinInline(last.text, after) } else {
        const nb = mk('p', after, last.indent)
        this.blocks.splice(this.idx(last) + 1, 0, nb)
        last = nb
        pos = 0
      }
    }
    this.render({ id: last.id, at: pos })
    this.changed()
  }

  onmousedown(e) {
    // keep focus in the table cell when using the table buttons
    if (e.target.closest?.('.bw-tbtn, .bw-tog')) e.preventDefault()
  }

  onclick(e) {
    const tgt = e.target
    const a = tgt.closest?.('a[href]')
    if (a && !this.ro && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      window.open(a.href, '_blank', 'noopener,noreferrer')
      return
    }
    if (a && this.ro) return // default: opens in a new tab
    const hint = tgt.closest?.('.bw-hint')
    if (hint && !this.ro) {
      const tb = this.get(hint.dataset.for), nb = mk('p', '', tb.indent + 1)
      this.blocks.splice(this.idx(tb) + 1, 0, nb)
      this.render({ id: nb.id })
      return this.changed()
    }
    const c = this.ctx(e)
    if (c?.b.type === 'toggle' && tgt.closest('.bw-tog')) {
      c.b.open = !c.b.open
      const f = document.activeElement?.closest?.('.bw-b')
      this.render(f && this.root.contains(f) ? { id: f.dataset.id, at: 'end' } : null)
      if (!this.ro) this.changed()
      return
    }
    if (c?.b.type === 'table' && tgt.closest('.bw-tbtn')) return this.tableAct(c.b, tgt.closest('.bw-tbtn').dataset.act)
    if (c?.b.type === 'code' && c.b.lang === 'mermaid' && tgt.closest('.bw-diagram') && !this.ro) return this.focus(c.b.id, 'end')
    if (tgt === this.root && !this.ro) {
      const last = this.blocks.at(-1), el = this.els.get(last.id)
      if (el && e.clientY < el.getBoundingClientRect().bottom) return
      if (last.type === 'p' && !last.text && !last.indent) return this.focus(last.id)
      const nb = mk('p')
      this.blocks.push(nb)
      this.render({ id: nb.id })
      this.changed()
    }
  }

  onchange(e) {
    const c = this.ctx(e)
    if (!c || this.ro || !e.target.classList.contains('bw-check')) return
    c.b.checked = e.target.checked
    c.w.classList.toggle('bw-done', c.b.checked)
    this.changed()
  }

  tableAct(b, act) {
    const nc = b.rows[0].length, cur = this.lastCell?.id === b.id ? this.lastCell : null
    let r = cur ? Math.min(cur.r, b.rows.length - 1) : b.rows.length - 1, c = cur ? Math.min(cur.c, nc - 1) : nc - 1
    if (act === 'addRow') { b.rows.splice(r + 1, 0, Array(nc).fill('')); r++ }
    if (act === 'addCol') { for (const row of b.rows) row.splice(c + 1, 0, ''); b.align.splice(c + 1, 0, null); c++ }
    if (act === 'delRow') { b.rows.splice(r, 1); r = Math.max(0, r - 1) }
    if (act === 'delCol') { for (const row of b.rows) row.splice(c, 1); b.align.splice(c, 1); c = Math.max(0, c - 1) }
    if (!b.rows.length || !b.rows[0].length) {
      Object.assign(b, { type: 'p', text: '' })
      delete b.rows
      delete b.align
      this.render({ id: b.id })
    } else {
      this.lastCell = { id: b.id, r, c }
      this.render({ id: b.id, at: { r, c } })
    }
    this.changed()
  }

  onfocusin(e) {
    const c = this.ctx(e)
    if (!c) return
    if (e.target.classList.contains('bw-cell')) this.lastCell = { id: c.b.id, r: +e.target.dataset.r, c: +e.target.dataset.c }
    if (c.b.type === 'code' && c.b.lang === 'mermaid' && !this.ro) {
      c.w.classList.add('bw-editing')
      autosize(c.w.querySelector('textarea'))
    }
  }

  onfocusout(e) {
    const c = this.ctx(e)
    if (c?.b.type === 'code' && !c.w.contains(e.relatedTarget)) c.w.classList.remove('bw-editing')
  }
}
