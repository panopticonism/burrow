// Inline Markdown as it's typed: which formatting the character just typed completes.
const NOT_IN_WORD = ['*', '_', '__', '==']

/** `before`: the block's text up to the caret, the closing mark included.
 *  -> { from, open, close, md } | null: open/close are the marks' lengths, md an example to build it from */
export function closedMark(before) {
  const link = /\[([^[\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s()]+)\)$/.exec(before)
  if (link && !/[!\\[]/.test(before[link.index - 1] || '')) return { from: link.index, open: 1, close: link[2].length + 3, md: `[x](${link[2]})` }
  for (const m of ['***', '**', '__', '~~', '==', '`', '*', '_']) {
    if (!before.endsWith(m)) continue
    const end = before.length - m.length, from = before.lastIndexOf(m, end - 1 - m.length)
    if (from < 0) return null
    const text = before.slice(from + m.length, end), prev = before[from - 1] || ''
    // a longer run (** while *** or a closing ** is on its way) is another mark; \* is a plain one
    if (!text || /^\s|\s$|\n/.test(text) || prev === '\\' || prev === m[0] || text[0] === m[0] || text.endsWith(m[0])) return null
    if (NOT_IN_WORD.includes(m) && /[\p{L}\p{N}]/u.test(prev)) return null // 2*3*4, snake_case_name, a==b==c
    return { from, open: m.length, close: m.length, md: m + 'x' + m }
  }
  return null
}
