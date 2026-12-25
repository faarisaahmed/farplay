// The whole system end to end: the real website (site/, in headless Chrome with a virtual passkey) and the real Mac
// host (host/node/src/main.mjs in test mode, with the stand-in app that plays test video and sound and echoes input),
// meeting through the local test broker. Covers pairing, passkey sign-in, backup sign-in and an about:blank tab.
//   node --test tests/e2e/full.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openPage, Page, targetMatching, evalInFrame, sleep } from '../site/lib/browser.mjs';
import { startHost } from '../../host/node/test/fake-app.mjs';

let stack, app;

test.before(async () => {
  stack = await startStack();
  app = await startHost({
    broker: stack.broker.url,
    origin: `http://localhost:${stack.port}`,
    rpId: 'localhost',
    site: `${stack.base}connect.html`,
  });
  await app.setupTotp();
});
test.after(async () => {
  await app?.stop();
  await stack?.close();
});
test.afterEach(async (t) => {
  // When a test fails, say what the page was showing and what the host last logged.
  for (const p of stack?.pages ?? []) {
    try {
      const shown = await p.eval(`[document.getElementById('msgTitle')?.textContent, document.getElementById('msgBody')?.textContent,
        document.getElementById('passkeyError')?.textContent, document.getElementById('codeError')?.textContent].filter(Boolean).join(' | ')`);
      if (shown) t.diagnostic(`page ${p.name}: ${shown}`);
    } catch {}
  }
  // Each sign-in moves the passkey's counter on; pick up the newest counter before its tab (and authenticator) goes,
  // so the next tab's copy isn't refused as an old clone.
  await stack?.auth.credentials();
  await stack?.closePages();
});

const testParams = () => `test=1&brokers=${encodeURIComponent(stack.broker.url)}`;

// Types a fresh 6-digit code into the code screen.
async function enterCode(page) {
  await page.waitScreen('code', { timeoutMs: 20000 });
  const code = await app.freshCode();
  await page.click('#code');
  await page.type(code);
  // The form submits by itself at six digits; press the button too in case it doesn't.
  await sleep(300);
  if ((await page.screen()) === 'code') await page.click('#btnCode').catch(() => {});
}

// The viewer is showing a moving picture from the Mac, with sound attached.
async function assertPlaying(page) {
  await page.waitScreen('viewer', { timeoutMs: 20000 });
  await page.waitFor(`document.getElementById('video').videoWidth > 0`, { timeoutMs: 15000, what: 'video frames' });
  const t0 = await page.eval(`document.getElementById('video').currentTime`);
  await sleep(700);
  assert.ok(await page.eval(`document.getElementById('video').currentTime`) > t0, 'the picture is moving');
  assert.equal(await page.eval(`document.getElementById('video').srcObject.getAudioTracks().length`), 1, 'sound track');
}

// A button pressed on the keyboard reaches the Raspberry Pi as a controller state (the host forwards it to Farplay
// Pad; in test mode it records every state it sent), and letting go is forwarded too.
// (The host keeps its last 200 states, so "since" is a time, not a count.)
const echoSince = async t => (await app.padEcho()).filter(e => e.at >= t);

async function assertInputReachesMac(page) {
  const before = Date.now();
  await page.click('#surface');
  await page.keyDown('l', 'KeyL');           // L is the Switch's A
  await page.keyDown('w', 'KeyW');           // W pushes the left stick up
  await app.waitFor(async () => (await echoSince(before)).some(e => e.buttons === 1 && e.ly === 32767),
    { what: 'A and the stick at the Pi' });
  await page.keyUp('l', 'KeyL');
  await page.keyUp('w', 'KeyW');
  await app.waitFor(async () => { const e = (await echoSince(before)); const last = e[e.length - 1];
    return last && last.buttons === 0 && last.ly === 0; }, { what: 'let go at the Pi' });
}

