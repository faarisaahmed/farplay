// The host controller: the one object that knows everything about this Mac's Farplay and can change it. The Setup
// page (src/setup-server.mjs), the menu bar (via the app's 'menu' events) and the tests all go through it.
//
// It owns the sessions: it creates them for signaling, picks the one signed-in player that gets the picture, feeds
// them the capture card's video and sound, and passes their (already checked) controller to Farplay Pad. All methods
// may be async; errors are thrown as Error with a plain-language message safe to show the user.
import { QUALITY, DEFAULT_QUALITY, PAIR_TTL_MS, AUTH_TIMEOUT_MS, APP_ORIGIN } from '../../../site/js/shared/proto.js';

import { newMacName as makeMacName, suggestPassword } from './names.mjs';
import { normalizeMacName, CUSTOM_MAC_NAME_RE } from '../../../site/js/shared/rendezvous.js';
import { HostPeer, ensureDtlsIdentity } from './rtc.mjs';
import { Session } from './session.mjs';
import { Relay } from './relay.mjs';
import { WorkerRelay, WsPeer } from './wsrelay.mjs';
import { roomUrl, roomAuth, relayBroker } from '../../../site/js/shared/wsrelay.js';
import { Signaling } from './signaling.mjs';
import { silentLog } from './log.mjs';
import { PadLink, newPadKey } from './padlink.mjs';

// How long the first picture waits for the viewer to say how big its screen is (see _firstCapture).
export const FIRST_VIEW_WAIT_MS = 400;

const ACTIVITY_SHOWN = 50;
const ECHO_KEEP = 500;
const BYE_TEXT = {
  'signed-in-elsewhere': 'another device took over', paused: 'Farplay was put on pause', quit: 'Farplay quit', idle: 'idle timeout',
  removed: 'device taken off the list', disconnected: 'kicked off from the Mac', bye: 'player left', denied: 'sign-in turned down',
};
const CAPTURE_ERRORS = ['no-camera-permission', 'no-capture-card', 'capture-failed'];
const MAX_GUESTS = 3;
// The captureDevice setting (and Setup's choice) for a card plugged into the Raspberry Pi.
export const PI_CARD = 'farplay-pi-card';
// Finishing updates by itself (tick()): only once nobody has been connected, signing in, pairing or holding a guest
// link for this long; a restart that didn't take isn't tried again for the same version for half an hour, an update
// for six hours.
export const IDLE_BEFORE_AUTO_MS = 2 * 60 * 1000;
const AUTO_RESTART_RETRY_MS = 30 * 60 * 1000;
const AUTO_UPDATE_RETRY_MS = 6 * 60 * 60 * 1000;
// How often to ask GitHub for a new version: daily, or every six hours when Farplay may update itself.
const UPDATE_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const AUTO_UPDATE_CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

const publicDevice = d => ({ id: d.id, label: d.label, createdAt: d.createdAt ?? null, lastUsedAt: d.lastUsedAt ?? null });

// What the app says about the video and audio inputs, trimmed to what Setup's capture card choice needs.
function cleanDevices(d) {
  const list = l => (Array.isArray(l) ? l : []).filter(x => x && typeof x.id === 'string' && x.id && x.id.length <= 300)
    .slice(0, 32).map(x => ({ id: x.id, name: typeof x.name === 'string' ? x.name.slice(0, 80) : x.id, card: x.card === true }));
  return { video: list(d?.video), audio: list(d?.audio) };
}

export class Controller {
  constructor({ config, store, auth, rendezvous, app, log = silentLog(), updater = null, now = () => Date.now(),
    authTimeoutMs = AUTH_TIMEOUT_MS, relay = null }) {
    Object.assign(this, { config, store, auth, rendezvous, app, log, updater, now, authTimeoutMs });
    this.signaling = new Signaling({ rendezvous, hub: this, log: log.child('rendezvous'), now });
    this.relay = relay ?? new Relay({ store, log: log.child('relay'), now });
    this.workerRelay = new WorkerRelay({ store, log: log.child('worker-relay'), now, allowLocal: !!config?.test,
      ...(config?.relayFetch ? { fetchImpl: config.relayFetch } : {}) });
    this.sessions = new Set();
    this.active = null;
    this.guests = new Set();   // signed-in guests (view only), besides the one active viewer
    this.guestTimer = null;
    this.listeners = new Set();
    this.changeQueued = false;
    this.started = false;
    this.fatal = null;
    this.setupUrl = null;
    this.update = null;
    this.onQuit = () => {};
    // What the app has told us (HELLO and events).
    this.appInfo = null;
    this.permissions = { camera: false, microphone: false };
    this.devices = { video: [], audio: [] };
    this.loginItemState = { on: false, status: 'unknown' };
    this.capture = null;
    this.captureOn = false;
    this.captureError = null;
    // Farplay Pad, the Raspberry Pi that presses the console's buttons.
    this.pad = new PadLink({ key: store.padKey, log: log.child('pad'), now: Date.now,
      ...(config?.padPort ? { port: config.padPort, broadcast: '127.0.0.1' } : {}) });
    this.pad.onChange(() => { this._piCardChanged(); this._changed(); this.active?.sendStatus(); });
    this.piCardSeen = false;
    this.pairTimer = null;
    // Finishing updates (see tick()). appPath: the Farplay.app this host runs from (main.mjs sets it; null outside one).
    // signer: who signed that app when this host started. installed: {version, sameSigner} of the copy on disk when it
    // isn't the version running.
    this.appPath = null;
    this.signer = null;
    this.installed = null;
    this.lastBusyAt = now();
    this.lastUpdateCheckAt = null;
    this.maintenanceTimer = null;
  }

  // Connects the signaling topics for the current identity. Call once the store and auth are ready.
  async start() {
    await this.signaling.setHost(this.store.hostId, this.store.sigKey);
    await this._applyListening();
    this.relay.warm(); // fetch relay logins now, so the first viewer's offer doesn't wait for them
    this.workerRelay.warm();
    this._useRelayBroker();
    this._keepOwnRelaySite();
    this.started = true;
    this._changed();
  }

  // The version viewers and the update check see is the app's (HELLO), or what the app put in our environment.
  get hv() { return this.appInfo?.version ?? this.config.appVersion ?? this.config.version; }

  // --- change notification ---

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // Coalesces bursts of changes into one notification.
  _changed() {
    if (this.changeQueued) return;
    this.changeQueued = true;
    setImmediate(() => {
      this.changeQueued = false;
      for (const fn of [...this.listeners]) {
        try { fn(); } catch (e) { this.log.error('change listener failed:', e); }
      }
    });
  }

