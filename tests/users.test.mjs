// node tests/users.test.mjs
// Accounts: username and password rules (a marked pure section of web/app.js) and the Settings
// page's helpers (web/settings.js exports).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { genPassword, joined, loginText, freePeople } from '../web/settings.js'

const src = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8')
const a = src.indexOf('// ---------- accounts (pure'), b = src.indexOf('// ---------- end accounts ----------')
assert.ok(a > 0 && b > a, 'pure section markers in app.js')
const names = ['usernameError', 'usernameClean', 'usernameFrom', 'passwordError', 'displayName']
const P = new Function(src.slice(a, b) + `\nreturn { ${names.join(', ')} }`)()

test('usernames: 2–32 of a–z 0–9 . _ -, lowercase, not reserved', () => {
  for (const ok of ['maja', 'ma', 'maja.novak', 'm_j-2', 'a'.repeat(32)]) assert.equal(P.usernameError(ok), null, ok)
  assert.match(P.usernameError(''), /Pick/)
  assert.match(P.usernameError('m'), /at least 2/)
  assert.match(P.usernameError('a'.repeat(33)), /up to 32/)
  assert.match(P.usernameError('Maja'), /lowercase/)
  assert.match(P.usernameError('maja novak'), /only letters/)
  assert.match(P.usernameError('majá'), /only letters/)
  assert.match(P.usernameError('maja/x'), /only letters/)
  for (const r of ['owner', 'admin', 'burrow']) assert.match(P.usernameError(r), /reserved/, r)
  assert.equal(P.usernameError('owner2'), null, 'only the exact names are reserved')
})

test('usernames are cleaned as they are typed', () => {
  assert.equal(P.usernameClean('Maja Novak'), 'majanovak')
  assert.equal(P.usernameClean('ma.ja_n-1!'), 'ma.ja_n-1')
  assert.equal(P.usernameClean('x'.repeat(40)).length, 32)
  assert.equal(P.usernameClean(null), '')
})

test('a username is suggested from the name', () => {
  assert.equal(P.usernameFrom('Maja Novak'), 'maja.novak')
  assert.equal(P.usernameFrom('  Zoë  Šimić '), 'zoe.simic')
  assert.equal(P.usernameFrom('Anne-Marie'), 'anne-marie')
  assert.equal(P.usernameFrom('. Jo .'), 'jo', 'no dots at the ends')
  assert.equal(P.usernameFrom('李'), '', 'nothing usable: empty, the person types one')
  assert.equal(P.usernameError(P.usernameFrom('Maja Novak')), null)
})

test('passwords: 8 characters at least, both entries the same', () => {
  assert.match(P.passwordError(''), /at least 8/)
  assert.match(P.passwordError('1234567'), /at least 8/)
  assert.equal(P.passwordError('12345678'), null)
  assert.equal(P.passwordError('12345678', '12345678'), null)
  assert.match(P.passwordError('12345678', '12345679'), /don’t match/)
})

test('what the sidebar calls someone', () => {
  assert.equal(P.displayName({ name: 'Maja', username: 'maja' }), 'Maja')
  assert.equal(P.displayName({ name: '', username: 'maja' }), '@maja')
  assert.equal(P.displayName({ name: '', username: '' }), 'Your account')
  assert.equal(P.displayName(null), 'Your account')
})

test('generated passwords: the length asked for, no look-alike characters', () => {
  const p = genPassword()
  assert.equal(p.length, 16)
  assert.doesNotMatch(p, /[0O1lI]/)
  assert.equal(P.passwordError(p), null)
  assert.equal(genPassword(10, n => new Uint32Array(n)), 'a'.repeat(10), 'driven by the random source')
  assert.notEqual(genPassword(), genPassword())
})

test('login details to pass on', () => {
  assert.equal(loginText('https://notes.example', 'maja', 'pw12345678'), 'https://notes.example\nUsername: maja\nPassword: pw12345678')
  assert.equal(loginText('https://notes.example', 'maja'), 'https://notes.example\nUsername: maja')
})

test('joined dates', () => {
  const now = new Date(2026, 10, 27).getTime()
  assert.equal(joined(0, now), '')
  assert.match(joined(new Date(2026, 10, 2).getTime() / 1000, now), /^Joined /)
  assert.doesNotMatch(joined(new Date(2026, 10, 2).getTime() / 1000, now), /2026/, 'this year: no year')
  assert.match(joined(new Date(2024, 0, 5).getTime() / 1000, now), /2024/)
})

test('person links free to tie to a new account', () => {
  const shares = [
    { token: 't1', name: 'Sam' }, { token: 't2', name: 'Maja' }, { token: 't3', name: null, path: 'Projects' }, { token: 't4', name: 'Ana' },
  ]
  const users = [{ id: 'u1', shares: [{ token: 't2', name: 'Maja' }] }]
  assert.deepEqual(freePeople(shares, users).map(s => s.name), ['Ana', 'Sam'], 'persons only, not linked, by name')
  assert.deepEqual(freePeople(shares, []).map(s => s.token), ['t4', 't2', 't1'])
  assert.deepEqual(freePeople(null, null), [])
  const acct = { kind: 'account', token: 'acct_1', name: 'Bea', to: { username: 'bea', name: 'Bea' } }
  assert.deepEqual(freePeople([...shares, acct], []).map(s => s.token), ['t4', 't2', 't1'], 'an account share is no person link')
})
