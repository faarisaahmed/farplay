// Demo mode, for trying the game screen without a Mac: connect.html?demo=1, only when served from localhost/127.0.0.1
// (ui/env.js). A canvas draws a moving test picture that stands in for the capture card, with a little controller on
// it that lights up with whatever the page sends, and every message to the Mac is listed on the page. Nothing touches
// the network.
//   ?pad=ready|unpaired|pairing|missing|unset|error   the Pi's state (default ready)
//   ?guest=1  watch only     ?error=no-capture-card|no-camera-permission|capture-failed     ?slow=1  a slow link
//   ?sound=blocked  as if the browser wouldn't start the sound     ?touch=1  touch controls on     ?log=0  no message list
import { Viewer } from '../viewer/viewer.js';
import { BUTTON } from '../viewer/pad.js';

const PADS = {
  ready: { set: true, found: true, address: '192.168.1.42', name: 'farplay-pad', version: '0.1.0', console: 'connected', paired: true, error: null },
  unpaired: { set: true, found: true, address: '192.168.1.42', name: 'farplay-pad', version: '0.1.0', console: 'unpaired', paired: false, error: null },
  pairing: { set: true, found: true, address: '192.168.1.42', name: 'farplay-pad', version: '0.1.0', console: 'pairing', paired: false, error: null },
  missing: { set: true, found: false, address: null, name: null, version: null, console: null, paired: false, error: null },
  unset: { set: false, found: false, address: null, name: null, version: null, console: null, paired: false, error: null },
  error: { set: true, found: true, address: '192.168.1.42', name: 'farplay-pad', version: '0.1.0', console: 'error', paired: true, error: 'Bluetooth is off' },
};

export function startDemo(app) {
  const params = app.env.params;
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext('2d');
  let pad = { b: 0, s: [0, 0, 0, 0] }; // the last controller state the "Mac" got
  let padInfo = { ...(PADS[params.get('pad')] ?? PADS.ready) };
  let volume = 1;
  const capErr = params.get('error');
  let player = { x: 640, y: 470 };

  const draw = now => {
    const w = canvas.width, h = canvas.height, t = now / 1000;
    if (capErr) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, w, h);
      requestAnimationFrame(draw);
      return;
    }
    // A test card: a grey ramp, the two signal colours, a grid, and clouds of bars drifting so a frozen picture shows.
    ctx.fillStyle = '#2a2b30';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(255,255,255,.07)';
    ctx.lineWidth = 1;
    for (let x = 0; x <= w; x += 40) { ctx.beginPath(); ctx.moveTo(x + .5, 0); ctx.lineTo(x + .5, h); ctx.stroke(); }
    for (let y = 0; y <= h; y += 40) { ctx.beginPath(); ctx.moveTo(0, y + .5); ctx.lineTo(w, y + .5); ctx.stroke(); }
    const bars = ['#efefeb', '#c9cac6', '#a3a5a9', '#7c7f86', '#2f62e8', '#e1403a', '#55585f', '#17181b'];
    bars.forEach((c, i) => { ctx.fillStyle = c; ctx.fillRect(i * (w / bars.length), h - 150, w / bars.length + 1, 70); });
    ctx.fillStyle = '#17181b';
    ctx.fillRect(0, h - 80, w, 80);
    const sweep = (t * 220) % (w + 200) - 100;
    ctx.fillStyle = 'rgba(47,98,232,.35)';
    ctx.fillRect(sweep, 0, 60, h - 150);
    ctx.fillStyle = 'rgba(225,64,58,.25)';
    ctx.fillRect(w - sweep - 60, 0, 30, h - 150);
    // The player: moved by the left stick, so input can be checked by eye.
    player.x = Math.max(40, Math.min(w - 40, player.x + (pad.s[0] / 32767) * 9));
    player.y = Math.max(60, Math.min(h - 60, player.y - (pad.s[1] / 32767) * 9));
    const jump = pad.b & (1 << BUTTON.A) || pad.b & (1 << BUTTON.B) ? 40 : 0;
    ctx.fillStyle = '#efefeb';
    ctx.fillRect(player.x - 30, player.y - jump - 30 + Math.sin(t * 4) * 4, 60, 60);
    ctx.fillStyle = '#17181b';
    ctx.beginPath(); ctx.arc(player.x + 10 + (pad.s[2] / 32767) * 8, player.y - jump - 8 - (pad.s[3] / 32767) * 8, 7, 0, Math.PI * 2); ctx.fill();
    // Title and clock.
    ctx.fillStyle = '#17181b';
    ctx.fillRect(40, 36, 440, 96);
    ctx.fillStyle = '#e1403a';
    ctx.fillRect(40, 36, 8, 96);
    ctx.fillStyle = '#fff';
    ctx.font = '900 40px system-ui, sans-serif';
    ctx.fillText('Farplay demo', 66, 86);
    ctx.font = '500 22px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,.75)';
    ctx.font = '600 20px ui-monospace, Menlo, monospace';
    ctx.fillText(`TEST SIGNAL · ${new Date().toLocaleTimeString()}`, 66, 116);
    drawController(ctx, w - 330, h - 330, pad);
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);

  const stream = canvas.captureStream(30);
  const list = document.getElementById('demoList');
  const messages = [];
  app.demoMessages = messages;
  const log = (channel, m) => {
    messages.push({ channel, ...m });
    if (m.t === 'pad') pad = { b: m.b, s: m.s };
    // Controller states come many times a second: show only the latest one, at the top.
    let li = m.t === 'pad' && !m.r ? list.querySelector('li.pad') : null;
    if (!li) {
      li = document.createElement('li');
      if (m.t === 'pad' && !m.r) li.className = 'pad';
      list.prepend(li);
    }
    li.textContent = `${channel}: ${JSON.stringify(m)}`;
    while (list.children.length > 40) list.lastChild.remove();
  };

  const guest = params.get('guest') === '1';
  const ready = {
    t: 'ready', name: 'demo-mac-0000', quality: 'balanced', audio: params.get('sound') === 'blocked', volume,
    ...(guest ? { guest: true } : { pad: padInfo }),
  };
  const session = {
    stream,
    caps: params.get('pad') === 'none' ? ['view', 'volume'] : ['pad', 'view', 'volume'],
    via: 'webrtc',
    onmessage: () => {},
    onstream: () => {},
    onlink: () => {},
    send(m) {
      log('control', m);
      if (m.t === 'ping') setTimeout(() => this.onmessage({ t: 'pong', n: m.n, ts: m.ts }), 12);
      if (m.t === 'volume' && Number.isFinite(m.v)) volume = Math.min(1.5, Math.max(0, m.v));
      if (m.t === 'pad-pair' && padInfo.found) {
        // As a Pi does: pairing while the Switch shows Change Grip/Order, then connected.
        padInfo = { ...padInfo, console: 'pairing' };
        setTimeout(() => this.onmessage({ t: 'status', pad: { ...padInfo } }), 200);
        setTimeout(() => { padInfo = { ...padInfo, console: 'connected', paired: true }; this.onmessage({ t: 'status', pad: { ...padInfo } }); }, 2500);
      }
    },
    sendInput(m) { log('input', m); if (m.t === 'pad') pad = { b: m.b, s: m.s }; },
    sendPointer(m) { log('pointer', m); },
    async getStats() { return new Map(); },
    close() {},
  };

  document.getElementById('app').hidden = true;
  document.getElementById('demoLog').hidden = params.get('log') === '0';
  const viewer = new Viewer({
    root: document.getElementById('viewer'), session, hi: { name: ready.name }, ready, prefs: app.prefs, env: app.env,
    apple: app.apple, touchFirst: app.touchFirst || params.get('touch') === '1', log: app.log,
    onLeave: () => viewer.ended({ title: 'Disconnected', body: 'This was the demo. Reload the page to start it again.' }, { canReconnect: false }),
    onReconnect: () => location.reload(),
    onHome: () => location.reload(),
  });
  app.viewer = viewer;
  app.demoSession = session;
  viewer.mount();
  if (params.get('sound') === 'blocked') viewer.soundBlocked();
  // The Mac's regular status note.
  const status = () => session.onmessage({
    t: 'status', link: params.get('slow') === '1' ? 'slow' : 'good', kbps: 9200, fps: capErr ? 0 : 60, width: 1920, height: 1080,
    ...(guest ? {} : { pad: { ...padInfo } }), volume,
  });
  setTimeout(status, 300);
  setInterval(status, 2000);
  if (capErr) setTimeout(() => session.onmessage({ t: 'error', code: capErr, message: 'demo' }), 400);
}