test('pairing a new device, then the Mac on screen with sound, and input reaching the Mac', async () => {
  const { link } = await app.call('pairStart');
  assert.match(link, /connect\.html#pair=[A-Za-z0-9_-]+$/);
  // The pairing link goes to the real site; in this test it must also say "use the local broker".
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}#`), { name: 'pair' });
  await page.waitScreen('pair', { timeoutMs: 20000 });
  assert.equal(await page.eval('location.hash'), '', 'the secret was cleared from the address bar');
  await page.click('#btnCreate');
  await enterCode(page);
  await assertPlaying(page);
  await assertInputReachesMac(page);
  const st = await app.call('state');
  assert.equal(st.devices.length, 1, 'one paired device');
  assert.equal(st.session?.route, 'pair');
  assert.equal(JSON.parse(await page.eval(`localStorage.getItem('farplay.macs.v1')`)).length, 1, 'the Mac is remembered');
  // Keep the new passkey for later tabs, as a synced passkey would be: the virtual authenticator goes with this tab.
  assert.equal((await stack.auth.credentials()).length, 1, 'one passkey made');
  await page.click('#tbBye');
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  assert.deepEqual(page.problems(), []);
});

test('signing in again with the remembered Mac: passkey, then code; then playing, and leaving lets go', async () => {
  const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'signin' });
  await page.waitScreen('home');
  await page.waitFor(`document.querySelectorAll('#macList button').length > 0`, { what: 'the remembered Mac' });
  await page.click('#macList button');
  // Either the browser accepted the passkey request straight away, or it asks for one more tap.
  await page.waitScreen(['code', 'passkey'], { timeoutMs: 20000 });
  if ((await page.screen()) === 'passkey') await page.click('#btnPasskeyGo');
  await enterCode(page);
  await assertPlaying(page);
  assert.equal((await app.call('state')).session?.route, 'passkey');

  // Playing: a controller state reaches the Pi, and leaving lets go of everything (reliably, with r:true).
  await assertInputReachesMac(page);
  const before = Date.now();
  await page.click('#surface');
  await page.keyDown('k', 'KeyK');
  await app.waitFor(async () => (await echoSince(before)).some(e => e.buttons === 2), { what: 'B held at the Pi' });
  await page.eval(`window.__farplay.viewer._showBar()`);
  await page.click('#tbBye');
  await app.waitFor(async () => (await echoSince(before)).some(e => e.release === true && e.buttons === 0),
    { what: 'release at the Pi on leaving' });
  await page.keyUp('k', 'KeyK');
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  assert.deepEqual(page.problems(), []);
});

test('a wrong code is refused and nothing is shown; the right one then works', async () => {
  const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'wrongcode' });
  await page.waitScreen('home');
  await page.click('#macList button');
  await page.waitScreen(['code', 'passkey'], { timeoutMs: 20000 });
  if ((await page.screen()) === 'passkey') await page.click('#btnPasskeyGo');
  await page.waitScreen('code', { timeoutMs: 20000 });
  const right = await app.freshCode();
  const wrong = String((Number(right) + 1) % 1e6).padStart(6, '0');
  await page.click('#code');
  await page.type(wrong);
  await page.waitFor(`document.getElementById('codeError').textContent.trim().length > 0`, { what: 'wrong code message' });
  assert.equal(await page.eval(`document.getElementById('viewer').hidden`), true, 'no picture after a wrong code');
  await page.eval(`(() => { const c = document.getElementById('code'); c.value = ''; c.focus(); })()`);
  await page.type(right);
  await assertPlaying(page);
});

