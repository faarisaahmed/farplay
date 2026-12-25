// The controller side of the viewer: the state encoder and sender (sequence numbers, repeats, release), the gamepad
// mapping, the keyboard map, the touch controls' maths and the controller chip's words. No browser needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUTTON, bit, axis, deadzone, mergeStates, PadSender, REPEAT_MS, STICK_MAX } from '../../site/js/viewer/pad.js';
import { readGamepad, gamepadName, GamepadInput } from '../../site/js/viewer/gamepad.js';
import { ACTIONS, canBind, keyAction, keyName, KeyboardPad } from '../../site/js/viewer/keymap.js';
import { GAMES, MOVES, build } from '../../site/js/viewer/games.js';
import { KeyBook, KEYS_STORE } from '../../site/js/viewer/keybook.js';
import { dpadBits, faceBits, pullStick, stickValue } from '../../site/js/viewer/touchpad.js';
import { touchLayout, SIZES } from '../../site/js/viewer/touchlayout.js';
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

const layout = (id, move = 'wasd') => GAMES.find(g => g.id === id)[move];

test('keyboard: the plain layout, and what stays the browser\'s', () => {
  const map = layout('standard');
  const expect = {
    KeyW: 'L:up', KeyA: 'L:left', KeyS: 'L:down', KeyD: 'L:right', ArrowUp: 'R:up', ArrowLeft: 'R:left',
    KeyL: 'A', KeyK: 'B', KeyI: 'X', KeyJ: 'Y', KeyQ: 'L', KeyE: 'ZL', KeyO: 'R', KeyU: 'ZR',
    Enter: 'PLUS', Backspace: 'MINUS', KeyH: 'HOME', KeyC: 'CAPTURE', KeyF: 'LSTICK', Slash: 'RSTICK',
  };
  for (const [code, what] of Object.entries(expect)) assert.equal(map[code], what, code);
  assert.equal(keyAction(map, 'ArrowUp', { shift: true }), 'UP', 'Shift + arrows: D-pad');
  assert.equal(keyAction(map, 'KeyL', { shift: true }), 'A', 'Shift changes nothing for a key without a pair');
  assert.equal(keyAction(map, 'KeyC', { meta: true }), null, '⌘C stays the browser\'s');
  assert.equal(keyAction(map, 'KeyR', { ctrl: true }), null);
  assert.equal(keyAction(map, 'KeyZ'), null, 'unmapped keys are left alone');
});

test('keyboard: Hollow Knight and Silksong use the PC keys, and the same rows under the right hand with W A S D', () => {
  for (const id of ['hollow-knight', 'silksong']) {
    const arrows = layout(id, 'arrows'), wasd = layout(id, 'wasd');
    const pc = { ArrowUp: 'UP', ArrowLeft: 'LEFT', KeyZ: 'B', KeyX: 'Y', KeyC: 'ZR', KeyA: 'A', KeyS: 'ZL', KeyD: 'X', KeyF: 'R', Tab: 'L', KeyI: 'MINUS', Escape: 'PLUS' };
    for (const [code, what] of Object.entries(pc)) assert.equal(arrows[code], what, `${id} ${code}`);
    const right = { KeyW: 'UP', KeyD: 'RIGHT', KeyJ: 'B', KeyK: 'Y', KeyL: 'ZR', KeyU: 'A', KeyI: 'ZL', KeyO: 'X', KeyP: 'R', Tab: 'L', Escape: 'PLUS' };
    for (const [code, what] of Object.entries(right)) assert.equal(wasd[code], what, `${id} ${code}`);
  }
});

