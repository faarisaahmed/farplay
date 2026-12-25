// What the player sees when the Mac says no, or the line to it breaks, written for someone holding a controller.
// Each function returns {title, body, wait, action}:
//   wait   — seconds before trying again makes sense (shown as a countdown), or 0;
//   action — what the main button does: 'retry' (connect again), 'reload' (this page is out of date),
//            'home' (back to the start), 'code' (type another code), 'password' (fix the password).
// Reasons come from docs/PROTOCOL.md (refuse, denied, bye, error). Unknown reasons still get a sensible message.

const setupHint = "the Mac's Setup page (Farplay in the menu bar › Open Setup…)";

// The protocol doesn't say what unit retryAfter is in. Seconds is the web's habit (HTTP Retry-After) and what this page
// assumes, but no Farplay lock lasts longer than an hour, so anything above 3600 must be milliseconds.
export function retryAfterSeconds(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.ceil(n > 3600 ? n / 1000 : n);
}

export function formatWait(seconds) {
  const s = Math.max(0, Math.ceil(seconds));
  if (s <= 0) return 'now';
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (s < 60) return plural(s, 'second');
  if (s < 3600) {
    const m = Math.floor(s / 60), r = s % 60;
    return r ? `${plural(m, 'minute')} ${plural(r, 'second')}` : plural(m, 'minute');
  }
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return m ? `${plural(h, 'hour')} ${plural(m, 'minute')}` : plural(h, 'hour');
}

const msg = (title, body, action = 'retry', wait = 0) => ({ title, body, action, wait });

const LOCKED_OUT = wait => msg('Sign-ins are on hold',
  'Five wrong tries in a row (codes, passwords or passkeys) and the Mac stops listening for a bit. The countdown ' +
  'shows when it listens again.', 'retry', wait || 60);

// The Mac turned the connection down before any sign-in started ({t:"refuse"}).
export function refuseMessage(reason, { retryAfter, route } = {}) {
  const wait = retryAfterSeconds(retryAfter);
  switch (reason) {
    case 'version':
      return msg('Reload for the new Farplay',
        'The Mac was updated and this page wasn’t. Reloading fixes that.', 'reload');
    case 'busy':
      return msg('The Mac has its hands full',
        'Several sign-ins are arriving at once. Give it a minute.', 'retry', wait);
    case 'paused':
      return msg('Farplay is on pause',
        'Farplay was paused from the Mac’s menu bar. Resume it there and come back.', 'retry', wait);
    case 'locked-out':
      return LOCKED_OUT(wait);
    case 'backup-off':
      return msg('This Mac wants a passkey',
        `Backup sign-in is switched off. Use your passkey, or switch it on in ${setupHint}.`, 'home');
    case 'not-set-up':
      return msg('That Mac still needs setting up',
        `Finish ${setupHint}, then come back here.`, 'home');
    case 'rate':
      return msg('Easy on the buttons',
        'Lots of sign-in requests reached the Mac at once. Give it a few seconds.', 'retry', wait || 10);
    default:
      return msg('The Mac said no',
        `Its reason: "${String(reason || 'none given')}". Try once more, or look at Farplay on the Mac.`, route === 'pair' ? 'home' : 'retry', wait);
  }
}

