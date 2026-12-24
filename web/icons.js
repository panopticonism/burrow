// The app's line icons, drawn in the text's colour. Paths are for a 16 × 16 box unless `box` says otherwise;
// without `size` the stylesheet sizes them.
export const svgIcon = (paths, { size, stroke = 1.3, box = 16, solid = false, cls } = {}) =>
  `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 ${box} ${box}"${size ? ` width="${size}" height="${size}"` : ''} aria-hidden="true" ${solid ? 'fill="currentColor"' : `fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"`}>${paths}</svg>`

export const CHECK_PATH = '<path d="M3.5 8.5l3 3 6-7"/>'
export const DOTS = '<circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/>'
