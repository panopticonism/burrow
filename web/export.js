// burrow print and HTML export, loaded on first use from the page menu (⋯ in the top bar).
//
// print(ctx, {pdf}) prepares the open page for paper (Editor.printMode), waits until diagrams, math,
// dashboards, bases and images have rendered, then opens the print dialog.
//
// exportHtml(ctx) renders the note with a read-only editor (as History's preview does) in an
// off-screen container, waits for the same renders and saves one self-contained .html file: the
// editor, link, bases, KaTeX and print styles inline (light colours, with a dark variant), images as
// data URIs up to 10 MB in all, diagrams as inline SVG, links to other notes as plain text, other
// files as links next to the file (relative to the note), and no scripts.
import { safeFileName, exportHref, planImages, fileRef, relPath, rootTokens, minifyCss, cssUrls, replaceCssUrls, htmlDoc, escHtml } from './print.js'

export const IMAGE_CAP = 10 * 1024 * 1024
const frames = n => new Promise(r => { const f = () => (--n <= 0 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f) })

export async function print(ctx, { pdf = false } = {}) {
  const ed = ctx.editor()
  if (!ed) return
  const busy = ctx.busyToast(pdf ? 'Preparing the PDF…' : 'Preparing to print…')
  ctx.prepare(true)
  try { await ed.settle() } catch {} finally { busy.done() }
  if (pdf) ctx.toast('Choose “Save as PDF” in the print dialog')
  await frames(2)
  window.print()
  // `afterprint` undoes the preparation; where a browser doesn't send it, the next interaction does
  const undo = () => { for (const t of ['pointermove', 'keydown', 'focus']) removeEventListener(t, undo, true); ctx.prepare(false) }
  setTimeout(() => { if (ctx.prepared()) for (const t of ['pointermove', 'keydown', 'focus']) addEventListener(t, undo, true) }, 300)
}

// ---------- HTML export ----------

const asset = n => fetch('/assets/' + n, { credentials: 'same-origin' }).then(r => (r.ok ? r.text() : ''), () => '')
const dataUrl = blob => new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(f.result); f.onerror = () => rej(f.error); f.readAsDataURL(blob) })

// what the app shell gives every page, the layout of the exported page and its screen-only bits
const EXPORT_CSS = `
*, *::before, *::after { box-sizing: border-box; }
html { background: var(--bg); }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 var(--font); -webkit-font-smoothing: antialiased; }
[hidden] { display: none !important; }
svg:not(.bw-diagram svg) { width: 16px; height: 16px; flex: none; display: block; }
kbd { font: 12px/1 var(--mono); }
.ex-scroll { container-type: inline-size; }
.ex-page { max-width: 760px; margin: 0 auto; padding: 56px 64px 96px; }
.ex-page .print-title { display: block; margin: 0 0 12px; font-size: 34px; line-height: 1.2; font-weight: 700; letter-spacing: -.02em; overflow-wrap: anywhere; }
.ex-page .bw-editor { padding-bottom: 0; cursor: auto; }
.ex-page .bw-print-props { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 20px; margin: 0 0 18px; padding: 0 0 12px;
  border-bottom: 1px solid var(--border); font-size: 14px; line-height: 1.45; }
.ex-page .bw-print-props dt { margin: 0; color: var(--muted); }
.ex-page .bw-print-props dd { margin: 0; overflow-wrap: anywhere; }
.ex-page .bw-print-props pre { grid-column: 1 / -1; margin: 0; font: 13px/1.5 var(--mono); white-space: pre-wrap; }
a.bw-emb-card { text-decoration: none !important; color: var(--fg) !important; }
a.bw-emb-card::before { content: none !important; }
.bw-emb-note .bw-emb-card, .bw-emb-missing .bw-emb-card { cursor: default; }
.bw-mermaid .bw-diagram { cursor: auto; }
.bv-scroll, .bv-embed .bv-scroll { max-height: none !important; }
.bv-table thead th { position: static; }
@media (prefers-color-scheme: dark) { .bw-mermaid .bw-diagram { background: #fdfcfa; } }
@media (max-width: 759px) { .ex-page { padding: 24px 16px 48px; } .ex-page .print-title { font-size: 28px; } }
@media print { .ex-page { max-width: none; padding: 0; } .ex-page .print-title { font-size: 22pt; } }
`