// A sign-in step failed ({t:"denied"}). `final` false means the session is still open and the user can try again
// right here (another code); true means this connection is over.
export function deniedMessage(reason, { retryAfter, final = true, route } = {}) {
  const wait = retryAfterSeconds(retryAfter);
  switch (reason) {
    case 'code': case 'wrong-code': case 'totp': case 'bad-code':
      return msg('Wrong code',
        'Make sure it’s the Farplay entry in your authenticator app, and use the number showing right now.', final ? 'retry' : 'code', wait);
    case 'code-used': case 'reused': case 'replay':
      return msg('That code is spent',
        'Each code works once. Wait for the app to roll over to the next one.', final ? 'retry' : 'code', wait);
    case 'locked-out': case 'locked':
      return LOCKED_OUT(wait);
    case 'passkey': case 'bad-passkey': case 'assertion': case 'bad-assertion': case 'credential':
    case 'unknown-credential': case 'unknown-device': case 'counter':
      return msg('The Mac doesn’t know this passkey',
        `Either someone took this device off the list, or the passkey is for another Mac. Adding the device again sorts out both: use ${setupHint}.`,
        'retry', wait);
    case 'password': case 'wrong-password': case 'opaque': case 'backup':
      return msg('Name or password is off',
        'Look again at the Mac’s name and its backup password (the one from Setup).', 'password', wait);
    case 'proof': case 'bad-proof': case 'binding': case 'bind':
      return msg('The line didn’t check out',
        'The Mac and this page saw different connection details, and Farplay won’t play on a line it can’t trust. ' +
        'Try again, and if it repeats, switch networks.', 'retry', wait);
    case 'expired': case 'pair-expired': case 'link-expired':
      return msg('This link timed out',
        `Links to add a device last 10 minutes. Get a fresh one from ${setupHint}.`, 'home');
    case 'used': case 'pair-used': case 'link-used': case 'burnt': case 'pair-burnt':
      return msg('This link has been used',
        `One link adds one device. Get a fresh one from ${setupHint}.`, 'home');
    case 'pair': case 'pairing': case 'unknown-pair': case 'bad-link':
      return msg('This link is no good',
        `Get a fresh one from ${setupHint} and open it here.`, 'home');
    case 'registration': case 'register': case 'bad-registration':
      return msg('The Mac couldn’t keep the passkey',
        `Get a fresh link from ${setupHint} and go again.`, 'home');
    case 'exists': case 'duplicate': case 'already-paired':
      return msg('This device is already in',
        'It was added before and still has its passkey. Go back and sign in with that.', 'home');
    case 'timeout': case 'too-slow':
      return msg('Out of time',
        'Signing in has to be done within 2 minutes. Have another go.', route === 'pair' ? 'home' : 'retry', wait);
    case 'origin': case 'cross-origin':
      return msg('The Mac won’t take sign-ins from here',
        'The Mac only trusts certain web addresses, and this isn’t one, or the page is running inside another site. See ' +
        'Setup, under Sign-in addresses.', 'home');
    case 'protocol':
      return msg('Page and Mac are out of step',
        'Refresh first. If that changes nothing, the Mac is behind: click its Farplay icon and pick Check for Updates.', 'reload');
    case 'error':
      return msg('The Mac hit a snag',
        'Farplay on the Mac had a problem mid sign-in. Try once more.', 'retry', wait);
    default:
      return msg('The Mac kept the door shut',
        `Its reason: "${String(reason || 'none given')}". Try once more.`, final ? 'retry' : 'code', wait);
  }
}

// The Mac ended a running session ({t:"bye"}).
export function byeMessage(reason) {
  switch (reason) {
    case 'signed-in-elsewhere':
      return msg('Someone else picked up the controller',
        'Another device signed in to this Mac, which takes over the Switch. One player at a time.');
    case 'paused':
      return msg('Farplay is on pause',
        'Farplay was paused from the Mac’s menu bar. Reconnect once it’s resumed.');
    case 'quit':
      return msg('Farplay quit on the Mac', 'Someone has to start it there before you can carry on.');
    case 'idle':
      return msg('Session ended while idle', 'No buttons for a long stretch, so Farplay stopped the stream.');
    case 'removed':
      return msg('This device was taken off the list',
        `It can no longer play on this Mac. To bring it back, add it from ${setupHint}.`, 'home');
    case 'disconnected':
      return msg('The Mac ended the game', 'This device was disconnected from the Mac’s menu bar.');
    default:
      return msg('Game over, for now', 'The stream from your Mac stopped.');
  }
}

// Problems the Mac reports during a session ({t:"error"}).
export function errorMessage(code, text) {
  switch (code) {
    case 'no-capture-card':
      return msg('Plug in the capture card',
        'Farplay can’t find a capture card. Plug it into a USB port on your Mac or your Raspberry Pi, with the Switch ' +
        'dock’s HDMI going into it. The picture starts by itself once it’s in.');
    case 'no-camera-permission':
      return msg('Allow Camera for Farplay on your Mac',
        'To a Mac, a capture card is just another camera, and Farplay hasn’t been allowed to use one. The switch is on ' +
        'the Mac, in System Settings › Privacy & Security › Camera. Flip it, then come back.');
    case 'capture-failed':
      return msg("Your Mac couldn't read the capture card",
        // A card on the Pi has more ways to go wrong, and the Mac says which.
        /\bPi\b/.test(text ?? '') ? String(text).slice(0, 300) : 'Pull the card out, count to three and push it back in. No change? Restart Farplay on the Mac, then ' +
        'reconnect.');
    default:
      return msg('The Mac hit a snag', text ? String(text).slice(0, 200) : 'Reconnect and see if it clears.');
  }
}