  // --- state ---

  stateName() {
    if (this.fatal) return 'error';
    if (!this.started) return 'starting';
    if (this.active) return 'connected';
    if (this.store.settings.paused) return 'paused';
    if (this.rendezvous.connectedCount === 0) return 'offline';
    if ((this.store.authenticatorNeeded && !this.store.config.totp.set) || this.store.devices.length === 0) return 'needs-setup';
    return 'ready';
  }

  stateText(state = this.stateName()) {
    switch (state) {
      case 'error': return this.fatal;
      case 'starting': return 'Starting…';
      case 'connected': return `${this.active.label} is playing`;
      case 'paused': return 'On pause: sign-ins turned away';
      case 'offline': return 'Offline: no internet. Retrying…';
      case 'needs-setup': return this.store.authenticatorNeeded && !this.store.config.totp.set ? 'Almost there: set up codes (step 3)'
        : 'Almost there: add a device to play on (step 4)';
      default: return 'Ready to play at faarisaahmed.github.io/farplay';
    }
  }

  state() {
    const s = this.store;
    const state = this.stateName();
    const a = this.active;
    return {
      version: this.hv,
      macName: s.macName,
      state,
      stateText: this.stateText(state),
      rendezvous: this.rendezvous.status(),
      permissions: { ...this.permissions },
      inputs: { video: this._videoInputs(), audio: this.devices.audio.map(d => ({ ...d })) },
      piCard: !!this._piCard(),
      capture: this.capture ? { ...this.capture } : null,
      captureError: this.captureError,
      pad: this.pad.info(),
      settings: { ...s.settings },
      loginItem: { on: !!this.loginItemState.on, status: this.loginItemState.status ?? 'unknown' },
      totp: { set: !!s.config.totp.set, setAt: s.config.totp.setAt ?? null },
      backup: { set: !!s.config.backup.record, on: !!s.settings.backupOn, setAt: s.config.backup.setAt ?? null },
      relay: this.relay.state(),
      workerRelay: this.workerRelay.state(),
      devices: s.devices.map(d => ({ ...publicDevice(d), site: this.auth.deviceRpId(d) })),
      sites: this.auth.sites().map(x => ({ origin: x.origin, url: x.url, builtIn: !!x.builtIn, addedAt: x.addedAt ?? null,
        primary: x.origin === this.auth.primarySite.origin, official: x.origin === APP_ORIGIN })),
      pairing: this.auth.pairingInfo(),
      guest: (g => g ? { ...g, watching: this.guests.size } : null)(this.auth.guestInfo()),
      session: a ? { viewer: a.label, route: a.route, since: new Date(a.signedInAt).toISOString(), deviceId: a.deviceId,
        transport: a.transport, path: a.path ?? null } : null,
      activity: s.config.log.slice(-ACTIVITY_SHOWN).reverse(),
      update: this.update,
      restart: this.installed ? { version: this.installed.version, running: this.hv, sameSigner: this.installed.sameSigner,
        autoAfterMs: IDLE_BEFORE_AUTO_MS } : null,
      test: !!this.config.test,
    };
  }

  // What the menu bar shows (the 'status' command).
  statusCommand() {
    const state = this.stateName();
    return {
      state, text: this.stateText(state), macName: this.store.macName, setupUrl: this.setupUrl,
      settings: { ...this.store.settings }, ...(this.update ? { update: this.update } : {}),
      ...(this.installed ? { restart: { version: this.installed.version } } : {}),
    };
  }

  setSetupUrl(url) { this.setupUrl = url; this._changed(); }
  setFatal(text) { this.fatal = text; this._changed(); }

  // --- the app ---

  handleHello(h) {
    this.appInfo = {
      app: String(h.app ?? ''), version: typeof h.version === 'string' ? h.version : null,
      macos: String(h.macos ?? ''), synthetic: !!h.synthetic,
    };
    if (h.permissions) this.permissions = { camera: !!h.permissions.camera, microphone: !!h.permissions.microphone };
    this.devices = cleanDevices(h.devices);
    if (h.loginItem && typeof h.loginItem === 'object') this.loginItemState = { on: !!h.loginItem.on, status: String(h.loginItem.status ?? 'unknown') };
    this.log.info(`app ${this.appInfo.app} ${this.appInfo.version} on macOS ${this.appInfo.macos}${this.appInfo.synthetic ? ' (synthetic)' : ''}`);
    // The app starts with everything off; apply what the user chose.
    this.app.command('keep-awake', { on: !!this.store.settings.keepAwake });
    this.app.command('login-item', { on: !!this.store.settings.loginItem });
    this._changed();
  }

  handleEvent(ev) {
    switch (ev.e) {
      case 'permissions': {
        const hadCamera = this.permissions.camera;
        this.permissions = { camera: !!ev.camera, microphone: !!ev.microphone };
        // The Camera permission was just given while someone is waiting for a picture: start it now.
        if (!hadCamera && this.permissions.camera && this.leader) this._sendCapture(this.leader);
        this.active?.sendStatus();
        break;
      }
      case 'devices': {
        this.devices = cleanDevices(ev);
        // A capture card was just plugged in while someone is waiting for a picture: start it now.
        if (this.captureError === 'no-capture-card' && this.leader && this.devices.video.some(d => d.card)) this._sendCapture(this.leader);
        break;
      }
      case 'capture-started':
        this.capture = { width: ev.width | 0, height: ev.height | 0, fps: ev.fps | 0,
          device: typeof ev.device === 'string' ? ev.device.slice(0, 80) : null };
        this.captureError = null;
        this.active?.sendStatus();
        break;
      case 'capture-stopped':
        this.capture = null;
        break;
      case 'capture-error': {
        const code = CAPTURE_ERRORS.includes(ev.code) ? ev.code : 'capture-failed';
        this.captureError = code;
        this.log.warn(`capture error: ${code} ${ev.message ?? ''}`);
        const msg = typeof ev.message === 'string' ? ev.message.slice(0, 200) : 'The Mac couldn’t get the game off the capture card.';
        this.active?.sendError(code, msg);
        for (const g of this.guests) g.sendError(code, msg);
        break;
      }
      case 'login-item':
        this.loginItemState = { on: !!ev.on, status: String(ev.status ?? 'unknown'), ...(ev.error ? { error: String(ev.error) } : {}) };
        if (ev.error) this.log.warn(`login item: ${ev.error}`);
        break;
      case 'menu':
        this._menu(ev.action).catch(e => this._notify('Farplay', e.message));
        return;
      case 'log': {
        const lvl = ['debug', 'info', 'warn', 'error'].includes(ev.level) ? ev.level : 'info';
        this.log[lvl](`app: ${String(ev.message ?? '').slice(0, 2000)}`);
        return;
      }
      default:
        this.log.debug(`app event ${ev.e} ignored`);
        return;
    }
    this._changed();
  }

