// Demo mode (connect.html?demo=1 on localhost): the game screen with a canvas test picture and no network. Real key,
// mouse and touch events (CDP Input.*) and a stand-in gamepad must turn into exactly the protocol's controller states.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openPage, DESKTOP, PHONE, PHONE_LANDSCAPE, sleep } from './lib/browser.mjs';
import { BUTTON } from '../../site/js/viewer/pad.js';

const bit = n => 1 << BUTTON[n];
let stack;
test.before(async () => { stack = await startStack({ broker: false }); });
test.after(async () => { await stack?.close(); });
test.afterEach(async () => { await stack?.closePages(); });

const demoUrl = (params = {}) => `${stack.base}connect.html?${new URLSearchParams({ demo: '1', ...params })}`;
const messages = (page, from = 0) => page.eval(`window.__farplay.demoMessages.slice(${from})`);
const count = page => page.eval('window.__farplay.demoMessages.length');
const pads = list => list.filter(m => m.t === 'pad');

async function ready(page) {
  await page.waitFor(`(() => { const v = document.getElementById('video'); return !document.getElementById('viewer').hidden && v.videoWidth > 0 && v.readyState >= 2; })()`,
    { what: 'the demo picture' });
  const t0 = await page.eval(`document.getElementById('video').currentTime`);
  await sleep(400);
  assert.ok(await page.eval(`document.getElementById('video').currentTime`) > t0, 'the picture is moving');
}

// Waits until a controller state matching `pred` has been sent since `from`.
async function waitPad(page, from, pred, what) {
  const src = pred.toString();
  return page.waitFor(`window.__farplay.demoMessages.slice(${from}).filter(m => m.t === 'pad').find(${src}) || null`, { what, timeoutMs: 5000 });
}

test('desktop: the game fills the window, the bar shows then tucks away, view and ping go to the Mac', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  assert.equal(await page.eval(`document.getElementById('app').hidden`), true, 'sign-in screens are gone');
  assert.equal(await page.eval(`getComputedStyle(document.getElementById('video')).objectFit`), 'contain');
  assert.equal(await page.text('#tbName'), 'demo-mac-0000');
  assert.equal(await page.eval(`document.getElementById('viewer').classList.contains('bar-on')`), true);
  assert.equal(await page.eval(`document.getElementById('touchControls').hidden`), true, 'no touch controls on a desktop');
  await page.waitFor(`document.getElementById('padChipText').textContent === 'Controller ready'`, { what: 'controller chip' });
  const first = await messages(page);
  assert.equal(first[0].t, 'view', 'the picture size goes first');
  assert.equal(first[0].edge, 1280, 'a 16:9 picture in a 1280 × 800 window at 1x: as wide as the window');
  assert.ok(first.some(m => m.t === 'ping'));
  await page.shot('game-desktop-bar');
  await page.mouse('mouseMoved', 640, 500);
  await page.waitFor(`!document.getElementById('viewer').classList.contains('bar-on')`, { timeoutMs: 8000, what: 'bar hidden' });
  await page.mouse('mouseMoved', 600, 400);
  await page.waitFor(`document.getElementById('viewer').classList.contains('bar-on')`, { what: 'bar back on mouse move' });
  // Pong: the stats panel shows the round trip.
  // (Open it unless an earlier page left it open: the choice is remembered.)
  if (await page.eval(`document.getElementById('stats').hidden`)) await page.click('#tbStats');
  await page.waitFor(`/There and back/.test(document.getElementById('stats').textContent) && /\\d+ ms/.test(document.getElementById('stats').textContent)`, { timeoutMs: 12000, what: 'round trip in stats' });
  await page.eval(`localStorage.removeItem('farplay.prefs.v2')`);
  assert.deepEqual(page.problems(), []);
});

