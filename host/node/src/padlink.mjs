// The link to Farplay Pad: the Raspberry Pi that presses the buttons on the console (docs/PAD-PROTOCOL.md).
// The viewer's controller state comes in over the session's unordered channel; this sends it on to the Pad over UDP
// on the home network, authenticated with the pad key, and keeps the Pad alive with repeats. It finds the Pad by
// broadcasting `find`, remembers where it answered from, and reports the Pad's status for Setup and the viewer.
import dgram from 'node:dgram';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const PAD_PORT = 47811;
export const T = { FIND: 1, STATUS: 2, STATE: 3, COMMAND: 4 };
const MAGIC = Buffer.from('FPAD');
const HEADER = 18;
const TAG = 16;
const FRESH_MS = 5000;
// While the Pad isn't known, ask on the broadcast address this often; once known, the same `find` keeps it alive.
const FIND_EVERY_MS = 2000;
// A Pad that hasn't answered for this long is gone (switched off, moved network).
const LOST_AFTER_MS = 6000;
// While someone plays, the last state goes again this often (the Pad lets go of everything after 500 ms of nothing).
const REPEAT_MS = 100;
// A viewer that has sent nothing for this long has gone quiet: let go of everything once, and stop repeating.
const VIEWER_QUIET_MS = 400;

export const BUTTONS = ['A', 'B', 'X', 'Y', 'L', 'R', 'ZL', 'ZR', 'MINUS', 'PLUS', 'HOME', 'CAPTURE', 'LS', 'RS', 'UP', 'DOWN', 'LEFT', 'RIGHT'];
export const BUTTON_MASK = (1 << BUTTONS.length) - 1;

export const keyId = key => createHash('sha256').update(key).digest().subarray(0, 4);
export const newPadKey = () => randomBytes(32).toString('base64url');

export function packState({ buttons = 0, lx = 0, ly = 0, rx = 0, ry = 0, release = false }) {
  const b = Buffer.alloc(13);
  b.writeUInt32BE((buttons & BUTTON_MASK) >>> 0, 0);
  b.writeInt16BE(clampStick(lx), 4);
  b.writeInt16BE(clampStick(ly), 6);
  b.writeInt16BE(clampStick(rx), 8);
  b.writeInt16BE(clampStick(ry), 10);
  b[12] = release ? 1 : 0;
  return b;
}

export function unpackState(b) {
  if (!b || b.length !== 13) return null;
  return { buttons: b.readUInt32BE(0) & BUTTON_MASK, lx: b.readInt16BE(4), ly: b.readInt16BE(6), rx: b.readInt16BE(8),
    ry: b.readInt16BE(10), release: (b[12] & 1) === 1 };
}

const clampStick = v => (Number.isFinite(v) ? Math.max(-32767, Math.min(32767, Math.round(v))) : 0);

// One datagram: magic, version, type, keyId, time (ms), body, then the first 16 bytes of HMAC-SHA256 over the rest.
export function packDatagram(key, type, timeMs, body = Buffer.alloc(0)) {
  const head = Buffer.alloc(HEADER);
  MAGIC.copy(head, 0);
  head[4] = 1;
  head[5] = type;
  keyId(key).copy(head, 6);
  head.writeBigUInt64BE(BigInt(Math.floor(timeMs)), 10);
  const msg = Buffer.concat([head, body]);
  return Buffer.concat([msg, createHmac('sha256', key).update(msg).digest().subarray(0, TAG)]);
}

// Checks a datagram (magic, version, our keyId, tag) and returns {type, time, body}, or null for anything else.
export function parseDatagram(key, buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER + TAG || buf.length > 2048) return null;
  if (!buf.subarray(0, 4).equals(MAGIC) || buf[4] !== 1) return null;
  if (!buf.subarray(6, 10).equals(keyId(key))) return null;
  const msg = buf.subarray(0, buf.length - TAG);
  const tag = createHmac('sha256', key).update(msg).digest().subarray(0, TAG);
  if (!timingSafeEqual(tag, buf.subarray(buf.length - TAG))) return null;
  return { type: buf[5], time: Number(buf.readBigUInt64BE(10)), body: buf.subarray(HEADER, buf.length - TAG) };
}

