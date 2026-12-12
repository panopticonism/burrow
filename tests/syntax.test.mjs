// node tests/syntax.test.mjs: every web/*.js parses as a module (the browser loads them so; files the
// other tests never import, like bases-view.js, would otherwise only fail in the browser)
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const web = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'web')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burrow-syntax-'))

for (const f of fs.readdirSync(web).filter(f => f.endsWith('.js'))) {
  test(`${f} parses as a module`, () => {
    const copy = path.join(tmp, f.replace(/\.js$/, '.mjs'))
    fs.copyFileSync(path.join(web, f), copy)
    const r = spawnSync(process.execPath, ['--check', copy], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  })
}