test('keyboard: WASD, the diamond, Shift + arrows; a key up sends the change; losing focus lets go reliably', async () => {
  const page = await openPage(stack, demoUrl());
  await ready(page);
  await page.click('#surface');
  let from = await count(page);
  await page.keyDown('w', 'KeyW');
  await waitPad(page, from, m => m.s[1] === 32767 && m.s[0] === 0, 'left stick up');
  await page.keyDown('l', 'KeyL');
  await waitPad(page, from, m => m.b === 1 && m.s[1] === 32767, 'A held with the stick');
  await page.keyUp('w', 'KeyW');
  await page.keyUp('l', 'KeyL');
  await waitPad(page, from, m => m.b === 0 && m.s.every(v => v === 0), 'all let go');
  const sent = pads(await messages(page, from));
  assert.ok(sent.every(m => m.channel === 'pointer' && !m.r), 'states go on the unordered channel');
  assert.ok(sent.every((m, i) => i === 0 || m.n === ((sent[i - 1].n + 1) & 0xffff)), 'sequence numbers count up by one');
  // Shift + arrow is the D-pad; an arrow alone is the right stick.
  from = await count(page);
  await page.keyDown('Shift', 'ShiftLeft', 8);
  await page.keyDown('ArrowDown', 'ArrowDown', 8);
  await waitPad(page, from, m => m.b === (1 << 15), 'D-pad down');
  await page.keyUp('ArrowDown', 'ArrowDown', 8);
  await page.keyUp('Shift', 'ShiftLeft');
  await page.keyDown('ArrowLeft', 'ArrowLeft');
  await waitPad(page, from, m => m.s[2] === -32767, 'right stick left');
  // Held: repeated every 50 ms or so.
  const before = pads(await messages(page)).length;
  await sleep(400);
  const repeats = pads(await messages(page)).length - before;
  assert.ok(repeats >= 5 && repeats <= 9, `repeats while held: ${repeats}`);
  // The page loses focus: one release on the reliable channel, then nothing.
  from = await count(page);
  await page.eval(`window.dispatchEvent(new Event('blur'))`);
  const rel = await waitPad(page, from, m => m.r === true, 'release');
  assert.equal(rel.channel, 'input');
  assert.deepEqual([rel.b, ...rel.s], [0, 0, 0, 0, 0]);
  await sleep(200);
  assert.equal(pads(await messages(page, from)).filter(m => !m.r).length, 0, 'quiet after the release');
  await page.keyUp('ArrowLeft', 'ArrowLeft');
  await page.eval(`window.dispatchEvent(new Event('focus'))`);
  // Ctrl and ⌘ shortcuts stay the browser's.
  from = await count(page);
  await page.key('l', 'KeyL', { modifiers: 2 });
  await sleep(100);
  assert.equal(pads(await messages(page, from)).length, 0);
  assert.deepEqual(page.problems(), []);
});