  // Media from the app goes to the signed-in viewer only, and only once it is signed in.
  handleVideo(frame) {
    if (this.active?.signedIn) this.active.pushVideo(frame);
    for (const g of this.guests) g.pushVideo(frame);
  }
  handleAudio(frame) {
    if (this.active?.signedIn) this.active.pushAudio(frame);
    for (const g of this.guests) g.pushAudio(frame);
  }

  _notify(title, body) { this.app.command('notify', { title, body }); }

  async _menu(action) {
    switch (action) {
      case 'pause': return this.updateSettings({ paused: true });
      case 'resume': return this.updateSettings({ paused: false });
      case 'disconnect': return this.disconnect();
      case 'backup-on':
        if (!this.store.config.backup.record) {
          this._notify('No password yet', 'Setup is where you pick one. Opening it now.');
          if (this.setupUrl) this.app.command('open-url', { url: this.setupUrl });
          return;
        }
        return this.updateSettings({ backupOn: true });
      case 'backup-off': return this.updateSettings({ backupOn: false });
      case 'keep-awake-on': return this.updateSettings({ keepAwake: true });
      case 'keep-awake-off': return this.updateSettings({ keepAwake: false });
      case 'login-item-on': return this.updateSettings({ loginItem: true });
      case 'login-item-off': return this.updateSettings({ loginItem: false });
      case 'check-updates': {
        const u = await this.checkForUpdates();
        return this._notify('Farplay', u ? `Version ${u.version} is out. Get it from the Farplay menu.` : 'You have the newest version.');
      }
      case 'update': return this.installUpdate();
      case 'restart': return this.relaunch('the menu bar');
      case 'quit': return this.onQuit();
      default: this.log.debug(`menu action ${action} ignored`);
    }
  }

  // --- the hub, for src/signaling.mjs ---

  refusal(hello) {
    const s = this.store;
    if (s.settings.paused) return { reason: 'paused' };
    if (hello.route === 'guest') {
      if (!this.auth.guestInfo()) return { reason: 'link-expired' };
      return this.guests.size >= MAX_GUESTS ? { reason: 'busy', retryAfter: 30 } : null;
    }
    if (s.authenticatorNeeded && !s.config.totp.set) return { reason: 'not-set-up' };
    if (hello.route === 'passkey' && s.devices.length === 0) return { reason: 'not-set-up' };
    if (hello.route === 'backup' && (!s.settings.backupOn || !s.config.backup.record)) return { reason: 'backup-off' };
    const locked = this.auth.lockedFor(hello.route);
    if (locked > 0) return { reason: 'locked-out', retryAfter: Math.ceil(locked / 1000) };
    return null;
  }

  // Sessions still signing in, counted per topic ('host': passkey and pairing, 'name': backup), so strangers who only
  // know the Mac's name can't fill the slots the owner's own devices need.
  unauthenticatedCount(kind) {
    let n = 0;
    for (const s of this.sessions) {
      if (s.state === 'ready' || s.state === 'ended') continue;
      const k = s.route === 'backup' ? 'name' : s.route === 'guest' ? 'guest' : 'host';
      if (kind === undefined || kind === k) n++;
    }
    return n;
  }

  createSession(hello) {
    const peer = new HostPeer({ iceServers: this.config.iceServers, iceLoopback: this.config.iceLoopback,
      dtlsKeys: this.store.dtlsKeys, log: this.log.child('rtc'), netem: this.config.netem });
    const session = new Session({
      sid: hello.sid, route: hello.route, label: hello.label, peer, auth: this.auth, store: this.store, hub: this,
      log: this.log.child(`session ${hello.sid.slice(0, 6)}`), now: this.now, authTimeoutMs: this.authTimeoutMs,
    });
    this.sessions.add(session);
    this._changed();
    return session;
  }

  // --- the hub, for src/session.mjs ---

  // The cards to choose from: this Mac's, and one plugged into the Pi.
  _videoInputs() {
    const pi = this.pad.cardInfo();
    return [...this.devices.video.map(d => ({ ...d })),
      ...(pi ? [{ id: PI_CARD, name: `${pi.name} (on ${pi.pi ?? 'the Pi'})`, card: pi.guess, pi: true }] : [])];
  }

  // The Pi's card, if that is the one to use: picked in Setup, or nothing on this Mac will do and it looks like a card.
  _piCard() {
    const card = this.pad.card;
    const chosen = this.store.settings.captureDevice;
    if (!card) return null;
    if (chosen === PI_CARD) return card;
    if (this.devices.video.some(d => d.card || (chosen && d.id === chosen))) return null;
    return card.guess ? card : null;
  }

  // A card on this Mac is a camera to macOS; one on the Pi is not.
  get cameraNeeded() { return !this._piCard() && !this.permissions.camera; }

  // The Pi's card was plugged in (or the Pi came back) while someone is waiting for a picture: start it now.
  _piCardChanged() {
    const seen = !!this.pad.cardInfo();
    const arrived = seen && !this.piCardSeen;
    this.piCardSeen = seen;
    if (arrived && this.leader && !this.capture && this._piCard()) this._sendCapture(this.leader);
  }

  _sendCapture(session) {
    const pi = this._piCard();
    const device = this.store.settings.captureDevice;
    session.log?.debug?.('capture asked for');
    const preset = QUALITY[session.quality] ?? QUALITY[DEFAULT_QUALITY];
    // Detail first (Sharp): the encoder drops frames rather than go coarser than this. An older app ignores it.
    const maxQp = session.captureMaxQp?.() ?? preset.maxQp;
    this.captureOn = true;
    this.app.command('capture', {
      on: true,
      // A card on the Pi brings its own sound.
      ...(pi ? { pi: { address: pi.address, port: pi.port, key: this.store.padKey, name: `${pi.name} (on ${pi.pi ?? 'the Pi'})` } } : {}),
      ...(!pi && device && device !== PI_CARD ? { device } : {}),
      ...(!pi && this.store.settings.audioDevice ? { audioDevice: this.store.settings.audioDevice } : {}),
      // The size the link and the viewer's screen call for, and the bitrate the link is carrying right now (not the
      // preset's starting value, which would undo what bitrate control has learned).
      maxEdge: session.captureEdge?.() ?? preset.maxEdge, fps: session.captureFps?.() ?? preset.fps,
      kbps: session.media?.bitrate.target ?? preset.kbps, audio: true,
      ...(maxQp ? { maxQp } : {}),
      volume: this.store.settings.streamVolume,
      // One picture goes to every viewer: High only when all of them agreed to it.
      profile: (this.lastProfile = this._captureProfile()),
    });
  }

