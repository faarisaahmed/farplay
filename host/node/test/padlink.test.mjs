// Farplay Pad link (src/padlink.mjs): the same bytes as the Pad (pad/test/vectors.json), and the link's behaviour
// against a stand-in Pad on a real localhost UDP socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import { packDatagram, parseDatagram, packState, unpackState, keyId, PadLink, T, cleanViewerPad, BUTTONS } from '../src/padlink.mjs';

const vectors = JSON.parse(readFileSync(new URL('../../../pad/test/vectors.json', import.meta.url), 'utf8'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const bit = name => 1 << BUTTONS.indexOf(name);

test('the Mac builds exactly the datagrams the Pad expects, and refuses what it refuses (shared test vectors)', () => {
  const key = Buffer.from(vectors.keyBase64url, 'base64url');
  assert.equal(keyId(key).toString('hex'), vectors.keyIdHex);
  for (const v of vectors.vectors) {
    const buf = Buffer.from(v.datagramHex, 'hex');
    const d = parseDatagram(key, buf);
    assert.ok(d, `accepts ${v.name}`);
    assert.equal(d.type, v.type);
    assert.ok(packDatagram(key, v.type, v.time, Buffer.from(v.bodyHex, 'hex')).equals(buf), `builds ${v.name} byte for byte`);
  }
  const state = vectors.vectors.find(v => v.typeName === 'state');
  assert.deepEqual(unpackState(Buffer.from(state.bodyHex, 'hex')),
    { buttons: bit('A') | bit('ZR') | bit('LEFT'), lx: 32767, ly: -32767, rx: 0, ry: 1234, release: false });
  for (const r of vectors.reject) {
    const d = parseDatagram(key, Buffer.from(r.datagramHex, 'hex'));
    // A state body of the wrong length passes the datagram check and is refused when it is read (unpackState).
    assert.ok(d === null || (d.type === 3 && unpackState(d.body) === null) || d.type > 4, `refuses ${r.name} (${r.reason})`);
  }
});

test('state bodies: buttons, sticks clamped, release flag', () => {
  const s = unpackState(packState({ buttons: bit('A') | bit('ZR') | bit('LEFT'), lx: 99999, ly: -99999, rx: 0, ry: 1234 }));
  assert.deepEqual(s, { buttons: bit('A') | bit('ZR') | bit('LEFT'), lx: 32767, ly: -32767, rx: 0, ry: 1234, release: false });
  assert.equal(unpackState(packState({ release: true })).release, true);
  assert.equal(unpackState(Buffer.alloc(12)), null);
});

test('a datagram with a wrong key, a changed byte or a short tag is refused', () => {
  const key = Buffer.alloc(32, 7);
  const good = packDatagram(key, T.STATE, Date.now(), packState({ buttons: 1 }));
  assert.ok(parseDatagram(key, good));
  assert.equal(parseDatagram(Buffer.alloc(32, 8), good), null);
  const bad = Buffer.from(good); bad[20] ^= 1;
  assert.equal(parseDatagram(key, bad), null);
  assert.equal(parseDatagram(key, good.subarray(0, good.length - 1)), null);
});

test('viewer messages: only well-formed pad states, unknown buttons dropped', () => {
  assert.deepEqual(cleanViewerPad({ t: 'pad', n: 5, b: 0xffffffff, s: [1, 2, 3, 4] }),
    { n: 5, buttons: (1 << BUTTONS.length) - 1, lx: 1, ly: 2, rx: 3, ry: 4, release: false });
  assert.equal(cleanViewerPad({ t: 'pad', n: -1, b: 0 }), null);
  assert.equal(cleanViewerPad({ t: 'pad', n: 1, b: 1.5 }), null);
  assert.equal(cleanViewerPad({ t: 'k', n: 1, b: 1 }), null);
  assert.deepEqual(cleanViewerPad({ t: 'pad', n: 1, b: 0, s: 'x', r: true }).release, true);
});

// A stand-in Pad: answers find with a status, records the states it gets.
async function fakePad(key) {
  const sock = dgram.createSocket('udp4');
  const got = [];
  await new Promise(r => sock.bind(0, '127.0.0.1', r));
  let last = 0;
  sock.on('message', (buf, rinfo) => {
    const d = parseDatagram(key, buf);
    if (!d) return;
    got.push({ type: d.type, time: d.time, body: d.body });
    if (d.type === T.FIND || d.type === T.COMMAND) {
      const t = Math.max(Date.now(), last + 1); last = t;
      const status = { v: 1, name: 'test-pi', pad: '0.1.0', switch: 'connected', paired: true, error: null };
      sock.send(packDatagram(key, T.STATUS, t, Buffer.from(JSON.stringify(status))), rinfo.port, rinfo.address);
    }
  });
  return { sock, got, port: sock.address().port };
}

test('the link finds the Pad, sends states at once, repeats them, and lets go when the viewer goes quiet', async (t) => {
  const keyB64 = Buffer.alloc(32, 3).toString('base64url');
  const pad = await fakePad(Buffer.from(keyB64, 'base64url'));
  const link = new PadLink({ key: keyB64, port: pad.port, broadcast: '127.0.0.1' });
  t.after(() => { link.close(); pad.sock.close(); });
  for (let i = 0; i < 50 && !link.info().found; i++) await sleep(20);
  assert.deepEqual(link.info(), { set: true, found: true, address: '127.0.0.1', name: 'test-pi', version: '0.1.0', console: 'connected',
    paired: true, error: null });

  link.input({ n: 1, buttons: bit('A'), lx: 0, ly: 0, rx: 0, ry: 0, release: false });
  link.input({ n: 2, buttons: bit('A') | bit('B'), lx: 0, ly: 0, rx: 0, ry: 0, release: false }); // same millisecond, both count
  assert.equal(link.input({ n: 1, buttons: 0, lx: 0, ly: 0, rx: 0, ry: 0, release: false }), false, 'a late, older state is dropped');
  await sleep(250);
  const states = pad.got.filter(d => d.type === T.STATE).map(d => unpackState(d.body));
  assert.equal(states[0].buttons, bit('A'));
  assert.equal(states[1].buttons, bit('A') | bit('B'));
  assert.ok(states.length >= 3, 'repeated while held');
  const times = pad.got.filter(d => d.type === T.STATE).map(d => d.time);
  assert.ok(times.every((x, i) => i === 0 || x > times[i - 1]), 'times only go up');
  await sleep(450);
  const last = unpackState(pad.got.filter(d => d.type === T.STATE).at(-1).body);
  assert.equal(last.release, true, 'let go once the viewer went quiet');
  const n = pad.got.length;
  await sleep(250);
  assert.equal(pad.got.filter(d => d.type === T.STATE).length, pad.got.slice(0, n).filter(d => d.type === T.STATE).length, 'and stopped repeating');
});

test('commands go to the Pad; without a key nothing is sent', async (t) => {
  const keyB64 = Buffer.alloc(32, 4).toString('base64url');
  const pad = await fakePad(Buffer.from(keyB64, 'base64url'));
  const link = new PadLink({ key: keyB64, port: pad.port, broadcast: '127.0.0.1' });
  t.after(() => { link.close(); pad.sock.close(); });
  assert.equal(link.command('pair'), true);
  assert.equal(link.command('self-destruct'), false);
  await sleep(100);
  assert.deepEqual(pad.got.filter(d => d.type === T.COMMAND).map(d => JSON.parse(d.body)), [{ c: 'pair' }]);
  link.setKey(null);
  assert.equal(link.input({ n: 9, buttons: 1, lx: 0, ly: 0, rx: 0, ry: 0 }), false);
  assert.equal(link.command('pair'), false);
  assert.deepEqual(link.info().set, false);
});