test('keyboard: pick a game in the bar, play with its PC keys, switch to the arrows, change a key by clicking it', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }));
  await ready(page);
  const press = async (key, code, pred, what) => {
    const from = await count(page);
    await page.keyDown(key, code);
    await waitPad(page, from, pred, what);
    await page.keyUp(key, code);
    await waitPad(page, from, m => m.b === 0 && m.s.every(v => v === 0), `${what} let go`);
  };
  // The picker in the bar, and straight back to the game.
  await page.eval(`(() => { const s = document.getElementById('tbGame'); s.focus(); s.value = 'hollow-knight'; s.dispatchEvent(new Event('change')); })()`);
  assert.equal(await page.eval(`document.activeElement.id`), 'surface');
  await press('d', 'KeyD', m => m.b === (1 << 17), 'D: right, on the D-pad');
  await press('j', 'KeyJ', m => m.b === 2, 'J: jump');
  await press('Tab', 'Tab', m => m.b === (1 << 4), 'Tab: quick map, not the next button');
  await press('Escape', 'Escape', m => m.b === (1 << 9), 'Esc: pause');
  // The panel: the game's own words; the arrows bring the PC version's keys.
  await page.click('#tbControls');
  await page.waitFor(`!document.getElementById('controlsPanel').hidden`, { what: 'panel' });
  assert.match(await page.text('#keyList'), /Nail/);
  await page.shot('game-keys-panel-desktop');
  await page.click('#moveArrows');
  await press('x', 'KeyX', m => m.b === 8, 'X: nail');
  await press('ArrowLeft', 'ArrowLeft', m => m.b === (1 << 16), 'arrow left');
  // Change Dash from C to V: click the key, press the new one. That press is not sent to the Switch.
  const chip = (what, code) => `#keyList .kcap[data-what="${what}"]${code ? `[data-code="${code}"]` : ''}`;
  await page.click(chip('ZR', 'KeyC'));
  assert.match(await page.text('#keyNote'), /Press the key for Dash/);
  let from = await count(page);
  await page.key('v', 'KeyV');
  await sleep(100);
  assert.equal(pads(await messages(page, from)).length, 0, 'the new key went to the panel');
  assert.match(await page.text('#keyNote'), /V is now Dash/);
  await press('v', 'KeyV', m => m.b === (1 << 7), 'V: dash, at once');
  from = await count(page);
  await page.key('c', 'KeyC');
  await sleep(100);
  assert.equal(pads(await messages(page, from)).length, 0, 'C does nothing now');
  // A key that was something else: it says so. Space on a focused key is taken as the new key, not as a click.
  await page.click(chip('B', 'KeyZ'));
  await page.key('x', 'KeyX');
  assert.match(await page.text('#keyNote'), /X is now Jump\. It was Nail, which has no key now/);
  await page.click(chip('Y'));
  await page.key(' ', 'Space');
  await press(' ', 'Space', m => m.b === 8, 'Space: nail');
  assert.equal(await page.eval(`!!document.querySelector('.kcap.hear')`), false);
  // The computer's own keys are refused, and Cancel leaves things alone.
  await page.click(chip('B'));
  await page.key('Meta', 'MetaLeft', { modifiers: 4 });
  assert.match(await page.text('#keyNote'), /belongs to your computer/);
  await page.click('#keyNote button');
  assert.equal(await page.eval(`document.getElementById('keyNote').hidden`), true);
  // A layout of one's own, remembered after a reload; then off the list and back.
  await page.click('#keysNew');
  await page.eval(`document.getElementById('keysName').value = 'Pantheon run'`);
  await page.click('#keysNameForm button[type=submit]');
  assert.equal(await page.text('#gameList [aria-pressed="true"]'), 'Pantheon run');
  await page.send('Page.reload');
  await ready(page);
  assert.equal(await page.eval(`document.getElementById('tbGame').selectedOptions[0].text`), 'Pantheon run');
  await press('v', 'KeyV', m => m.b === (1 << 7), 'the changed key after a reload');
  await page.click('#tbControls');
  await page.click('#keysRemove');
  assert.equal(await page.eval(`document.getElementById('tbGame').value`), 'standard');
  await page.click('#keyNote button');
  assert.equal(await page.text('#gameList [aria-pressed="true"]'), 'Pantheon run');
  await page.click('#gameList [data-id="hollow-knight"]');
  await page.click('#keysReset');
  await press('c', 'KeyC', m => m.b === (1 << 7), 'C is dash again');
  // Esc closes the panel before it means anything to the game.
  from = await count(page);
  await page.key('Escape', 'Escape');
  assert.equal(await page.eval(`document.getElementById('controlsPanel').hidden`), true);
  assert.equal(pads(await messages(page, from)).length, 0);
  // ⌘ while a key is held: the Mac never says that key came up, so it is let go now.
  from = await count(page);
  await page.keyDown('ArrowRight', 'ArrowRight');
  await waitPad(page, from, m => m.b === (1 << 17), 'running');
  from = await count(page);
  await page.keyDown('Meta', 'MetaLeft', 4);
  await waitPad(page, from, m => m.b === 0, 'let go with ⌘');
  await page.keyUp('Meta', 'MetaLeft');
  await page.keyUp('ArrowRight', 'ArrowRight');
  await page.eval(`localStorage.clear()`);
  assert.deepEqual(page.problems(), []);
});

test('a controller paired with this device: positions by default, labels when asked, let go when it disconnects', async () => {
  const page = await openPage(stack, demoUrl({ touch: '1' }), { view: PHONE_LANDSCAPE });
  await ready(page);
  assert.equal(await page.eval(`document.getElementById('touchControls').hidden`), false);
  // A stand-in gamepad: the page reads it through navigator.getGamepads(), as it would a real one.
  await page.eval(`(() => {
    const b = () => ({ pressed: false, value: 0 });
    window.fakePad = { id: 'Xbox Wireless Controller (STANDARD GAMEPAD)', index: 0, connected: true, mapping: 'standard',
      buttons: Array.from({ length: 17 }, b), axes: [0, 0, 0, 0] };
    navigator.getGamepads = () => [window.fakePad];
    const ev = new Event('gamepadconnected'); ev.gamepad = window.fakePad; window.dispatchEvent(ev);
  })()`);
  await page.waitFor(`!!document.querySelector('#banners [data-id="gamepad"]')`, { what: 'controller connected note' });
  assert.match(await page.text('#banners'), /Xbox Wireless Controller/);
  let from = await count(page);
  await page.eval(`window.fakePad.buttons[0] = { pressed: true, value: 1 }; window.fakePad.axes = [0, 1, 0, 0]`);
  await waitPad(page, from, m => m.b === 2 && m.s[1] === -32767, 'bottom button = B, stick down = negative');
  await page.waitFor(`document.getElementById('touchControls').hidden`, { what: 'touch controls step aside' });
  await page.eval(`window.fakePad.buttons[0] = { pressed: false, value: 0 }; window.fakePad.axes = [0, 0, 0, 0]`);
  await waitPad(page, from, m => m.b === 0 && m.s[1] === 0, 'let go');
  // "Use button labels": the bottom button is now A.
  await page.eval(`window.__farplay.viewer._showBar()`);
  await page.click('#tbControls');
  await page.click('#optLabels');
  from = await count(page);
  await page.eval(`window.fakePad.buttons[0] = { pressed: true, value: 1 }`);
  await waitPad(page, from, m => m.b === 1, 'bottom button = A with labels');
  await page.shot('game-controls-panel-phone-landscape');
  // Pulled out mid-press: a reliable release.
  from = await count(page);
  await page.eval(`(() => { navigator.getGamepads = () => [null]; const ev = new Event('gamepaddisconnected'); ev.gamepad = window.fakePad; window.dispatchEvent(ev); })()`);
  const rel = await waitPad(page, from, m => m.r === true, 'release on disconnect');
  assert.equal(rel.channel, 'input');
  await page.eval(`localStorage.removeItem('farplay.prefs.v2')`);
  assert.deepEqual(page.problems(), []);
});

