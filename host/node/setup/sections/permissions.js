// Step 1: the capture card. macOS treats it as a camera and a microphone, so it needs those two permissions (Farplay
// can't switch them on itself: the buttons ask the app to show macOS's prompt, or the right page of System Settings),
// and the owner may pick which card and which sound input when there is more than one.
import { $, setText, show, busy } from '../lib/dom.js';

const ROWS = { camera: 'permCamera', microphone: 'permMicrophone' };

export function permissions(ctx) {
  const error = $('permError');
  for (const [which, id] of Object.entries(ROWS)) {
    const row = $(id);
    const button = row.querySelector('[data-open]');
    button.addEventListener('click', () => busy(button, error, async () => {
      await ctx.post('requestPermission', { which });
      row.dataset.asked = 'true';
    }));
    const reset = row.querySelector('[data-reset]');
    reset.addEventListener('click', () => busy(reset, error, () => ctx.post('resetPermission', { which })));
    const relaunch = row.querySelector('[data-relaunch]');
    relaunch.addEventListener('click', () => busy(relaunch, error, async () => {
      await ctx.post('relaunch');
      setText(error, '');
    }));
  }

  // The two pickers save at once; while a save is on its way, a render doesn't undo the choice.
  const pending = new Set();
  const pick = (el, key) => el.addEventListener('change', async () => {
    const before = ctx.state?.settings?.[key] ?? '';
    pending.add(key);
    try { await ctx.post('updateSettings', { patch: { [key]: el.value } }); setText(error, ''); }
    catch (e) { el.value = before; setText(error, e.message); show(error, true); }
    finally { pending.delete(key); }
  });
  pick($('cardPick'), 'captureDevice');
  pick($('soundPick'), 'audioDevice');

  function fill(select, list, chosen, key) {
    const want = list.map(d => [d.id, d.card ? `${d.name}` : `${d.name} (not a capture card)`]);
    const shown = [...select.options].slice(1).map(o => `${o.value}\t${o.textContent}`).join('\n');
    if (shown !== want.map(w => w.join('\t')).join('\n')) {
      select.replaceChildren(select.options[0], ...want.map(([id, name]) => new Option(name, id)));
    }
    if (!pending.has(key)) select.value = list.some(d => d.id === chosen) ? chosen : '';
  }

  return {
    render(st) {
      const p = st.permissions ?? {};
      for (const [which, id] of Object.entries(ROWS)) {
        const row = $(id);
        const ok = p[which] === true;
        const status = row.querySelector('[data-status]');
        setText(status, ok ? '✓ Allowed' : 'Not allowed yet');
        status.dataset.ok = String(ok);
        show(row.querySelector('[data-hint]'), !ok);
        show(row.querySelector('[data-stuck]'), !ok);
        show(row.querySelector('[data-open]'), !ok);
      }
      const inputs = st.inputs ?? { video: [], audio: [] };
      const s = st.settings ?? {};
      fill($('cardPick'), inputs.video ?? [], s.captureDevice ?? '', 'captureDevice');
      fill($('soundPick'), inputs.audio ?? [], s.audioDevice ?? '', 'audioDevice');
      const chosen = (inputs.video ?? []).find(d => (s.captureDevice ? d.id === s.captureDevice : d.card));
      const card = !!chosen;
      let text;
      if (st.capture?.device) text = `Streaming from ${st.capture.device} at ${st.capture.width}×${st.capture.height}, ${st.capture.fps} fps.`;
      else if (chosen) text = `${chosen.name} is ready.`;
      else if ((inputs.video ?? []).length) text = 'No capture card found. If yours is plugged in, choose it below.';
      else text = 'No capture card found. Plug it into this Mac.';
      setText($('cardText'), text);
      const status = $('cardStatus');
      setText(status, card ? '✓ Found' : 'Not found');
      status.dataset.ok = String(card);
      const done = p.camera === true && p.microphone === true && card;
      const num = $('numPerm');
      num.dataset.done = String(done);
      setText(num, done ? '✓' : '1');
    },
  };
}