// A small controller drawn on the test picture: what the Mac got, lit up.
function drawController(ctx, x, y, pad) {
  const on = name => !!(pad.b & (1 << BUTTON[name]));
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = 'rgba(23,24,27,.85)';
  ctx.fillRect(0, 0, 290, 150);
  const lit = '#e1403a', off = 'rgba(255,255,255,.28)';
  const circle = (cx, cy, r, name) => { ctx.fillStyle = on(name) ? lit : off; ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill(); };
  const stick = (cx, cy, sx, sy, name) => {
    ctx.strokeStyle = off; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(cx, cy, 24, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = on(name) || sx || sy ? lit : '#fff';
    ctx.beginPath(); ctx.arc(cx + (sx / 32767) * 16, cy - (sy / 32767) * 16, 11, 0, Math.PI * 2); ctx.fill();
  };
  stick(62, 58, pad.s[0], pad.s[1], 'LSTICK');
  stick(190, 108, pad.s[2], pad.s[3], 'RSTICK');
  for (const [name, dx, dy] of [['UP', 0, -16], ['DOWN', 0, 16], ['LEFT', -16, 0], ['RIGHT', 16, 0]]) {
    ctx.fillStyle = on(name) ? lit : off;
    ctx.fillRect(100 + dx - 7, 108 + dy - 7, 14, 14);
  }
  circle(240, 36, 11, 'X'); circle(262, 58, 11, 'A'); circle(240, 80, 11, 'B'); circle(218, 58, 11, 'Y');
  for (const [name, bx] of [['ZL', 20], ['L', 62], ['R', 196], ['ZR', 238]]) {
    ctx.fillStyle = on(name) ? lit : off;
    ctx.beginPath(); ctx.roundRect(bx, -16, 34, 12, 6); ctx.fill();
  }
  circle(120, 30, 7, 'MINUS'); circle(170, 30, 7, 'PLUS'); circle(132, 58, 7, 'CAPTURE'); circle(158, 58, 7, 'HOME');
  ctx.restore();
}
