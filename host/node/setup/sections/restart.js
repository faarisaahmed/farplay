// "Restart Farplay to finish updating": shown when the Farplay.app on disk is a different version from the Farplay running
// (an update that replaced the files but couldn't restart Farplay). Until it restarts, the old Farplay keeps running on
// files that are gone, and macOS may not let it show the screen.
import { $, setText, show, busy } from '../lib/dom.js';

const AUTO_MINUTES = (ms) => Math.max(1, Math.round((Number(ms) || 120000) / 60000));

export function restart(ctx) {
  const status = $('restartStatus');
  const error = $('restartError');

  $('restartBtn').addEventListener('click', async (e) => {
    const button = e.currentTarget;
    const ok = await busy(button, error, async () => { await ctx.post('relaunch'); return true; });
    if (!ok) return;
    button.disabled = true; // once is enough
    setText(status, 'Back in a moment. This tab won\'t follow, so open Setup again once the menu bar icon returns.');
  });

  return {
    render(st) {
      const r = st?.restart;
      show($('restartNote'), !!r);
      if (!r) return;
      setText($('restartVersion'), r.version ?? '');
      const minutes = AUTO_MINUTES(r.autoAfterMs);
      setText($('restartDetail'), r.sameSigner === false
        ? `Farplay ${r.running ?? ''} is what's running. The new copy has a different signature, so after the restart ` +
          'macOS asks for Camera and Microphone again: do it while you\'re sitting at this Mac.'
        : `Farplay ${r.running ?? ''} is what's running, and it may not reach the capture card. No need to wait ` +
          `around: it does this by itself once nobody has played for ${minutes === 1 ? 'a minute' : `${minutes} minutes`}.`);
    },
  };
}
