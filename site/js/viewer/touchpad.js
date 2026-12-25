// The on-screen controller for touch screens. Where everything goes is touchlayout.js; this draws it and turns fingers
// into a controller state, {b, s}, reported through onState the moment it changes.
//
//   Sticks come to the thumb: a stick's centre is wherever the thumb lands in that part of the screen, and it is pulled
//   along when the thumb goes past the rim, so turning back always answers at once.
//   A B X Y and the D-pad go by direction, not by exact aim: the nearest button is pressed, two when the thumb is
//   between them (hold Y and roll onto B), and a sliding thumb presses whatever it is over.
//   Every finger counts on its own (pointer events), so one can steer while the others press.
import { BUTTON, axis, deadzone } from './pad.js';
import { touchLayout, MIDDLE } from './touchlayout.js';

const FACE = { X: [0, -1], A: [1, 0], B: [0, 1], Y: [-1, 0] }; // on the diamond, down positive
const FACE_AT = 0.325;    // how far from the middle the four buttons sit, as a share of the diamond's width
const ROLL = 0.13;        // two buttons count when the thumb is this close to equally near both (same unit)
const DIAG = 0.38;        // a D-pad push counts in a direction past this share of the way (≈ 22.5°, so diagonals work)
const STICK_DEAD = 0.08;  // of the travel: a thumb that only rests doesn't creep
const STEP = 100;         // the Pi sends sticks in hundredths, so finer changes would only be traffic
const TEXT = { MINUS: '−', PLUS: '+', LSTICK: 'L3', RSTICK: 'R3' };
const SPOKEN = { MINUS: 'Minus', PLUS: 'Plus', CAPTURE: 'Capture', HOME: 'Home', LSTICK: 'Press the left stick', RSTICK: 'Press the right stick' };
const bitOf = n => 1 << BUTTON[n];

function el(tag, cls, attrs = {}) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

// D-pad direction bits from an offset (dx right, dy down, in any unit) and the pad's radius.
export function dpadBits(dx, dy, radius, dead = 0.18) {
  const m = Math.hypot(dx, dy);
  if (!(m > radius * dead)) return 0;
  const nx = dx / m, ny = dy / m;
  let b = 0;
  if (ny < -DIAG) b |= bitOf('UP');
  if (ny > DIAG) b |= bitOf('DOWN');
  if (nx < -DIAG) b |= bitOf('LEFT');
  if (nx > DIAG) b |= bitOf('RIGHT');
  return b;
}

// Which of A B X Y a thumb presses, from its offset from the middle of the diamond and the diamond's width: the nearest,
// or two neighbours when it is between them. In the very middle, whatever it pressed before (`was`).
export function faceBits(dx, dy, width, was = 0) {
  const x = dx / width, y = dy / width;
  if (Math.hypot(x, y) < 0.09) return was;
  const near = Object.entries(FACE)
    .map(([n, [fx, fy]]) => [Math.hypot(x - fx * FACE_AT, y - fy * FACE_AT), n])
    .sort((a, b) => a[0] - b[0]);
  const [first, second] = near;
  // On a button itself it is that button alone; rolling is for the space between.
  const both = first[0] > 0.12 && second[0] - first[0] < ROLL;
  return bitOf(first[1]) | (both ? bitOf(second[1]) : 0);
}

// A stick's value from the thumb's offset from the stick's centre (dx right, dy down) and the travel radius: −1..1,
// up positive, clamped to the circle.
export function stickValue(dx, dy, radius) {
  const m = Math.hypot(dx, dy);
  if (!(m > 0)) return [0, 0];
  const k = Math.min(1, m / radius) / m;
  return [dx * k, -dy * k];
}

// Where a stick's centre moves to so the thumb is never past the rim.
export function pullStick(x0, y0, x, y, radius) {
  const dx = x - x0, dy = y - y0, m = Math.hypot(dx, dy);
  if (m <= radius) return [x0, y0];
  const k = (m - radius) / m;
  return [x0 + dx * k, y0 + dy * k];
}

export class TouchControls {
  // options(): {size: small|medium|large, lead: auto|stick|pad} as chosen in the Controls panel.
  constructor({ root, onState = () => {}, haptics = () => true, onTouch = () => {}, options = () => ({}) }) {
    Object.assign(this, { root, onState, haptics, onTouch, options });
    this.fingers = new Map(); // pointerId -> {kind, …}
    this.sticks = { L: [0, 0], R: [0, 0] };
    this.lastB = 0;
    this.drawnB = 0;
    this.game = { names: {}, padFirst: false };
    this._build();
    this._down = e => this._onDown(e);
    this._move = e => this._onMove(e);
    this._up = e => this._onUp(e);
    root.addEventListener('pointerdown', this._down);
    root.addEventListener('pointermove', this._move);
    root.addEventListener('pointerup', this._up);
    root.addEventListener('pointercancel', this._up);
    root.addEventListener('lostpointercapture', this._up);
    // No long-press menus, text selection, magnifier or double-tap zoom on the controls.
    this._no = e => { if (e.cancelable) e.preventDefault(); };
    root.addEventListener('contextmenu', this._no);
    root.addEventListener('touchstart', this._no, { passive: false });
    this.watch = new ResizeObserver(() => this.layout());
    this.watch.observe(root);
  }

