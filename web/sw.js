// Burrow's service worker: lets the installed app open its shell offline. Served at /sw.js by
// the server, which fills in BUILD (a hash of every embedded asset) and SHELL (what to precache),
// so each new build is a new worker with a fresh cache.
//
// Rules:
// - Only same-origin GETs for the static shell are handled: the page at "/", /assets/*, the manifest.
// - Never /api/* (notes, files, downloads, uploads, auth), never /s/* share pages: those go
//   straight to the network and nothing from them is stored.
// - This build's files (/assets/v-<build>/…) never change: the cache answers them, the network only
//   when they aren't cached yet. Everything else is network first, so a new server build shows up
//   immediately; the cache answers only when the network fails (or is very slow).

const BUILD = "__BUILD__"
const SHELL = [/* __SHELL__ */]
const CACHE = 'burrow-' + BUILD
const SLOW_MS = 4000

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE)
    await c.addAll(SHELL.map(u => new Request(u, { cache: 'reload', credentials: 'same-origin' })))
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('burrow-') && k !== CACHE) await caches.delete(k)
    await self.clients.claim()
  })())
})

function cacheable(url, req) {
  if (req.method !== 'GET' || url.origin !== location.origin) return null
  const p = url.pathname
  if (p.startsWith('/api/') || p.startsWith('/s/') || p === '/sw.js') return null
  if (req.mode === 'navigate') return p === '/' ? '/' : null
  if (p.startsWith('/assets/') || p === '/manifest.webmanifest' || p === '/apple-touch-icon.png') return url.origin + p
  return null
}

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url)
  const key = cacheable(url, req)
  if (!key || req.headers.has('range')) return // the browser handles it as if there were no worker
  e.respondWith(url.pathname.startsWith('/assets/v-') ? cacheFirst(e, req, key) : networkFirst(e, req, key))
})

async function cacheFirst(e, req, key) {
  const cache = await caches.open(CACHE)
  const hit = await cache.match(key, { ignoreVary: true })
  if (hit) return hit
  const res = await fetch(req)
  if (res.status === 200 && res.type === 'basic' && !res.redirected) e.waitUntil(cache.put(key, res.clone()).catch(() => {}))
  return res
}

async function networkFirst(e, req, key) {
  const cache = await caches.open(CACHE)
  const net = fetch(req).then(res => {
    // Only complete, plain answers: no errors, redirects or opaque responses.
    if (res.status === 200 && res.type === 'basic' && !res.redirected) e.waitUntil(cache.put(key, res.clone()).catch(() => {}))
    return res
  })
  const hit = await cache.match(key, { ignoreVary: true, ignoreSearch: key === '/' })
  if (!hit) return net
  const slow = new Promise(r => setTimeout(() => r(hit), SLOW_MS))
  return Promise.race([net.catch(() => hit), slow])
}
