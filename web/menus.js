// Popovers, menus, the app's own dropdown, dialogs and toasts.
import { asSheet } from './touch.js';
import { svgIcon, CHECK_PATH } from './icons.js';
import { U } from './state.js';
import { el, edges, I } from './dom.js';

// `action` ({label, run}) adds a button, e.g. "Open" after a restore.
export function toast(msg, kind, action) {
  const t = el('div.toast' + (kind ? '.' + kind : '') + (action ? '.has-action' : ''), { role: 'status' },
    action ? el('span.toast-msg', { text: msg }) : msg,
    action && el('button.toast-act', { type: 'button', text: action.label, onclick: () => { t.remove(); action.run(); } }));
  toastHost().append(t);
  setTimeout(() => t.remove(), action ? 8000 : 4000);
}
// Everything outside an open modal dialog is inert, so a toast with a button (Undo) shown from a
// dialog goes in that dialog's own stack.
function toastHost() {
  const d = [...document.querySelectorAll('dialog[open]')].pop();
  if (!d) return U.toasts;
  return d.querySelector(':scope > .toasts') || d.appendChild(el('div.toasts', { 'aria-live': 'polite' }));
}
export function toastErr(e, msg) { if (e && e.status === 401) return; toast(msg || (e && e.message) || 'Something went wrong', 'err'); }
export function ensureToasts() { if (!U.toasts || !U.toasts.isConnected) { U.toasts = el('div.toasts', { 'aria-live': 'polite' }); document.body.append(U.toasts); } }
// Dropdown in our menu style, replacing <select>: on macOS the native list is a system menu laid
// over the field, which CSS can't align or style. Exposes .value and fires 'change' like a select.
// The list lives inside the nearest <dialog> (a modal makes everything else inert) and is shown
// with the popover API so it renders above the dialog.
const CHECK = svgIcon(CHECK_PATH, { stroke: 1.8 });
let ddSeq = 0;
// Options are [value, text, hint?] (the hint in muted type after the text) or null (a separator).
// With `placeholder`, nothing is picked at first and the button shows it (a combobox: "Add to…").
export function dropdown(options, { value, label, disabled, placeholder, cls } = {}) {
  const opts = options.filter(Boolean);
  if (value === undefined && !placeholder) value = opts[0][0];
  let val = value ?? null, list = null;
  const id = 'dd' + (++ddSeq), txt = el('span.dd-text');
  const btn = el('button.dd' + (cls ? '.' + cls : ''), { type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-label': label, disabled: !!disabled }, txt);
  const set = v => {
    val = v;
    const o = opts.find(x => x[0] === v);
    txt.textContent = o ? o[1] : placeholder || opts[0][1];
    btn.classList.toggle('dd-ph', !o && !!placeholder);
    if (label) btn.setAttribute('aria-label', o ? label + ': ' + o[1] : label);
  };
  Object.defineProperty(btn, 'value', { get: () => val, set });
  set(val);
  const items = () => [...list.querySelectorAll('.dd-item')];
  const outside = e => { if (list && !list.contains(e.target) && !btn.contains(e.target)) close(false); };
  function close(focus) {
    if (!list) return;
    try { list.hidePopover?.(); } catch {}
    list.remove(); list = null;
    btn.setAttribute('aria-expanded', 'false'); btn.removeAttribute('aria-controls');
    document.removeEventListener('pointerdown', outside, true);
    if (focus) btn.focus();
  }
  function pick(v) {
    const changed = v !== val;
    set(v); close(true);
    if (changed) btn.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function open() {
    if (list) return close(true);
    list = el('div.menu.dd-menu', { id, role: 'listbox', 'aria-label': label, popover: 'manual' },
      ...options.map(o => !o ? el('hr') : el('button.menu-item.dd-item', { type: 'button', role: 'option', 'aria-selected': String(o[0] === val), tabindex: '-1', onclick: () => pick(o[0]) },
        el('span.dd-l', {}, el('span', { text: o[1] }), o[2] && el('span.dd-hint', { text: o[2] })), el('span.dd-check', { html: o[0] === val ? CHECK : '' }))));
    list.addEventListener('keydown', e => {
      const all = items(), i = all.indexOf(document.activeElement);
      const go = k => { e.preventDefault(); all[(k + all.length) % all.length].focus(); };
      if (e.key === 'ArrowDown') go(i + 1);
      else if (e.key === 'ArrowUp') go(i - 1);
      else if (e.key === 'Home') go(0);
      else if (e.key === 'End') go(all.length - 1);
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
      else if (e.key === 'Tab') close(false);
    });
    (btn.closest('dialog') || document.body).append(list);
    try { list.showPopover(); } catch {}
    const r = btn.getBoundingClientRect(), h = list.offsetHeight;
    list.style.minWidth = r.width + 'px';
    const E = edges();
    list.style.left = Math.max(E.l, Math.min(r.left, innerWidth - list.offsetWidth - E.r)) + 'px';
    list.style.top = (r.bottom + 4 + h > innerHeight - E.b ? Math.max(E.t, r.top - h - 4) : r.bottom + 4) + 'px';
    btn.setAttribute('aria-expanded', 'true'); btn.setAttribute('aria-controls', id);
    document.addEventListener('pointerdown', outside, true);
    (items().find(b => b.getAttribute('aria-selected') === 'true') || items()[0]).focus();
  }
  btn.addEventListener('click', open);
  btn.addEventListener('keydown', e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!list) open(); } });
  return btn;
}