const EMB_TYPES = ['image', 'pdf', 'audio', 'video', 'base', 'basev', 'note', 'missing', 'file']
const embType = x => EMB_TYPES.find(t => x.classList.contains('bw-emb-' + t)) || 'file'

/** The HTML file of the open note, as {html, over: images left as links}. */
export async function renderHtml(ctx) {
  const title = ctx.title(), from = ctx.notePath()
  const frame = document.createElement('div')
  // off screen, the width of the page's text column; lazy images are switched to eager by printMode
  frame.style.cssText = 'position:fixed;left:-20000px;top:0;width:632px;container-type:inline-size;pointer-events:none;contain:layout style'
  frame.setAttribute('aria-hidden', 'true')
  const host = document.createElement('div')
  frame.append(host)
  document.body.append(frame)
  let viewer = null
  try {
    viewer = ctx.makeViewer(host)
    viewer.load(ctx.text())
    viewer.printMode(true)
    await viewer.settle()
    const { body, over } = await buildBody(host, ctx, title, from)
    const css = await buildCss(host)
    return { html: htmlDoc({ title, css, body }), over }
  } finally {
    try { viewer?.destroy() } catch {}
    frame.remove()
  }
}

export async function exportHtml(ctx) {
  const title = ctx.title()
  const busy = ctx.busyToast('Preparing HTML…')
  let r
  try { r = await renderHtml(ctx) }
  catch (e) { busy.done(); return ctx.toastErr(e, 'Couldn’t export this page: ' + (e && e.message || 'something went wrong')) }
  busy.done()
  ctx.save(new Blob([r.html], { type: 'text/html;charset=utf-8' }), safeFileName(title, 'html'))
  if (r.over.length) {
    const mb = r.over.reduce((a, x) => a + (Number.isFinite(x.size) ? x.size : 0), 0) / 1048576
    const n = r.over.length
    ctx.toast(`${n} image${n === 1 ? '' : 's'}${mb ? ` (${mb.toFixed(1)} MB)` : ''} went over the 10 MB limit and stay${n === 1 ? 's' : ''} as a link to the file.`, 'err')
  }
}

const DROP = ['.bw-props', '.bw-code-btn', '.bw-tmenu-btn', '.bw-emb-btn', '.bw-emb-frame', '.bw-co-fold', '.bw-hint', '.bw-upl', '.bw-code-lang > svg',
  '.bv-btn', '.bv-more', '.bv-tab-add', '.bv-tab-more', '.bv-addcol', '.bv-th-add', '.bv-td-add', '.bv-skel', '.bv-pop', '.bv-menu', '.bv-dropbar',
  '.bv-tab[aria-selected="false"]', 'script', 'iframe', 'object', 'embed', 'noscript', 'textarea', 'input:not([type="checkbox"])', 'link', 'meta']
const KEEP_ATTR = /^(class|id|style|href|src|alt|title|width|height|colspan|rowspan|checked|disabled|lang|dir|role|data-[\w-]+|aria-(label|hidden|selected|checked)|viewBox|xmlns(:\w+)?)$/i

