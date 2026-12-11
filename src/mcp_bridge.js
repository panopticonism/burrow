// Burrow for Claude Desktop: passes MCP messages between Claude (stdio, one JSON message per line) and a
// Burrow server's /mcp endpoint (HTTP). Burrow serves this file inside burrow.mcpb (src/mcp.rs).
// Needs Node 18 or later (Claude Desktop brings its own); no packages.
'use strict'
const readline = require('readline')

const URL_ = (process.env.BURROW_URL || '').trim()
const TOKEN = (process.env.BURROW_TOKEN || '').trim()
const NAMED = ['tools/call', 'resources/read', 'prompts/get']
// The version agreed on by an `initialize` handshake (older clients); newer ones name it in each message.
let legacy = '2025-06-18'
let pending = 0
let closed = false

const out = m => process.stdout.write(JSON.stringify(m) + '\n')
// A header value: plain ASCII as is, anything else as =?base64?…?=
const enc = v => /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(v) && !(v.startsWith('=?base64?') && v.endsWith('?='))
  ? v : '=?base64?' + Buffer.from(v, 'utf8').toString('base64') + '?='
const fail = (id, message) => { if (id !== undefined && id !== null) out({ jsonrpc: '2.0', id, error: { code: -32603, message } }) }

function handle(body) {
  if (body && body.result && typeof body.result.protocolVersion === 'string') legacy = body.result.protocolVersion
  out(body)
}

async function send(msg) {
  const id = msg.id
  if (!URL_ || !TOKEN) return fail(id, 'Burrow: set the address and the access token in the extension’s settings.')
  const p = msg.params || {}
  const meta = p._meta || {}
  const h = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: 'Bearer ' + TOKEN,
    'mcp-protocol-version': meta['io.modelcontextprotocol/protocolVersion'] || legacy,
  }
  if (typeof msg.method === 'string') h['mcp-method'] = enc(msg.method)
  const name = p.name ?? p.uri
  if (NAMED.includes(msg.method) && typeof name === 'string') h['mcp-name'] = enc(name)
  let res
  try {
    res = await fetch(URL_, { method: 'POST', headers: h, body: JSON.stringify(msg), signal: AbortSignal.timeout(60000) })
  } catch (e) {
    return fail(id, `Burrow: can’t reach ${URL_} (${(e.cause && (e.cause.code || (e.cause.errors && e.cause.errors[0] && e.cause.errors[0].code))) || e.message}). Is the server running, and is this computer on its network?`)
  }
  if (res.status === 202) return
  if (res.status === 401) return fail(id, 'Burrow: the access token is wrong or was revoked. Create a new one in Burrow under Settings → Claude.')
  const text = await res.text()
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      try { handle(JSON.parse(line.slice(5))) } catch { /* not a message */ }
    }
    return
  }
  let body
  try { body = JSON.parse(text) } catch { return fail(id, `Burrow: unexpected answer from the server (HTTP ${res.status}).`) }
  handle(body)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
  pending++
  send(msg).catch(e => fail(msg.id, 'Burrow: ' + e.message)).finally(() => { pending--; if (closed && !pending) process.exit(0) })
})
rl.on('close', () => { closed = true; if (!pending) process.exit(0) })
