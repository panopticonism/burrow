// burrow syntax highlighting: a small regex/state-machine tokenizer, no dependencies.
// highlight(code, lang) -> escaped HTML with <span class="hl-…"> tokens. Never throws.
const esc = s => !/[&<>]/.test(s) ? s : s.replace(/[&<>]/g, c => c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;')
const sp = (c, t) => c && t ? `<span class="hl-${c}">${esc(t)}</span>` : esc(t)
const W = s => new Set(s.split(' '))

export const LANGS = [
  ['javascript', 'JavaScript', 'js jsx mjs cjs'], ['typescript', 'TypeScript', 'ts tsx mts'], ['json', 'JSON', 'jsonc json5'],
  ['rust', 'Rust', 'rs'], ['python', 'Python', 'py py3'], ['bash', 'Bash', 'sh shell zsh console'], ['yaml', 'YAML', 'yml'],
  ['toml', 'TOML', ''], ['css', 'CSS', 'scss less'], ['html', 'HTML', 'htm vue'], ['xml', 'XML', 'svg plist'],
  ['markdown', 'Markdown', 'md'], ['sql', 'SQL', 'psql pgsql mysql sqlite'], ['go', 'Go', 'golang'], ['java', 'Java', ''],
  ['c', 'C', 'h'], ['cpp', 'C++', 'c++ cc cxx hpp'], ['csharp', 'C#', 'cs c#'], ['diff', 'Diff', 'patch'],
  ['plaintext', 'Plain text', 'text txt plain'],
].map(([name, label, a]) => ({ name, label, aliases: a ? a.split(' ') : [] }))
const BY = new Map()
for (const l of LANGS) for (const k of [l.name, ...l.aliases]) BY.set(k, l)
/** the LANGS entry for a fence name or alias (case-insensitive), or null */
export const langOf = name => BY.get(String(name || '').trim().toLowerCase()) || null

// ---- shared pieces
const END = '(?![\\s\\S])' // end of input (works under the m flag)
const SL = /\/\/[^\n]*/, ML = RegExp('/\\*[\\s\\S]*?(?:\\*/|' + END + ')'), HASH = /(?<!\S)#[^\n]*/
const DQ = /"(?:[^"\\\n]|\\[\s\S])*"?/, SQ = /'(?:[^'\\\n]|\\[\s\S])*'?/, BT = /`(?:[^`\\]|\\[\s\S])*`?/
const DQM = /"(?:[^"\\]|\\[\s\S])*"?/
const tri = q => RegExp(q + '[\\s\\S]*?(?:' + q + '|' + END + ')')
const NUM = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.(?!\.)[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)(?:[a-zA-Z_]\w*)?/
const ID = /[A-Za-z_]\w*/, IDJ = /[A-Za-z_$][\w$]*/
const OP = /(?:[+\-*%=<>!&|^~?:]|\/(?![/*]))+/, PU = /[{}()[\];,.]/
const DEF = W('function def fn func class struct enum trait interface type impl union record namespace module')
const TDEF = W('class struct enum trait interface type impl union record')

// identifier classifier from word lists
function words({ kw = '', types = '', lits = '', ci, caps = true, extra }) {
  const K = W(kw), T = W(types), L = W(lits)
  return (w, st, code, end) => {
    const k = ci ? w.toLowerCase() : w, p = st.prev
    if (K.has(k)) return 'kw'
    if (L.has(k)) return 'num'
    if (T.has(k)) return 'type'
    const x = extra?.(w, st, code, end)
    if (x) return x
    if (p && p.c === 'kw' && DEF.has(p.t)) return TDEF.has(p.t) ? 'type' : 'fn'
    if (code.charCodeAt(end) === 40) return 'fn'
    if (caps && /^[A-Z]\w*[a-z]/.test(w)) return 'type'
    return ''
  }
}

const cLike = (o, pre = [], strs = [[DQ, 'str'], [SQ, 'str']], id = ID) => ({
  word: words(o),
  main: [[SL, 'com'], [ML, 'com'], ...pre, ...strs, [id, 'id'], [NUM, 'num'], [OP, 'op'], [PU, 'punct']],
})

// keyword sets shared by the C family
const KC = 'break case continue default do else for if return switch while ', KO = 'catch class finally new private protected public static this throw try '
const JSKW = KC + KO + 'const debugger delete export extends function import in instanceof let of super typeof var void with yield async await from as get set'
const JSLIT = 'true false null undefined NaN Infinity'
const notValue = st => !st.prev || st.prev.c === 'kw' || ((st.prev.c === 'op' || st.prev.c === 'punct') && !/[)\]}]$/.test(st.prev.t))
const REGEX = [/\/(?![*/])(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\]?)+\/[dgimsuyv]*/, 'str', { ok: notValue, alt: 'op' }]
const js = extra => cLike({ kw: JSKW + extra, lits: JSLIT, types: extra && 'string number boolean any unknown never object bigint symbol' },
  [REGEX, [/@[A-Za-z_]\w*/, 'meta']], [[BT, 'str'], [DQ, 'str'], [SQ, 'str']], IDJ)
