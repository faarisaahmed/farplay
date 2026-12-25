// Farplay's own icons, drawn like the parts in an instruction sheet: square corners, straight cuts, and one solid piece
// in each. 24×24, in the current text colour. Built with DOM calls rather than markup strings so the page's strict
// Content-Security-Policy has nothing to object to.
// name: [lines, solid]
const PATHS = {
  // A speaker box, with level bars or crossed out.
  sound: ['M3 3h10v18H3zM17 9v6M21 6v12', 'M8 11.5a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM7 6h2v2H7z'],
  muted: ['M3 3h10v18H3zM17 9.5l5 5M22 9.5l-5 5', 'M8 11.5a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM7 6h2v2H7z'],
  // A TV frame with corner wedges pushing out, or pulling in.
  fullscreen: ['M2 4h20v16H2z', 'M5.5 7.5H12L5.5 14zM18.5 16.5H12l6.5-6.5z'],
  'fullscreen-exit': ['M2 4h20v16H2z', 'M11 11.5H5.5L11 6zM13 12.5h5.5L13 18z'],
  // A dial.
  stats: ['M2 19a10 10 0 0 1 20 0zM12 15l3-3.5', 'M10.5 14h3v3h-3z'],
  close: ['M5 5l14 14M19 5 5 19'],
  // Out of the door.
  leave: ['M13 3H4v18h9M9 12h8', 'M16 7l6 5-6 5z'],
  // A screen on a wedge stand.
  mac: ['M2 4h20v12H2z', 'M10 16h4l2 5H8z'],
  key: ['M2 8h8v8H2zM10 12h12v4M17 12v3', 'M5 11h2v2H5z'],
  warn: ['M8 3h8l5 5v8l-5 5H8l-5-5V8zM12 7.5V12', 'M10.8 14.8h2.4v2.4h-2.4z'],
  info: ['M4 4h16v16H4zM12 12v4.5', 'M10.8 6.8h2.4v2.4h-2.4z'],
  eye: ['M2 12l6-6h8l6 6-6 6H8z', 'M9.5 9.5h5v5h-5z'],
  refresh: ['M4 11V6h11M20 13v5H9', 'M14.5 2 20 6l-5.5 4zM9.5 14 4 18l5.5 4z'],
  // An address bar, struck out.
  blank: ['M2 8h20v8H2zM6 21 18 3'],
  gamepad: ['M7 6h10l5 5v7h-4l-3-3H9l-3 3H2v-7zM8 8.5v4M6 10.5h4', 'M15 8.5h2v2h-2zM17 11h2v2h-2z'],
  play: ['', 'M6 3.5 20 12 6 20.5z'],
  // A capture card: a stick with a plug at one end and a lamp.
  card: ['M2 7h13v10H2zM15 10h6v4h-6', 'M5 10h3v4H5z'],
  camera: ['M2 6h13v12H2zM15 10.5 22 7v10l-7-3.5', 'M5 9h3v3H5z'],
  // Two plugs meeting.
  link: ['M2 8h6v8H2zM16 8h6v8h-6zM8 12h2.5M13.5 12H16', 'M10.5 10.5h3v3h-3z'],
};

const NS = 'http://www.w3.org/2000/svg';

function shape(d) {
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', d);
  return path;
}

export function icon(name, { size = 22, label } = {}) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'square');
  svg.setAttribute('stroke-linejoin', 'miter');
  svg.setAttribute('class', 'icon');
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else {
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
  }
  const [lines, solid] = PATHS[name] || PATHS.info;
  if (lines) svg.append(shape(lines));
  if (solid) {
    const p = shape(solid);
    p.setAttribute('fill', 'currentColor');
    p.setAttribute('stroke', 'none');
    svg.append(p);
  }
  return svg;
}

// Fills every <… data-icon="name"> in `root` with its icon (before any text it has).
export function fillIcons(root = document) {
  for (const el of root.querySelectorAll('[data-icon]')) {
    if (el.querySelector(':scope > svg.icon')) continue;
    el.prepend(icon(el.dataset.icon));
  }
}

// Swaps the icon inside an element (sound ↔ muted, full screen ↔ exit).
export function setIcon(el, name) {
  el.dataset.icon = name;
  el.querySelector(':scope > svg.icon')?.remove();
  el.prepend(icon(name));
}