  _captureProfile() {
    const viewers = [this.active, ...this.guests].filter(s => s?.signedIn);
    return viewers.length && viewers.every(s => s.videoProfile === 'high') ? 'high' : 'baseline';
  }

  // A viewer just finished signing in: it takes over from any other viewer and gets the picture.
  sessionSignedIn(session) {
    const old = this.active;
    this.active = session;
    if (old && old !== session) old.end('signed-in-elsewhere');
    const quality = Object.hasOwn(QUALITY, this.store.settings.quality) ? this.store.settings.quality : DEFAULT_QUALITY;
    session.quality = quality;
    // The preset's frame rate from the very first picture (a first one at 30 would only be replaced a moment later).
    session._presetRates?.();
    this.app.command('session', { active: true, viewer: session.label, route: session.route });
    this._firstCapture(session);
    this._changed();
    return {
      quality, audio: true, pad: this.pad.info(), volume: this.store.settings.streamVolume,
      ...(this.workerRelay.base ? { relay: this.workerRelay.base } : {}),
    };
  }

  // Whoever sets the picture's size and bitrate: the owner's own viewer, or else the first guest.
  get leader() { return this.active ?? this.guests.values().next().value ?? null; }

  // A viewer says how big its screen is just after signing in ('view'). Starting the picture before that meant the
  // first frame was the preset's full size (2560 pixels across, the biggest frame of the session, on a link nobody
  // knows yet), and a new start at the viewer's size a moment later. So wait for it, but not for long: only a viewer that
  // says it will (view: 1 in its answer) is waited for, and for no more than FIRST_VIEW_WAIT_MS; an older page
  // gets its picture at once.
  _firstCapture(session) {
    clearTimeout(this.firstCaptureTimer);
    this.firstCaptureTimer = null;
    if (session.viewEdge != null || !session.viewSoon) return this._sendCapture(session);
    this.firstCaptureTimer = setTimeout(() => {
      this.firstCaptureTimer = null;
      if (session === this.leader) this._sendCapture(session);
    }, FIRST_VIEW_WAIT_MS);
    this.firstCaptureTimer.unref?.();
  }

  captureChanged(session) {
    if (session !== this.leader) return;
    clearTimeout(this.firstCaptureTimer);
    this.firstCaptureTimer = null;
    this._sendCapture(session);
  }

  // Any viewer may need a fresh picture to start from (a guest joining, a lost packet).
  keyframe(session) {
    if (session === this.active || this.guests.has(session)) this.app.command('keyframe', {});
  }

  bitrate(session, kbps) {
    if (session === this.leader) this.app.command('bitrate', { kbps });
  }

  // A guest finished joining: they get the same picture the owner's viewer gets (or the main display, if nobody
  // else is connected), and never any control.
  guestSignedIn(session) {
    this.guests.add(session);
    const leader = this.active;
    const quality = leader?.quality ?? (Object.hasOwn(QUALITY, this.store.settings.quality) ? this.store.settings.quality : DEFAULT_QUALITY);
    session.quality = quality;
    session._presetRates?.();
    if (!leader && this.guests.size === 1) {
      this.app.command('session', { active: true, viewer: 'A guest (watching)', route: 'guest' });
      this._sendCapture(session);
    } else if (this._captureProfile() !== this.lastProfile) {
      // This guest's browser can't decode the High profile the others were getting: everyone gets Baseline now.
      this._sendCapture(this.leader);
    } else {
      this.app.command('keyframe', {});
    }
    this._notify('Farplay', `Spectator watching: ${session.label}.`);
    this._changed();
    return { quality, audio: true, guest: true };
  }

  // Controller state reaches the Pad only from the active, signed-in player (never a guest).
  padInput(session, state) {
    if (session !== this.active || !session.signedIn) return false;
    return this.pad.input(state);
  }

  sessionEnded(session, reason, wasReady) {
    this.sessions.delete(session);
    // The player has gone: nothing may stay pressed on the console.
    if (session === this.active) this.pad.release();
    if (this.guests.delete(session)) {
      this.store.activity('guest', `Spectator left: ${session.label}`);
      if (!this.active && this.guests.size === 0) {
        this.captureOn = false;
        this.capture = null;
        this.app.command('capture', { on: false });
        this.app.command('session', { active: false });
      } else if (!this.active) {
        this._sendCapture(this.leader); // the next guest's link now sets the bitrate
      }
      this._changed();
      return;
    }
    if (this.active === session && this.guests.size > 0) {
      // The owner's viewer left but guests are still watching: keep the picture going for them, showing exactly
      // what the owner was showing (the same display, and only the one window if one was chosen), never more.
      this.active = null;
      this.app.command('session', { active: true, viewer: 'A guest (watching)', route: 'guest' });
      this._sendCapture(this.leader);
      if (wasReady && reason !== 'signed-in-elsewhere') {
        this.store.activity('session', `${session.label} stopped playing (${BYE_TEXT[reason] ?? reason})`);
      }
      this._changed();
      return;
    }
    if (this.active === session) {
      this.active = null;
      this.captureOn = false;
      this.capture = null;
      this.app.command('capture', { on: false });
      this.app.command('session', { active: false });
    }
    if (wasReady && reason !== 'signed-in-elsewhere') {
      this.store.activity('session', `${session.label} stopped playing (${BYE_TEXT[reason] ?? reason})`);
    }
    this._changed();
  }

  _endSessions(pred, reason) {
    for (const s of [...this.sessions]) if (pred(s)) s.end(reason);
  }

  async _applyListening() {
    const s = this.store;
    await this.signaling.setName(s.settings.backupOn && s.config.backup.record ? s.macName : null);
  }

  // --- the controller interface ---

  totpStart() {
    return this.auth.totpStart();
  }

  async totpConfirm(code) {
    const r = await this.auth.totpConfirm(code);
    this._changed();
    return r;
  }

  pairStart(site = null) {
    const info = this.auth.createPairing(typeof site === 'string' && site ? site : null);
    clearTimeout(this.pairTimer);
    this.pairTimer = setTimeout(() => this._changed(), PAIR_TTL_MS + 100);
    this.pairTimer.unref?.();
    this._changed();
    return info;
  }

