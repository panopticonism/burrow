// Settings → Claude: the pure helpers in web/settings.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mcpAddress, claudeCodeCmd, ago } from '../web/settings.js'

test('the MCP address, and whether only this computer can use it', () => {
  assert.deepEqual(mcpAddress('http://192.168.1.20:8080'), { url: 'http://192.168.1.20:8080/mcp', local: false })
  assert.deepEqual(mcpAddress('https://notes.example.com'), { url: 'https://notes.example.com/mcp', local: false })
  assert.equal(mcpAddress('http://localhost:8080').local, true)
  assert.equal(mcpAddress('http://127.0.0.1:8080').local, true)
  assert.equal(mcpAddress('http://[::1]:8080').local, true)
})

test('the Claude Code command puts the token in a header', () => {
  assert.equal(claudeCodeCmd('http://h:1/mcp', 'burrow_ab'), 'claude mcp add --transport http burrow http://h:1/mcp --header "Authorization: Bearer burrow_ab"')
})

test('when, roughly', () => {
  const now = Date.UTC(2026, 11, 11, 12) // ms
  const s = now / 1000
  assert.equal(ago(s - 10, now), 'just now')
  assert.equal(ago(s - 600, now), '10 min ago')
  assert.equal(ago(s - 3 * 3600, now), '3 h ago')
  assert.equal(ago(s - 30 * 3600, now), 'yesterday')
  assert.equal(ago(0, now), '')
})
