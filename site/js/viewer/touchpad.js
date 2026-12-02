// The on-screen controller for touch screens, laid over the game: a floating left stick (it appears where the thumb
// lands in the left part of the screen), a D-pad, A B X Y in the Switch's diamond (X top, A right, B bottom,
// Y left), L ZL R ZR, − + Home Capture and a right stick. Every finger is tracked on its own (pointer events), so a
// thumb can hold the stick while the other presses buttons, and a finger sliding across the face buttons or the D-pad
// presses whatever is under it. Reports {b, s} through onState whenever anything changes.
import { BUTTON, axis } from './pad.js';

const FACE = ['X', 'A', 'B', 'Y'];
const SHOULDERS = [['ZL', 'tc-zl'], ['L', 'tc-l'], ['ZR', 'tc-zr'], ['R', 'tc-r']];
const MIDDLE = [['MINUS', '−', 'tc-minus', 'Minus'], ['CAPTURE', '', 'tc-capture', 'Capture'], ['HOME', '', 'tc-home', 'Home'],
  ['PLUS', '+', 'tc-plus', 'Plus']];
const DIAG = 0.38; // a D-pad push counts in a direction past this share of the way (≈ 22.5°, so diagonals work)

function el(tag, cls, attrs = {}) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

// D-pad direction bits from an offset (dx right, dy down, in any unit) and the pad's radius.
export function dpadBits(dx, dy, radius, dead = 0.22) {
  const m = Math.hypot(dx, dy);
  if (!(m > radius * dead)) return 0;
  const nx = dx / m, ny = dy / m;
  let b = 0;
  if (ny < -DIAG) b |= 1 << BUTTON.UP;
  if (ny > DIAG) b |= 1 << BUTTON.DOWN;
  if (nx < -DIAG) b |= 1 << BUTTON.LEFT;
  if (nx > DIAG) b |= 1 << BUTTON.RIGHT;
  return b;
}

// A stick's value from the thumb's offset from where it started (dx right, dy down) and the travel radius: −1..1,
// up positive, clamped to the circle.
export function stickValue(dx, dy, radius) {
  const m = Math.hypot(dx, dy);
  if (!(m > 0)) return [0, 0];
  const k = Math.min(1, m / radius) / m;
  return [dx * k, -dy * k];
}

export class TouchControls {
  constructor({ root, onState = () => {}, haptics = () => true, onTouch = () => {} }) {
    Object.assign(this, { root, onState, haptics, onTouch });
    this.fingers = new Map(); // pointerId -> {kind, …}
    this.sticks = { L: [0, 0], R: [0, 0] };
    this.lastB = 0;
    this._build();
    this._down = e => this._onDown(e);
    this._move = e => this._onMove(e);
    this._up = e => this._onUp(e);
    root.addEventListener('pointerdown', this._down);
    root.addEventListener('pointermove', this._move);
    root.addEventListener('pointerup', this._up);
    root.addEventListener('pointercancel', this._up);
    root.addEventListener('lostpointercapture', this._up);
    // No long-press menus, text selection or double-tap zoom on the controls.
    this._ctx = e => e.preventDefault();
    root.addEventListener('contextmenu', this._ctx);
  }

  _build() {
    const r = this.root;
    r.replaceChildren();
    r.classList.add('tc');
    this.zone = el('div', 'tc-zone', { 'data-ctl': 'zone', 'aria-hidden': 'true' });
    this.lstick = el('div', 'tc-stick tc-lstick', { 'aria-hidden': 'true' });
    this.lknob = el('div', 'tc-knob');
    this.lstick.append(this.lknob);
    this.rstick = el('div', 'tc-stick tc-rstick', { 'data-ctl': 'rstick', 'aria-label': 'Right stick', role: 'img' });
    this.rknob = el('div', 'tc-knob');
    this.rstick.append(this.rknob);
    this.dpad = el('div', 'tc-dpad', { 'data-ctl': 'dpad', role: 'group', 'aria-label': 'D-pad' });
    this.arms = {};
    for (const d of ['UP', 'RIGHT', 'DOWN', 'LEFT']) {
      const a = el('span', `tc-arm tc-${d.toLowerCase()}`);
      this.arms[d] = a;
      this.dpad.append(a);
    }
    this.dpad.append(el('span', 'tc-hub'));
    this.face = el('div', 'tc-face', { 'data-ctl': 'face', role: 'group', 'aria-label': 'A B X Y' });
    this.buttons = {};
    for (const n of FACE) {
      const b = el('span', `tc-btn tc-${n.toLowerCase()}`, { 'data-btn': n, role: 'button', 'aria-label': n });
      b.textContent = n;
      this.buttons[n] = b;
      this.face.append(b);
    }
    const singles = [];
    for (const [n, cls] of SHOULDERS) {
      const b = el('span', `tc-btn tc-shoulder ${cls}`, { 'data-btn': n, 'data-ctl': 'btn', role: 'button', 'aria-label': n });
      b.textContent = n;
      this.buttons[n] = b;
      singles.push(b);
    }
    const mid = el('div', 'tc-mid');
    for (const [n, text, cls, label] of MIDDLE) {
      const b = el('span', `tc-btn tc-small ${cls}`, { 'data-btn': n, 'data-ctl': 'btn', role: 'button', 'aria-label': label });
      if (text) b.textContent = text; else b.append(el('i'));
      this.buttons[n] = b;
      mid.append(b);
    }
    r.append(this.zone, this.lstick, this.dpad, this.face, this.rstick, mid, ...singles);
  }