async function buildBody(host, ctx, title, from) {
  // states that live in properties become attributes, so the copy keeps them
  for (const c of host.querySelectorAll('input[type="checkbox"]')) c.toggleAttribute('checked', c.checked)
  const root = host.cloneNode(true)
  for (const n of root.querySelectorAll(DROP.join(','))) n.remove()
  // buttons that remain are labels (toggle marks, tab names, column heads)
  for (const b of root.querySelectorAll('button')) {
    const s = document.createElement('span')
    for (const a of b.attributes) if (KEEP_ATTR.test(a.name) && !/^aria-(expanded|haspopup|controls)$/.test(a.name)) s.setAttribute(a.name, a.value)
    s.append(...b.childNodes)
    b.replaceWith(s)
  }
  // embeds: images stay (inlined below), base views stay as rendered, files become links to the file
  for (const x of root.querySelectorAll('.md-embed')) {
    const type = embType(x)
    if (type === 'image' || type === 'base' || type === 'basev') continue
    const card = x.querySelector('.bw-emb-card')
    if (!card) continue
    card.removeAttribute('title'); card.removeAttribute('tabindex'); card.removeAttribute('role')
    if (type === 'note' || type === 'missing') continue
    const r = ctx.resolve(x.dataset.t, x.dataset.embed)
    const href = r && r.path && ctx.isPath(r.path) ? relPath(from, r.path) : x.dataset.t ? encodeURI(String(x.dataset.t).split('|')[0].split('#')[0]) : null
    if (!href) continue
    const a = document.createElement('a')
    a.className = card.className
    a.href = href
    a.append(...card.childNodes)
    card.replaceWith(a)
  }
  // links: external ones and in-page anchors stay; links to notes can't resolve here, so they are text
  for (const a of root.querySelectorAll('a')) {
    if (a.classList.contains('bw-emb-card')) continue
    const href = a.getAttribute('href')
    if (a.hasAttribute('data-wikilink') || a.classList.contains('md-wl') || exportHref(href) === 'text') { a.replaceWith(...a.childNodes); continue }
    a.setAttribute('rel', 'noopener noreferrer')
    a.removeAttribute('target')
  }
  // images: data URIs while the total stays under the cap, the rest as relative links
  const imgs = [...root.querySelectorAll('img')]
  const srcs = [...new Set(imgs.map(i => i.getAttribute('src')).filter(Boolean))]
  const got = await Promise.all(srcs.map(async src => {
    if (src.startsWith('data:')) return { src, size: 0, url: src }
    try {
      const r = await fetch(src, { credentials: 'same-origin' })
      if (!r.ok) throw new Error(String(r.status))
      const blob = await r.blob()
      return { src, size: blob.size, blob }
    } catch { return { src, size: Infinity } }
  }))
  const plan = planImages(got, IMAGE_CAP)
  const map = new Map()
  for (const g of got) {
    if (plan.keep.has(g.src)) map.set(g.src, g.url || await dataUrl(g.blob))
    else {
      const ref = fileRef(g.src)
      map.set(g.src, ref && ref.path != null && ctx.isPath(ref.path) ? relPath(from, ref.path) : ref && ref.raw ? encodeURI(ref.raw) : '')
    }
  }
  for (const img of imgs) {
    const v = map.get(img.getAttribute('src'))
    if (v) img.setAttribute('src', v); else img.removeAttribute('src')
    for (const a of ['loading', 'decoding', 'draggable', 'srcset']) img.removeAttribute(a)
  }
  // nothing that runs: no handlers, no javascript: URLs, nothing editable
  for (const n of [root, ...root.querySelectorAll('*')]) {
    for (const a of [...n.attributes]) {
      const nm = a.name.toLowerCase()
      if (nm.startsWith('on') || nm === 'contenteditable' || nm === 'spellcheck' || nm === 'tabindex' || nm === 'draggable' || nm === 'popover') n.removeAttribute(a.name)
      else if (/^(href|src|xlink:href|action|formaction)$/.test(nm) && /^\s*(javascript|vbscript|data:text\/html)/i.test(a.value)) n.removeAttribute(a.name)
    }
  }
  root.classList.add('bw-ro')
  const over = plan.over.filter(o => !String(o.src).startsWith('data:'))
  const body = `<div class="ex-scroll"><main class="ex-page"><h1 class="print-title">${escHtml(title)}</h1>\n${root.outerHTML}\n</main></div>`
  return { body, over }
}

async function buildCss(host) {
  const [app, editor, links, print] = await Promise.all(['app.css', 'editor.css', 'links.css', 'print.css'].map(asset))
  const bases = host.querySelector('.bv') ? await asset('bases.css') : ''
  const math = host.querySelector('.katex') ? await katexCss() : ''
  const tok = rootTokens(app)
  return minifyCss([tok.light, tok.dark, EXPORT_CSS, editor, links, bases, math, print].join('\n'))
}

// KaTeX's stylesheet with its fonts as data URIs (only on pages with math; ~260 KB of woff2)
async function katexCss() {
  const css = await asset('katex.min.css')
  const base = new URL('/assets/', location.origin)
  const map = new Map()
  await Promise.all(cssUrls(css).map(async u => {
    try {
      const r = await fetch(new URL(u, base), { credentials: 'same-origin' })
      if (r.ok) map.set(u, await dataUrl(await r.blob()))
    } catch {}
  }))
  return replaceCssUrls(css, map)
}
