// The controller side of the viewer: the state encoder and sender (sequence numbers, repeats, release), the gamepad
// mapping, the keyboard map, the touch controls' maths and the controller chip's words. No browser needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUTTON, bit, axis, deadzone, mergeStates, PadSender, REPEAT_MS, STICK_MAX } from '../../site/js/viewer/pad.js';
import { readGamepad, gamepadName, GamepadInput } from '../../site/js/viewer/gamepad.js';
import { KEYMAP, KEY_GROUPS, keyAction, KeyboardPad } from '../../site/js/viewer/keymap.js';
import { dpadBits, stickValue } from '../../site/js/viewer/touchpad.js';
import { padSummary } from '../../site/js/viewer/viewer.js';

// A fake clock with intervals, so the sender's timing can be stepped through.
function clock() {
  const c = { t: 0, timers: new Map(), id: 0 };
  c.now = () => c.t;
  c.setInterval = (fn, ms) => { const id = ++c.id; c.timers.set(id, { fn, ms, next: c.t + ms }); return id; };
  c.clearInterval = id => { c.timers.delete(id); };
  c.advance = ms => {
    const end = c.t + ms;
    for (;;) {
      let soonest = null;
      for (const [id, tm] of c.timers) if (tm.next <= end && (!soonest || tm.next < soonest[1].next)) soonest = [id, tm];
      if (!soonest) break;
      c.t = soonest[1].next;
      soonest[1].next += soonest[1].ms;
      soonest[1].fn();
    }
    c.t = end;
  };
  return c;
}

function sender(opts = {}) {
  const c = clock();
  const sent = [], reliable = [];
  const s = new PadSender({ send: m => sent.push({ ...m, at: c.t }), sendReliable: m => reliable.push({ ...m, at: c.t }), now: c.now,
    setInterval: c.setInterval, clearInterval: c.clearInterval, ...opts });
  return { s, c, sent, reliable };
}

test('button bits are the protocol\'s', () => {
  assert.deepEqual(Object.entries(BUTTON).map(([k, v]) => `${v}${k}`), [
    '0A', '1B', '2X', '3Y', '4L', '5R', '6ZL', '7ZR', '8MINUS', '9PLUS', '10HOME', '11CAPTURE', '12LSTICK', '13RSTICK',
    '14UP', '15DOWN', '16LEFT', '17RIGHT']);
  assert.equal(bit('DOWN'), 1 << 15);
});

test('axis and dead zone: int16, clamped, centred near zero, full travel still reachable', () => {
  assert.equal(axis(1), STICK_MAX);
  assert.equal(axis(-1), -STICK_MAX);
  assert.equal(axis(2), STICK_MAX);
  assert.equal(axis(NaN), 0);
  assert.equal(axis(0.5), 16384);
  assert.deepEqual(deadzone(0.05, -0.08), [0, 0]);
  const [x, y] = deadzone(1, 0);
  assert.equal(x, 1);
  assert.equal(y, 0);
  const [dx, dy] = deadzone(0.7071, 0.7071);
  assert.ok(Math.abs(Math.hypot(dx, dy) - 1) < 0.01, 'diagonal reaches the rim');
  const [sx] = deadzone(0.2, 0);
  assert.ok(sx > 0 && sx < 0.15, 'just past the dead zone is a small value, not a jump');
});

test('mergeStates: buttons OR together, each stick follows whoever pushes it furthest', () => {
  const m = mergeStates([
    { b: bit('A'), s: [1000, 0, 0, 0] },
    { b: bit('ZR'), s: [0, -20000, 5, 5] },
    null,
  ]);
  assert.equal(m.b, bit('A') | bit('ZR'));
  assert.deepEqual(m.s, [0, -20000, 5, 5]);
  assert.deepEqual(mergeStates([]), { b: 0, s: [0, 0, 0, 0] });
});