test('keyboard: every game, both ways of moving: whole, no key used twice, and moved with the keys it says', () => {
  const ids = GAMES.map(g => g.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const want of ['standard', 'hollow-knight', 'silksong', 'totk', 'botw', 'mk8dx']) assert.ok(ids.includes(want), want);
  for (const g of GAMES) {
    for (const move of MOVES) {
      const map = g[move];
      const does = new Set(Object.values(map));
      for (const [code, what] of Object.entries(map)) {
        assert.ok(canBind(code), `${g.id} ${move} ${code}`);
        assert.ok(ACTIONS.includes(what), `${g.id} ${move} ${what}`);
      }
      for (const n of ['A', 'B', 'X', 'Y', 'L', 'R', 'ZL', 'ZR', 'PLUS', 'MINUS', 'HOME', 'CAPTURE']) assert.ok(does.has(n), `${g.id} ${move} has no ${n}`);
      assert.ok(['L:', ''].some(p => ['up', 'left', 'down', 'right'].every(d => does.has(p ? p + d : d.toUpperCase()))), `${g.id} ${move} can move`);
      const [left, right] = move === 'wasd' ? ['KeyA', 'KeyD'] : ['ArrowLeft', 'ArrowRight'];
      assert.match(map[left], /^(L:left|LEFT)$/, `${g.id} ${move}`);
      assert.match(map[right], /^(L:right|RIGHT)$/, `${g.id} ${move}`);
      // A name for a button nothing presses would be a dead line in the panel.
      for (const n of Object.keys(g.names)) if (ACTIONS.includes(n)) assert.ok(does.has(n), `${g.id} ${move} names ${n}`);
    }
  }
  assert.throws(() => build({ A: 'Z', B: 'Z' }), /used twice/);
});

test('keyboard: held keys make a state; the last of two opposite keys counts; diagonals stay on the rim; Shift is remembered per key', () => {
  const k = new KeyboardPad(layout('standard'));
  assert.equal(k.down('KeyW'), true);
  assert.deepEqual(k.state, { b: 0, s: [0, 32767, 0, 0] });
  k.down('KeyD');
  const [x, y] = k.state.s;
  assert.equal(x, y);
  assert.ok(Math.abs(Math.hypot(x, y) - 32767) < 2, 'diagonal on the rim, not past it');
  k.clear();
  k.down('KeyA');
  k.down('KeyD');
  assert.deepEqual(k.state.s.slice(0, 2), [32767, 0], 'turning round: the newer key wins at once');
  k.up('KeyD');
  assert.deepEqual(k.state.s.slice(0, 2), [-32767, 0], 'and the older one is still there');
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
  // Two keys for one button: it stays pressed until both are up. Another layout lets go of everything.
  k.use(layout('hollow-knight'));
  k.down('KeyJ'); k.down('Space');
  k.up('KeyJ');
  assert.equal(k.state.b, bit('B'));
  k.down('KeyA'); k.down('KeyD');
  assert.equal(k.state.b, bit('B') | bit('RIGHT'), 'the D-pad too never has left and right together');
  assert.equal(k.use(layout('totk')), true);
  assert.deepEqual(k.state, { b: 0, s: [0, 0, 0, 0] });
});

test('key names and keys that cannot be used', () => {
  assert.deepEqual(['KeyZ', 'Digit4', 'ArrowUp', 'ShiftLeft', 'Shift+ArrowUp', 'Escape', 'Space', 'Numpad5'].map(keyName),
    ['Z', '4', '↑', 'Shift', 'Shift ↑', 'Esc', 'Space', 'Num 5']);
  for (const c of ['ControlLeft', 'MetaLeft', 'AltRight', 'CapsLock', 'F5', '', 'x', '__proto__', null]) assert.equal(canBind(c), false, String(c));
  for (const c of ['KeyF', 'Tab', 'Escape', 'Numpad0', 'Shift+KeyA', 'BracketLeft']) assert.equal(canBind(c), true, c);
});

const memory = (init = {}) => ({ data: { ...init }, getItem(k) { return this.data[k] ?? null; }, setItem(k, v) { this.data[k] = String(v); } });

test('key book: switching, editing, resetting; remembered by the browser', () => {
  const storage = memory();
  let changes = 0;
  const book = new KeyBook({ storage, onChange: () => changes++ });
  assert.equal(book.current.id, 'standard');
  assert.equal(book.use('hollow-knight'), true);
  assert.equal(book.use('nope'), false);
  book.setMove('arrows');
  assert.equal(book.current.map.KeyZ, 'B');
  assert.equal(book.current.edited, false);
  // Dash moves from C to V; taking X for Jump leaves the nail without a key, and says so.
  assert.deepEqual(book.bind('ZR', 'KeyV', 'KeyC'), { took: null });
  assert.equal(book.current.map.KeyC, undefined);
  assert.deepEqual(book.bind('B', 'KeyX'), { took: 'Y' });
  assert.equal(book.current.map.KeyZ, 'B', 'a second key for the same thing');
  assert.equal(book.bind('B', 'MetaLeft'), null);
  assert.equal(book.current.edited, true);
  assert.equal(changes, 4);
  const again = new KeyBook({ storage });
  assert.deepEqual([again.current.id, again.move, again.current.map.KeyV, again.current.map.KeyX], ['hollow-knight', 'arrows', 'ZR', 'B']);
  again.setMove('wasd');
  assert.equal(again.current.edited, false, 'the other way of moving is untouched');
  again.setMove('arrows');
  assert.equal(again.reset(), true);
  assert.equal(again.current.map.KeyC, 'ZR');
  assert.equal(again.reset(), false);
  assert.equal(GAMES.find(g => g.id === 'hollow-knight').arrows.KeyC, 'ZR', 'the built-in one never changes');
  assert.equal(again.unbind('KeyC'), true);
  assert.equal(again.current.map.KeyC, undefined);
});