  // --- guest link: show the screen to someone, view only ---

  async guestStart(minutes = 30, site = null) {
    const info = this.auth.createGuest({ minutes: Number(minutes), siteOrigin: typeof site === 'string' && site ? site : null });
    await this.signaling.setGuest(this.auth.guest);
    clearTimeout(this.guestTimer);
    // When the link runs out, everyone watching through it is disconnected.
    this.guestTimer = setTimeout(() => this.guestStop('expired').catch(() => {}), this.auth.guest.expiresAt - this.now() + 50);
    this.guestTimer.unref?.();
    this._changed();
    return info;
  }

  async guestStop(why = 'stopped') {
    clearTimeout(this.guestTimer);
    const had = !!this.auth.guest;
    this.auth.stopGuest();
    await this.signaling.setGuest(null);
    this._endSessions(s => s.route === 'guest', 'removed');
    if (had) this.store.activity('guest', why === 'expired' ? 'Spectator link closed by its timer' : 'Spectator link closed');
    this._changed();
  }

  pairCancel() {
    this.auth.cancelPairing();
    clearTimeout(this.pairTimer);
    this._changed();
  }

  deviceRename(id, label) {
    const clean = typeof label === 'string' ? label.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    if (!clean || clean.length > 64) throw new Error('Device names run from 1 to 64 characters.');
    const d = this.store.updateDevice(id, { label: clean });
    if (!d) throw new Error('That device is no longer on the list.');
    this._changed();
    return publicDevice(d);
  }

  deviceRemove(id) {
    const d = this.store.findDevice(id);
    const ok = this.store.removeDevice(id);
    if (ok) {
      this.store.activity('device', `${d.label} taken off the list`);
      this._endSessions(s => s.deviceId === id, 'removed');
    }
    this._changed();
    return ok;
  }

  devicesRemoveAll() {
    const n = this.store.devices.length;
    this.store.removeAllDevices();
    if (n) this.store.activity('device', `All ${n} devices taken off the list`);
    this._endSessions(s => s.deviceId !== null, 'removed');
    this._changed();
  }

  // --- sites this Mac accepts sign-ins from ---

  // Adds a site (the address of its Farplay connect page). Only the Mac's owner can, in Setup on the Mac itself.
  siteAdd(address) {
    let u;
    try { u = new URL(String(address ?? '').trim()); } catch { throw new Error('Not a web address. It needs to begin with https://'); }
    const local = this.config.test && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    if (u.protocol !== 'https:' && !local) throw new Error('It needs to begin with https://');
    if (u.username || u.password) throw new Error('Leave any username or password out of the address.');
    // Passkeys need a real domain name: not an IP address, and not a bare word.
    if (!local && !/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(u.hostname)) {
      throw new Error('That needs a domain name in it, not a number or a single word.');
    }
    if (this.auth.siteFor(u.origin)) throw new Error('Already on the list.');
    if (this.store.sites.length >= 8) throw new Error('The list is full. Drop one to make room.');
    u.hash = '';
    u.search = '';
    if (u.pathname.endsWith('/')) u.pathname += 'connect.html';
    this.store.addSite({ origin: u.origin, url: u.href });
    this.store.activity('settings', `New sign-in address: ${u.origin}`);
    this._changed();
    return { origin: u.origin, url: u.href };
  }

  // Removes a site, and with it the devices paired there (their passkeys only ever worked on that site).
  siteRemove(origin) {
    const site = this.auth.siteFor(origin);
    if (!site || site.builtIn) throw new Error('That one stays.');
    this.store.removeSite(origin);
    const stillServed = new Set(this.auth.sites().map(x => x.rpId));
    const gone = this.store.devices.filter(d => !stillServed.has(this.auth.deviceRpId(d)));
    for (const d of gone) {
      this.store.removeDevice(d.id);
      this._endSessions(x => x.deviceId === d.id, 'removed');
    }
    if (this.auth.pairing?.site === origin) this.auth.cancelPairing();
    this.store.activity('settings', `Sign-in address dropped: ${origin}` +
      (gone.length ? `, and ${gone.length === 1 ? 'the device' : `${gone.length} devices`} added there` : ''));
    this._changed();
    return { removedDevices: gone.length };
  }

  suggestPassword() {
    return suggestPassword();
  }

  backupRegisterStart(registrationRequest) {
    return this.auth.backupRegisterStart(registrationRequest);
  }

  async backupRegisterFinish(registrationRecord) {
    this.auth.backupRegisterFinish(registrationRecord);
    await this._applyListening();
    this._changed();
    return { ok: true };
  }

  // --- the optional relay for strict networks ---

  // Relay logins for an offer (signaling.mjs); [] without a relay.
  relayIceServers() { return this.relay.iceServers(); }

  // Offered to viewers: one-tap sign-in needs the Mac's fixed DTLS certificate.
  get caps() { return [...(this.store.dtlsKeys ? ['quick'] : []), 'view', 'pad', 'volume']; }

  // The player moved the volume slider: saved for next time too (Setup shows the same one).
  async setVolume(session, volume) {
    if (session !== this.active || !Number.isFinite(volume)) return;
    await this.updateSettings({ streamVolume: Math.min(1.5, Math.max(0, volume)) }).catch(e => this.log.debug(`volume refused: ${e.message}`));
  }

  // --- Farplay Pad ---

  // A new pad key, and the command that installs Farplay Pad on a Raspberry Pi with it. A Pad set up with the old
  // key stops working until the command is run again (on purpose: that is how a Pad is replaced or taken away).
  async padSetup() {
    const key = newPadKey();
    await this.store.setPadKey(key);
    this.pad.setKey(key);
    this.store.activity('settings', 'New Pi command made (old Pi key retired)');
    this._changed();
    return this.padCommand();
  }

  padCommand() {
    const key = this.store.padKey;
    if (!key) return null;
    // From Farplay's own website, next to its sign-in page: a relay's copy of the site may be an older one.
    const url = new URL('pad.sh', this.auth.builtinSites.at(-1).url).href;
    return { command: `curl -fsSL ${url} | sudo bash -s -- ${key}` };
  }

  async padRemove() {
    this.pad.release();
    await this.store.setPadKey(null);
    this.pad.setKey(null);
    this.store.activity('settings', 'Pi removed');
    this._changed();
  }

  padPair() {
    if (!this.pad.command('pair')) throw new Error('Set up the Pi first (step 2).');
    this.store.activity('settings', 'Pi told to pair with the Switch');
  }

  padForget() {
    if (!this.pad.command('forget')) throw new Error('Set up the Pi first (step 2).');
    this.store.activity('settings', 'Pi told to forget the Switch');
  }