test('touch: the on-screen controller, several fingers at once, in landscape', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }), { view: PHONE_LANDSCAPE });
  await ready(page);
  assert.equal(await page.eval(`document.getElementById('touchControls').hidden`), false, 'shown on a touch screen');
  const c = sel => page.center(sel);
  // A on its own.
  let from = await count(page);
  const a = await c('.tc-a');
  await page.touch('touchStart', [{ ...a, id: 1 }]);
  await waitPad(page, from, m => m.b === 1, 'A down');
  await page.touch('touchEnd', []);
  await waitPad(page, from, m => m.b === 0, 'A up');
  // The floating stick: the thumb lands in the left part and pushes right; meanwhile another finger holds B.
  from = await count(page);
  const zone = { x: 70, y: 190 }; // in the left part, clear of the D-pad and the shoulders
  await page.touch('touchStart', [{ ...zone, id: 1 }]);
  await page.touch('touchMove', [{ x: zone.x + 80, y: zone.y, id: 1 }]);
  await waitPad(page, from, m => m.s[0] === 32767 && m.s[1] === 0, 'left stick right');
  assert.equal(await page.eval(`document.querySelector('.tc-lstick').classList.contains('active')`), true);
  const b = await c('.tc-b');
  await page.touch('touchStart', [{ x: zone.x + 80, y: zone.y, id: 1 }, { ...b, id: 2 }]);
  await waitPad(page, from, m => m.b === 2 && m.s[0] === 32767, 'B with the stick held');
  await page.shot('game-touch-pressed-phone-landscape');
  await page.touch('touchEnd', []);
  await waitPad(page, from, m => m.b === 0 && m.s[0] === 0, 'all let go');
  // The D-pad, diagonally.
  from = await count(page);
  const d = await page.eval(`(() => { const r = document.querySelector('.tc-dpad').getBoundingClientRect(); return { x: r.right - 6, y: r.top + 6 }; })()`);
  await page.touch('touchStart', [{ ...d, id: 3 }]);
  await waitPad(page, from, m => m.b === ((1 << 14) | (1 << 17)), 'D-pad up-right');
  await page.touch('touchEnd', []);
  // Shoulders and the middle buttons.
  for (const [sel, name] of [['.tc-zr', 'ZR'], ['.tc-l', 'L'], ['.tc-home', 'HOME'], ['.tc-plus', 'PLUS']]) {
    from = await count(page);
    const p = await c(sel);
    await page.touch('touchStart', [{ ...p, id: 4 }]);
    await waitPad(page, from, m => m.b === 0 || true, `${name}`);
    await page.touch('touchEnd', []);
    const got = pads(await messages(page, from));
    assert.ok(got.some(m => m.b === bit(name)), `${name} pressed: ${JSON.stringify(got.map(m => m.b))}`);
  }
  assert.deepEqual(page.problems(), []);
});