// Problems found on this side, by FarplayError kind (ui/connection.js).
export function failureMessage(kind, { route, detail } = {}) {
  switch (kind) {
    case 'timeout':
      return route === 'backup'
        ? msg('No Mac by that name answered',
          'Check the spelling, and that the Mac is awake, running Farplay, with backup sign-in switched on.', 'password')
        : msg('No answer from the Mac', 'Is it awake and running Farplay?');
    case 'brokers':
      return msg('This device looks offline',
        'Nothing out there is answering. If other sites load, this network is probably blocking the public noticeboards ' +
        'Farplay uses to find your Mac; try another Wi-Fi or mobile data.');
    case 'webrtc':
      return msg('No direct line to the Mac',
        'It’s awake and it heard you, but something between you two is blocking the stream, most likely the Wi-Fi ' +
        'you’re on. Swap to a phone hotspot and see.');
    case 'lost':
      return msg('The stream dropped', 'The network blinked or the Mac fell asleep. Reconnect once it’s back.');
    case 'old-mac':
      return msg('Your Mac is a few versions behind',
        'It needs an update before this page can talk to it. Click the Farplay icon on the Mac and pick Check for Updates.', 'home');
    case 'no-webauthn':
      return msg('No passkeys in this browser',
        'Update it or open this page in another one. If you set up a backup password, the Mac’s name gets you in too.', 'home');
    case 'not-farplay-passkey':
      return msg('Wrong passkey',
        'Choose the one named "Farplay · <the Mac’s name>". None? Add this device from the Mac’s Setup page first.', 'home');
    case 'no-passkey':
      return msg('No passkey came back',
        'The prompt was closed or ran out of time. A device without a Farplay passkey has to be added from the Mac’s Setup page first.', 'home');
    case 'passkey-failed':
      return msg('No luck with the passkey', detail ? String(detail).slice(0, 200) : 'It didn’t say why. One more try?');
    case 'bad-link':
      return msg('This link is cut short',
        `The end is missing, so there’s nothing to go on. Copy the whole thing again from ${setupHint}.`, 'home');
    case 'wrong-mac':
      return msg('That isn’t the Mac from the link',
        'Whatever answered doesn’t match the link, so Farplay stopped. Get a fresh link and go again.', 'home');
    case 'wrong-password':
      return msg('Name or password is off',
        'Look again at the Mac’s name and its backup password (the one from Setup).', 'password');
    case 'protocol':
      return msg('Page and Mac are out of step',
        'Reload this page and go again.', 'reload');
    default:
      return msg('That didn’t work', detail ? `One more try? It said: ${String(detail).slice(0, 200)}`
        : 'One more try? If it keeps failing, refresh the page.');
  }
}

// Any FarplayError (ui/connection.js) → the message to show. `route` is how the person was signing in.
// A guest link that no longer works, however the Mac said so.
const guestOver = () => msg('This watch link has ended',
  'The player’s timer ran out, or they closed the doors early. They can make you another.', 'home');

export function messageFor(err, route) {
  if (route === 'guest') {
    const r = err?.reason;
    if ((err?.kind === 'refuse' || err?.kind === 'denied') && ['link-expired', 'bad-link', 'not-set-up'].includes(r)) return guestOver();
    if (err?.kind === 'bye' && r === 'removed') return guestOver();
    if (err?.kind === 'refuse' && r === 'busy') {
      return msg('The audience is full', 'Every seat on this link is taken. One may open up in a minute.', 'retry');
    }
    if (err?.kind === 'timeout') {
      return msg('No answer from the Mac', 'Nobody’s home, or the show is over. The person who shared this link will know.', 'retry');
    }
  }
  switch (err?.kind) {
    case 'refuse': return refuseMessage(err.reason, { retryAfter: err.retryAfter, route });
    case 'denied': return deniedMessage(err.reason, { retryAfter: err.retryAfter, final: true, route });
    case 'bye': return byeMessage(err.reason);
    default: return failureMessage(err?.kind, { route, detail: err?.message !== err?.kind ? err?.message : '' });
  }
}
