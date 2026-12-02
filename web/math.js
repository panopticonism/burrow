// burrow math: KaTeX (vendored, web/vendor/katex) rendered lazily. Its script, stylesheet and fonts
// are only fetched by a page that shows a formula. Rendering never throws: a formula KaTeX can't
// read shows its source, muted, with the error as a tooltip (inline) or a line below (display).
import { escapeHtml } from './md.js'

let P = null
export const katexReady = () => !!window.katex
export function loadKatex() {
  if (window.katex) return Promise.resolve(window.katex)
  return (P ||= new Promise((res, rej) => {
    const fail = () => { P = null; css.remove(); s.remove(); rej(new Error('Could not load the math renderer')) }
    const css = document.createElement('link'), s = document.createElement('script')
    let n = 0
    const one = () => { if (++n === 2) window.katex ? res(window.katex) : fail() }
    css.rel = 'stylesheet'
    css.href = new URL('./katex.min.css', import.meta.url).href
    css.onload = one
    css.onerror = fail
    s.src = new URL('./katex.min.js', import.meta.url).href
    s.onload = one
    s.onerror = fail
    document.head.append(css, s)
  }))
}

const cache = new Map()
const OPTS = { throwOnError: true, strict: 'ignore', trust: false, output: 'htmlAndMathml', maxSize: 50, maxExpand: 1000 }
const errText = e => String(e?.message || e || 'Math error').replace(/^KaTeX parse error:\s*/, '').replace(/ at position \d+:[\s\S]*$/, '').replace(/:\s*$/, '')
/** HTML of a formula (KaTeX must be loaded) */
export function mathHtml(tex, display) {
  const key = (display ? 'D' : 'I') + tex
  let html = cache.get(key)
  if (html != null) return html
  try {
    html = window.katex.renderToString(tex, { ...OPTS, displayMode: !!display })
  } catch (e) {
    const msg = errText(e)
    html = display
      ? `<span class="bw-math-err bw-math-err-d"><span class="bw-math-err-src">${escapeHtml(tex)}</span><span class="bw-math-err-msg">${escapeHtml(msg)}</span></span>`
      : `<span class="bw-math-err" title="${escapeHtml(msg)}">${escapeHtml(tex)}</span>`
  }
  if (cache.size > 400) cache.clear()
  cache.set(key, html)
  return html
}