test('touch: upright phone puts the game on top and the controller below; Never hides it', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }), { view: PHONE });
  await ready(page);
  const v = await page.eval(`(() => { const r = document.getElementById('surface').getBoundingClientRect(); return { top: r.top, h: r.height }; })()`);
  assert.ok(v.top > 40 && v.h < 260, `game at the top: ${JSON.stringify(v)}`);
  const face = await page.center('.tc-face');
  assert.ok(face.y > v.top + v.h, 'the buttons sit below the game');
  await page.shot('game-touch-phone-portrait');
  await page.click('#tbControls');
  await page.eval(`(() => { const s = document.getElementById('optTouch'); s.value = 'off'; s.dispatchEvent(new Event('change')); })()`);
  assert.equal(await page.eval(`document.getElementById('touchControls').hidden`), true);
  await page.eval(`localStorage.removeItem('farplay.prefs.v2')`);
});

test('touch: two thumbs on an upright phone; a stick that follows; Y and B together; the D-pad leads in Hollow Knight', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }), { view: PHONE });
  await ready(page);
  const c = sel => page.center(sel);
  // Run: the thumb lands off the stick's middle, pushes far right, and a short way back already turns round.
  let from = await count(page);
  const home = await c('.tc-lstick');
  const at = { x: home.x - 25, y: home.y + 20 };
  await page.touch('touchStart', [{ ...at, id: 1 }]);
  await sleep(60);
  assert.equal(pads(await messages(page, from)).length, 0, 'landing on the stick moves nothing');
  await page.touch('touchMove', [{ x: at.x + 120, y: at.y, id: 1 }]);
  await waitPad(page, from, m => m.s[0] === 32767 && m.s[1] === 0, 'right');
  // With the other thumb between Y and B: both, while running.
  const y = await c('.tc-y'), b = await c('.tc-b');
  const run = { x: at.x + 120, y: at.y, id: 1 };
  await page.touch('touchStart', [run, { x: (y.x + b.x) / 2, y: (y.y + b.y) / 2, id: 2 }]);
  await waitPad(page, from, m => m.b === (2 | 8) && m.s[0] === 32767, 'Y and B, running');
  await page.touch('touchMove', [run, { ...b, id: 2 }]);
  await waitPad(page, from, m => m.b === 2 && m.s[0] === 32767, 'rolled onto B');
  await page.shot('game-touch-pressed-phone-portrait');
  from = await count(page);
  await page.touch('touchMove', [{ x: at.x + 40, y: at.y, id: 1 }, { ...b, id: 2 }]);
  await waitPad(page, from, m => m.s[0] < -20000, 'turned round');
  await page.touch('touchEnd', []);
  await waitPad(page, from, m => m.b === 0 && m.s[0] === 0, 'let go');
  // The stick presses have buttons now.
  from = await count(page);
  await page.touch('touchStart', [{ ...await c('.tc-lstick'), id: 5 }, { ...await c('.tc-rstick'), id: 6 }]);
  await page.touch('touchEnd', []);
  await page.touch('touchStart', [{ ...await c('.tc-r3'), id: 7 }]);
  await waitPad(page, from, m => m.b === (1 << 13), 'R3');
  await page.touch('touchEnd', []);
  // Hollow Knight: its words on the buttons, and the D-pad where the thumb is.
  await page.click('#tbControls');
  await page.click('#gameList [data-id="hollow-knight"]');
  await page.click('#controlsClose');
  assert.equal(await page.text('.tc-y small'), 'Nail');
  const pad = await c('.tc-dpad'), stick = await c('.tc-lstick');
  assert.ok(pad.y < stick.y, 'the D-pad is the upper one');
  from = await count(page);
  await page.touch('touchStart', [{ x: pad.x + 40, y: pad.y, id: 8 }]);
  await waitPad(page, from, m => m.b === (1 << 17), 'D-pad right');
  await page.touch('touchEnd', []);
  await page.shot('game-touch-hollow-knight-phone-portrait');
  await page.eval(`localStorage.clear()`);
  assert.deepEqual(page.problems(), []);
});