test('key book: layouts of one\'s own, taking games off the list and back', () => {
  const storage = memory();
  const book = new KeyBook({ storage });
  const all = book.list().length;
  book.use('totk');
  assert.equal(book.add('   '), null);
  const id = book.add('  My   Zelda ');
  assert.equal(book.active, id);
  assert.equal(book.current.name, 'My Zelda');
  assert.equal(book.current.names.ZL, 'Shield', 'keeps the words of the game it came from');
  book.bind('Y', 'KeyJ');
  book.rename('Zelda, my way');
  book.use('totk');
  assert.equal(book.current.map.KeyJ, 'R:left', 'the original is as it was');
  // Off the list, with a way back.
  let undo = book.remove();
  assert.equal(book.active, 'standard');
  assert.equal(book.list().some(p => p.id === 'totk'), false);
  undo();
  assert.equal(book.active, 'totk');
  book.remove();
  assert.equal(book.bringBack(), true);
  assert.equal(book.list().length, all + 1);
  book.use(id);
  undo = book.remove();
  assert.equal(book.list().length, all);
  undo();
  assert.equal(new KeyBook({ storage }).current.map.KeyJ, 'Y');
  book.use('standard');
  assert.equal(book.remove(), null, 'the plain layout always stays');
});

test('key book: damaged storage means the built-in layouts, never an error', () => {
  for (const raw of ['', 'nope', '[]', '7', 'null', '{"active":"x","move":3,"edits":[],"mine":{},"hidden":"standard"}',
    '{"mine":[null,{"id":"my-1"},{"id":"totk","name":"a","wasd":{},"arrows":{}}],"hidden":["standard"]}']) {
    const book = new KeyBook({ storage: memory({ [KEYS_STORE]: raw }) });
    assert.equal(book.current.id, 'standard', raw);
    assert.equal(book.list().length, GAMES.length, raw);
    assert.equal(book.current.map.KeyL, 'A');
  }
  const odd = new KeyBook({ storage: memory({ [KEYS_STORE]: '{"active":"silksong","edits":{"silksong":{"wasd":{"KeyJ":"B","MetaLeft":"A","KeyK":"BOOM"}}}}' }) });
  assert.deepEqual(odd.current.map, { KeyJ: 'B' });
  const blocked = new KeyBook({ storage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } } });
  assert.equal(blocked.use('botw'), true);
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

test('touch maths: A B X Y by the nearest, two in between, and nothing new in the middle', () => {
  const w = 160, at = 0.325 * w;
  assert.equal(faceBits(0, at, w), bit('B'));
  assert.equal(faceBits(at, 0, w), bit('A'));
  assert.equal(faceBits(0, -at, w), bit('X'));
  assert.equal(faceBits(-at, 0, w), bit('Y'));
  assert.equal(faceBits(at / 2, at / 2, w), bit('A') | bit('B'), 'between two: both');
  assert.equal(faceBits(-at / 2, at / 2, w), bit('Y') | bit('B'), 'hold Y, roll onto B');
  assert.equal(faceBits(0, 0, w), 0);
  assert.equal(faceBits(2, 2, w, bit('Y')), bit('Y'), 'crossing the middle keeps what was pressed');
  assert.equal(faceBits(10, w * 0.6, w), bit('B'), 'outside the button but nearest to it');
  assert.equal(faceBits(12, at, w), bit('B'), 'a little off centre is still only B');
});

