// Against the PUBLISHED site: a host with production settings (the public brokers, public STUN, origin
// https://faarisaahmed.github.io, RP ID faarisaahmed.github.io) plus the stand-in app, and headless Chrome on the live
// website with a virtual passkey. Only the host's home and secrets are temporary. Skipped unless FARPLAY_LIVE=1.
//   FARPLAY_LIVE=1 node --test tests/e2e/live.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openPage, sleep } from '../site/lib/browser.mjs';
import { startHost } from '../../host/node/test/fake-app.mjs';

const LIVE = process.env.FARPLAY_LIVE === '1';
let stack, app;

test.before(async () => {
  if (!LIVE) return;
  stack = await startStack({ broker: false });
  // Empty values switch the test overrides off, so the host uses its production defaults for everything else.
  app = await startHost({
    broker: '', origin: '', rpId: '', site: '',
    env: { FARPLAY_BROKERS: '', FARPLAY_TEST_ORIGIN: '', FARPLAY_RP_ID: '', FARPLAY_SITE: '', FARPLAY_ICE: '' },
  });
  await app.setupTotp();
});
test.after(async () => { await app?.stop(); await stack?.close(); });

test('the live site pairs with and shows a Mac through the public brokers', { skip: !LIVE }, async () => {
  const st = await app.call('state');
  assert.ok(st.rendezvous.filter(b => b.connected).length >= 1, `public brokers: ${JSON.stringify(st.rendezvous)}`);
  const { link } = await app.call('pairStart');
  assert.ok(link.startsWith('https://faarisaahmed.github.io/farplay/connect.html#pair='), link);
  const page = await openPage(stack, link, { name: 'live-pair' });
  await page.waitScreen('pair', { timeoutMs: 30000 });
  await page.click('#btnCreate');
  await page.waitScreen('code', { timeoutMs: 30000 });
  await page.click('#code');
  await page.type(await app.freshCode());
  await page.waitScreen('viewer', { timeoutMs: 30000 });
  await page.waitFor(`document.getElementById('video').videoWidth > 0`, { timeoutMs: 30000, what: 'video' });
  const t0 = await page.eval(`document.getElementById('video').currentTime`);
  await sleep(1000);
  assert.ok(await page.eval(`document.getElementById('video').currentTime`) > t0, 'moving picture');
  // A button on the keyboard reaches Farplay Pad (the host records the controller states it sends).
  const since = Date.now();
  await page.click('#surface');
  await page.keyDown('l', 'KeyL');
  await app.waitFor(async () => (await app.padEcho()).some(e => e.at >= since && e.buttons === 1), { what: 'A at the Pi', timeoutMs: 10000 });
  await page.keyUp('l', 'KeyL');
  await page.shot('live-viewer');
  assert.deepEqual(page.problems(), []);
});