  async relaySet(keyId, apiToken) {
    const replacing = this.relay.configured;
    await this.relay.save(keyId, apiToken);
    this.store.activity('settings', replacing ? 'TURN relay values swapped' : 'TURN relay switched on');
    this._changed();
    return { ok: true };
  }

  async relayRemove() {
    if (this.relay.configured) this.store.activity('settings', 'TURN relay deleted');
    await this.relay.remove();
    this._changed();
  }

  // --- the Worker relay: the owner's own Cloudflare Worker, no payment details needed (wsrelay.mjs) ---

  // A Worker relay offer for this session (signaling.mjs puts it beside the WebRTC offer), or null without one.
  async relayOffer(session) {
    if (!this.workerRelay.configured) return null;
    session.ws = await this.workerRelay.prepare(session.sid, this.store.dtlsKeys);
    return session.ws?.offerText ?? null;
  }

  // The relay connection for a session whose viewer answered the Worker relay offer (session.answerRelay).
  async relayPeer(session, keys, answerText) {
    const { base, room, secret, offerText } = session.ws;
    return new WsPeer({
      url: roomUrl(base, room, 'mac', await roomAuth(secret, room)),
      offerText, answerText, keys, log: this.log.child(`relay ${session.sid.slice(0, 6)}`),
    });
  }

  // The Worker relay is also a rendezvous broker: viewers whose network blocks the public brokers find the Mac there.
  _useRelayBroker(previous = null) {
    if (previous) this.rendezvous.removeBroker?.(relayBroker(previous));
    if (this.workerRelay.base) this.rendezvous.addBroker?.(relayBroker(this.workerRelay.base));
    if (this.workerRelay.backup) this.rendezvous.addBroker?.(relayBroker(this.workerRelay.backup));
  }

  // A backup relay (relay/node behind a tunnel, holding the main relay's secret): its own site and broker too.
  async workerRelayBackupSet(url) {
    const before = this.workerRelay.backup;
    await this.workerRelay.saveBackup(url);
    const base = this.workerRelay.backup;
    if (before && before !== base) this.rendezvous.removeBroker?.(relayBroker(before));
    this._useRelayBroker();
    if (!this.auth.siteFor(base)) {
      this.store.addSite({ origin: base, url: `${base}/connect` });
      this.store.activity('settings', `New sign-in address: ${base} (the Mac's backup relay)`);
    }
    this.store.activity('settings', 'Backup relay switched on');
    this._changed();
    return { ok: true };
  }

  // A relay on this Mac behind a Cloudflare Quick Tunnel: its address changes, so it gets no sign-in site or broker
  // (devices sign in at the main relay's site, and only the connection itself goes through the tunnel).
  async workerRelayTunnelSet(local) {
    await this.workerRelay.saveTunnel(local);
    this.store.activity('settings', 'Quick Tunnel backup relay switched on');
    this._changed();
    return { ok: true };
  }

  async workerRelayTunnelRemove() {
    if (!this.workerRelay.tunnel) return;
    this.workerRelay.removeTunnel();
    this.store.activity('settings', 'Quick Tunnel backup relay deleted');
    this._changed();
  }

  async workerRelayBackupRemove() {
    const before = this.workerRelay.backup;
    if (!before) return;
    this.workerRelay.removeBackup();
    this.rendezvous.removeBroker?.(relayBroker(before));
    this.store.activity('settings', 'Backup relay deleted');
    this._changed();
  }

  async workerRelaySet(url) {
    const replacing = this.workerRelay.configured;
    const previous = this.workerRelay.base;
    await this.workerRelay.save(url);
    this._useRelayBroker(previous !== this.workerRelay.base ? previous : null);
    // The relay serves the Farplay site too: devices can sign in there (and new pairing links point there), on this
    // Mac only. Nobody else's Mac uses it.
    const base = this.workerRelay.base;
    if (base && !this.auth.siteFor(base)) {
      this.store.addSite({ origin: base, url: `${base}/connect` });
      this.store.activity('settings', `New sign-in address: ${base} (the Mac's Worker relay)`);
    }
    this.store.activity('settings', replacing ? 'Worker relay address swapped' : 'Worker relay switched on');
    this._changed();
    return { ok: true };
  }

  async workerRelayRemove() {
    if (this.workerRelay.configured) this.store.activity('settings', 'Worker relay forgotten');
    const previous = this.workerRelay.base;
    const backup = this.workerRelay.backup;
    if (backup) this.rendezvous.removeBroker?.(relayBroker(backup));
    await this.workerRelay.remove();
    this._useRelayBroker(previous);
    this._changed();
  }

  async backupRemove() {
    if (this.store.config.backup.record) this.store.activity('settings', 'Backup password deleted; password sign-in off');
    this.store.setBackupRecord(null);
    this._endSessions(s => s.route === 'backup', 'removed');
    await this._applyListening();
    this._changed();
  }