test('backup sign-in: Mac name and password (checked by OPAQUE), then the code', async () => {
  const opaque = await import('../../site/js/vendor/opaque/index.js');
  await opaque.ready;
  const password = 'harbor-kazoo-gently-hums-along';
  const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password });
  const { registrationResponse } = await app.call('backupRegisterStart', registrationRequest);
  const { registrationRecord } = opaque.client.finishRegistration({ clientRegistrationState, registrationResponse, password });
  await app.call('backupRegisterFinish', registrationRecord);
  const { macName, backup } = await app.call('state');
  assert.equal(backup.on, true);

  const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'backup' });
  await page.waitScreen('home');
  await page.click('#btnBackup');
  await page.waitScreen('backup');
  // A wrong password first: found out at the meeting point, from the Mac's reply to the password's first message, so
  // the viewer never answers the offer (nothing is connected). Still a failed try in the Mac's log.
  const answersBefore = (await app.call('debug')).signaling.answers;
  await page.click('#macName');
  await page.type(macName);
  await page.click('#password');
  await page.type('not the password');
  const t0 = Date.now();
  await page.click('#btnBackupGo');
  // ("Something went wrong" is the message screen's text before anything is shown, so wait for the real one.)
  // (It comes back to the password form with the reason under it; "Something went wrong" is only the message screen's
  // text before anything is shown, so it can't be what's waited for.)
  await page.waitFor(`document.getElementById('backupError').textContent.trim().length > 0 || !document.getElementById('s-message').hidden`,
    { timeoutMs: 20000, what: 'wrong password message' });
  assert.equal(await page.eval(`document.getElementById('viewer').hidden`), true);
  console.log(`wrong password reported after ${Date.now() - t0} ms`);
  assert.equal((await app.call('debug')).signaling.answers, answersBefore, 'no connection was even started');
  await sleep(300);
  assert.ok((await app.call('state')).activity.some(a => /Bad backup password/.test(a.text)), 'counted and logged');
  // Then the right one.
  await page.goto(`${stack.base}connect.html?${testParams()}`);
  await page.waitScreen('home');
  await page.click('#btnBackup');
  await page.waitScreen('backup');
  await page.eval(`document.getElementById('macName').value = ''`);
  await page.click('#macName');
  await page.type(macName);
  await page.click('#password');
  await page.type(password);
  await page.click('#btnBackupGo');
  await enterCode(page);
  await assertPlaying(page);
  assert.equal((await app.call('state')).session?.route, 'backup');
});

test('a Chromebook: a pairing link offers the backup sign-in, with the Mac\u2019s name filled in; opening Farplay goes straight there', async () => {
  // (The backup password was set by the test before.) ?device=chromebook stands in for the browser saying it has no
  // easy passkey of its own.
  const password = 'harbor-kazoo-gently-hums-along';
  const { macName } = await app.call('state');
  const { link } = await app.call('pairStart');
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}&device=chromebook#`), { name: 'chromebook' });
  await page.waitScreen('message', { timeoutMs: 20000 });
  assert.match(await page.text('#msgTitle'), /Skip the passkey here/);
  assert.equal(await page.text('#msgSecondary'), 'Try a passkey regardless');
  assert.equal((await app.call('state')).pairing !== null, true, 'the pairing link is left unused');
  await page.click('#msgPrimary');
  await page.waitScreen('backup');
  assert.equal(await page.eval(`document.getElementById('macName').value`), macName, 'the Mac\u2019s name is filled in');
  // The owner switched the 6-digit code off for the backup sign-in (Setup, Settings, Sign-in): name and password alone.
  // (This also keeps the Mac's clock where it is: every fresh code moves it on 30 seconds.)
  await app.call('updateSettings', { codeWithBackup: false });
  await page.click('#password');
  await page.type(password);
  await page.click('#btnBackupGo');
  await assertPlaying(page);
  assert.equal((await app.call('state')).session?.route, 'backup');
  await app.call('updateSettings', { codeWithBackup: true });
  await page.click('#tbBye');
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  // Next time: straight to the backup sign-in, name remembered (on a device that knows no Mac by passkey, as a
  // Chromebook won't; this test browser remembers the earlier tests' Mac, so forget it here).
  const macsBefore = await page.eval(`localStorage.getItem('farplay.macs.v1')`);
  await page.eval(`localStorage.removeItem('farplay.macs.v1')`);
  await page.goto(`${stack.base}connect.html?${testParams()}&device=chromebook`);
  await page.waitScreen('backup');
  assert.equal(await page.eval(`document.getElementById('macName').value`), macName);
  if (macsBefore) await page.eval(`localStorage.setItem('farplay.macs.v1', ${JSON.stringify(macsBefore)})`);
  await app.call('pairCancel');
  assert.deepEqual(page.problems(), []);
});

