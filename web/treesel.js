// Selecting several rows in the sidebar, and moving or deleting them together: ⌘/Ctrl+click adds a row,
// Shift+click the ones between; on a phone, Select in a row's menu, then taps. Also the "Move to" picker.
import { S } from './state.js'
import { el, I } from './dom.js'
import { inside, label, nodeIcon, leadOf } from './paths.js'
import { parentOf, outermost, between } from './util.js'
import { alterAt, fromAt, inRel } from './access.js'
import { modal } from './menus.js'
import { coarse } from './touch.js'

let app = null // {tree, moveInto, canDrop, trash}
const sel = new Set()
let anchor = null, bar = null

export const things = ps => (ps.length === 1 ? `“${label(ps[0], !!S.nodes.get(ps[0])?.dir)}”` : ps.length + ' items')

const rows = () => [...app.tree().querySelectorAll('.row[data-path]:not(.in-fav)')]
const chosen = () => outermost(rows().map(r => r.dataset.path).filter(p => sel.has(p)))
/** What a drag or a menu on `path` is about: the selection when it's part of it, else itself. */
export const together = path => (sel.has(path) ? chosen() : [path])
export const selecting = () => sel.size > 0
export function clearSel() { if (!sel.size) return; sel.clear(); anchor = null; paintSel() }
export function selectRow(path) { sel.add(path); anchor = path; paintSel() }

export function paintSel() {
  const t = app?.tree()
  if (!t) return
  for (const p of sel) if (!S.nodes.has(p) || !alterAt(p)) sel.delete(p)
  for (const x of t.querySelectorAll('.tree-rows')) x.setAttribute('aria-multiselectable', 'true')
  for (const r of rows()) {
    const on = sel.has(r.dataset.path)
    r.classList.toggle('sel', on)
    if (on) r.setAttribute('aria-selected', 'true'); else r.removeAttribute('aria-selected')
  }
  if (!sel.size) { bar?.remove(); bar = null; return }
  if (!bar?.isConnected) {
    const b = (text, run, cls = '') => el('button.btn.small' + cls, { type: 'button', text, onclick: run })
    bar = el('div.sel-bar', { role: 'toolbar', 'aria-label': 'Selected items' }, el('span.sel-n', { 'aria-live': 'polite' }),
      b('Move', () => moveDialog(chosen())), b('Trash', () => app.trash(chosen())),
      el('button.icon-btn', { type: 'button', title: 'Clear the selection (Esc)', 'aria-label': 'Clear the selection', html: I.close, onclick: clearSel }))
    t.after(bar)
  }
  bar.firstChild.textContent = sel.size + ' selected'
}

/** A click on a row: true when it was about the selection. */
export function selClick(e, row) {
  const p = row.dataset.path, fav = row.classList.contains('in-fav'), tap = sel.size > 0 && coarse()
  if (!(e.metaKey || e.ctrlKey || e.shiftKey || tap) || fav) { clearSel(); return false }
  if (tap && e.target.closest('.twisty') && row.hasAttribute('aria-expanded')) return false
  if (!alterAt(p)) return true
  if (e.shiftKey) extend(p)
  else if (sel.delete(p)) { if (anchor === p) anchor = [...sel].at(-1) ?? null }
  else { sel.add(p); anchor = p }
  paintSel()
  return true
}
function extend(p) {
  const all = rows().map(r => r.dataset.path)
  anchor ??= app.tree().querySelector('.row.active:not(.in-fav)')?.dataset.path ?? p
  sel.clear()
  for (const x of between(all, anchor, p)) if (alterAt(x)) sel.add(x)
}
/** Shift+arrow on a focused row; Esc clears. True when the key was used. */
export function selKey(e, row, next) {
  if (e.key === 'Escape' && sel.size) { clearSel(); return true }
  if (!e.shiftKey || !next?.dataset.path || row.classList.contains('in-fav') || next.classList.contains('in-fav')) return false
  if (!sel.size) anchor = row.dataset.path
  extend(next.dataset.path); paintSel(); next.focus()
  return true
}

/** The small "3 items" that follows the pointer. */
export function dragImage(e, n) {
  if (n < 2) return
  const x = el('div.drag-n', { text: n + ' items' })
  document.body.append(x)
  e.dataTransfer.setDragImage(x, -12, -8)
  setTimeout(() => x.remove())
}

/** Pick a folder for `paths` (a search over the folders they may go to). */
export function moveDialog(paths) {
  const where = d => { const from = fromAt(d), up = parentOf(inRel(d) ?? d); return [up && up.split('/').join(' / '), from && 'from ' + from].filter(Boolean).join(' · ') }
  const dirs = [...(S.home === '' ? [''] : []), ...[...S.nodes.values()].filter(n => n.dir && n.lock !== 'locked').map(n => n.path)].filter(d => app.canDrop(paths, d))
  const opts = dirs.map(d => ({ d, name: label(d, true), where: d && where(d), find: d.toLowerCase() }))
  const inp = el('input.mv-find', { type: 'text', placeholder: 'Search folders', 'aria-label': 'Search folders', autocomplete: 'off', spellcheck: 'false', role: 'combobox', 'aria-controls': 'mv-list', 'aria-expanded': 'true' })
  const list = el('div.mv-list', { id: 'mv-list', role: 'listbox', 'aria-label': 'Folders' })
  let shown = [], at = 0
  const pick = o => { if (!o) return; dlg.close(); app.moveInto(paths, o.d) }
  const mark = () => {
    [...list.children].forEach((r, i) => { r.classList.toggle('is-act', i === at); r.setAttribute('aria-selected', String(i === at)) })
    const a = shown.length ? list.children[at] : null
    a ? inp.setAttribute('aria-activedescendant', a.id) : inp.removeAttribute('aria-activedescendant')
    a?.scrollIntoView({ block: 'nearest' })
  }
  const paint = () => {
    const q = inp.value.trim().toLowerCase()
    shown = opts.filter(o => !q || o.find.includes(q) || o.name.toLowerCase().includes(q)); at = 0
    list.replaceChildren(...(shown.length ? shown.map((o, i) => {
      const n = S.nodes.get(o.d)
      return el('div.mv-opt', { id: 'mv-' + i, role: 'option', onclick: () => pick(o) },
        el('span.ico', { html: n ? nodeIcon(leadOf(n) || n) : I.folder }), el('span.mv-name', { text: o.name }), o.where && el('span.mv-where', { text: o.where }))
    }) : [el('p.muted.mv-none', { text: opts.length ? 'No folder matches.' : 'There’s no other folder it can go to.' })]))
    mark()
  }
  inp.addEventListener('input', paint)
  inp.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); at = Math.max(0, Math.min(shown.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1))); mark() }
    else if (e.key === 'Enter') { e.preventDefault(); pick(shown[at]) }
  })
  const dlg = modal(`Move ${things(paths)} to`, inp, list)
  dlg.classList.add('dlg-move')
  paint()
  if (!coarse()) inp.focus()
}

export function useInTreesel(ctx) { app = ctx }
