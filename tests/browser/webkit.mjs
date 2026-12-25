// Safari's engine, in Playwright's build of it. That is close to Safari on a Mac; it isn't an iPhone, whose
// keyboard, scrolling and Home Screen app need a real one. Install it anywhere, and point NODE_PATH there:
//   npm i playwright-core@1.66.1 && npx playwright-core install webkit
import { createRequire } from 'node:module'

const NAMES = { alt: 'Alt', ctrl: 'Control', meta: 'Meta', shift: 'Shift' }

export async function launch({ width, height, mobile }) {
  const { webkit } = createRequire(import.meta.url)('playwright-core')
  const browser = await webkit.launch()
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile })
  const page = await context.newPage(), errors = []
  page.on('pageerror', e => errors.push(e.stack || e.message))
  page.on('dialog', d => d.accept())
  return {
    errors,
    nav: url => page.goto(url, { waitUntil: 'commit' }),
    ev: code => page.evaluate(code),
    key: (name, mods) => page.keyboard.press([...mods.split(' ').filter(Boolean).map(m => NAMES[m]), name].join('+')),
    char: c => page.keyboard.type(c),
    compose: null, // Playwright has no input method
    mouse: async (kind, x, y, { clickCount = 1, shift = false } = {}) => {
      if (shift) await page.keyboard.down('Shift')
      await page.mouse.move(x, y)
      if (kind === 'mousePressed') await page.mouse.down({ clickCount })
      if (kind === 'mouseReleased') await page.mouse.up({ clickCount })
      if (shift) await page.keyboard.up('Shift')
    },
    scheme: v => page.emulateMedia({ colorScheme: v }),
    clearCookies: () => context.clearCookies(),
    shot: () => page.screenshot(),
    close: () => browser.close(),
  }
}