test('PadSender: a change goes out at once, on the unordered channel, with the next sequence number', () => {
  const { s, sent } = sender();
  assert.equal(s.update({ b: bit('A'), s: [0, 0, 0, 0] }), true);
  assert.deepEqual(sent[0], { t: 'pad', n: 0, b: 1, s: [0, 0, 0, 0], at: 0 });
  assert.equal(s.update({ b: bit('A'), s: [0, 0, 0, 0] }), false, 'the same state again is not sent again');
  s.update({ b: bit('A') | bit('B'), s: [0, 32767, 0, 0] });
  assert.deepEqual(sent.map(m => m.n), [0, 1]);
  assert.deepEqual(sent[1].s, [0, 32767, 0, 0]);
  s.destroy();
});

test('PadSender: sticks are clamped and rounded to int16', () => {
  const { s, sent } = sender();
  s.update({ b: 0, s: [40000, -40000, 12.6, -0.4] });
  assert.deepEqual(sent[0].s, [32767, -32767, 13, 0]);
  s.destroy();
});

test('PadSender: a held state repeats every 50–75 ms, and stops once everything is let go', () => {
  const { s, c, sent } = sender();
  s.update({ b: bit('ZL'), s: [0, 0, 0, 0] });
  c.advance(1000);
  const held = sent.filter(m => m.b === bit('ZL'));
  assert.ok(held.length >= 1000 / 75 && held.length <= 1000 / REPEAT_MS + 2, `repeats in a second: ${held.length}`);
  for (let i = 1; i < held.length; i++) {
    const gap = held[i].at - held[i - 1].at;
    assert.ok(gap >= REPEAT_MS - 2 && gap <= 75, `gap ${gap} ms`);
  }
  assert.ok(sent.every((m, i) => m.n === i), 'every message, repeats too, has the next number');
  // Let go: the neutral state goes out once, then silence.
  s.update({ b: 0, s: [0, 0, 0, 0] });
  const n = sent.length;
  assert.equal(sent[n - 1].b, 0);
  c.advance(1000);
  assert.equal(sent.length, n, 'nothing repeats while nothing is held');
  assert.equal(c.timers.size, 0, 'no timer left running');
});

test('PadSender: a stick off-centre repeats too; well inside the Mac\'s 400 ms', () => {
  const { s, c, sent } = sender();
  s.update({ b: 0, s: [0, 0, -9000, 0] });
  c.advance(400);
  assert.ok(sent.length >= 6);
  s.destroy();
  assert.equal(c.timers.size, 0);
});

test('PadSender: the sequence number wraps from 65535 to 0', () => {
  const { s, sent } = sender({ startSeq: 65534 });
  s.update({ b: bit('A'), s: [0, 0, 0, 0] });
  s.update({ b: bit('B'), s: [0, 0, 0, 0] });
  s.update({ b: bit('X'), s: [0, 0, 0, 0] });
  assert.deepEqual(sent.map(m => m.n), [65534, 65535, 0]);
  s.destroy();
});

test('PadSender: release goes once, on the reliable channel, with r:true and the next number', () => {
  const { s, c, sent, reliable } = sender();
  s.update({ b: bit('A'), s: [100, 0, 0, 0] });
  assert.equal(s.release(), true);
  assert.deepEqual(reliable, [{ t: 'pad', n: 1, b: 0, s: [0, 0, 0, 0], r: true, at: 0 }]);
  assert.equal(s.release(), false, 'only once');
  c.advance(500);
  assert.equal(sent.length, 1, 'no repeats after a release');
  assert.equal(reliable.length, 1);
  // Pressing again and letting go by itself: the next release is sent again (something was held since).
  s.update({ b: bit('B'), s: [0, 0, 0, 0] });
  s.update({ b: 0, s: [0, 0, 0, 0] });
  assert.equal(s.release(), true);
  assert.equal(reliable.length, 2);
  assert.equal(reliable[1].n, 4);
  // A page that never pressed anything sends nothing on leaving.
  const fresh = sender();
  assert.equal(fresh.s.release(), false);
  assert.equal(fresh.reliable.length, 0);
});

const gp = (pressed = [], axes = [0, 0, 0, 0], values = {}) => ({
  buttons: Array.from({ length: 18 }, (_, i) => ({ pressed: pressed.includes(i), value: values[i] ?? (pressed.includes(i) ? 1 : 0) })),
  axes,
});

