// A controller paired with this phone or laptop (Bluetooth or USB), read with the Gamepad API.
//
// The browser's "standard" mapping numbers buttons by where they sit, not what they say: 0 is the bottom face
// button, 1 the right one, 2 the left, 3 the top. On a Switch, bottom is B, right A, left Y, top X, so by default a
// button presses what is in the same place on a Pro Controller (an Xbox pad's A, at the bottom, is the Switch's B).
// With `labels` on, the letters win instead: bottom → A, right → B, left → X, top → Y.
import { BUTTON, deadzone, axis } from './pad.js';

// Standard-mapping index → Switch button.
const BY_POSITION = {
  0: 'B', 1: 'A', 2: 'Y', 3: 'X', 4: 'L', 5: 'R', 6: 'ZL', 7: 'ZR', 8: 'MINUS', 9: 'PLUS',
  10: 'LSTICK', 11: 'RSTICK', 12: 'UP', 13: 'DOWN', 14: 'LEFT', 15: 'RIGHT', 16: 'HOME', 17: 'CAPTURE',
};
const BY_LABEL = { ...BY_POSITION, 0: 'A', 1: 'B', 2: 'X', 3: 'Y' };

export const STICK_DEADZONE = 0.12;
const TRIGGER_ON = 0.35; // analogue triggers (ZL/ZR) count as pressed past this

const pressed = btn => !!btn && (btn.pressed || (typeof btn.value === 'number' && btn.value > TRIGGER_ON));

// One Gamepad (or anything shaped like one: {buttons:[{pressed, value}], axes:[…]}) → {b, s} in protocol units.
export function readGamepad(gp, { labels = false, dz = STICK_DEADZONE } = {}) {
  const map = labels ? BY_LABEL : BY_POSITION;
  let b = 0;
  const buttons = gp?.buttons ?? [];
  for (let i = 0; i < buttons.length && i < 18; i++) {
    if (pressed(buttons[i]) && map[i]) b |= 1 << BUTTON[map[i]];
  }
  const ax = gp?.axes ?? [];
  const a = i => (Number.isFinite(ax[i]) ? ax[i] : 0);
  // Gamepad axes have down positive; the Switch has up positive.
  const [lx, ly] = deadzone(a(0), -a(1), dz);
  const [rx, ry] = deadzone(a(2), -a(3), dz);
  return { b, s: [axis(lx), axis(ly), axis(rx), axis(ry)] };
}

// A plain name for the controller, from the browser's id ("Xbox Wireless Controller (STANDARD GAMEPAD Vendor: …)").
export function gamepadName(id) {
  const s = String(id || '').replace(/\s*\((?:STANDARD GAMEPAD|Vendor:)[^)]*\)\s*/gi, ' ').replace(/^[0-9a-f]{4}-[0-9a-f]{4}-/i, '')
    .replace(/\s+/g, ' ').trim();
  return s || 'Controller';
}

// Polls every connected gamepad once per animation frame and reports the merged state when it changes.
export class GamepadInput {
  constructor({ labels = () => false, onState = () => {}, onActive = () => {}, onConnect = () => {}, onDisconnect = () => {},
    nav = globalThis.navigator, win = globalThis.window } = {}) {
    Object.assign(this, { labels, onState, onActive, onConnect, onDisconnect, nav, win });
    this.state = { b: 0, s: [0, 0, 0, 0] };
    this.frame = null;
    this.known = new Map(); // index -> name
    this.running = false;
    this._con = e => { this._refresh(); this.onConnect(e.gamepad); this._loop(); };
    this._dis = e => { this._refresh(); this.onDisconnect(e.gamepad); };
  }

  get supported() { return typeof this.nav?.getGamepads === 'function'; }

  start() {
    if (!this.supported || this.running) return;
    this.running = true;
    this.win.addEventListener('gamepadconnected', this._con);
    this.win.addEventListener('gamepaddisconnected', this._dis);
    this._refresh();
    this._loop();
  }

  stop() {
    this.running = false;
    this.win?.removeEventListener?.('gamepadconnected', this._con);
    this.win?.removeEventListener?.('gamepaddisconnected', this._dis);
    if (this.frame != null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  // The controllers this page can see now: [{index, name, mapping}].
  list() {
    if (!this.supported) return [];
    return [...this.nav.getGamepads()].filter(g => g && g.connected !== false)
      .map(g => ({ index: g.index, name: gamepadName(g.id), mapping: g.mapping || '' }));
  }

  _refresh() {
    this.known = new Map(this.list().map(g => [g.index, g.name]));
  }

  _loop() {
    if (!this.running || this.frame != null) return;
    const step = () => {
      this.frame = null;
      if (!this.running) return;
      this.poll();
      // Keep polling only while a controller is there; gamepadconnected starts it again.
      if (this.known.size > 0) this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }

  // Reads every controller now. Returns the merged state.
  poll() {
    let b = 0;
    const s = [0, 0, 0, 0];
    let any = false;
    for (const gp of this.nav.getGamepads?.() ?? []) {
      if (!gp || gp.connected === false) continue;
      any = true;
      const st = readGamepad(gp, { labels: !!this.labels() });
      b |= st.b;
      for (let k = 0; k < 2; k++) {
        const cur = s[k * 2] ** 2 + s[k * 2 + 1] ** 2, mine = st.s[k * 2] ** 2 + st.s[k * 2 + 1] ** 2;
        if (mine > cur) { s[k * 2] = st.s[k * 2]; s[k * 2 + 1] = st.s[k * 2 + 1]; }
      }
    }
    if (!any && this.known.size) this.known.clear();
    const next = { b, s };
    const changed = next.b !== this.state.b || next.s.some((v, i) => v !== this.state.s[i]);
    this.state = next;
    if (changed) {
      if (b || s.some(v => v)) this.onActive();
      this.onState(next);
    }
    return next;
  }
}