const CKW = KC + 'const enum extern goto inline register restrict sizeof static struct typedef union volatile'
const CTY = 'int char float double void long short unsigned signed bool size_t auto'
const PP = [[/^[ \t]*#[ \t]*[A-Za-z]+/, 'meta'], [/(?<=#[ \t]*include[ \t]*)<[^>\n]*>/, 'str']]
const cExtra = w => /_t$/.test(w) && 'type'
const bashStr = t => `<span class="hl-str">${esc(t).replace(/\$(?:\{[^}]*\}|[A-Za-z_]\w*|[@#?$!*\d-])/g, '<span class="hl-var">$&</span>')}</span>`
const fence = t => {
  const a = t.indexOf('\n'), m = /\n( {0,3}(?:```|~~~)[^\S\n]*)$/.exec(t)
  if (a < 0) return sp('meta', t)
  const head = t.slice(0, a), b = m ? m.index : t.length
  return sp('meta', head) + '\n' + highlight(t.slice(a + 1, b), head.replace(/^\s*[`~]+\s*/, '').split(/\s/)[0]) + (m ? '\n' + sp('meta', m[1]) : '')
}
const mdLink = t => { const k = t.indexOf(']('); return k < 0 ? sp('fn', t) : sp('fn', t.slice(0, k + 1)) + sp('str', t.slice(k + 1)) }
const cssPunct = (t, st) => { st.depth = Math.max(0, (st.depth || 0) + (t === '{' ? 1 : t === '}' ? -1 : 0)); return sp('punct', t) }
const SEL = /[^;{}]*\{/y
const htmlOpen = t => { const k = t[1] === '/' ? 2 : 1; return sp('punct', t.slice(0, k)) + sp('tag', t.slice(k)) }

const DEFS = {
  javascript: js(''),
  typescript: js(' type interface enum implements private protected public readonly declare namespace abstract keyof infer is satisfies module override'),
  json: { word: words({ lits: 'true false null' }), main: [[SL, 'com'], [ML, 'com'], [/"(?:[^"\\\n]|\\.)*"(?=\s*:)/, 'attr'], [DQ, 'str'], [ID, 'id'], [/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/, 'num'], [/[{}[\],:]/, 'punct']] },
  rust: cLike({ kw: 'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while', lits: 'true false',
    types: 'i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str', extra: w => w.endsWith('!') && 'fn' },
  [[/#!?\[[^\]\n]*\]?/, 'meta'], [/b?r(?:#+"[\s\S]*?"#+|"[^"]*"?)/, 'str'], [/b?'(?:\\[^'\n]{1,10}|[^\\'\n])'/, 'str'], [/'[A-Za-z_]\w*/, 'meta']],
  [[/b?"(?:[^"\\]|\\[\s\S])*"?/, 'str']], /[A-Za-z_]\w*(?:!(?!=))?/),
  python: { word: words({ kw: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case',
    lits: 'True False None', extra: w => (w === 'self' || w === 'cls') && 'var' }),
  main: [[/#[^\n]*/, 'com'], [/@[A-Za-z_][\w.]*/, 'meta'], [RegExp('[rRbBuUfF]{0,2}(?:' + tri('"""').source + '|' + tri("'''").source + ')'), 'str'],
    [/[rRbBuUfF]{0,2}(?:"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?)/, 'str'], [ID, 'id'], [NUM, 'num'], [OP, 'op'], [PU, 'punct']] },
  bash: { cont: true, word: words({ kw: 'if then else elif fi for while until do done case esac in function select return break continue local export readonly declare unset shift exit source alias', caps: false,
    extra: (w, st, code, end) => {
      const p = st.prev, cmd = st.bol || !p || st.cmd || /^(?:\|\|?|&&|;|\(|\$\(|`|then|do|else|sudo|time|exec|xargs|env|!)$/.test(p.t)
      if (code.charCodeAt(end) === 61) { st.cmd = cmd; return 'var' } // NAME=value keeps the command position
      if (p?.t === '=' && code[end - w.length - 1] === '=') return ''
      st.cmd = false
      return cmd && 'fn'
    } }),
  main: [[HASH, 'com'], [DQM, bashStr], [/'[^']*'?/, 'str'], [/\$(?:\{[^}\n]*\}?|[A-Za-z_]\w*|[@#?$!*\d-])/, 'var'], [/(?<=\s)--?[A-Za-z][\w-]*/, 'attr'],
    [/[\w.\/~-]*[A-Za-z_][\w.\/~-]*/, 'id'], [/\d+/, 'num'], [/\$\(|[|&;<>!=]+/, 'op'], [/[(){}[\]`]/, 'punct']] },
  yaml: { word: words({ lits: 'true false null yes no on off True False Null TRUE FALSE NULL ~', caps: false }),
    main: [[HASH, 'com'], [/^(?:---|\.\.\.)(?=\s|$)/, 'meta'],
      [/(?<=^[ \t]*(?:- +)*)(?:"[^"\n]*"|'[^'\n]*'|[^\s#'"{}[\],&*!|>%@`-][^\n#]*?)(?=[ \t]*:(?:\s|$))/, 'attr'],
      [/"(?:[^"\\]|\\[\s\S])*"?/, 'str'], [/'(?:[^']|'')*'?/, 'str'], [/[&*][\w-]+/, 'var'], [/!!?[\w/-]*/, 'meta'], [/[|>][-+]?\d*(?=[ \t]*(?:#|$))/, 'op'],
      [/(?<![\w.-])[-+]?(?:\d[\d_]*(?:\.\d*)?(?:[eE][+-]?\d+)?|0x[\da-fA-F]+|\.inf|\.nan)(?![\w.-])/, 'num'], [/[A-Za-z_~][\w-]*/, 'id'], [/(?<=^[ \t]*)-(?=\s)|[:,[\]{}?]/, 'punct']] },
  toml: { word: words({ lits: 'true false inf nan', caps: false }),
    main: [[/#[^\n]*/, 'com'], [/^[ \t]*\[\[?[^\]\n]*\]\]?/, 'type'], [/(?<=^[ \t]*|[{,][ \t]*)(?:[\w.-]+|"[^"\n]*"|'[^'\n]*')(?=[ \t]*=)/, 'attr'],
      [tri('"""'), 'str'], [tri("'''"), 'str'], [DQ, 'str'], [/'[^'\n]*'?/, 'str'],
      [/\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?/, 'num'], [/[+-]?(?:0x[\da-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/, 'num'],
      [ID, 'id'], [/=/, 'op'], [/[[\]{},.]/, 'punct']] },
  css: { word: (w, st, code, end) => { if (!st.depth) return 'tag'; SEL.lastIndex = end; return SEL.test(code) ? 'tag' : '' },
    main: [[ML, 'com'], [/(?<![:\w])\/\/[^\n]*/, 'com'], [/url\((?:[^)\\\n]|\\.)*\)?/, 'str'], [DQ, 'str'], [SQ, 'str'], [/@[\w-]+/, 'kw'], [/![ \t]*important\b/, 'kw'],
      [/--[\w-]+|\$[\w-]+/, 'var'], [/-?[A-Za-z_][\w-]*(?=[ \t]*:(?!:)[^{};\n]*(?:[;}]|$))/, (t, st) => sp(st.depth || st.prev?.t === '(' ? 'attr' : 'tag', t)], [/#[\da-fA-F]{3,8}(?![\w-])/, (t, st) => sp(st.depth ? 'num' : 'fn', t)],
      [/-?(?:\d+\.?\d*|\.\d+)(?:%|[A-Za-z]+)?/, 'num'], [/[#.][A-Za-z_-][\w-]*/, 'fn'], [/::?[A-Za-z-][\w-]*/, (t, st) => sp(st.prev?.c === 'attr' ? 'punct' : 'kw', t)],
      [/[\w-]+(?=\()/, 'fn'], [/-?[A-Za-z_][\w-]*/, 'id'], [/[{}]/, cssPunct], [/[;:,()>+~*[\]=&]/, 'punct']] },
  html: { main: [[/(?<=<script\b[^>]*>)[\s\S]+?(?=<\/script\s*>|(?![\s\S]))/, t => highlight(t, 'javascript')],
      [/(?<=<style\b[^>]*>)[\s\S]+?(?=<\/style\s*>|(?![\s\S]))/, t => highlight(t, 'css')],
      [RegExp('<!--[\\s\\S]*?(?:-->|' + END + ')'), 'com'], [RegExp('<!\\[CDATA\\[[\\s\\S]*?(?:\\]\\]>|' + END + ')'), 'str'],
      [/<![^>]*>?|<\?[^>]*>?/, 'meta'], [/<\/?[A-Za-z][\w:.-]*/, htmlOpen, { push: 'tag' }], [/&(?:#\d+|#x[\da-fA-F]+|\w+);/, 'num']],
    tag: [[/\/?>/, 'punct', { pop: 1 }], [/"[^"]*"?|'[^']*'?/, 'str'], [/=/, 'op'], [/[^\s"'>/=]+/, 'attr']] },
  markdown: { main: [[RegExp('^ {0,3}```[\\s\\S]*?(?:^ {0,3}```[^\\S\\n]*$|' + END + ')'), fence], [RegExp('^ {0,3}~~~[\\s\\S]*?(?:^ {0,3}~~~[^\\S\\n]*$|' + END + ')'), fence],
      [/^ {0,3}#{1,6}(?=[ \t]|$)[^\n]*/, 'kw'], [/^ {0,3}>[^\n]*/, 'com'], [/^ {0,3}(?:[-*_][ \t]*){3,}$/, 'punct'], [/^[ \t]*(?:[-*+]|\d+[.)])(?=[ \t])(?: \[[ xX]\])?/, 'op'],
      [/``[^\n]*?``|`[^`\n]+`/, 'str'], [/\*\*[^*\n]+\*\*|__[^_\n]+__/, 'type'], [/(?<![\w*])\*[^*\s][^*\n]*\*(?!\*)|(?<!\w)_[^_\s][^_\n]*_(?!\w)/, 'var'],
      [/\[\[[^\]\n]+\]\]/, 'fn'], [/!?\[[^\]\n]*\]\([^)\n]*\)?/, mdLink], [/<https?:[^>\s]*>|https?:\/\/[^\s)>\]]+/, 'str'], [/<\/?[A-Za-z][^>\n]*>/, 'tag']] },
  sql: { word: words({ ci: true, caps: false, lits: 'true false',
    kw: 'select from where and or not in is null as on join left right inner outer full cross natural group by order having limit offset insert into values update set delete create table view index drop alter add column primary key foreign references unique default check constraint distinct union all except intersect case when then else end exists between like ilike returning with recursive asc desc if begin commit rollback transaction grant revoke cascade trigger function procedure return returns language declare replace temp temporary over partition window using lateral do nothing conflict',
    types: 'int integer bigint smallint serial bigserial text varchar char boolean bool date time timestamp timestamptz interval numeric decimal real float double precision json jsonb uuid bytea blob' }),
  main: [[/--[^\n]*/, 'com'], [ML, 'com'], [/[eE]?'(?:[^']|'')*'?/, 'str'], [/"(?:[^"]|"")*"?|`[^`]*`?/, 'var'], [/[:@$]\w+|\?/, 'var'], [ID, 'id'], [NUM, 'num'], [OP, 'op'], [PU, 'punct']] },
  go: cLike({ kw: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var', lits: 'true false nil iota',
    types: 'bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any' }, [], [[DQ, 'str'], [BT, 'str'], [SQ, 'str']]),
  java: cLike({ kw: KC + KO + 'abstract assert const enum extends final goto implements import instanceof interface native package strictfp super synchronized throws transient volatile var record sealed permits yield',
    types: 'boolean byte char double float int long short void String', lits: 'true false null' }, [[/@[A-Za-z_][\w.]*/, 'meta']], [[tri('"""'), 'str'], [DQ, 'str'], [SQ, 'str']]),
  c: cLike({ kw: CKW, types: CTY, lits: 'true false NULL', extra: cExtra }, PP),
  cpp: cLike({ kw: CKW + ' ' + KO + 'alignas alignof and asm concept consteval constexpr constinit const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export friend mutable namespace noexcept not operator or override reinterpret_cast requires static_assert static_cast template thread_local typeid typename using virtual xor final',
    types: CTY + ' wchar_t char8_t char16_t char32_t string', lits: 'true false NULL nullptr', extra: cExtra }, PP),
  csharp: cLike({ kw: KC + KO + 'abstract as base checked const delegate enum event explicit extern fixed foreach goto implicit in interface internal is lock namespace operator out override params readonly record ref sealed sizeof stackalloc struct typeof unchecked unsafe using virtual volatile async await var get set init value yield where when nameof',
    types: 'bool byte char decimal double float int long object sbyte short string uint ulong ushort void dynamic', lits: 'true false null' }, [[/^[ \t]*#[ \t]*[A-Za-z]+/, 'meta']], [[/[$@]{1,2}"(?:[^"]|"")*"?/, 'str'], [DQ, 'str'], [SQ, 'str']]),
  diff: { main: [[/^(?:diff|index|similarity|rename|new file|deleted file|(?:\+\+\+|---)(?= |$))[^\n]*/, 'kw'], [/^@@[^\n]*/, 'meta'], [/^\+[^\n]*/, 'add'], [/^-[^\n]*/, 'del']] },
  generic: { word: words({ caps: false }), main: [[SL, 'com'], [ML, 'com'], [/(?<!\S)(?:#|%%)[^\n]*/, 'com'], [DQ, 'str'], [/(?<!\w)'(?:[^'\\\n]|\\.)*'/, 'str'], [ID, 'id'], [NUM, 'num']] },
}
const SAME = { xml: 'html', plaintext: null }

const compiled = new Map()
function compile(name) {
  let L = compiled.get(name)
  if (L) return L
  const d = DEFS[name], modes = {}
  for (const k of Object.keys(d)) if (Array.isArray(d[k])) {
    const rules = d[k]
    modes[k] = { rules, re: new RegExp(rules.map(r => `(${r[0].source})`).join('|'), 'gm') }
  }
  compiled.set(name, L = { modes, word: d.word, cont: d.cont })
  return L
}

function run(L, code) {
  const st = { prev: null, bol: true, depth: 0 }, stack = []
  let mode = L.modes.main, out = '', i = 0
  while (i < code.length) {
    const re = mode.re
    re.lastIndex = i
    const m = re.exec(code)
    if (!m) { out += esc(code.slice(i)); break }
    if (m.index > i) {
      const g = code.slice(i, m.index)
      out += esc(g)
      if (g.includes('\n') && !(L.cont && /\\[^\S\n]*\n/.test(g))) st.bol = true
    }
    let k = 1
    while (m[k] === undefined) k++
    const [, cls, o] = mode.rules[k - 1], t = m[0], at = m.index
    if (!t) { out += esc(code[at] || ''); i = at + 1; continue }
    if (o?.ok && !o.ok(st)) { out += sp(o.alt, t[0]); st.prev = { c: o.alt, t: t[0] }; st.bol = false; i = at + 1; continue }
    let c = cls
    if (c === 'id') { c = L.word ? L.word(t, st, code, at + t.length) : '' }
    out += typeof c === 'function' ? c(t, st) : sp(c, t)
    st.prev = { c: typeof c === 'string' ? c : '?', t }
    st.bol = false
    if (o?.push) { stack.push(mode); mode = L.modes[o.push] } else if (o?.pop) mode = stack.pop() || L.modes.main
    i = at + t.length
  }
  return out
}

/** HTML for `code` highlighted as `lang` (a name or alias; unknown names get a generic pass) */
export function highlight(code, lang) {
  code = String(code ?? '')
  try {
    const e = langOf(lang), n = e ? e.name : String(lang || '').trim() ? 'generic' : null
    const name = n in SAME ? SAME[n] : n
    return name ? run(compile(name), code) : esc(code)
  } catch { return esc(code) }
}
