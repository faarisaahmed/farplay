// The controller state the player sends to the Mac, and how it is sent (docs/PAD-PROTOCOL.md, viewer side).
//
//   {t:'pad', n, b, s:[lx, ly, rx, ry]}            on the unordered `pointer` channel (session.sendPointer)
//   {t:'pad', n, b:0, s:[0,0,0,0], r:true}         "let go of everything", once, on the reliable channel
//
// n: sequence number 0..65535 (wraps), one more for every message. b: button bitmask (BUTTON below). Sticks: int16
// −32767..32767, right and *up* positive. A state is sent the moment it changes, and repeated every 50 ms while a
// button is held or a stick is off-centre: the Mac lets go of everything after 400 ms without one, so a lost packet
// on the unordered channel never leaves a button stuck, and a dropped connection lets go by itself.
// Pure: no DOM, timers injected, so tests drive it with a fake clock.

export const BUTTON = Object.freeze({
  A: 0, B: 1, X: 2, Y: 3, L: 4, R: 5, ZL: 6, ZR: 7, MINUS: 8, PLUS: 9, HOME: 10, CAPTURE: 11,
  LSTICK: 12, RSTICK: 13, UP: 14, DOWN: 15, LEFT: 16, RIGHT: 17,
});
export const bit = name => 1 << BUTTON[name];
export const BUTTON_MASK = (1 << 18) - 1;
export const STICK_MAX = 32767;
export const REPEAT_MS = 50;
export const NEUTRAL = Object.freeze({ b: 0, s: Object.freeze([0, 0, 0, 0]) });

// A stick axis, −1..1 (right / up positive), as the protocol's int16.
export function axis(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.round(Math.max(-1, Math.min(1, v)) * STICK_MAX);
}

// Radial dead zone: inside `dz` the stick is centred; outside, the rest of the travel is spread over 0..1 so small
// movements past the dead zone still count. Input x, y in −1..1; output clamped to the unit circle.
export function deadzone(x, y, dz = 0.12) {
  const m = Math.hypot(x, y);
  if (!(m > dz)) return [0, 0];
  const scaled = Math.min(1, (m - dz) / (1 - dz));
  return [(x / m) * scaled, (y / m) * scaled];
}

export const isNeutral = st => !st.b && st.s.every(v => v === 0);
export const sameState = (a, b) => !!a && !!b && a.b === b.b && a.s.every((v, i) => v === b.s[i]);

// Several inputs at once (a gamepad, the touch controls, the keyboard): buttons are pressed if any input presses them;
// each stick follows whichever input pushes it furthest.
export function mergeStates(states) {
  let b = 0;
  const s = [0, 0, 0, 0];
  const best = [0, 0];
  for (const st of states) {
    if (!st) continue;
    b |= st.b & BUTTON_MASK;
    for (let k = 0; k < 2; k++) {
      const x = st.s[k * 2] ?? 0, y = st.s[k * 2 + 1] ?? 0;
      const m = x * x + y * y;
      if (m > best[k]) { best[k] = m; s[k * 2] = x; s[k * 2 + 1] = y; }
    }
  }
  return { b, s };
}

export class PadSender {
  // send(msg): the unordered channel; sendReliable(msg): the reliable one (for the release). now() in ms.
  constructor({ send, sendReliable, now = () => performance.now(), setInterval: si = globalThis.setInterval.bind(globalThis),
    clearInterval: ci = globalThis.clearInterval.bind(globalThis), repeatMs = REPEAT_MS, startSeq = 0 } = {}) {
    Object.assign(this, { send, sendReliable, now, si, ci, repeatMs });
    this.n = startSeq & 0xffff;
    this.state = NEUTRAL;
    this.lastSentAt = -Infinity;
    this.timer = null;
    this.released = true;   // nothing held since the last release (or ever)
    this.sent = 0;
  }

  _next() {
    const n = this.n;
    this.n = (this.n + 1) & 0xffff;
    return n;
  }

  _emit() {
    const st = this.state;
    this.send({ t: 'pad', n: this._next(), b: st.b, s: [...st.s] });
    this.lastSentAt = this.now();
    this.sent++;
  }

  // The new combined state. Sent at once if it differs from the last one.
  update(st) {
    const next = { b: st.b & BUTTON_MASK, s: st.s.map(v => Math.max(-STICK_MAX, Math.min(STICK_MAX, Math.round(v) || 0))) };
    if (sameState(next, this.state)) return false;
    this.state = next;
    if (!isNeutral(next)) this.released = false;
    this._emit();
    this._schedule();
    return true;
  }

  // Called by the repeat timer (and by tests): re-sends a held state that hasn't gone out for a while.
  tick() {
    if (isNeutral(this.state)) { this._stop(); return; }
    if (this.now() - this.lastSentAt >= this.repeatMs - 2) this._emit();
  }

  // Let go of everything, now and reliably. Only once: until something is pressed again, more calls do nothing.
  release() {
    this._stop();
    const had = !isNeutral(this.state);
    this.state = NEUTRAL;
    if (this.released && !had) return false;
    this.released = true;
    this.sendReliable({ t: 'pad', n: this._next(), b: 0, s: [0, 0, 0, 0], r: true });
    this.lastSentAt = this.now();
    return true;
  }

  destroy() { this._stop(); }

  _schedule() {
    if (isNeutral(this.state)) { this._stop(); return; }
    // Checked twice per period, so a held state goes out every 50–75 ms whatever the timer and the changes do.
    if (this.timer == null) this.timer = this.si(() => this.tick(), Math.max(10, this.repeatMs / 2));
  }

  _stop() {
    if (this.timer != null) this.ci(this.timer);
    this.timer = null;
  }
}