  _build() {
    const r = this.root;
    r.replaceChildren();
    r.classList.add('tc');
    this.deck = el('div', 'tc-deck', { 'aria-hidden': 'true' });
    this.zones = {
      L: el('div', 'tc-zone tc-lzone', { 'data-ctl': 'stick', 'data-side': 'L', role: 'img', 'aria-label': 'Left stick' }),
      R: el('div', 'tc-zone tc-rzone', { 'data-ctl': 'stick', 'data-side': 'R', role: 'img', 'aria-label': 'Right stick' }),
    };
    this.bases = { L: el('div', 'tc-stick tc-lstick', { 'aria-hidden': 'true' }), R: el('div', 'tc-stick tc-rstick', { 'aria-hidden': 'true' }) };
    this.knobs = { L: el('div', 'tc-knob'), R: el('div', 'tc-knob') };
    for (const s of ['L', 'R']) this.bases[s].append(this.knobs[s]);
    this.nodes = {}; // button name -> what lights up
    this.captions = {};
    this.dpad = el('div', 'tc-dpad', { 'data-ctl': 'dpad', role: 'group', 'aria-label': 'D-pad' });
    for (const d of ['UP', 'RIGHT', 'DOWN', 'LEFT']) {
      this.nodes[d] = el('span', `tc-arm tc-${d.toLowerCase()}`);
      this.dpad.append(this.nodes[d]);
    }
    this.dpad.append(el('span', 'tc-hub'));
    this.face = el('div', 'tc-face', { 'data-ctl': 'face', role: 'group', 'aria-label': 'A B X Y' });
    for (const n of Object.keys(FACE)) this.face.append(this._button(n, `tc-${n.toLowerCase()}`));
    const singles = ['ZL', 'L', 'ZR', 'R'].map(n => this._button(n, `tc-shoulder tc-${n.toLowerCase()}`, true));
    const small = MIDDLE.map(n => this._button(n, `tc-small tc-${n === 'LSTICK' ? 'l3' : n === 'RSTICK' ? 'r3' : n.toLowerCase()}`, true));
    r.append(this.deck, this.zones.L, this.zones.R, this.bases.L, this.bases.R, this.dpad, this.face, ...small, ...singles);
  }

  _button(n, cls, single = false) {
    const b = el('span', `tc-btn ${cls}`, { 'data-btn': n, role: 'button', 'aria-label': SPOKEN[n] ?? n });
    if (single) b.dataset.ctl = 'btn';
    if (n === 'CAPTURE' || n === 'HOME') b.append(el('i'));
    else {
      const letter = el('b');
      letter.textContent = TEXT[n] ?? n;
      b.append(letter);
    }
    if (n in FACE || ['L', 'ZL', 'R', 'ZR'].includes(n)) {
      this.captions[n] = el('small');
      b.append(this.captions[n]);
    }
    this.nodes[n] = b;
    return b;
  }

  // The game being played (keybook.js `current`): its words go on the buttons, and it says whether the D-pad leads.
  setGame(game) {
    this.game = game;
    for (const [n, node] of Object.entries(this.captions)) node.textContent = game.names[n] ?? '';
    this.root.classList.toggle('named', Object.keys(this.captions).some(n => game.names[n]));
    this.layout();
  }

  // Puts everything in its place for the size of the screen now.
  layout() {
    const w = this.root.clientWidth, h = this.root.clientHeight;
    if (!w || !h) return;
    // The safe areas (notch, home bar) come from CSS as this element's padding.
    const cs = getComputedStyle(this.root);
    const px = v => parseFloat(v) || 0;
    const { size = 'medium', lead = 'auto' } = this.options();
    const g = touchLayout({
      w, h, size, padFirst: lead === 'pad' || (lead === 'auto' && this.game.padFirst),
      safe: { t: px(cs.paddingTop), r: px(cs.paddingRight), b: px(cs.paddingBottom), l: px(cs.paddingLeft) },
    });
    if (this.fingers.size) this.releaseAll();
    this.geo = g;
    const place = (node, { x, y, w: bw, h: bh, d }) => {
      Object.assign(node.style, { left: `${x}px`, top: `${y}px`, width: `${d ?? bw}px`, height: `${d ?? bh}px` });
    };
    place(this.zones.L, g.leftZone);
    place(this.zones.R, g.rightZone);
    place(this.bases.L, g.stick);
    place(this.bases.R, g.look);
    place(this.dpad, g.dpad);
    place(this.face, g.face);
    for (const [n, spot] of Object.entries(g.buttons)) place(this.nodes[n], spot);
    this.deck.hidden = g.deck == null;
    if (g.deck != null) this.deck.style.top = `${g.deck}px`;
    this.root.style.setProperty('--letter', `${Math.round(g.face.d * 0.125)}px`);
  }