test('the Pi: not set up, not found, and pairing it with the Switch from the game screen', async () => {
  let page = await openPage(stack, demoUrl({ pad: 'missing' }));
  await ready(page);
  await page.waitFor(`/Pi not found: is Farplay Pad running\\?/.test(document.getElementById('padChipText').textContent)`, { what: 'not found' });
  await page.close();
  page = await openPage(stack, demoUrl({ pad: 'unset' }));
  await ready(page);
  await page.waitFor(`/Pi isn't set up: open Farplay Setup on your Mac/.test(document.getElementById('padChipText').textContent)`, { what: 'not set up' });
  await page.close();
  page = await openPage(stack, demoUrl({ pad: 'unpaired' }));
  await ready(page);
  await page.waitFor(`!document.getElementById('padPair').hidden`, { what: 'the pair card' });
  assert.match(await page.text('#padPair'), /On your Switch open Controllers → Change Grip\/Order, then press Pair/);
  await page.shot('game-pair-pi-desktop');
  const from = await count(page);
  await page.click('#padPairBtn');
  const sent = await page.waitFor(`window.__farplay.demoMessages.slice(${from}).find(m => m.t === 'pad-pair') || null`, { what: 'pad-pair' });
  assert.equal(sent.channel, 'control');
  await page.waitFor(`/Change Grip\\/Order/.test(document.getElementById('padChipText').textContent)`, { what: 'pairing…' });
  await page.waitFor(`document.getElementById('padChipText').textContent === 'Controller ready' && document.getElementById('padPair').hidden`,
    { what: 'paired', timeoutMs: 8000 });
  assert.deepEqual(page.problems(), []);
});

test('capture card problems fill the screen with what to do', async () => {
  for (const [code, re] of [['no-capture-card', /Plug in the capture card/], ['no-camera-permission', /Allow Camera for Farplay/]]) {
    const page = await openPage(stack, demoUrl({ error: code, log: '0' }));
    await page.waitFor(`!document.getElementById('notice').hidden`, { what: code });
    assert.match(await page.text('#noticeTitle'), re);
    await page.shot(`game-notice-${code}-desktop`);
    await page.close();
  }
});

test('the bar: quality, game volume, sound prompt, leaving', async () => {
  const page = await openPage(stack, demoUrl({ sound: 'blocked' }));
  await ready(page);
  assert.equal(await page.eval(`document.getElementById('soundPrompt').hidden`), false, 'tap for sound');
  await page.click('#soundPrompt');
  assert.equal(await page.eval(`document.getElementById('soundPrompt').hidden`), true);
  let from = await count(page);
  await page.eval(`(() => { const s = document.getElementById('tbQuality'); s.value = 'smooth'; s.dispatchEvent(new Event('change')); })()`);
  assert.deepEqual((await messages(page, from)).find(m => m.t === 'quality'), { channel: 'control', t: 'quality', preset: 'smooth' });
  await page.click('#tbSound');
  assert.equal(await page.eval(`document.getElementById('volumeWrap').hidden`), false);
  from = await count(page);
  await page.eval(`(() => { const r = document.getElementById('tbVolume'); r.value = '130'; r.dispatchEvent(new Event('input')); r.dispatchEvent(new Event('change')); })()`);
  const vol = (await messages(page, from)).filter(m => m.t === 'volume').pop();
  assert.equal(vol.v, 1.3);
  await page.shot('game-sound-desktop');
  // Leaving: whatever is held is let go first, then the session ends.
  await page.click('#surface');
  await page.keyDown('k', 'KeyK');
  await waitPad(page, from, m => m.b === 2, 'B held');
  from = await count(page);
  await page.click('#tbBye');
  const rel = await waitPad(page, from, m => m.r === true, 'release on leaving');
  assert.equal(rel.channel, 'input');
  await page.waitFor(`!document.getElementById('ended').hidden`, { what: 'ended' });
  await page.keyUp('k', 'KeyK');
  await page.eval(`localStorage.removeItem('farplay.prefs.v2')`);
  assert.deepEqual(page.problems(), []);
});

test('a guest watches: no controls, no controller chip, nothing sent', async () => {
  const page = await openPage(stack, demoUrl({ guest: '1', touch: '1' }), { view: PHONE_LANDSCAPE });
  await ready(page);
  await page.waitFor(`!!document.querySelector('#banners [data-id="guest"]')`, { what: 'guest note' });
  assert.equal(await page.eval(`document.getElementById('touchControls').hidden`), true);
  assert.equal(await page.eval(`document.getElementById('padChip').hidden`), true);
  await page.tap(700, 200);
  await page.key('l', 'KeyL');
  await sleep(200);
  assert.equal(pads(await messages(page)).length, 0);
  assert.deepEqual(page.problems(), []);
});

test('screenshots: desktop and phone, as people will see them', async () => {
  const page = await openPage(stack, demoUrl({ log: '0' }), { view: DESKTOP });
  await ready(page);
  await page.shot('game-desktop');
  await page.setView({ view: PHONE_LANDSCAPE });
  await page.eval(`window.__farplay.viewer.touchFirst = true; window.__farplay.viewer._applyTouchMode()`);
  await sleep(300);
  await page.shot('game-phone-landscape');
});