  async updateSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Those settings make no sense.');
    const s = this.store;
    for (const [k, v] of Object.entries(patch)) {
      switch (k) {
        case 'codeWithPasskey': case 'codeWithBackup': case 'codeWithPairing':
          if (typeof v !== 'boolean') throw new Error(`${k} is either on or off.`);
          if (v && !s.config.totp.set) throw new Error('Codes have to be set up first (step 3).');
          break;
        case 'loginItem': case 'keepAwake': case 'backupOn': case 'paused': case 'autoUpdate':
          if (typeof v !== 'boolean') throw new Error(`${k} is either on or off.`);
          break;
        case 'streamVolume':
          if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1.5) throw new Error('Volume goes from 0 to 150%.');
          patch[k] = Math.round(v * 100) / 100;
          break;
        case 'captureDevice': case 'audioDevice':
          // '' lets Farplay pick the capture card (and its own sound); otherwise one of the inputs the app listed.
          if (typeof v !== 'string' || (v !== '' && !(k === 'captureDevice' ? this._videoInputs() : this.devices.audio).some(d => d.id === v))) {
            throw new Error(k === 'captureDevice' ? 'Pick a capture card that’s plugged into this Mac or your Pi.' : 'That sound input isn’t on this Mac.');
          }
          break;
        case 'idleMinutes':
          // 0 is "Never" (Setup offers it). Tests may use a fraction of a minute so the idle timeout can be seen in
          // seconds.
          if (!(typeof v === 'number' && v <= 1440 && (v === 0 || (this.config.test ? v > 0 : Number.isInteger(v) && v >= 1)))) {
            throw new Error('Idle timeout can be off, or anything from 1 minute to a day (1440).');
          }
          break;
        case 'quality':
          if (typeof v !== 'string' || !Object.hasOwn(QUALITY, v)) throw new Error(`Pick a quality: ${Object.keys(QUALITY).join(', ')}.`);
          break;
        default:
          throw new Error(`Farplay has no “${k}” setting.`);
      }
    }
    if (patch.backupOn === true && !s.config.backup.record) throw new Error('Save a backup password first.');
    const before = { ...s.settings };
    const after = s.updateSettings(patch);
    if (after.paused !== before.paused) {
      s.activity('settings', after.paused ? 'On pause: sign-ins turned away' : 'Resumed');
      if (after.paused) this._endSessions(() => true, 'paused');
    }
    if (after.backupOn !== before.backupOn) {
      s.activity('settings', after.backupOn ? 'Password sign-in switched on' : 'Password sign-in switched off');
      if (!after.backupOn) this._endSessions(x => x.route === 'backup' && !x.signedIn, 'removed');
      await this._applyListening();
    }
    if ('keepAwake' in patch) this.app.command('keep-awake', { on: after.keepAwake });
    for (const [k, what] of [['codeWithPasskey', 'passkey'], ['codeWithBackup', 'password'],
      ['codeWithPairing', 'add-a-device']]) {
      if (k in patch && after[k] !== before[k]) {
        s.activity('settings', `Codes ${after[k] ? 'on' : 'off'} for ${what} sign-ins`);
      }
    }
    if ('loginItem' in patch) this.app.command('login-item', { on: after.loginItem });
    // Volume: straight to the app during a session, and to the player's viewer so its slider agrees.
    if ('streamVolume' in patch && after.streamVolume !== before.streamVolume) {
      if (this.captureOn) this.app.command('volume', { volume: after.streamVolume });
      this.active?.sendStatus({ volume: after.streamVolume });
    }
    // Another capture card (or sound input) chosen: switch to it now if someone is playing.
    if ((('captureDevice' in patch && after.captureDevice !== before.captureDevice) ||
        ('audioDevice' in patch && after.audioDevice !== before.audioDevice)) && this.captureOn && this.leader) {
      this.app.command('capture', { on: false });
      this._sendCapture(this.leader);
    }
    if ('autoUpdate' in patch && after.autoUpdate !== before.autoUpdate) {
      s.activity('settings', after.autoUpdate ? 'Self-updating switched on (only with nobody playing)'
        : 'Self-updating switched off');
    }
    this._changed();
    return { ...after };
  }

  disconnect() {
    this.active?.end('disconnected');
    this._changed();
  }

  // A permission switched on in System Settings that Farplay still sees as off: forget the old entry and ask again
  // (permission-reset event), or restart Farplay so macOS gives it a fresh answer.
  resetPermission(which) {
    if (which !== 'camera' && which !== 'microphone') throw new Error('Unknown permission.');
    this.store.activity('settings', `${which === 'camera' ? 'Camera' : 'Microphone'} permission cleared; macOS will ask once more`);
    this.app.command('reset-permission', { which });
    this._changed();
    return { ok: true };
  }

  relaunch(from = 'Setup') {
    this.store.activity('settings', this.installed ? `Restart from ${from} brought in Farplay ${this.installed.version}`
      : `Restart from ${from}`);
    this.app.command('relaunch', {});
    return { ok: true };
  }

  requestPermission(which) {
    if (which !== 'camera' && which !== 'microphone') throw new Error('Only camera and microphone permissions apply.');
    this.app.command('request-permission', { which });
  }

  async newMacName() {
    return this._rename(makeMacName());
  }

  // A name the owner chose (Setup marks this "not recommended": a made-up name is far harder to guess, and the name is
  // the username for backup sign-in and its meeting point). Same effect as newMacName otherwise.
  async customMacName(name) {
    const clean = normalizeMacName(name);
    if (!CUSTOM_MAC_NAME_RE.test(clean)) {
      throw new Error('Use 4 to 40 letters and digits. A single hyphen can go between words: den-switch-mac.');
    }
    if (clean === this.store.macName) throw new Error('That’s the name it already has.');
    return this._rename(clean);
  }

  async _rename(name) {
    const hadBackup = !!this.store.config.backup.record;
    this._endSessions(s => s.route === 'backup', 'removed');
    this.store.setMacName(name);
    this.store.activity('settings', `Mac is now called ${name}${hadBackup ? '; backup password dropped' : ''}`);
    await this._applyListening();
    this._changed();
    return name;
  }

  // Forget everything: new id, name and keys, so every passkey and link made before stops working.
  async reset() {
    const relayBefore = this.workerRelay.base;
    const backupBefore = this.workerRelay.backup;
    this._endSessions(() => true, 'removed');
    this.auth.cancelPairing();
    await this.guestStop();
    this.auth.pendingTotp = null;
    await this.store.reset();
    await this.auth.init();
    // The new identity needs its own connection certificate straight away: without one, new passkeys would carry no
    // pin and one-tap sign-in would stay off until Farplay was next restarted.
    await ensureDtlsIdentity(this.store);
    this.relay.forget();
    this.workerRelay.lastError = this.workerRelay.lastOkAt = null; // Start over removed its secret with the rest
    if (backupBefore) this.rendezvous.removeBroker?.(relayBroker(backupBefore));
    this._useRelayBroker(relayBefore);
    await this.signaling.setHost(this.store.hostId, this.store.sigKey);
    await this._applyListening();
    this.store.activity('settings', 'Started over: fresh name and keys, device list empty');
    this._changed();
  }

  async uninstall() {
    this._endSessions(() => true, 'quit');
    await this.signaling.close();
    await this.store.destroy();
    this.app.command('login-item', { on: false });
    this.app.command('uninstall', {});
    this.uninstalled = true;
    this._changed();
  }

  async checkForUpdates() {
    // Tests never ask GitHub: they must not depend on the network or on what has been released.
    if (!this.updater?.checkForUpdate || this.config.test) return null;
    const log = this.log.child('updater');
    this.lastUpdateCheckAt = this.now();
    try {
      this.update = (await this.updater.checkForUpdate(this.hv, { log: m => log.info(m) })) ?? null;
    } catch (e) {
      log.warn(`update check failed: ${e.message}`);
      throw new Error('The update check failed. Is the Mac online? Try once more.');
    }
    this._changed();
    return this.update;
  }

  async installUpdate() {
    if (!this.updater?.installUpdate) throw new Error('This Farplay build doesn’t self-update.');
    if (this.config.test) throw new Error('A test copy doesn’t update itself.');
    const log = this.log.child('updater');
    const started = this.updater.installUpdate({ log: m => log.info(m) });
    // The install script quits Farplay and opens the new one. Should that fail, the new copy is on disk while this one
    // runs on: look a few times over the next minutes, so Setup and the menu bar can offer the restart soon.
    for (const s of [20, 45, 90, 180, 300]) setTimeout(() => this.refreshInstalled().catch(() => {}), s * 1000).unref?.();
    return started;
  }

  // --- finishing updates by itself ---

  // Every half minute (main.mjs): looks at the Farplay.app on disk and, once nobody has needed Farplay for
  // IDLE_BEFORE_AUTO_MS, restarts into a newer copy that is already installed, or (when automatic updates are on)
  // installs a new release. Resolves to what it did: 'restart', 'update' or null.
  startMaintenance(everyMs = 30_000) {
    clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = setInterval(() => this.tick().catch(e => this.log.warn(`maintenance: ${e?.message ?? e}`)), everyMs);
    this.maintenanceTimer.unref?.();
  }

  async tick() {
    const t = this.now();
    if (this._busy()) this.lastBusyAt = t;
    if (this.updater?.checkForUpdate && !this.config.test && this.lastUpdateCheckAt !== null &&
        t - this.lastUpdateCheckAt >= (this.store.settings.autoUpdate ? AUTO_UPDATE_CHECK_EVERY_MS : UPDATE_CHECK_EVERY_MS)) {
      await this.checkForUpdates().catch(() => {});
    }
    await this.refreshInstalled();
    if (this._busy() || this.now() - this.lastBusyAt < IDLE_BEFORE_AUTO_MS) return null;
    if (this.installed) return this._autoRestart();
    if (this.update && this.store.settings.autoUpdate) return this._autoUpdate(this.update.version);
    return null;
  }

  // Someone connected, signing in or watching, or a pairing or guest link waiting to be used: a restart would cut them
  // off (links live only in memory).
  _busy() {
    return this.sessions.size > 0 || this.guests.size > 0 || !!this.auth.pairingInfo() || !!this.auth.guestInfo();
  }

  // An update that replaced the files on disk but couldn't restart Farplay leaves this (older) copy running, and macOS
  // won't let a copy whose files are gone record the screen. Spot it, so Setup and the menu bar can say "restart to
  // finish updating", and tick() can do it.
  async refreshInstalled() {
    if (!this.appPath || !this.updater?.installedVersion) return this.installed;
    const v = await this.updater.installedVersion(this.appPath);
    if (v === null) return this.installed; // mid-install, or unreadable: keep what was known
    const running = this.hv;
    const next = v !== running ? v : null;
    if (next !== (this.installed?.version ?? null) || (next && this.installed.sameSigner === false)) {
      // Signed like this one? Screen Recording and Accessibility belong to the signer: a copy signed otherwise needs
      // them given again, at the Mac.
      const sameSigner = next && this.signer ? (await this.updater.signerOf?.(this.appPath)) === this.signer : null;
      const was = this.installed;
      this.installed = next ? { version: next, sameSigner } : null;
      if (next && was?.version !== next) this.log.info(`Farplay ${next} is installed but ${running} is running: restarting finishes the update`);
      if (was?.version !== this.installed?.version || was?.sameSigner !== this.installed?.sameSigner) this._changed();
    }
    return this.installed;
  }

  async _autoRestart() {
    const { version, sameSigner } = this.installed;
    // Only into a copy signed like this one, which keeps Screen Recording and Accessibility (they can't be given
    // back from afar). Setup and the menu bar still offer the restart either way.
    if (sameSigner !== true) return null;
    if (this.store.autoTriedRecently('restart', version, AUTO_RESTART_RETRY_MS, this.now())) return null;
    this.store.noteAutoTry('restart', version, this.now());
    this.store.activity('settings', `Self-restart brought in Farplay ${version} (nobody playing)`);
    this.log.info(`restarting into ${version}`);
    this.app.command('relaunch', {});
    return 'restart';
  }

  async _autoUpdate(version) {
    if (!this.updater?.installUpdate || this.config.test) return null;
    if (this.store.autoTriedRecently('update', version, AUTO_UPDATE_RETRY_MS, this.now())) return null;
    this.store.noteAutoTry('update', version, this.now());
    this.store.activity('settings', `Self-updating to Farplay ${version} (nobody playing)`);
    await this.installUpdate();
    return 'update';
  }

  // Before 0.3.2 one workers.dev relay was built in as a sign-in site for every Mac. Since then a Mac's own relay
  // Worker becomes a sign-in site of that Mac only, when it is saved; a relay saved before that would stop accepting
  // sign-ins after the update (and its devices paired there with it), so it is added here, once. If the owner then
  // removes it in Setup, it stays removed.
  _keepOwnRelaySite() {
    const s = this.store;
    if (s.config.ownRelaySiteChecked) return;
    const base = this.workerRelay.base;
    if (base && !this.auth.siteFor(base)) {
      s.addSite({ origin: base, url: `${base}/connect` });
      s.activity('settings', `${base} stays a sign-in address (the Mac's Worker relay)`);
    }
    s.config.ownRelaySiteChecked = true;
    s.save();
  }

  // Test mode only: the controller states sent to the Pad, newest last.
  testPadEcho() {
    if (!this.config.test) throw new Error('Only available in test mode.');
    return [...this.pad.echo];
  }

  // Test mode only (GET /api/test/state on the Setup page): state() plus the inside view below.
  testState() {
    if (!this.config.test) throw new Error('Only available in test mode.');
    return { ...this.state(), debug: this.debug() };
  }

  // Test mode only: what the tests need to see beyond state().
  debug() {
    if (!this.config.test) throw new Error('Only available in test mode.');
    return {
      sessions: [...this.sessions].map(s => ({ sid: s.sid, route: s.route, state: s.state, step: s.step, stats: s.stats,
        media: s.media ? { ...s.media.totals } : null })),
      active: this.active?.sid ?? null,
      captureOn: this.captureOn,
      signaling: { ...this.signaling.stats, listening: this.signaling.listening },
      limits: JSON.parse(JSON.stringify(this.store.config.limits)),
      lastStep: this.store.config.totp.lastStep,
    };
  }

  // Ends every session (telling viewers why) and stops listening. Used when quitting.
  async shutdown(reason = 'quit') {
    this._endSessions(() => true, reason);
    clearTimeout(this.pairTimer);
    clearTimeout(this.guestTimer);
    this.pad.close();
    await this.signaling.close().catch(() => {});
  }
}