  // Lifts every finger: everything let go (the page hid, a controller took over, the session ended).
  releaseAll() {
    for (const id of [...this.fingers.keys()]) {
      try { this.root.releasePointerCapture(id); } catch {}
    }
    this.fingers.clear();
    this._stick('L', null);
    this._stick('R', null);
    this._emit(true);
  }

  destroy() {
    this.watch.disconnect();
    this.releaseAll();
    const r = this.root;
    r.removeEventListener('pointerdown', this._down);
    r.removeEventListener('pointermove', this._move);
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) r.removeEventListener(t, this._up);
    r.removeEventListener('contextmenu', this._no);
    r.removeEventListener('touchstart', this._no);
    r.replaceChildren();
  }

  get state() {
    let b = 0;
    for (const f of this.fingers.values()) b |= f.bits ?? 0;
    const v = n => axis(Math.round(n * STEP) / STEP);
    return { b, s: [...this.sticks.L, ...this.sticks.R].map(v) };
  }

  _emit(force = false) {
    const st = this.state;
    const pressed = st.b & ~this.lastB;
    const same = !force && this.last && st.b === this.last.b && st.s.every((v, i) => v === this.last.s[i]);
    this.lastB = st.b;
    this.last = st;
    if (!same) this.onState(st); // on its way first; the drawing and the buzz can wait
    // (A buzz only once the page has had a real tap: before that, browsers refuse and complain.)
    if (pressed && this.haptics() && navigator.userActivation?.hasBeenActive !== false) { try { navigator.vibrate?.(10); } catch {} }
    const changed = st.b ^ this.drawnB;
    if (!changed) return;
    this.drawnB = st.b;
    for (const [n, node] of Object.entries(this.nodes)) if (changed & bitOf(n)) node.classList.toggle('on', !!(st.b & bitOf(n)));
  }

  _onDown(e) {
    const target = e.target.closest?.('[data-ctl]');
    if (!target || !this.root.contains(target) || !this.geo) return;
    e.preventDefault();
    this.onTouch(e);
    try { this.root.setPointerCapture(e.pointerId); } catch {}
    const f = { kind: target.dataset.ctl, bits: 0 };
    if (f.kind === 'stick') {
      f.side = target.dataset.side;
      // One thumb per stick: a second finger in the same part of the screen is left out.
      for (const o of this.fingers.values()) if (o.kind === 'stick' && o.side === f.side) return;
      f.x0 = e.clientX;
      f.y0 = e.clientY;
      // Full tilt after a short push, whatever the stick's size: a thumb shouldn't have to stretch.
      f.radius = Math.max(26, Math.min(46, (f.side === 'L' ? this.geo.stick.d : this.geo.look.d) * 0.36));
    } else if (f.kind === 'btn') {
      f.bits = bitOf(target.dataset.btn);
    }
    this.fingers.set(e.pointerId, f);
    this._update(f, e);
  }

  _onMove(e) {
    const f = this.fingers.get(e.pointerId);
    if (!f) return;
    e.preventDefault();
    this._update(f, e);
  }

  _onUp(e) {
    const f = this.fingers.get(e.pointerId);
    if (!f) return;
    this.fingers.delete(e.pointerId);
    if (f.kind === 'stick') this._stick(f.side, null);
    this._emit();
  }

  _update(f, e) {
    const x = e.clientX, y = e.clientY;
    if (f.kind === 'stick') {
      [f.x0, f.y0] = pullStick(f.x0, f.y0, x, y, f.radius);
      this._stick(f.side, f, stickValue(x - f.x0, y - f.y0, f.radius));
    } else if (f.kind === 'dpad') {
      const { dpad } = this.geo;
      f.bits = dpadBits(x - dpad.x, y - dpad.y, dpad.d / 2);
    } else if (f.kind === 'face') {
      const { face } = this.geo;
      // Slid right off the buttons: let go, until it comes back.
      f.bits = Math.hypot(x - face.x, y - face.y) > face.d * 0.85 ? 0 : faceBits(x - face.x, y - face.y, face.d, f.bits);
    }
    this._emit();
  }

  // A stick under a thumb (f: where its centre is now), or back home when nobody holds it.
  _stick(side, f, v = [0, 0]) {
    this.sticks[side] = deadzone(v[0], v[1], STICK_DEAD);
    const base = this.bases[side], knob = this.knobs[side];
    base.classList.toggle('active', !!f);
    const home = side === 'L' ? this.geo?.stick : this.geo?.look;
    base.style.transform = f && home ? `translate(-50%, -50%) translate(${(f.x0 - home.x).toFixed(1)}px, ${(f.y0 - home.y).toFixed(1)}px)` : '';
    knob.style.transform = f ? `translate(${(v[0] * f.radius).toFixed(1)}px, ${(-v[1] * f.radius).toFixed(1)}px)` : '';
  }
}
