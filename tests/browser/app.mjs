// Runs a real Burrow on a scratch folder and drives it in headless Chrome, or in Safari's engine with
// BROWSER=webkit (see webkit.mjs). Node 22+.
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

export const WEBKIT = process.env.BROWSER === 'webkit'
const { launch } = await import(WEBKIT ? './webkit.mjs' : './chrome.mjs')

const PW = 'test-pass-1'
const ROOT = path.join(import.meta.dirname, '../..')
const targets = [process.env.CARGO_TARGET_DIR, path.join(ROOT, 'target')].filter(Boolean)
const BIN = process.env.BURROW_BIN || targets.flatMap(d => ['debug', 'fast', 'release'].map(p => path.join(d, p, 'burrow')))
  .filter(p => fs.existsSync(p)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]

export const sleep = ms => new Promise(r => setTimeout(r, ms))
export async function until(fn, what = String(fn), ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await fn()) return
  throw new Error(`not true after ${ms} ms: ${what}`)
}
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)) }) })
const exited = p => (p.exitCode !== null || p.signalCode ? Promise.resolve() : new Promise(r => p.once('exit', r)))

export async function open(files = {}, { mobile = false, dark = true, width = mobile ? 390 : 1400, height = mobile ? 844 : 900 } = {}) {
  if (!BIN) throw new Error('no burrow binary: run cargo build, or set BURROW_BIN')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burrow-ui-')), notes = path.join(tmp, 'notes')
  const file = p => path.join(notes, p)
  const write = (p, text) => { fs.mkdirSync(path.dirname(file(p)), { recursive: true }); fs.writeFileSync(file(p), text) }
  fs.mkdirSync(notes)
  for (const p in files) write(p, files[p])

  // ---- the server, and the proxy in front of it
  const port = await freePort()
  let server = null, away = false, stopped = false
  const start = async (env = {}) => {
    if (!stopped && server) return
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

  const { errors, ...page } = await launch({ tmp, width, height, mobile, until, exited }).catch(async e => { await stop(); proxy.close(); throw e })
  const { ev, mouse, scheme } = page
  await scheme(dark ? 'dark' : 'light')
  let seq = 0

  // ---- the page
  const see = (code, ms) => until(() => ev(code).catch(() => false), code, ms).catch(async e => {
    const said = await ev(`document.querySelector('.toasts')?.innerText`).catch(() => '')
    throw said ? new Error(`${e.message}\n  the app says: ${said}`) : e
  })
  const load = async (url = '') => {
    await ev('window.__old = 1').catch(() => {})
    await page.nav(base + '?' + ++seq + url)
    await see(`!window.__old && document.readyState === 'complete'`, 15000)
    // the app opens its first page as it starts, which would win over a link followed before that
    await see(`[...document.querySelectorAll('.card, .page, .empty, .bv-wrap, .trash-host, .set-host')].some(n => n.offsetHeight)`, 15000).catch(() => {})
  }
  const login = () => ev(`fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: '${PW}' }) }).then(r => r.status)`)
  const hash = p => '#/' + p.split('/').map(encodeURIComponent).join('/')
  const shown = p => see(`location.hash === ${JSON.stringify(hash(p))} && document.querySelector('.title')?.dataset.path === ${JSON.stringify(p)} && !!document.querySelector('.bw-editor')?.offsetParent || !!document.querySelector('.bv-wrap, .bv-table')`)
  // follow a link in the app; `fresh` loads the whole app at that page, as a new tab does
  const go = async (p, { fresh = false } = {}) => {
    if (fresh) await load(hash(p)); else await ev(`location.hash = ${JSON.stringify(hash(p))}`)
    await shown(p); await sleep(250)
  }
  // the app's own modifier: Cmd where the browser says it runs on a Mac, else Ctrl
  const mod = process.platform === 'darwin' ? 'meta' : 'ctrl'
  const key = async (name, mods = '') => { await page.key(name, mods, mod); await sleep(30) }
  const type = async text => { for (const c of text) c === '\n' ? await key('Enter') : await page.char(c) }
  // where something is, once it's there and has stopped moving; `text`: the first that starts with it
  const box = async (sel, text = '') => {
    let was = ''
    for (const end = Date.now() + 8000; Date.now() < end; await sleep(40)) {
      const r = await ev(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find(n => n.textContent.trim().startsWith(${JSON.stringify(text)})); if (!e) return null
        e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
      const now = JSON.stringify(r)
      if (r && now === was) return r
      was = now
    }
    throw new Error(`nothing matches ${sel} ${text}`)
  }
  const click = async (sel, { text, ...o } = {}) => {
    const r = await box(sel, text), x = r.x + r.w / 2, y = r.y + r.h / 2
    await mouse('mouseMoved', x, y, { buttons: 0 }); await mouse('mousePressed', x, y, o); await mouse('mouseReleased', x, y, o)
    await sleep(80)
  }
  // `rest`: how long to stay over the target; dragging and dropping needs some
  const drag = async (from, to, rest = 0) => {
    const a = await box(from), b = await box(to), at = (r, k) => r[k] + (k === 'x' ? r.w : r.h) / 2
    await mouse('mouseMoved', at(a, 'x'), at(a, 'y'), { buttons: 0 }); await mouse('mousePressed', at(a, 'x'), at(a, 'y'))
    for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', at(a, 'x') + (at(b, 'x') - at(a, 'x')) * i / 8, at(a, 'y') + (at(b, 'y') - at(a, 'y')) * i / 8); await sleep(16) }
    if (rest) { await sleep(rest); await mouse('mouseMoved', at(b, 'x') + 1, at(b, 'y')); await sleep(rest) }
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
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name + '.png'), await page.shot())
  }
  const close = async () => {
    proxy.close(); proxy.closeAllConnections()
    await Promise.all([stop(), Promise.race([page.close(), sleep(3000)])])
    // Chrome's helpers may still be writing their last files
    for (let i = 0; i < 20; i++) try { fs.rmSync(tmp, { recursive: true, force: true }); break } catch { await sleep(200) }
  }
  try { await load(); if (await login() !== 200) throw new Error('login failed'); await load() } catch (e) { await close(); throw e }
  return {
    base, tmp, notes, mod, errors, ev, nav: page.nav, compose: page.compose, clearCookies: page.clearCookies, see, load, login, go, key, type, click, drag, box, mouse, caretAfter, text, shot, scheme, write, start, stop, close,
    gateway: v => { away = v },
    read: p => (fs.existsSync(file(p)) ? fs.readFileSync(file(p), 'utf8') : null),
    has: p => fs.existsSync(file(p)),
    list: () => fs.readdirSync(notes).filter(n => n[0] !== '.').sort(),
    status: () => text('.status'),
  }
}