export let pop = null;
// A popover's place: the body, or inside the open modal dialog it came from (everything outside a
// modal is inert), shown in the top layer so it draws above the dialog.
function inLayer(node, anchor) {
  const d = anchor && anchor.closest && anchor.closest('dialog[open]');
  if (!d) return document.body.append(node);
  node.setAttribute('popover', 'manual'); node.classList.add('in-layer');
  d.append(node);
  try { node.showPopover(); } catch {}
}
export function closePop() { if (pop) { closeSub(); pop.el.remove(); pop.anchor && pop.anchor.classList.remove('pressed'); pop = null; } }
export function placePop(node, anchor, at) {
  node.style.visibility = 'hidden';
  inLayer(node, anchor);
  // `at` ({x, y}) opens the menu at a point, e.g. where the user right-clicked
  const r = at ? { left: at.x, right: at.x, top: at.y, bottom: at.y - 4 } : anchor.getBoundingClientRect(), w = node.offsetWidth, h = node.offsetHeight;
  const E = edges();
  let x = Math.min(r.left, innerWidth - w - E.r), y = r.bottom + 4;
  if (y + h > innerHeight - E.b) y = Math.max(E.t, r.top - h - 4);
  node.style.left = Math.max(E.l, x) + 'px'; node.style.top = y + 'px';
  asSheet(node); // a phone: along the bottom edge instead
  node.style.visibility = '';
  anchor.classList.add('pressed');
  pop = { el: node, anchor, sub: null, subItem: null };
}
document.addEventListener('mousedown', e => { if (pop && !pop.el.contains(e.target) && !pop.anchor.contains(e.target) && !(pop.sub && pop.sub.contains(e.target))) closePop(); });
window.addEventListener('resize', closePop);