  // Lifts every finger: everything let go (the page hid, a controller took over, the session ended).
  releaseAll() {
    for (const id of [...this.fingers.keys()]) {
      try { this.root.releasePointerCapture(id); } catch {}
    }
    this.fingers.clear();
    this.sticks = { L: [0, 0], R: [0, 0] };
    this._drawStick('L', null);
    this._drawStick('R', null);
    for (const b of Object.values(this.buttons)) b.classList.remove('on');
    for (const a of Object.values(this.arms)) a.classList.remove('on');
    this._emit(true);
  }

  destroy() {
    this.releaseAll();
    const r = this.root;
    r.removeEventListener('pointerdown', this._down);
    r.removeEventListener('pointermove', this._move);
    r.removeEventListener('pointerup', this._up);
    r.removeEventListener('pointercancel', this._up);
    r.removeEventListener('lostpointercapture', this._up);
    r.removeEventListener('contextmenu', this._ctx);
    r.replaceChildren();
  }

  get state() {
    let b = 0;
    for (const f of this.fingers.values()) b |= f.bits ?? 0;
    const [lx, ly] = this.sticks.L, [rx, ry] = this.sticks.R;
    return { b, s: [axis(lx), axis(ly), axis(rx), axis(ry)] };
  }

  _emit(force = false) {
    const st = this.state;
    // (Only once the page has had a real tap: before that, browsers refuse and complain.)
    if (st.b & ~this.lastB && this.haptics() && navigator.userActivation?.hasBeenActive !== false) { try { navigator.vibrate?.(10); } catch {} }
    const same = !force && this.lastState && st.b === this.lastState.b && st.s.every((v, i) => v === this.lastState.s[i]);
    this.lastB = st.b;
    this.lastState = st;
    if (!same) this.onState(st);
  }

  _onDown(e) {
    const target = e.target.closest?.('[data-ctl], [data-btn]');
    if (!target || !this.root.contains(target)) return;
    e.preventDefault();
    this.onTouch(e);
    try { this.root.setPointerCapture(e.pointerId); } catch {}
    const ctl = target.dataset.ctl ?? (target.closest('.tc-face') ? 'face' : 'btn');
    let f;
    if (ctl === 'zone') {
      // The floating stick: centred where the thumb landed.
      const box = this.root.getBoundingClientRect();
      f = { kind: 'stick', which: 'L', x0: e.clientX, y0: e.clientY, radius: this._radius(this.lstick) };
      this.lstick.classList.add('active');
      this.lstick.style.setProperty('--x', `${e.clientX - box.left}px`);
      this.lstick.style.setProperty('--y', `${e.clientY - box.top}px`);
    } else if (ctl === 'rstick') {
      const c = this._center(this.rstick);
      f = { kind: 'stick', which: 'R', x0: c.x, y0: c.y, radius: this._radius(this.rstick) };
      this.rstick.classList.add('active');
    } else if (ctl === 'dpad') {
      f = { kind: 'dpad' };
    } else if (ctl === 'face') {
      f = { kind: 'face' };
    } else {
      f = { kind: 'btn', name: target.dataset.btn };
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
    if (f.kind === 'stick') {
      this.sticks[f.which] = [0, 0];
      this._drawStick(f.which, null);
      if (f.which === 'L') { this.lstick.style.removeProperty('--x'); this.lstick.style.removeProperty('--y'); }
    }
    this._paint();
    this._emit();
  }

  _update(f, e) {
    if (f.kind === 'stick') {
      const v = stickValue(e.clientX - f.x0, e.clientY - f.y0, f.radius);
      this.sticks[f.which] = v;
      this._drawStick(f.which, v);
    } else if (f.kind === 'dpad') {
      const c = this._center(this.dpad);
      f.bits = dpadBits(e.clientX - c.x, e.clientY - c.y, this.dpad.getBoundingClientRect().width / 2);
    } else if (f.kind === 'face') {
      // Whichever face button is under the finger now (sliding from B to A is a common move).
      const under = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.tc-face [data-btn]');
      if (under) f.bits = 1 << BUTTON[under.dataset.btn];
      else if (!this.face.contains(document.elementFromPoint(e.clientX, e.clientY))) f.bits = 0;
    } else if (f.kind === 'btn') {
      f.bits = 1 << BUTTON[f.name];
    }
    this._paint();
    this._emit();
  }

  _paint() {
    const b = this.state.b;
    for (const [n, node] of Object.entries(this.buttons)) node.classList.toggle('on', !!(b & (1 << BUTTON[n])));
    for (const [n, node] of Object.entries(this.arms)) node.classList.toggle('on', !!(b & (1 << BUTTON[n])));
  }

  _drawStick(which, v) {
    const stick = which === 'L' ? this.lstick : this.rstick;
    const knob = which === 'L' ? this.lknob : this.rknob;
    if (!v) {
      stick.classList.remove('active');
      knob.style.transform = '';
      return;
    }
    const r = this._radius(stick);
    knob.style.transform = `translate(${(v[0] * r).toFixed(1)}px, ${(-v[1] * r).toFixed(1)}px)`;
  }

  _center(node) {
    const b = node.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }

  // How far the knob travels: a little under the base's radius.
  _radius(node) {
    return Math.max(24, node.getBoundingClientRect().width * 0.36);
  }
}