test('gamepad: standard buttons go by position (bottom is B, right A, left Y, top X)', () => {
  const by = i => readGamepad(gp([i])).b;
  assert.equal(by(0), bit('B'));
  assert.equal(by(1), bit('A'));
  assert.equal(by(2), bit('Y'));
  assert.equal(by(3), bit('X'));
  const rest = { 4: 'L', 5: 'R', 6: 'ZL', 7: 'ZR', 8: 'MINUS', 9: 'PLUS', 10: 'LSTICK', 11: 'RSTICK', 12: 'UP', 13: 'DOWN', 14: 'LEFT',
    15: 'RIGHT', 16: 'HOME', 17: 'CAPTURE' };
  for (const [i, name] of Object.entries(rest)) assert.equal(by(Number(i)), bit(name), `button ${i}`);
});

test('gamepad: "use button labels" swaps A/B and X/Y and nothing else', () => {
  const by = i => readGamepad(gp([i]), { labels: true }).b;
  assert.equal(by(0), bit('A'));
  assert.equal(by(1), bit('B'));
  assert.equal(by(2), bit('X'));
  assert.equal(by(3), bit('Y'));
  assert.equal(by(6), bit('ZL'));
  assert.equal(by(12), bit('UP'));
});

test('gamepad: analogue triggers count past a threshold; sticks have up positive and a dead zone', () => {
  assert.equal(readGamepad(gp([], undefined, { 7: 0.2 })).b, 0);
  assert.equal(readGamepad(gp([], undefined, { 7: 0.6 })).b, bit('ZR'));
  const st = readGamepad(gp([], [1, -1, 0, 1]));
  assert.ok(st.s[0] > 20000 && st.s[1] > 20000, 'left stick pushed up-right: x and y positive');
  assert.deepEqual(st.s.slice(2), [0, -32767], 'right stick pushed down: negative y');
  assert.deepEqual(readGamepad(gp([], [0.08, 0.05, -0.1, 0.02])).s, [0, 0, 0, 0]);
  assert.deepEqual(readGamepad({}).s, [0, 0, 0, 0], 'a malformed pad is just idle');
  assert.deepEqual(readGamepad(null), { b: 0, s: [0, 0, 0, 0] });
});

test('gamepad: names, and the poller merges every connected controller', () => {
  assert.equal(gamepadName('Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)'), 'Xbox Wireless Controller');
  assert.equal(gamepadName('057e-2009-Pro Controller'), 'Pro Controller');
  assert.equal(gamepadName(''), 'Controller');
  const pads = [{ ...gp([1]), index: 0, id: 'a', connected: true }, null, { ...gp([4], [0, 0, 1, 0]), index: 2, id: 'b', connected: true }];
  const states = [];
  let active = 0;
  const input = new GamepadInput({ nav: { getGamepads: () => pads }, win: { addEventListener() {}, removeEventListener() {} },
    onState: st => states.push(st), onActive: () => active++ });
  const st = input.poll();
  assert.equal(st.b, bit('A') | bit('L'));
  assert.equal(st.s[2], 32767);
  assert.equal(states.length, 1);
  input.poll();
  assert.equal(states.length, 1, 'unchanged: not reported again');
  assert.equal(active, 1);
  pads[0] = null; pads[2] = null;
  assert.deepEqual(input.poll(), { b: 0, s: [0, 0, 0, 0] });
  assert.equal(states.length, 2);
  assert.deepEqual(input.list(), []);
});

test('keyboard: the documented map', () => {
  const expect = {
    KeyW: 'L:up', KeyA: 'L:left', KeyS: 'L:down', KeyD: 'L:right', ArrowUp: 'R:up', ArrowLeft: 'R:left',
    KeyL: 'A', KeyK: 'B', KeyI: 'X', KeyJ: 'Y', KeyQ: 'L', KeyE: 'ZL', KeyO: 'R', KeyU: 'ZR',
    Enter: 'PLUS', Backspace: 'MINUS', KeyH: 'HOME', KeyC: 'CAPTURE', KeyF: 'LSTICK', Slash: 'RSTICK',
  };
  for (const [code, what] of Object.entries(expect)) assert.equal(KEYMAP[code], what, code);
  assert.equal(keyAction('ArrowUp', { shift: true }), 'UP', 'Shift + arrows: D-pad');
  assert.equal(keyAction('ArrowRight', { shift: true }), 'RIGHT');
  assert.equal(keyAction('KeyC', { meta: true }), null, '⌘C stays the browser\'s');
  assert.equal(keyAction('KeyR', { ctrl: true }), null);
  assert.equal(keyAction('KeyZ'), null, 'unmapped keys are left alone');
  // Every button the map can press is in the Controls panel's table.
  const listed = KEY_GROUPS.map(([label]) => label);
  for (const name of ['A', 'B', 'X', 'Y', 'L', 'ZL', 'R', 'ZR', '+', '−', 'Home', 'Capture', 'D-pad', 'Left stick', 'Right stick']) {
    assert.ok(listed.includes(name), name);
  }
});

