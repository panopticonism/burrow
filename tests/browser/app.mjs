// Runs a real Burrow on a scratch folder and drives it in headless Chrome. No packages: Node 22+ and Chrome.
//   const app = await open({ 'Page.md': 'text\n' })   // logged in
//   await app.go('Page.md'); await app.caretAfter('text'); await app.type(' more')
//   await until(() => app.read('Page.md') === 'text more\n')
// BURROW_BIN and CHROME override the binaries. Browser traffic goes through a small proxy, so a test can
// act out a server that is stopped (stop/start) or a proxy whose server is away (app.gateway(true)).
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const PW = 'test-pass-1'
const ROOT = path.join(import.meta.dirname, '../..')
const first = list => list.find(p => p && fs.existsSync(p))
const targets = [process.env.CARGO_TARGET_DIR, path.join(ROOT, 'target')].filter(Boolean)
const BIN = process.env.BURROW_BIN || targets.flatMap(d => ['debug', 'fast', 'release'].map(p => path.join(d, p, 'burrow')))
  .filter(p => fs.existsSync(p)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
const CHROME = process.env.CHROME || first(['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'])

export const sleep = ms => new Promise(r => setTimeout(r, ms))
export async function until(fn, what = String(fn), ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await fn()) return
  throw new Error(`not true after ${ms} ms: ${what}`)
}
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)) }) })
const exited = p => (p.exitCode !== null || p.signalCode ? Promise.resolve() : new Promise(r => p.once('exit', r)))

const VK = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, '\\': 220 }

