// Playing with a keyboard: physical keys (KeyboardEvent.code, so it works the same on any layout) → Switch buttons
// and sticks. The Controls panel in the viewer lists this same table (KEY_GROUPS), so they can't disagree.
//
//   Left stick   W A S D          (F presses it in)
//   Right stick  arrow keys       (/ presses it in)
//   D-pad        Shift + arrow keys
//   A B X Y      L K I J          (a diamond, the same shape as on the controller: I top, L right, K bottom, J left)
//   L ZL / R ZR  Q E / O U
//   + −          Enter, = / Backspace, -
//   Home         H        Capture  C
import { BUTTON, axis } from './pad.js';

// code → what it does: a button name, or a stick direction 'L:up' etc.
export const KEYMAP = Object.freeze({
  KeyW: 'L:up', KeyS: 'L:down', KeyA: 'L:left', KeyD: 'L:right',
  ArrowUp: 'R:up', ArrowDown: 'R:down', ArrowLeft: 'R:left', ArrowRight: 'R:right',
  KeyL: 'A', KeyK: 'B', KeyI: 'X', KeyJ: 'Y',
  KeyQ: 'L', KeyE: 'ZL', KeyO: 'R', KeyU: 'ZR',
  Enter: 'PLUS', NumpadEnter: 'PLUS', Equal: 'PLUS', Backspace: 'MINUS', Minus: 'MINUS',
  KeyH: 'HOME', KeyC: 'CAPTURE', KeyF: 'LSTICK', Slash: 'RSTICK',
});
// With Shift held, the arrow keys are the D-pad instead of the right stick.
export const SHIFT_ARROWS = Object.freeze({ ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT' });

// For the Controls panel: [label, keys].
export const KEY_GROUPS = Object.freeze([
  ['Left stick', ['W', 'A', 'S', 'D']],
  ['Right stick', ['↑', '←', '↓', '→']],
  ['D-pad', ['Shift', '+', 'arrows']],
  ['A', ['L']], ['B', ['K']], ['X', ['I']], ['Y', ['J']],
  ['L', ['Q']], ['ZL', ['E']], ['R', ['O']], ['ZR', ['U']],
  ['+', ['Enter']], ['−', ['Backspace']],
  ['Home', ['H']], ['Capture', ['C']],
  ['Press left stick', ['F']], ['Press right stick', ['/']],
]);

// What a key press means right now: a button name, a stick direction, or null (not ours: leave it to the browser).
export function keyAction(code, { shift = false, ctrl = false, meta = false, alt = false } = {}) {
  if (ctrl || meta || alt) return null; // the browser's own shortcuts stay the browser's
  if (shift && SHIFT_ARROWS[code]) return SHIFT_ARROWS[code];
  return KEYMAP[code] ?? null;
}

// Which keys are held, and the state they make. Each key remembers what it pressed when it went down (Shift let go
// while an arrow is still held keeps pressing the D-pad until that arrow comes up).
export class KeyboardPad {
  constructor() { this.held = new Map(); }

  // true when the key is ours (the caller then stops the browser doing anything else with it).
  down(code, mods = {}) {
    if (this.held.has(code)) return true; // auto-repeat
    const what = keyAction(code, mods);
    if (!what) return false;
    this.held.set(code, what);
    return true;
  }

  up(code) {
    return this.held.delete(code);
  }

  clear() {
    const had = this.held.size > 0;
    this.held.clear();
    return had;
  }

  get state() {
    let b = 0;
    const dir = { L: [0, 0], R: [0, 0] };
    for (const what of this.held.values()) {
      const m = /^([LR]):(up|down|left|right)$/.exec(what);
      if (m) {
        const v = dir[m[1]];
        if (m[2] === 'up') v[1] += 1; else if (m[2] === 'down') v[1] -= 1;
        else if (m[2] === 'left') v[0] -= 1; else v[0] += 1;
      } else if (what in BUTTON) {
        b |= 1 << BUTTON[what];
      }
    }
    // Opposite keys cancel; diagonals are pushed all the way (on the unit circle, not past it).
    const stick = ([x, y]) => {
      x = Math.sign(x); y = Math.sign(y);
      const m = Math.hypot(x, y) || 1;
      return [axis(x / m), axis(y / m)];
    };
    return { b, s: [...stick(dir.L), ...stick(dir.R)] };
  }
}
