// Headless Chrome over its debugging protocol. No packages; CHROME names another binary.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const CHROME = process.env.CHROME || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => fs.existsSync(p))
const VK = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, '.': 190 }

export async function launch({ tmp, width, height, mobile, until, exited }) {
  if (!CHROME) throw new Error('Chrome not found: set CHROME')
  const profile = path.join(tmp, 'chrome')
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--window-size=${width},${height}`,
    // a build server has no mouse, and Chrome then says (hover: none)
    ...(mobile ? [] : ['--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4']),
    '--no-first-run', '--hide-scrollbars', ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank'], { stdio: 'ignore' })
  let target
  await until(async () => {
    try {
      const p = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]
      return target = (await (await fetch(`http://127.0.0.1:${p}/json`)).json()).find(t => t.type === 'page')
    } catch { return false }
  }, 'Chrome starts', 20000)
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((r, no) => { ws.onopen = r; ws.onerror = no })
  let seq = 0
  const waiting = new Map(), errors = []
  ws.onmessage = m => {
    const d = JSON.parse(m.data)
    if (d.id) { waiting.get(d.id)?.(d); waiting.delete(d.id) }
    else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text)
    else if (d.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true })
  }
  const send = (method, params = {}) => new Promise((ok, no) => {
    const id = ++seq
    waiting.set(id, d => (d.error ? no(new Error(`${method}: ${d.error.message}`)) : ok(d.result)))
    ws.send(JSON.stringify({ id, method, params }))
  })
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable')
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
  if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true })
  return {
    errors,
    nav: url => send('Page.navigate', { url }),
    ev: async code => {
      const r = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true, userGesture: true })
      if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n  in: ${code}`)
      return r.result.value
    },
    key: async (name, mods, mod) => {
      const m = /alt/.test(mods) * 1 | /ctrl/.test(mods) * 2 | /meta/.test(mods) * 4 | /shift/.test(mods) * 8
      const p = { key: name, code: VK[name] ? name : /\d/.test(name) ? `Digit${name}` : name === '?' ? 'Slash' : `Key${name.toUpperCase()}`, windowsVirtualKeyCode: VK[name] || name.toUpperCase().charCodeAt(0), modifiers: m }
      const text = name === 'Enter' ? '\r' : name.length === 1 && !(m & 7) ? name : undefined
      const commands = name === 'a' && mods === mod ? ['selectAll'] : [] // Chrome leaves this one to the system
      await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...p, text, commands })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...p })
    },
    char: c => send('Input.dispatchKeyEvent', { type: 'char', text: c }),
    // text from an input method, as for Japanese or an accent
    compose: async t => {
      await send('Input.imeSetComposition', { text: t, selectionStart: t.length, selectionEnd: t.length })
      await send('Input.insertText', { text: t })
    },
    mouse: (kind, x, y, { shift, ...o } = {}) => send('Input.dispatchMouseEvent', { modifiers: shift ? 8 : 0, type: kind, x, y, button: 'left', buttons: kind === 'mouseReleased' ? 0 : 1, clickCount: 1, ...o }),
    scheme: v => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: v }] }),
    clearCookies: () => send('Network.clearBrowserCookies'),
    shot: async () => Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'),
    close: () => { ws.close(); chrome.kill(); return exited(chrome) },
  }
}