test('inside an about:blank tab: same sign-in, same picture', async () => {
  const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'opener' });
  await page.waitScreen('home');
  await page.click('#btnBlank');
  const tabSession = await targetMatching(stack, info => info.type === 'page' && info.url === 'about:blank' && info.openerId);
  const tab = new Page(stack, tabSession, [], 'blank-tab');
  stack.pages.add(tab);
  const inFrame = expr => evalInFrame(tab, u => u.includes('connect.html'), expr);
  for (let i = 0; i < 100; i++) {
    const n = await inFrame(`document.querySelectorAll('#macList button').length`);
    if (n > 0) break;
    await sleep(100);
  }
  assert.equal(await tab.eval('location.href'), 'about:blank', 'the tab really is about:blank');
  // Tap the remembered Mac inside the frame (the frame fills the tab, so its coordinates are the tab's).
  const at = await inFrame(`(() => { const r = document.querySelector('#macList button').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await tab.click(null, at);
  const screenIn = () => inFrame(`(() => { if (!document.getElementById('viewer').hidden) return 'viewer';
    const s = [...document.querySelectorAll('#main > .screen')].find(x => !x.hidden); return s && s.id.slice(2); })()`);
  let s;
  for (let i = 0; i < 200 && !['code', 'passkey'].includes(s = await screenIn()); i++) await sleep(100);
  if (s === 'passkey') {
    const b = await inFrame(`(() => { const r = document.getElementById('btnPasskeyGo').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await tab.click(null, b);
    for (let i = 0; i < 200 && (s = await screenIn()) !== 'code'; i++) await sleep(100);
  }
  assert.equal(s, 'code');
  const code = await app.freshCode();
  const c = await inFrame(`(() => { const r = document.getElementById('code').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await tab.click(null, c);
  await tab.type(code);
  for (let i = 0; i < 200 && (s = await screenIn()) !== 'viewer'; i++) await sleep(100);
  assert.equal(s, 'viewer');
  for (let i = 0; i < 150 && !(await inFrame(`document.getElementById('video').videoWidth > 0`)); i++) await sleep(100);
  assert.equal(await inFrame(`document.getElementById('video').videoWidth > 0`), true, 'video in the about:blank tab');
  assert.equal((await app.call('state')).session?.route, 'passkey');
});

test('"Sign in with a passkey" on a browser that doesn\'t remember the Mac asks for the passkey only once', async () => {
  let asked = 0;
  const off = stack.cdp.on(m => { if (m.method === 'WebAuthn.credentialAsserted') asked++; });
  try {
    const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'one-tap' });
    await page.eval(`localStorage.removeItem('farplay.macs.v1')`);
    await page.goto(`${stack.base}connect.html?${testParams()}`);
    await page.waitScreen('home');
    assert.equal(await page.eval(`document.querySelectorAll('#macList button').length`), 0, 'no remembered Mac');
    await page.click('#btnDiscover');
    await enterCode(page);
    await assertPlaying(page);
    assert.equal((await app.call('state')).session?.route, 'passkey');
    assert.equal(asked, 1, `passkey requests: ${asked}`);
    const macs = JSON.parse(await page.eval(`localStorage.getItem('farplay.macs.v1')`));
    assert.equal(macs.length, 1);
    assert.match(macs[0].pin ?? '', /^[A-Za-z0-9_-]{22}$/, 'the Mac is remembered with its certificate pin');
    assert.deepEqual(page.problems(), []);
  } finally {
    off();
  }
});

test('a guest link: the page watches with no sign-in, shows it is view only, and can control nothing', async () => {
  const { link } = await app.call('guestStart', 30);
  assert.match(link, /connect\.html#guest=[A-Za-z0-9_-]+$/);
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}#`), { name: 'guest' });
  await assertPlaying(page);
  assert.equal(await page.eval('location.hash'), '', 'the link was cleared from the address bar');
  await page.waitFor(`!!document.querySelector('#banners [data-id="guest"]')`, { what: 'the guest note' });
  assert.match(await page.text('#banners'), /someone else has the controller/);
  assert.equal(await page.eval(`document.getElementById('touchControls').hidden && document.getElementById('padChip').hidden`), true);
  const st = await app.call('state');
  assert.equal(st.guest.watching, 1);
  assert.equal(st.session, null);
  // Clicking and pressing keys on the game send nothing to the Pi.
  const before = Date.now();
  await page.click('#surface');
  await page.key('l', 'KeyL');
  await page.key('w', 'KeyW');
  await sleep(500);
  assert.equal((await echoSince(before)).length, 0, 'nothing from a guest reaches the Pi');
  // Stopping the link ends the watching, with a plain explanation.
  await app.call('guestStop');
  await page.waitFor(`!document.getElementById('ended').hidden`, { what: 'the ended card' });
  assert.match(await page.text('#endedTitle'), /watch link has ended/);
  assert.deepEqual(page.problems(), []);
});
