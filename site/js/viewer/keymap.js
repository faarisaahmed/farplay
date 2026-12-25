// Playing with a keyboard: physical keys (KeyboardEvent.code, so a layout sits in the same place on any keyboard) →
// Switch buttons and sticks. The layouts themselves are in games.js; which one is on, and what the player changed, is
// keybook.js. A layout is a table: key code → a button name ('A', 'UP'…) or a stick direction ('L:up'…). A key
// written 'Shift+ArrowUp' counts only while Shift is down, and then wins over the plain key.
import { BUTTON, axis } from './pad.js';

export const ACTIONS = Object.freeze([
  'L:up', 'L:left', 'L:down', 'L:right', 'R:up', 'R:left', 'R:down', 'R:right', 'UP', 'LEFT', 'DOWN', 'RIGHT',
  'A', 'B', 'X', 'Y', 'L', 'ZL', 'R', 'ZR', 'PLUS', 'MINUS', 'LSTICK', 'RSTICK', 'HOME', 'CAPTURE',
]);

// Keys no layout may use: the browser's and the Mac's own, and ones that don't say when they come up.
export const canBind = c => typeof c === 'string' && /^(Shift\+)?[A-Z][A-Za-z0-9]{1,24}$/.test(c)
  && !/^(Shift\+)?(Control|Alt|Meta|OS|CapsLock|Fn|F\d|Unidentified|NumLock|ScrollLock|Pause|Power|Sleep|Wake|Audio|Media|Browser|Launch)/.test(c);

const NAMES = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', ShiftLeft: 'Shift', ShiftRight: 'Right Shift', Escape: 'Esc', Minus: '-', Equal: '=',
  BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Backquote: '`', Backslash: '\\', Comma: ',', Period: '.', Slash: '/',
  IntlBackslash: '§', Delete: 'Del', PageUp: 'Page Up', PageDown: 'Page Down', NumpadEnter: 'Num Enter', NumpadAdd: 'Num +', NumpadSubtract: 'Num -',
  NumpadMultiply: 'Num *', NumpadDivide: 'Num /', NumpadDecimal: 'Num .',
};
// What is printed on a key, for the Controls panel.
export function keyName(c) {
  if (c.startsWith('Shift+')) return `Shift ${keyName(c.slice(6))}`;
  return NAMES[c] ?? c.replace(/^Key|^Digit/, '').replace(/^Numpad/, 'Num ');
}

// What a key press means right now, or null (not ours: leave it to the browser).
export function keyAction(map, code, { shift = false, ctrl = false, meta = false, alt = false } = {}) {
  if (ctrl || meta || alt) return null; // the browser's own shortcuts stay the browser's
  return (shift && map[`Shift+${code}`]) || map[code] || null;
}

const OPPOSITE = { 'L:up': 'L:down', 'L:left': 'L:right', 'R:up': 'R:down', 'R:left': 'R:right', UP: 'DOWN', LEFT: 'RIGHT' };
for (const [a, b] of Object.entries(OPPOSITE)) OPPOSITE[b] = a;

// Which keys are held, and the state they make. Each key remembers what it pressed when it went down (Shift let go
// while an arrow is still held keeps pressing the D-pad until that arrow comes up).
export class KeyboardPad {
  constructor(map = {}) { this.map = map; this.held = new Map(); }

  // Another layout: whatever was held under the old one is let go.
  use(map) {
    this.map = map;
    return this.clear();
  }

  // true when the key is ours (the caller then stops the browser doing anything else with it).
  down(code, mods = {}) {
    if (this.held.has(code)) return true; // auto-repeat
    const what = keyAction(this.map, code, mods);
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

  // What is pressed now. Of two opposite directions the one pressed last counts, so turning round never stalls while
  // the fingers change over; the first takes effect again if it is still down when the second comes up.
  get actions() {
    const on = new Set();
    for (const what of this.held.values()) {
      on.delete(OPPOSITE[what]);
      on.add(what);
    }
    return on;
  }

  get state() {
    let b = 0;
    const on = this.actions;
    for (const what of on) if (what in BUTTON) b |= 1 << BUTTON[what];
    // Diagonals are pushed all the way (on the unit circle, not past it).
    const stick = side => {
      const x = on.has(`${side}:right`) - on.has(`${side}:left`), y = on.has(`${side}:up`) - on.has(`${side}:down`);
      const m = Math.hypot(x, y) || 1;
      return [axis(x / m), axis(y / m)];
    };
    return { b, s: [...stick('L'), ...stick('R')] };
  }
}
