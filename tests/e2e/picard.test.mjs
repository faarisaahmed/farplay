// The capture card on the Pi, end to end: the Pi's real service (pad/farplay_pad/cardserver.py, sending two 1080p JPEG
// pictures in turn and a tone) and the real app, over a real connection on this Mac. No card, no Pi, no permissions.
//   swift build -c release --package-path host/app && node --test tests/e2e/picard.test.mjs
// Needs python3 with the cryptography package.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const APP = join(ROOT, 'host/app/.build/release/Farplay');
const NODE = execFileSync('/bin/sh', ['-c', 'command -v node']).toString().trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function run(t, { serviceKey, seconds = 4 } = {}) {
  assert.ok(existsSync(APP), 'build the app first: swift build -c release --package-path host/app');
  const dir = mkdtempSync(join(tmpdir(), 'farplay-picard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = randomBytes(32).toString('base64url');
  const port = await freePort();
  if (serviceKey !== null) {
    writeFileSync(join(dir, 'key'), `${serviceKey ?? key}\n`);
    const pi = spawn('python3', ['-u', '-m', 'farplay_pad.cardserver', '--fake', join(HERE, 'fixtures/card'), '--bind', '127.0.0.1',
      '--port', String(port), '--key-file', join(dir, 'key')], { cwd: join(ROOT, 'pad'), stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => pi.kill());
    pi.log = '';
    await new Promise((ok, no) => {
      pi.stdout.on('data', d => { pi.log += d; if (/service .* on port/.test(pi.log)) ok(); });
      pi.once('exit', () => no(new Error(`the Pi's service stopped: ${pi.log}`)));
    });
  }
  const out = join(dir, 'report.json');
  const app = spawn(APP, ['--no-ui', '--node', NODE, '--host', join(HERE, 'picard-host.mjs')], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, FARPLAY_TEST: '1', FARPLAY_HOME: dir,
      FARPLAY_PICARD_TEST: JSON.stringify({ pi: { address: '127.0.0.1', port, key, name: 'Test card (on a Pi)' }, out, seconds }) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  app.stdout.on('data', d => { log += d; });
  app.stderr.on('data', d => { log += d; });
  t.after(() => { if (app.exitCode === null) app.kill('SIGKILL'); });
  for (let i = 0; i < 300 && !existsSync(out); i++) await sleep(100);
  assert.ok(existsSync(out), `no report:\n${log.slice(-2000)}`);
  await sleep(100);
  if (process.env.FARPLAY_PICARD_KEEP) writeFileSync(process.env.FARPLAY_PICARD_KEEP, readFileSync(`${out}.h264`));
  return { ...JSON.parse(readFileSync(out, 'utf8')), log };
}

test('picture and sound from a card on the Pi come out of the app encoded, in order and steadily', async (t) => {
  const r = await run(t);
  const started = r.events.find(e => e.e === 'capture-started');
  assert.ok(started, `capture didn't start: ${JSON.stringify(r.events)}\n${r.log.slice(-2000)}`);
  assert.deepEqual([started.width, started.height, started.device], [1280, 720, 'Test card (on a Pi)']);
  assert.equal(r.video[0]?.key, true, 'the first picture is a keyframe');
  assert.ok(r.video.every((v, i) => i === 0 || v.pts > r.video[i - 1].pts), 'times only go up');
  const seconds = (r.video.at(-1).at - r.video[0].at) / 1000;
  const fps = r.video.length / seconds;
  const soundSeconds = (r.lastAudio - r.firstAudio) / 1e6;
  t.diagnostic(`${fps.toFixed(1)} pictures a second over ${seconds.toFixed(1)} s, ${r.audio} sound packets`);
  assert.ok(fps > 20, `${fps.toFixed(1)} pictures a second`); // 60 on a quiet Mac; CI machines have no media engine
  assert.ok(r.audio > 50 && Math.abs(r.audio * 0.02 - soundSeconds) < 0.25, `${r.audio} sound packets over ${soundSeconds.toFixed(2)} s`);
});

test('a Pi with another key, or without the service, is named as the problem', async (t) => {
  const [other, none] = await Promise.all([
    run(t, { serviceKey: randomBytes(32).toString('base64url'), seconds: 3 }), run(t, { serviceKey: null, seconds: 3 })]);
  const said = r => r.events.find(e => e.e === 'capture-error');
  assert.equal(said(none)?.code, 'capture-failed');
  assert.match(said(none).message, /service isn't answering/);
  assert.equal(said(other)?.code, 'capture-failed');
  assert.equal(other.video.length + none.video.length, 0);
});