// A menu at `anchor`, or at point `at`. Items: [label, run, 'danger'?], null (a separator), or
// {label, sub: [items]}, which opens a submenu beside it (like the table menu's Format): on hover,
// click, → or Enter; ← or Esc goes back. Separators at the ends or next to each other are dropped.
export function tidyItems(items) {
  const out = [];
  for (const it of items) if (it || (out.length && out[out.length - 1])) out.push(it);
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}
export function openMenu(items, anchor, at, cls) {
  if (pop && pop.anchor === anchor && !at) return closePop();
  closePop();
  items = tidyItems(items);
  if (!items.length) return;
  const m = buildMenu(items, anchor, null);
  if (cls) m.classList.add(cls);
  placePop(m, anchor, at);
  m.querySelector('button').focus();
}
function buildMenu(items, anchor, parent) {
  const m = el('div.menu' + (parent ? '.submenu' : ''), { role: 'menu' });
  let hoverT = 0;
  for (const it of items) {
    if (!it) { m.append(el('hr')); continue; }
    const o = Array.isArray(it) ? { label: it[0], run: it[1], cls: it[2] } : it;
    const b = el('button.menu-item' + (o.cls ? '.' + o.cls : '') + (o.sub ? '.has-sub' : ''), {
      type: 'button', role: 'menuitem', 'aria-haspopup': o.sub ? 'menu' : null, 'aria-expanded': o.sub ? 'false' : null,
    }, o.sub ? [el('span.menu-l', { text: o.label }), el('span.menu-sub', { html: I.chev })] : o.label);
    if (o.sub) {
      b.addEventListener('click', () => { clearTimeout(hoverT); openSub(m, b, tidyItems(o.sub), true); });
      b.addEventListener('pointerenter', () => { clearTimeout(hoverT); hoverT = setTimeout(() => openSub(m, b, tidyItems(o.sub), false), 120); });
      b.addEventListener('pointerleave', () => clearTimeout(hoverT));
    } else {
      b.addEventListener('click', () => { closePop(); o.run(); });
      // moving to another item closes an open submenu (after a pause, so a diagonal move to it survives)
      if (!parent) b.addEventListener('pointerenter', () => { clearTimeout(hoverT); if (pop && pop.sub) hoverT = setTimeout(() => { if (pop && pop.sub && !pop.sub.matches(':hover')) closeSub(); }, 200); });
    }
    m.append(b);
  }
  m.addEventListener('keydown', e => {
    const b = [...m.querySelectorAll(':scope > button')], i = b.indexOf(document.activeElement), a = document.activeElement;
    if (e.key === 'ArrowDown') b[(i + 1) % b.length].focus();
    else if (e.key === 'ArrowUp') b[(i - 1 + b.length) % b.length].focus();
    else if (e.key === 'Home') b[0].focus();
    else if (e.key === 'End') b[b.length - 1].focus();
    else if (e.key === 'ArrowRight' && a && a.classList.contains('has-sub')) a.click();
    else if (parent && (e.key === 'ArrowLeft' || e.key === 'Escape')) closeSub(true);
    else if (e.key === 'Escape') { closePop(); anchor.focus(); }
    else if (e.key === 'Tab') { closePop(); return; }
    else return;
    e.preventDefault(); e.stopPropagation();
  });
  return m;
}
function openSub(parentMenu, item, items, focus) {
  if (!pop || !items.length) return;
  if (pop.sub && pop.subItem === item) { if (focus) pop.sub.querySelector('button').focus(); return; }
  closeSub();
  const s = buildMenu(items, item, parentMenu);
  s.style.visibility = 'hidden';
  inLayer(s, item);
  // beside the menu, level with the item: right if there's room, else left, else over it
  const pr = parentMenu.getBoundingClientRect(), ir = item.getBoundingClientRect(), w = s.offsetWidth, h = s.offsetHeight;
  const right = pr.right + 2, left = pr.left - 2 - w;
  const E = edges();
  s.style.left = (right + w <= innerWidth - E.r ? right : left >= E.l ? left : Math.max(E.l, innerWidth - w - E.r)) + 'px';
  s.style.top = Math.max(E.t, Math.min(ir.top - 5, innerHeight - h - E.b)) + 'px';
  // a phone: a sheet over its parent's, headed by the item it came from (a tap goes back to the parent)
  if (asSheet(s)) s.prepend(el('button.menu-item.sheet-back', { type: 'button', role: 'menuitem', onclick: () => closeSub(true) },
    el('span', { html: I.back }), el('span.menu-l', { text: item.textContent })));
  s.style.visibility = '';
  item.setAttribute('aria-expanded', 'true'); item.classList.add('open');
  pop.sub = s; pop.subItem = item;
  if (focus) s.querySelector('button').focus();
}
function closeSub(refocus) {
  if (!pop || !pop.sub) return;
  const item = pop.subItem;
  pop.sub.remove(); pop.sub = pop.subItem = null;
  item.setAttribute('aria-expanded', 'false'); item.classList.remove('open');
  if (refocus) item.focus();
}
export function modal(title, ...body) {
  closePop();
  const d = el('dialog.dlg', { 'aria-label': title, tabindex: '-1' },
    el('header', {}, el('h2', { text: title }), el('button.icon-btn', { type: 'button', title: 'Close', 'aria-label': 'Close', html: I.close, onclick: () => d.close() })),
    el('div.dlg-body', {}, ...body));
  d.addEventListener('close', () => d.remove());
  d.addEventListener('mousedown', e => { if (e.target === d) d.close(); });
  document.body.append(d);
  d.showModal(); d.focus();
  return d;
}

// In-app confirm (instead of the browser's confirm()): says what the button does,
// Enter confirms, Esc or Cancel declines. Resolves true/false.
export function askConfirm({ title, body, ok, cancel = 'Cancel', danger = false }) {
  return new Promise(res => {
    let yes = false;
    const okBtn = el('button.btn' + (danger ? '.danger-solid' : '.primary'), { type: 'button', text: ok, onclick: () => { yes = true; d.close(); } });
    const d = modal(title, el('p.confirm-text', { text: body }),
      el('div.confirm-actions', {}, el('button.btn', { type: 'button', text: cancel, onclick: () => d.close() }), okBtn));
    d.classList.add('dlg-confirm');
    d.addEventListener('close', () => res(yes));
    okBtn.focus();
  });
}

export async function copyText(text) {
  try {
    if (!navigator.clipboard || !window.isSecureContext) throw 0;
    await navigator.clipboard.writeText(text); return true;
  } catch {
    const t = el('textarea', { 'aria-hidden': 'true' }); t.value = text;
    t.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    (document.querySelector('dialog[open]') || document.body).append(t); t.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch {}
    t.remove(); return ok;
  }
}
export const avatar = name => (String(name || '').trim()
  ? el('span.avatar', { 'aria-hidden': 'true', text: [...String(name).trim()][0].toUpperCase() })
  : el('span.avatar.anon', { 'aria-hidden': 'true', html: I.user }));
// A labelled form field: the label above, an optional hint below (tied to the input for screen readers).
let fldSeq = 0;
// `wrap` (optional) holds the input with something beside it (a Generate button, say).
export function field(text, input, hint, wrap) {
  const id = 'fld' + (++fldSeq);
  input.id = input.id || id;
  if (hint) input.setAttribute('aria-describedby', id + '-h');
  return el('div.fld', {}, el('label.fld-l', { for: input.id, text }), wrap || input, hint && el('span.fld-h', { id: id + '-h', text: hint }));
}
