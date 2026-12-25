// The optional relay for school or office Wi-Fi: the owner's own Cloudflare TURN key (host/node/src/relay.mjs).
// Farplay checks the key with Cloudflare before saving it, so a typo is caught here, not on the train.
import { $, setText, show, say, busy } from '../lib/dom.js';
import { confirmInline } from '../lib/confirm.js';
import { dateOnly } from '../lib/time.js';

export function relay(ctx) {
  const keyId = $('relayKeyId');
  const token = $('relayToken');
  const error = $('relayError');
  const ok = $('relayOk');

  for (const f of [keyId, token]) f.addEventListener('input', () => say(error, ''));

  $('relayForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    say(ok, '');
    if (!keyId.value.trim() || !token.value.trim()) {
      say(error, 'One of the two is still empty.');
      (keyId.value.trim() ? token : keyId).focus();
      return;
    }
    const done = await busy($('relaySaveBtn'), error,
      () => ctx.post('relaySet', { keyId: keyId.value.trim(), apiToken: token.value.trim() }));
    if (!done) return;
    keyId.value = '';
    token.value = '';
    say(ok, 'It works, and it\'s saved. Farplay takes this route when the straight one is blocked.');
  });

  $('relayRemoveBtn').addEventListener('click', (e) => {
    confirmInline(e.currentTarget, {
      text: 'Delete the TURN values? Players on strict Wi-Fi will be stuck.',
      yes: 'Remove', danger: true,
      onYes: async () => { await ctx.post('relayRemove'); say(ok, ''); },
    });
  });

  function render(st) {
    const r = st.relay ?? { set: false };
    setText($('relayStatus'), !r.set ? 'Off'
      : r.working === false ? `On, but it failed its last check: ${r.error}`
        : `On${r.setAt ? ` on ${dateOnly(r.setAt)}` : ''}`);
    setText($('relaySaveBtn'), r.set ? 'Test and swap in' : 'Test and save');
    show($('relayRemoveHost'), !!r.set);
  }

  return { render };
}