// What a viewer sends on the unordered channel: {t:'pad', n, b, s:[lx,ly,rx,ry], r?}. Returns a clean state, or null.
export function cleanViewerPad(msg) {
  if (!msg || msg.t !== 'pad' || !Number.isInteger(msg.n) || msg.n < 0 || msg.n > 0xffff) return null;
  if (!Number.isInteger(msg.b) || msg.b < 0 || msg.b > 0xffffffff) return null;
  const s = Array.isArray(msg.s) && msg.s.length === 4 && msg.s.every(Number.isFinite) ? msg.s : [0, 0, 0, 0];
  return { n: msg.n, buttons: msg.b & BUTTON_MASK, lx: clampStick(s[0]), ly: clampStick(s[1]), rx: clampStick(s[2]),
    ry: clampStick(s[3]), release: msg.r === true };
}

// Sequence numbers wrap at 65536: `a` is newer than `b` if it is up to half the range ahead.
const newer = (a, b) => b == null || ((a - b) & 0xffff) !== 0 && ((a - b) & 0xffff) < 0x8000;

export class PadLink {
  // key: the pad key (base64url) or null when no Pad is set up. send/bind are for tests.
  constructor({ key = null, log, now = () => Date.now(), port = PAD_PORT, broadcast = '255.255.255.255', socketFactory = null } = {}) {
    Object.assign(this, { log, now, port, broadcast });
    this.socketFactory = socketFactory ?? (() => dgram.createSocket({ type: 'udp4', reuseAddr: true }));
    this.key = null;
    this.peer = null;            // {address, port} the Pad last answered from
    this.status = null;          // the Pad's last status JSON
    this.lastHeardAt = 0;
    this.lastStatusTime = 0;
    this.card = null;            // the capture card on the Pi: {name, guess, port, address, pi}; kept while the Pi is quiet
    this.state = null;           // the last state from the viewer
    this.lastViewerAt = 0;
    this.lastSeq = null;
    this.sent = 0;
    this.lastSent = {};
    this.listeners = new Set();
    this.echo = [];              // tests: states sent, newest last
    this.setKey(key);
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _changed() { for (const fn of [...this.listeners]) { try { fn(); } catch {} } }

  setKey(key) {
    const k = typeof key === 'string' && key ? Buffer.from(key, 'base64url') : null;
    this.key = k && k.length === 32 ? k : null;
    this.peer = null;
    this.status = null;
    this.card = null;
    this.lastStatusTime = 0;
    if (this.key) this._open(); else this._close();
    this._changed();
  }

  // For Setup: is a Pad set up, has it answered, and what does it say about the console.
  info() {
    const fresh = this.peer && this.now() - this.lastHeardAt < LOST_AFTER_MS;
    return {
      set: !!this.key,
      found: !!fresh,
      address: fresh ? this.peer.address : null,
      name: fresh ? this.status?.name ?? null : null,
      version: fresh ? this.status?.pad ?? null : null,
      console: fresh ? this.status?.switch ?? 'unknown' : null,
      paired: fresh ? !!this.status?.paired : false,
      error: fresh ? this.status?.error ?? null : null,
    };
  }

  // For Setup: the capture card plugged into the Pi, while the Pi is answering. (this.card outlives a few lost
  // datagrams, so a hiccup never moves a running picture to another card.)
  cardInfo() { return this.card && this.info().found ? { ...this.card } : null; }

  // A viewer's controller state (already cleaned): sent at once if it is new, and repeated until the viewer goes quiet.
  input(state) {
    if (!this.key) return false;
    if (!newer(state.n, this.lastSeq) && this.now() - this.lastViewerAt < 1000) return false; // late, out of order
    this.lastSeq = state.n;
    this.lastViewerAt = this.now();
    const changed = !this.state || ['buttons', 'lx', 'ly', 'rx', 'ry', 'release'].some(k => this.state[k] !== state[k]);
    this.state = state;
    if (changed || state.release) this._sendState(state);
    this._repeat();
    return true;
  }

  // Let go of everything now (the viewer left, the session ended).
  release() {
    if (this.state && !this.state.release) this._sendState({ buttons: 0, lx: 0, ly: 0, rx: 0, ry: 0, release: true });
    this.state = null;
    this.lastSeq = null;
    clearInterval(this.repeatTimer);
    this.repeatTimer = null;
  }

  // Ask the Pad to pair with the console (it must be on the Change Grip/Order screen) or to forget it.
  command(c) {
    if (!this.key || !['pair', 'forget'].includes(c)) return false;
    this._sendTo(this.peer, T.COMMAND, Buffer.from(JSON.stringify({ c })));
    return true;
  }

  _repeat() {
    if (this.repeatTimer) return;
    this.repeatTimer = setInterval(() => {
      if (!this.state) return;
      if (this.now() - this.lastViewerAt > VIEWER_QUIET_MS) { this.release(); return; }
      this._sendState(this.state);
    }, REPEAT_MS);
    this.repeatTimer.unref?.();
  }

  _sendState(s) {
    this.sent++;
    this.echo.push({ buttons: s.buttons, lx: s.lx, ly: s.ly, rx: s.rx, ry: s.ry, release: !!s.release, at: this.now() });
    if (this.echo.length > 200) this.echo.splice(0, this.echo.length - 200);
    this._sendTo(this.peer, T.STATE, packState(s));
  }

  _sendTo(peer, type, body) {
    if (!this.socket || !this.key) return;
    // Times must go up strictly for each type (the Pad drops a repeat of the last one as a replay), so two sent in
    // the same millisecond are a millisecond apart.
    this.lastSent ??= {};
    const t = Math.max(this.now(), (this.lastSent[type] ?? 0) + 1);
    this.lastSent[type] = t;
    const d = packDatagram(this.key, type, t, body);
    const to = peer ?? { address: this.broadcast, port: this.port };
    try { this.socket.send(d, to.port, to.address, () => {}); } catch (e) { this.log?.debug?.(`pad: send failed: ${e.message}`); }
  }

  _open() {
    if (this.socket) return;
    const s = this.socketFactory();
    this.socket = s;
    s.on('error', e => this.log?.warn?.(`pad: ${e.message}`));
    s.on('message', (buf, rinfo) => this._message(buf, rinfo));
    try {
      s.bind?.(0, () => { try { s.setBroadcast?.(true); } catch {} this._find(); });
    } catch (e) {
      this.log?.warn?.(`pad: could not open a socket: ${e.message}`);
    }
    this.findTimer = setInterval(() => this._find(), FIND_EVERY_MS);
    this.findTimer.unref?.();
  }

  _close() {
    clearInterval(this.findTimer);
    clearInterval(this.repeatTimer);
    this.findTimer = this.repeatTimer = null;
    try { this.socket?.close(); } catch {}
    this.socket = null;
  }

  _find() {
    const lost = this.peer && this.now() - this.lastHeardAt > LOST_AFTER_MS;
    if (lost) {
      this.log?.info?.(`pad: ${this.status?.name ?? 'the Pad'} stopped answering`);
      this.peer = null;
      this.status = null;
      this._changed();
    }
    this._sendTo(this.peer, T.FIND, Buffer.alloc(0));
  }

  _message(buf, rinfo) {
    if (!this.key) return;
    const d = parseDatagram(this.key, buf);
    if (!d || d.type !== T.STATUS) return;
    const now = this.now();
    if (Math.abs(d.time - now) > FRESH_MS || d.time <= this.lastStatusTime) return;
    let status;
    try { status = JSON.parse(d.body.toString('utf8')); } catch { return; }
    if (!status || typeof status !== 'object') return;
    this.lastStatusTime = d.time;
    const first = !this.peer;
    const before = JSON.stringify(this.status);
    this.peer = { address: rinfo.address, port: rinfo.port };
    this.lastHeardAt = now;
    this.status = {
      name: typeof status.name === 'string' ? status.name.slice(0, 64) : null,
      pad: typeof status.pad === 'string' ? status.pad.slice(0, 20) : null,
      switch: ['connected', 'connecting', 'pairing', 'unpaired', 'error'].includes(status.switch) ? status.switch : 'unknown',
      paired: status.paired === true,
      error: typeof status.error === 'string' ? status.error.slice(0, 200) : null,
    };
    const c = status.card;
    const card = c && typeof c === 'object' && typeof c.name === 'string' && Number.isInteger(c.port) && c.port > 0 && c.port < 65536
      ? { name: c.name.slice(0, 64), guess: c.guess === true, port: c.port, address: rinfo.address, pi: this.status.name } : null;
    const cardChanged = JSON.stringify(card) !== JSON.stringify(this.card);
    this.card = card;
    if (first) this.log?.info?.(`pad: found ${this.status.name ?? 'a Pad'} at ${rinfo.address}`);
    if (first || cardChanged || JSON.stringify(this.status) !== before) this._changed();
  }

  close() { this.release(); this._close(); }
}
