// Building elements, and the app's icons.
import { svgIcon, DOTS } from './icons.js';

export function el(tag, attrs, ...kids) {
  const [t, ...cls] = tag.split('.');
  const n = document.createElement(t || 'div');
  if (cls.length) n.className = cls.join(' ');
  for (const k in attrs || {}) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'text') n.textContent = v;
    else if (k === 'html') n.innerHTML = v; // constant markup only (icons)
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'readOnly') n[k] = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(9)) if (c != null && c !== false) n.append(c);
  return n;
}
export const fill = (n, ...kids) => n.replaceChildren(...kids.flat(9).filter(k => k != null && k !== false));
const svg = d => svgIcon(d);
export const I = {
  page: svg('<path d="M4 1.75h5.25L12.25 4.75v9.5h-8.25z"/><path d="M9 1.75v3.25h3.25"/>'),
  cal: svg('<rect x="2.25" y="3" width="11.5" height="10.75" rx="1.5"/><path d="M2.25 6.5h11.5M5.5 1.75v2.5M10.5 1.75v2.5"/>'),
  folder: svg('<path d="M1.75 4.25a1 1 0 0 1 1-1h3.5l1.5 1.5h5.5a1 1 0 0 1 1 1v6.75a1 1 0 0 1-1 1h-10.5a1 1 0 0 1-1-1z"/>'),
  chev: svg('<path d="M6 4l4 4-4 4"/>'),
  chevDown: svg('<path d="M4 6l4 4 4-4"/>'),
  more: svgIcon(DOTS, { solid: true }),
  plus: svg('<path d="M8 3v10M3 8h10"/>'),
  newFolder: svg('<path d="M1.75 4.25a1 1 0 0 1 1-1h3.5l1.5 1.5h5.5a1 1 0 0 1 1 1v6.75a1 1 0 0 1-1 1h-10.5a1 1 0 0 1-1-1z"/><path d="M8 7.5v3.5M6.25 9.25h3.5"/>'),
  sidebar: svg('<rect x="2" y="2.75" width="12" height="10.5" rx="1.5"/><path d="M6.25 2.75v10.5"/>'),
  menu: svg('<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/>'),
  search: svg('<circle cx="7" cy="7" r="4.25"/><path d="M10.25 10.25L13.5 13.5"/>'),
  lock: svg('<rect x="3.25" y="7" width="9.5" height="6.75" rx="1.25"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>'),
  // view only: a pencil, crossed out (the padlock is for password-locked folders)
  noEdit: svg('<g transform="scale(.6667)" stroke-width="1.95"><path d="m10 10-6.157 6.162a2 2 0 0 0-.5.833l-1.322 4.36a.5.5 0 0 0 .622.624l4.358-1.323a2 2 0 0 0 .83-.5L14 13.982"/><path d="m12.829 7.172 4.359-4.346a1 1 0 1 1 3.986 3.986l-4.353 4.353"/><path d="m15 5 4 4"/><path d="m2 2 20 20"/></g>'),
  close: svg('<path d="M4 4l8 8M12 4l-8 8"/>'),
  clock: svg('<circle cx="8" cy="8" r="6"/><path d="M8 4.75V8l2.25 1.5"/>'),
  comment: svg('<path d="M2.75 3.75a1 1 0 0 1 1-1h8.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5h-.25a1 1 0 0 1-1-1z"/>'),
  check: svg('<path d="M3.5 8.5l3 3 6-7"/>'),
  undo: svg('<path d="M5.5 4.5L3 7l2.5 2.5"/><path d="M3 7h6.5a3 3 0 0 1 0 6H7"/>'),
  prev: svg('<path d="M10 3.5L5.5 8l4.5 4.5"/>'),
  next: svg('<path d="M6 3.5l4.5 4.5L6 12.5"/>'),
  back: svg('<path d="M10 4L6 8l4 4"/>'),
  link: svg('<path d="M6.75 9.25a2.75 2.75 0 0 0 3.9 0l2-2a2.75 2.75 0 0 0-3.9-3.9l-.6.6"/><path d="M9.25 6.75a2.75 2.75 0 0 0-3.9 0l-2 2a2.75 2.75 0 0 0 3.9 3.9l.6-.6"/>'),
  upload: svg('<path d="M8 10.5V2.75M4.75 6L8 2.75 11.25 6"/><path d="M2.75 10.5v1.75a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1V10.5"/>'),
  inbox: svg('<path d="M2.25 9.25h3.25l1 1.75h3l1-1.75h3.25"/><path d="M2.25 9.25l1.6-5a1 1 0 0 1 .95-.75h6.4a1 1 0 0 1 .95.75l1.6 5v3.5a1 1 0 0 1-1 1H3.25a1 1 0 0 1-1-1z"/>'),
  warn: svg('<path d="M8 2.75l5.75 10.25H2.25zM8 6.75v2.75M8 11.35v.05"/>'),
  alarm: svg('<circle cx="8" cy="8.75" r="4.75"/><path d="M8 6.5v2.25l1.5 1M2.75 3.75l1.75-1.25M13.25 3.75L11.5 2.5"/>'),
  trash: svg('<path d="M2.75 4.25h10.5"/><path d="M6.25 4.25v-1.5h3.5v1.5"/><path d="M4 4.25l.6 8.6a1 1 0 0 0 1 .9h4.8a1 1 0 0 0 1-.9l.6-8.6"/><path d="M6.75 7v4M9.25 7v4"/>'),
  download: svg('<path d="M8 2.75v7.75M4.75 7.25L8 10.5l3.25-3.25"/><path d="M2.75 10.5v1.75a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1V10.5"/>'),
  // attachment types
  image: svg('<rect x="2" y="2.75" width="12" height="10.5" rx="1.25"/><circle cx="5.75" cy="6.25" r="1.1"/><path d="M2.5 12l3.75-3.5 2.5 2.25 1.75-1.5 3 2.5"/>'),
  pdf: svg('<path d="M4 1.75h5.25L12.25 4.75v9.5h-8.25z"/><path d="M9 1.75v3.25h3.25"/><path d="M6 8.5h4M6 11h2.5"/>'),
  book: svg('<path d="M3.25 12.5V3.5a1.25 1.25 0 0 1 1.25-1.25h8.25v9H4.5a1.25 1.25 0 0 0-1.25 1.25 1.25 1.25 0 0 0 1.25 1.25h8.25"/><path d="M6.25 5h3.5"/>'),
  base: svg('<rect x="2" y="2.75" width="12" height="10.5" rx="1.25"/><path d="M2 6.25h12M2 9.75h12M6.25 6.25v7"/>'),
  audio: svg('<path d="M6 12.25V3.5l7-1.25v8.5"/><circle cx="4.5" cy="12.25" r="1.75"/><circle cx="11.5" cy="10.75" r="1.75"/>'),
  video: svg('<rect x="1.75" y="3.5" width="9" height="9" rx="1.25"/><path d="M10.75 7l3.5-2v6l-3.5-2"/>'),
  text: svg('<path d="M4 1.75h5.25L12.25 4.75v9.5h-8.25z"/><path d="M9 1.75v3.25h3.25"/><path d="M6 8h4M6 10.25h4"/>'),
  offline: svg('<path d="M2.5 2.5l11 11"/><path d="M8 12.75h.01"/><path d="M6 10.4a3 3 0 0 1 3.6-.3"/><path d="M3.6 8a6.4 6.4 0 0 1 2.3-1.45M8.6 6.4a6.4 6.4 0 0 1 3.8 1.6"/><path d="M1.5 5.6a9.5 9.5 0 0 1 2.6-1.7M7 3.55a9.5 9.5 0 0 1 7.5 2.05"/>'),
  sliders: svg('<path d="M2.5 5h6M11.5 5h2M2.5 11h2M7.5 11h6"/><circle cx="10" cy="5" r="1.5"/><circle cx="6" cy="11" r="1.5"/>'),
  user: svg('<circle cx="8" cy="5.75" r="2.75"/><path d="M2.75 13.75a5.25 5.25 0 0 1 10.5 0"/>'),
  people: svg('<circle cx="6" cy="5.5" r="2.25"/><path d="M1.75 13a4.25 4.25 0 0 1 8.5 0"/><path d="M10.25 3.4a2.25 2.25 0 0 1 0 4.2M11.5 9.1a4.25 4.25 0 0 1 2.75 3.9"/>'),
  file: svg('<path d="M10.5 5.5l-4.25 4.25a1.25 1.25 0 0 0 1.75 1.75l4.5-4.5a2.5 2.5 0 0 0-3.5-3.5l-4.5 4.5a3.75 3.75 0 0 0 5.3 5.3l3.7-3.7"/>'),
};
// The app icon's mark (web/icons/icon.svg, on a 32 grid), in the text colour.
export const LOGO = '<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7.2" fill="currentColor"/><path d="M9 23.375v-6a7 7 0 0 1 14 0v6" fill="none" stroke="var(--bg)" stroke-width="3" stroke-linecap="round"/></svg>';

// Room to keep popovers from the screen edges: 8px plus the safe-area inset (notch, home indicator).
// env() can't be read from script, so a hidden probe carries it as padding.
let edgesC = null;
export function edges() {
  if (edgesC) return edgesC;
  const p = document.createElement('div');
  p.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:var(--sat) var(--sar) var(--sab) var(--sal)';
  document.body.append(p);
  const cs = getComputedStyle(p), v = k => 8 + (parseFloat(cs['padding' + k]) || 0);
  edgesC = { t: v('Top'), r: v('Right'), b: v('Bottom'), l: v('Left') };
  p.remove();
  return edgesC;
}
addEventListener('resize', () => { edgesC = null; });