test('keyboard: held keys make a state; opposite keys cancel; diagonals stay on the rim; Shift is remembered per key', () => {
  const k = new KeyboardPad();
  assert.equal(k.down('KeyW'), true);
  assert.deepEqual(k.state, { b: 0, s: [0, 32767, 0, 0] });
  k.down('KeyD');
  const [x, y] = k.state.s;
  assert.equal(x, y);
  assert.ok(Math.abs(Math.hypot(x, y) - 32767) < 2, 'diagonal on the rim, not past it');
  k.down('KeyS');
  assert.deepEqual(k.state.s.slice(0, 2), [32767, 0], 'up and down cancel');
  k.clear();
  k.down('KeyL'); k.down('KeyE'); k.down('Enter');
  assert.equal(k.state.b, bit('A') | bit('ZL') | bit('PLUS'));
  assert.equal(k.down('KeyL'), true, 'auto-repeat is still ours');
  k.up('KeyL');
  assert.equal(k.state.b, bit('ZL') | bit('PLUS'));
  k.clear();
  k.down('ArrowLeft', { shift: true });
  k.down('ArrowUp');
  assert.equal(k.state.b, bit('LEFT'));
  assert.deepEqual(k.state.s, [0, 0, 0, 32767]);
  assert.equal(k.up('ArrowLeft'), true);
  assert.equal(k.state.b, 0);
  assert.equal(k.down('KeyZ'), false);
  assert.equal(k.clear(), true);
  assert.equal(k.clear(), false);
});

test('touch maths: D-pad directions with diagonals, stick values with up positive', () => {
  const r = 50;
  assert.equal(dpadBits(0, -40, r), bit('UP'));
  assert.equal(dpadBits(0, 40, r), bit('DOWN'));
  assert.equal(dpadBits(-40, 0, r), bit('LEFT'));
  assert.equal(dpadBits(40, 2, r), bit('RIGHT'));
  assert.equal(dpadBits(30, -30, r), bit('UP') | bit('RIGHT'));
  assert.equal(dpadBits(3, 3, r), 0, 'the middle is nothing');
  assert.deepEqual(stickValue(0, -100, 40), [0, 1]);
  assert.deepEqual(stickValue(20, 0, 40), [0.5, -0]);
  const [x, y] = stickValue(300, 300, 40);
  assert.ok(Math.abs(Math.hypot(x, y) - 1) < 1e-9 && y < 0);
  assert.deepEqual(stickValue(0, 0, 40), [0, 0]);
});

test('the controller chip says what to do', () => {
  assert.match(padSummary({ set: false }).text, /isn't set up: open Farplay Setup/);
  assert.match(padSummary({ set: true, found: false }).text, /not found: is Farplay Pad running/);
  assert.deepEqual(padSummary({ set: true, found: true, console: 'connected' }), { kind: 'good', text: 'Controller ready' });
  assert.match(padSummary({ set: true, found: true, console: 'pairing' }).text, /Change Grip\/Order/);
  assert.equal(padSummary({ set: true, found: true, console: 'unpaired' }).pair, true);
  assert.equal(padSummary({ set: true, found: true, console: 'error', error: 'Bluetooth is off' }).text, 'Pi error: Bluetooth is off');
  assert.equal(padSummary(null).kind, 'off');
  assert.equal(padSummary(null, { caps: ['pad'] }).kind, 'warn');
});
