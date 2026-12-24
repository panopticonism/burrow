// node tests/contrast.test.mjs: text colours can be read on the backgrounds they're used on (WCAG AA, 4.5:1)
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const css = fs.readFileSync(new URL('../web/app.css', import.meta.url), 'utf8')
const tokens = block => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/g)].map(m => [m[1], m[2]]))
const dark = css.indexOf('@media (prefers-color-scheme: dark)')
const themes = { light: tokens(css.slice(0, dark)), dark: tokens(css.slice(dark, css.indexOf('\n}\n', dark))) }
const lum = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }

for (const [name, t] of Object.entries(themes)) {
  test(`${name}: text on the page and the sidebar`, () => {
    for (const fg of ['fg', 'muted', 'faint', 'accent', 'danger']) for (const bg of ['bg', 'side-bg']) {
      const r = ratio(t[fg], t[bg])
      assert.ok(r >= 4.5, `--${fg} on --${bg}: ${r.toFixed(2)}`)
    }
  })
}
