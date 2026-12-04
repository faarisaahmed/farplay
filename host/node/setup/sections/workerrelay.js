// The Worker relay: the owner's own Cloudflare Worker (core/relay/), for strict networks, with no payment details needed
// (host/node/src/wsrelay.mjs). Farplay checks the address really is a Farplay relay, and claims it, before saving.
import { $, setText, show, say, busy } from '../lib/dom.js';
import { confirmInline } from '../lib/confirm.js';
import { dateOnly } from '../lib/time.js';

export function workerRelay(ctx) {
  const url = $('workerRelayUrl');
  const error = $('workerRelayError');
  const ok = $('workerRelayOk');

  url.addEventListener('input', () => say(error, ''));

  $('workerRelayForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    say(ok, '');
    if (!url.value.trim()) {
      say(error, 'Paste the address Wrangler gave you.');
      url.focus();
      return;
    }
    const done = await busy($('workerRelaySaveBtn'), error, () => ctx.post('workerRelaySet', { url: url.value.trim() }));
    if (!done) return;
    url.value = '';
    say(ok, 'Checked and saved. Players stuck behind strict Wi-Fi will go through it.');
  });

  $('workerRelayRemoveBtn').addEventListener('click', (e) => {
    confirmInline(e.currentTarget, {
      text: 'Forget the Worker? Players on strict Wi-Fi may be stuck.',
      yes: 'Remove', danger: true,
      onYes: async () => { await ctx.post('workerRelayRemove'); say(ok, ''); },
    });
  });

  function render(st) {
    const r = st.workerRelay ?? { set: false };
    setText($('workerRelayStatus'), !r.set ? 'Off'
      : r.working === false ? `On (${r.url}), but it failed its last check: ${r.error}`
        : `On: ${r.url}${r.setAt ? `, since ${dateOnly(r.setAt)}` : ''}`);
    setText($('workerRelaySaveBtn'), r.set ? 'Check and swap in' : 'Check and save');
    show($('workerRelayRemoveHost'), !!r.set);
  }

  return { render };
}
