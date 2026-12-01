// Step 2: Farplay Pad, the Raspberry Pi that presses the Switch's buttons (docs/PAD-PROTOCOL.md). Setup makes the
// install command (with a fresh key), shows whether the Pi answers and what it says about the Switch, and asks it to
// pair or forget the Switch.
import { $, setText, show, busy } from '../lib/dom.js';
import { confirmInline } from '../lib/confirm.js';

const CONSOLE_TEXT = {
  connected: 'Connected to your Switch.',
  connecting: 'Looking for your Switch… (is it awake, and in range of the Pi?)',
  pairing: 'Pairing: on the Switch, open Controllers › Change Grip/Order.',
  unpaired: 'Not paired with a Switch yet: do step 3.',
  error: 'Something is wrong on the Pi.',
  unknown: 'Running.',
};

export function padStatusText(pad) {
  if (!pad?.set) return { ok: false, title: 'Farplay Pad', text: 'Not set up yet: make the command, then run it on your Pi.', status: 'Not set up' };
  if (!pad.found) {
    return { ok: false, title: 'Farplay Pad', text: 'Waiting for your Pi. Run the command on it, and make sure it is on the same Wi-Fi as this Mac.', status: 'Not found' };
  }
  const name = pad.name ? `${pad.name}${pad.address ? ` (${pad.address})` : ''}` : pad.address ?? 'Your Pi';
  const text = pad.console === 'error' && pad.error ? `${CONSOLE_TEXT.error} ${pad.error}` : CONSOLE_TEXT[pad.console] ?? CONSOLE_TEXT.unknown;
  return { ok: pad.console === 'connected', title: name, text, status: pad.console === 'connected' ? '✓ Ready' : 'Found' };
}

export function pad(ctx) {
  const error = $('padError');
  let command = null;

  const make = $('padMakeBtn');
  const makeCommand = async () => {
    const r = await ctx.post('padSetup');
    command = r?.command ?? null;
    render(ctx.state);
  };
  make.addEventListener('click', () => {
    if (!ctx.state?.pad?.set) return busy(make, error, makeCommand);
    confirmInline(make, { text: 'The Pi set up with the old command stops working until you run the new one on it.',
      yes: 'Make a new command', onYes: makeCommand });
  });
  const copy = $('padCopyBtn');
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('padCmd').textContent); setText(copy, 'Copied'); setTimeout(() => setText(copy, 'Copy'), 1500); }
    catch { getSelection()?.selectAllChildren($('padCmd')); }
  });
  const pair = $('padPairBtn');
  pair.addEventListener('click', () => busy(pair, error, () => ctx.post('padPair')));
  const forget = $('padForgetBtn');
  forget.addEventListener('click', () => busy(forget, error, () => ctx.post('padForget')));
  const remove = $('padRemoveBtn');
  remove.addEventListener('click', () => confirmInline(remove, {
    text: 'Farplay stops sending the Pi button presses. To use it again, make a new command and run it on the Pi.',
    yes: 'Remove the Pi', danger: true, onYes: async () => { await ctx.post('padRemove'); command = null; },
  }));

  async function loadCommand(st) {
    if (!st?.pad?.set || command) return;
    try { command = (await ctx.post('padCommand'))?.command ?? null; render(ctx.state); } catch {}
  }

  function render(st) {
    if (!st) return;
    const p = st.pad ?? {};
    if (!p.set) command = null;
    else loadCommand(st);
    show($('padCmdBox'), !!command);
    setText($('padCmd'), command ?? '');
    setText(make, p.set ? 'Make a new Pi command' : 'Make the Pi command');
    make.classList.toggle('primary', !p.set);
    pair.disabled = !p.found;
    const s = padStatusText(p);
    setText($('padTitle'), s.title);
    setText($('padText'), s.text);
    const status = $('padStatus');
    setText(status, s.status);
    status.dataset.ok = String(s.ok);
    const done = !!p.set && !!p.found && !!p.paired;
    const num = $('numPad');
    num.dataset.done = String(done);
    setText(num, done ? '✓' : '2');
  }

  return { render };
}