export async function open(files = {}, { mobile = false, dark = true, width = mobile ? 390 : 1400, height = mobile ? 844 : 900 } = {}) {
  if (!BIN) throw new Error('no burrow binary: run cargo build, or set BURROW_BIN')
  if (!CHROME) throw new Error('Chrome not found: set CHROME')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burrow-ui-')), notes = path.join(tmp, 'notes')
  const file = p => path.join(notes, p)
  const write = (p, text) => { fs.mkdirSync(path.dirname(file(p)), { recursive: true }); fs.writeFileSync(file(p), text) }
  fs.mkdirSync(notes)
  for (const p in files) write(p, files[p])

  // ---- the server, and the proxy in front of it
  const port = await freePort()
  let server = null, away = false, stopped = false
  const start = async (env = {}) => {
    stopped = false
    server = spawn(BIN, { env: { PATH: process.env.PATH, BURROW_NOTES_DIR: notes, BURROW_ADDR: `127.0.0.1:${port}`, BURROW_PASSWORD: PW, ...env }, stdio: ['ignore', 'ignore', 'inherit'] })
    await until(() => fetch(`http://127.0.0.1:${port}/healthz`).then(r => r.ok, () => false), 'the server answers')
  }
  const stop = async () => { stopped = true; if (server) { server.kill(); await exited(server) } }
  await start()
  const proxy = http.createServer((req, res) => {
    if (stopped) return req.socket.destroy()
    if (away) { res.writeHead(502, { 'content-type': 'text/html' }); return res.end('<h1>Bad gateway</h1>') }
    const up = http.request({ port, host: '127.0.0.1', path: req.url, method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
    up.on('error', () => res.destroy())
    req.pipe(up)
  })
  await new Promise(r => proxy.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${proxy.address().port}/`

  // ---- Chrome
  const profile = path.join(tmp, 'chrome')
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--window-size=${width},${height}`,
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
  const scheme = v => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: v }] })
  await scheme(dark ? 'dark' : 'light')

  // ---- the page
  const ev = async code => {
    const r = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true, userGesture: true })
    if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n  in: ${code}`)
    return r.result.value
  }
  const see = (code, ms) => until(() => ev(code).catch(() => false), code, ms)
  const load = async (url = '') => {
    await ev('window.__old = 1').catch(() => {})
    await send('Page.navigate', { url: base + '?' + ++seq + url })
    await see(`!window.__old && document.readyState === 'complete'`, 15000)
  }
  const login = () => ev(`fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: '${PW}' }) }).then(r => r.status)`)
  const hash = p => '#/' + p.split('/').map(encodeURIComponent).join('/')
  const shown = p => see(`location.hash === ${JSON.stringify(hash(p))} && !!document.querySelector('.bw-editor') && document.querySelector('.bw-editor').offsetParent !== null || !!document.querySelector('.bv-wrap, .bv-table')`)
  // follow a link in the app; `fresh` loads the whole app at that page, as a new tab does
  const go = async (p, { fresh = false } = {}) => {
    if (fresh) await load(hash(p)); else await ev(`location.hash = ${JSON.stringify(hash(p))}`)
    await shown(p); await sleep(250)
  }
  const key = async (name, mods = '') => {
    const m = /alt/.test(mods) * 1 | /ctrl/.test(mods) * 2 | /meta/.test(mods) * 4 | /shift/.test(mods) * 8
    const p = { key: name, code: VK[name] ? name : `Key${name.toUpperCase()}`, windowsVirtualKeyCode: VK[name] || name.toUpperCase().charCodeAt(0), modifiers: m }
    const text = name === 'Enter' ? '\r' : name.length === 1 && !(m & 7) ? name : undefined
    const commands = name === 'a' && mods === mod ? ['selectAll'] : [] // Chrome leaves this one to the system
    await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...p, text, commands })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...p })
    await sleep(30)
  }
  // the app's own modifier: Cmd where Chrome says it runs on a Mac, else Ctrl
  const mod = process.platform === 'darwin' ? 'meta' : 'ctrl'
  const type = async text => { for (const c of text) c === '\n' ? await key('Enter') : await send('Input.dispatchKeyEvent', { type: 'char', text: c }) }
  const box = async sel => {
    const r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
    if (!r) throw new Error(`nothing matches ${sel}`)
    return r
  }
  const mouse = (kind, x, y, o = {}) => send('Input.dispatchMouseEvent', { type: kind, x, y, button: 'left', buttons: kind === 'mouseReleased' ? 0 : 1, clickCount: 1, ...o })
  const click = async (sel, o = {}) => {
    const r = await box(sel), x = r.x + r.w / 2, y = r.y + r.h / 2
    await mouse('mouseMoved', x, y, { buttons: 0 }); await mouse('mousePressed', x, y, o); await mouse('mouseReleased', x, y, o)
    await sleep(80)
  }
  const drag = async (from, to) => {
    const a = await box(from), b = await box(to), at = (r, k) => r[k] + (k === 'x' ? r.w : r.h) / 2
    await mouse('mouseMoved', at(a, 'x'), at(a, 'y'), { buttons: 0 }); await mouse('mousePressed', at(a, 'x'), at(a, 'y'))
    for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', at(a, 'x') + (at(b, 'x') - at(a, 'x')) * i / 8, at(a, 'y') + (at(b, 'y') - at(a, 'y')) * i / 8); await sleep(16) }
    await mouse('mouseReleased', at(b, 'x'), at(b, 'y'))
    await sleep(80)
  }
  const caretAfter = text => ev(`(() => {
    const w = document.createTreeWalker(document.querySelector('.bw-editor'), 4), t = ${JSON.stringify(text)}
    for (let n; n = w.nextNode();) { const i = n.data.indexOf(t); if (i < 0) continue
      n.parentElement.closest('[contenteditable=true]').focus(); getSelection().collapse(n, i + t.length); return }
    throw new Error('not on the page: ' + t) })()`)
  const text = (sel = '.bw-editor') => ev(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`)
  const shot = async name => {
    const dir = process.env.SHOTS; if (!dir) return
    const r = await send('Page.captureScreenshot', { format: 'png' })
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name + '.png'), Buffer.from(r.data, 'base64'))
  }
  const close = async () => {
    ws.close(); chrome.kill(); proxy.close(); proxy.closeAllConnections()
    await Promise.all([stop(), Promise.race([exited(chrome), sleep(3000)])])
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  try { await load(); if (await login() !== 200) throw new Error('login failed'); await load() } catch (e) { await close(); throw e }
  return {
    base, mod, errors, send, ev, see, load, login, go, key, type, click, drag, box, mouse, caretAfter, text, shot, scheme, write, start, stop, close,
    gateway: v => { away = v },
    read: p => (fs.existsSync(file(p)) ? fs.readFileSync(file(p), 'utf8') : null),
    has: p => fs.existsSync(file(p)),
    list: () => fs.readdirSync(notes).filter(n => n[0] !== '.').sort(),
    status: () => text('.status'),
  }
}
