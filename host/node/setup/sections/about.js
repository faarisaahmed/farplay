// About: version and updates, links, and the big switches: a new name (made up, or chosen), Start over and Uninstall.
import { $, setText, show, say, busy } from '../lib/dom.js';
import { confirmInline } from '../lib/confirm.js';
import { normalizeMacName, CUSTOM_MAC_NAME_RE } from '../lib/names.js';

const RELEASES = 'https://github.com/faarisaahmed/farplay/releases';
const safeReleaseUrl = (url) => (typeof url === 'string' && url.startsWith(`${RELEASES}/`) ? url : RELEASES);

export function about(ctx) {
  const status = $('updateStatus');
  const error = $('aboutError');

  $('checkUpdatesBtn').addEventListener('click', async (e) => {
    setText(status, 'Checking…');
    const r = await busy(e.currentTarget, error, async () => ({ update: await ctx.post('checkForUpdates') }));
    if (!r) { setText(status, ''); return; }
    // Farplay answers "no update" when it couldn't reach GitHub too, so don't promise "latest" while it's offline.
    const servers = Array.isArray(ctx.state?.rendezvous) ? ctx.state.rendezvous : [];
    const offline = servers.length > 0 && !servers.some(s => s.connected);
    setText(status, r.update ? '' : offline ? 'No internet on this Mac, so no way to check.'
      : 'Up to date.');
  });

  $('installUpdateBtn').addEventListener('click', async (e) => {
    const button = e.currentTarget;
    const r = await busy(button, error, async () => { await ctx.post('installUpdate'); return true; });
    if (!r) return;
    button.disabled = true; // once is enough: Farplay is about to restart
    setText(status, 'Updating. Farplay quits and comes back on its own within a couple of minutes; reopen Setup ' +
      'from the menu bar then. If it stalls, a Restart now button shows up at the top here.');
  });

  $('renameMacBtn').addEventListener('click', (e) => {
    const hasBackup = ctx.state?.backup?.set === true;
    confirmInline(e.currentTarget, {
      text: 'Roll a new random name? Player devices aren\'t affected.' +
        (hasBackup ? ' The backup password gets dropped and needs picking again.' : ''),
      yes: 'Roll it', no: 'Keep the current one',
      onYes: async () => { await ctx.post('newMacName'); $('macName').focus(); },
    });
  });

  // A name the owner picks: allowed, but not recommended (it is easier to guess than a made-up one).
  const customName = $('customName');
  const customError = $('customNameError');
  customName.addEventListener('input', () => say(customError, ''));
  $('customNameForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = normalizeMacName(customName.value);
    if (!CUSTOM_MAC_NAME_RE.test(name)) {
      say(customError, 'Use 4 to 40 letters and digits. A single hyphen can go between words: den-switch-mac.');
      customName.focus();
      return;
    }
    const hasBackup = ctx.state?.backup?.set === true;
    confirmInline($('customNameBtn'), {
      text: `Go with “${name}”? A stranger could guess that sooner than a random one. Your devices carry on as before.` +
        (hasBackup ? ' The backup password gets dropped and needs picking again.' : ''),
      yes: 'Save name', no: 'Cancel',
      onYes: async () => {
        try {
          await ctx.post('customMacName', { name });
        } catch (err) {
          say(customError, err.message);
          return;
        }
        customName.value = '';
        $('customNameBox').open = false;
        $('macName').focus();
      },
    });
  });

  $('resetBtn').addEventListener('click', (e) => {
    confirmInline(e.currentTarget, {
      text: 'Wipe the slate? All player devices go, the codes in your authenticator app go dead and the Mac ' +
        'takes a new name. There\'s no undo.',
      yes: 'Wipe it', no: 'Cancel', danger: true,
      onYes: async () => {
        await ctx.post('reset');
        // Everything starts again from the setup steps, with the devices and activity (now empty) under them.
        $('tabSecurity').click();
        window.scrollTo({ top: 0 });
        $('macName').focus();
      },
    });
  });

  $('uninstallBtn').addEventListener('click', (e) => {
    confirmInline(e.currentTarget, {
      text: 'Really take Farplay off this Mac? It closes now, and none of your devices can play any more.',
      yes: 'Uninstall', no: 'Cancel', danger: true,
      onYes: async () => { await ctx.post('uninstall'); ctx.farewell(); },
    });
  });
  $('macName').tabIndex = -1;

  return {
    render(st) {
      if (!st) return;
      setText($('aboutVersion'), st.version ?? '');
      const servers = Array.isArray(st.rendezvous) ? st.rendezvous : [];
      setText($('aboutOnline'), servers.length === 0 ? '—'
        : servers.some(r => r.connected) ? 'Connected' : 'Offline. Farplay is retrying.');
      // Already installed and only waiting for a restart (the note at the top of the page): nothing to install.
      const u = st.update && st.update.version !== st.restart?.version ? st.update : null;
      show($('updateBox'), !!u);
      if (u) {
        setText($('updateVersion'), u.version);
        setText($('updateNotes'), u.notes ?? '');
        $('updateLink').href = safeReleaseUrl(u.url);
      }
    },
  };
}
