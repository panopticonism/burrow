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

test('every name a module imports is one the other exports', () => {
  const web = path.join(import.meta.dirname, '../web'), files = fs.readdirSync(web).filter(f => f.endsWith('.js'))
  const text = new Map(files.map(f => [f, fs.readFileSync(path.join(web, f), 'utf8')]))
  const exported = f => new Set([
    ...[...text.get(f).matchAll(/^export (?:async )?(?:function\*?|const|let|class) (\w+)/gm)].map(m => m[1]),
    ...[...text.get(f).matchAll(/^export (?:const|let) (.+)$/gm)].flatMap(m => [...m[1].matchAll(/(?:^|, )(\w+) = /g)].map(x => x[1])),
    ...[...text.get(f).matchAll(/^export \{([^}]*)\}/gm)].flatMap(m => m[1].split(',').map(s => s.trim().split(' as ').pop())),
  ])
  for (const [f, src] of text) for (const m of src.matchAll(/^import \{([^}]*)\} from '\.\/([\w-]+\.js)'/gm)) {
    assert.ok(text.has(m[2]), `${f} imports ${m[2]}, which isn't there`)
    const has = exported(m[2])
    for (const n of m[1].split(',').map(s => s.trim().split(' as ')[0]).filter(Boolean)) assert.ok(has.has(n), `${f} imports ${n}, which ${m[2]} doesn't export`)
  }
})