test('touch maths: a stick is pulled along past the rim, so turning back answers at once', () => {
  assert.deepEqual(pullStick(100, 100, 130, 100, 40), [100, 100], 'inside the rim it stays put');
  const [x0, y0] = pullStick(100, 100, 200, 100, 40);
  assert.deepEqual([x0, y0], [160, 100]);
  assert.deepEqual(stickValue(200 - x0, 0, 40), [1, -0]);
  assert.ok(stickValue(150 - x0, 0, 40)[0] < 0, '50 px back is already the other way');
});

test('touch layout: on every screen everything fits, nothing overlaps, and the buttons are big enough', () => {
  const screens = {
    'iPhone SE (first)': [320, 568], 'iPhone SE': [375, 667, 0, 0], 'iPhone 13 mini': [375, 812, 50, 34], 'iPhone 15': [393, 852, 59, 34],
    'iPhone 15 in Safari': [393, 659, 0, 0], 'iPhone 16 Pro Max': [440, 956, 62, 34], 'Pixel 9': [412, 915, 24, 0], 'Galaxy S': [360, 780, 24, 0],
    'small Android in Chrome': [360, 616], 'iPad mini': [744, 1133, 24, 20], iPad: [820, 1180, 24, 20], 'iPad Pro': [1032, 1376, 24, 20],
  };
  for (const [name, [w, h, t = 0, b = 0]] of Object.entries(screens)) {
    for (const upright of [true, false]) {
      for (const size of Object.keys(SIZES)) {
        for (const padFirst of [false, true]) {
          const what = `${name} ${upright ? 'upright' : 'sideways'} ${size}${padFirst ? ' D-pad first' : ''}`;
          const safe = upright ? { t, b } : { l: t, r: t, b: Math.min(b, 21) };
          const [W, H] = upright ? [w, h] : [h, w];
          const g = touchLayout({ w: W, h: H, safe, size, padFirst });
          assert.equal(g.upright, upright);
          const round = { stick: g.stick, dpad: g.dpad, face: g.face, look: g.look };
          const boxes = Object.entries(g.buttons).map(([n, s]) => [n, s]);
          assert.equal(boxes.length, 10);
          const { l = 0, r = 0 } = safe;
          for (const [n, s] of [...Object.entries(round), ...boxes]) {
            const hw = (s.d ?? s.w) / 2, hh = (s.d ?? s.h) / 2;
            assert.ok(s.x - hw >= l && s.x + hw <= W - r && s.y - hh >= (g.deck ?? 0) && s.y + hh <= H - (safe.b ?? 0) + 0.5, `${what}: ${n} is on the screen`);
            assert.ok(hw * 2 >= 32 && hh * 2 >= 32, `${what}: ${n} is big enough (${Math.round(hw * 2)}×${Math.round(hh * 2)})`);
          }
          const circles = Object.entries(round);
          for (let i = 0; i < circles.length; i++) {
            assert.ok(circles[i][1].d >= 84, `${what}: ${circles[i][0]} is ${Math.round(circles[i][1].d)} px`);
            for (let j = i + 1; j < circles.length; j++) {
              const [p, q] = [circles[i][1], circles[j][1]];
              assert.ok(Math.hypot(p.x - q.x, p.y - q.y) >= (p.d + q.d) / 2 - 0.5, `${what}: ${circles[i][0]} and ${circles[j][0]} apart`);
            }
            for (const [n, s] of boxes) { // the nearest point of the button to the circle's centre
              const c = circles[i][1];
              const dx = Math.max(0, Math.abs(c.x - s.x) - s.w / 2), dy = Math.max(0, Math.abs(c.y - s.y) - s.h / 2);
              assert.ok(Math.hypot(dx, dy) >= c.d / 2 - 0.5, `${what}: ${circles[i][0]} and ${n} apart`);
            }
          }
          for (let i = 0; i < boxes.length; i++) {
            for (let j = i + 1; j < boxes.length; j++) {
              const [p, q] = [boxes[i][1], boxes[j][1]];
              assert.ok(Math.abs(p.x - q.x) >= (p.w + q.w) / 2 - 0.5 || Math.abs(p.y - q.y) >= (p.h + q.h) / 2 - 0.5, `${what}: ${boxes[i][0]} and ${boxes[j][0]} apart`);
            }
          }
          const lead = padFirst ? g.dpad : g.stick, second = padFirst ? g.stick : g.dpad;
          assert.ok(lead.d > second.d && lead.y < second.y, `${what}: the right one leads`);
        }
      }
    }
  }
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
