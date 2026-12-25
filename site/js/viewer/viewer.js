// The game screen: the Switch's picture and sound from the Mac, filling the window (16:9, letterboxed), a small
// auto-hiding top bar, the controller status, and three ways to play, all live at once: a controller paired with
// this device (viewer/gamepad.js), the on-screen touch controls (viewer/touchpad.js) and the keyboard
// (viewer/keymap.js, with a layout per game from viewer/keybook.js). Their states are merged and sent to the Mac as Switch controller states (viewer/pad.js), which
// the Mac passes to the Raspberry Pi pretending to be a Pro Controller.
//
// `session` is a ui/connection.js Connection (or the demo's stand-in, ui/demo.js): send(), sendInput(), sendPointer(),
// getStats(), stream, caps, via and the onstream / onmessage / onlink hooks.
import { PadSender, mergeStates, NEUTRAL } from './pad.js';
import { GamepadInput, gamepadName } from './gamepad.js';
import { KeyboardPad } from './keymap.js';
import { KeyBook } from './keybook.js';
import { KeysPanel } from './keyspanel.js';
import { TouchControls } from './touchpad.js';
import { Banners } from './banners.js';
import { readStats, summarize, linkQuality, QUALITY_WORDS, statsLines, selectedRoute } from './stats.js';
import { errorMessage } from '../ui/messages.js';
import { fillIcons, setIcon } from '../ui/icons.js';
import { QUALITY } from '../shared/proto.js';

const HIDE_AFTER_MS = 2800;   // the top bar tucks itself away after this long without the mouse or a tap
const PING_MS = 2000;
const STATS_MS = 1000;
const READY_NOTE_MS = 3500;   // "Controller ready" shows this long when it becomes ready, then only with the bar
const CAPTURE_ERRORS = ['no-capture-card', 'no-camera-permission', 'capture-failed'];
const choiceOf = q => (q === 'fast' ? 'smooth' : q);
const isField = t => !!t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable);

// What the controller chip says, from the Mac's pad report: {kind: good|warn|bad|busy|off, text, pair?}.
export function padSummary(pad, { caps = [] } = {}) {
  if (!pad || typeof pad !== 'object') return caps.includes('pad') ? { kind: 'warn', text: 'Checking the controller…' } : { kind: 'off', text: '' };
  if (!pad.set) return { kind: 'warn', text: "Pi isn't set up: open Farplay Setup on your Mac" };
  if (!pad.found) return { kind: 'warn', text: 'Pi not found: is Farplay Pad running?' };
  switch (pad.console) {
    case 'connected': return { kind: 'good', text: 'Controller ready' };
    case 'pairing': return { kind: 'busy', text: 'Pairing… open Change Grip/Order on your Switch' };
    case 'connecting': return { kind: 'busy', text: 'Connecting to your Switch…' };
    case 'unpaired': return { kind: 'warn', text: 'Pi not paired with your Switch', pair: true };
    case 'error': return { kind: 'bad', text: `Pi error: ${String(pad.error || 'something went wrong').slice(0, 80)}` };
    default: return { kind: 'busy', text: 'Pi found, waiting for your Switch…' };
  }
}

export class Viewer {
  constructor({ root, session, hi, ready, prefs, env, apple, touchFirst, log = () => {}, onLeave, onReconnect, onHome }) {
    Object.assign(this, { root, session, hi, ready, prefs, env, apple, touchFirst, log, onLeave, onReconnect, onHome });
    this.$ = id => document.getElementById(id);
    this.timers = [];
    this.listeners = [];
    this.pingN = 0;
    this.pingMs = null;
    this.lastSnap = null;
    this.summary = null;
    this.status = {};
    this.over = false;
    this.guest = ready.guest === true;
    this.pad = ready.pad ?? null;
    this.inputs = { gamepad: NEUTRAL, touch: NEUTRAL, keys: NEUTRAL };
    this.suspended = false;
    this.gamepadUsedAt = -Infinity;
  }

  get canPlay() { return !this.guest && !this.over; }

  mount() {
    const { root, session } = this;
    const $ = this.$;
    root.hidden = false;
    document.body.classList.add('viewing');
    root.classList.toggle('touch', !!this.touchFirst);
    root.classList.toggle('guest', this.guest);
    fillIcons(root);
    this.video = $('video');
    this.surface = $('surface');
    this.banners = new Banners($('banners'));
    this.banners.clear();
    for (const id of ['ended', 'notice', 'reconnecting', 'soundPrompt', 'controlsPanel', 'soundPop', 'padPair']) $(id).hidden = true;
    $('stats').hidden = !this.prefs.get('stats');
    $('tbStats').setAttribute('aria-pressed', String(!$('stats').hidden));
    $('tbName').textContent = this.ready.name || this.hi?.name || 'your Mac';

    const attach = stream => {
      if (this.video.srcObject !== stream) this.video.srcObject = stream;
      this._play();
    };
    if (session.stream) attach(session.stream);
    session.onstream = attach;
    session.onmessage = m => this._message(m);
    session.onlink = state => {
      if (this.over) return;
      $('reconnecting').hidden = state !== 'disconnected';
      if (state === 'disconnected') this._releasePad();
    };

    // --- playing ---
    this.sender = new PadSender({
      send: m => this.session.sendPointer(m),
      sendReliable: m => this.session.sendInput(m),
    });
    if (!this.guest) {
      this.book = new KeyBook({ onChange: () => this._layoutChanged() });
      this.keyboard = new KeyboardPad(this.book.current.map);
      this.gamepads = new GamepadInput({
        labels: () => this.prefs.get('labels'),
        onState: st => { this.inputs.gamepad = st; this._push(); },
        onActive: () => this._gamepadUsed(),
        onConnect: gp => this._gamepadsChanged(gp, true),
        onDisconnect: gp => this._gamepadsChanged(gp, false),
      });
      this.gamepads.start();
      this.touch = new TouchControls({
        root: $('touchControls'),
        onState: st => { this.inputs.touch = st; this._push(); },
        haptics: () => this.prefs.get('haptics'),
        onTouch: () => this._touchUsed(),
        options: () => ({ size: this.prefs.get('touchSize'), lead: this.prefs.get('touchLead') }),
      });
      this.touch.setGame(this.book.current);
      this.keysPanel = new KeysPanel({ root: $('keysSec'), book: this.book, focusGame: () => this._focusGame() });
      root.classList.toggle('has-keys', !this.touchFirst);
      this._on(window, 'keydown', e => this._key(e, true), true);
      this._on(window, 'keyup', e => this._key(e, false), true);
      this._on(window, 'blur', () => this._suspend(true));
      this._on(window, 'focus', () => this._suspend(false));
      this._on(document, 'visibilitychange', () => this._suspend(document.visibilityState !== 'visible'));
    }
    this._applyTouchMode();
    this._wireToolbar();
    this._wireControlsPanel();
    this._fillGames();
    this._wireSound();

    // --- the Mac's settings, as it sent them ---
    const q = choiceOf(this.prefs.get('quality'));
    $('tbQuality').value = q in QUALITY && !this.guest ? q : choiceOf(this.ready.quality) in QUALITY ? choiceOf(this.ready.quality) : 'balanced';
    if (!this.guest && q in QUALITY && q !== this.ready.quality) session.send({ t: 'quality', preset: q });
    this._showVolume(this.ready.volume);
    this._showPad(this.ready.pad, { first: true });
    if (this.guest) {
      this.banners.show('guest', { kind: 'info', icon: 'eye', title: "Front-row seat.",
        body: 'You get the picture and the sound; someone else has the controller.', dismissible: true });
    }

    // The picture's size on this screen first: the Mac waits for it before it starts the picture.
    this._reportView(true);
    this._on(window, 'resize', () => this._reportView());
    this._on(this.video, 'resize', () => this._reportView());
    this._every(PING_MS, () => this._ping());
    this._every(STATS_MS, () => this._stats());
    this._ping();
    this._keepAwake();
    this._on(document, 'visibilitychange', () => { if (document.visibilityState === 'visible') this._keepAwake(); });
    this._on(document, 'fullscreenchange', () => this._fullscreenChanged());
    this._on(document, 'webkitfullscreenchange', () => this._fullscreenChanged());
    // Any tap or key may be the one the browser needs before it plays sound.
    this._on(root, 'pointerdown', e => this._activity(e), true);
    this._on(root, 'pointermove', e => { if (e.pointerType === 'mouse') this._activity(e); });
    this.surface.focus({ preventScroll: true });
    this._showBar();
  }

  // The session ended (the Mac said bye, the network went): freeze the picture and say what happened.
  ended(m, { canReconnect = true } = {}) {
    if (this.over) return;
    this._releasePad();
    this.over = true;
    this._letSleep();
    this._clearTimers();
    this.$('reconnecting').hidden = true;
    this.$('notice').hidden = true;
    this.$('soundPrompt').hidden = true;
    this.$('controlsPanel').hidden = true;
    this.$('soundPop').hidden = true;
    this.$('padPair').hidden = true;
    this.root.classList.add('over');
    this.$('endedTitle').textContent = m.title;
    this.$('endedBody').textContent = m.body;
    const again = this.$('btnReconnect');
    again.hidden = !canReconnect;
    again.onclick = () => this.onReconnect();
    this.$('btnEndHome').onclick = () => this.onHome();
    this.$('ended').hidden = false;
    this.$('endedTitle').focus();
  }

  destroy() {
    if (!this.over) this._releasePad();
    this.over = true;
    this._letSleep();
    this.sender?.destroy();
    this.gamepads?.stop();
    this.touch?.destroy();
    this.keysPanel?.destroy();
    for (const [el, type, fn, opts] of this.listeners) el.removeEventListener(type, fn, opts);
    this.listeners = [];
    this._clearTimers();
    clearTimeout(this.hideTimer);
    clearTimeout(this.viewTimer);
    clearTimeout(this.readyTimer);
    clearTimeout(this.volTimer);
    if (this.session) { this.session.onmessage = this.session.onstream = this.session.onlink = () => {}; }
    if (this.video) { this.video.pause(); this.video.srcObject = null; }
    this.banners?.clear();
    for (const id of ['ended', 'notice', 'reconnecting', 'soundPrompt', 'controlsPanel', 'soundPop', 'padPair']) this.$(id).hidden = true;
    this.root.classList.remove('bar-on', 'touch', 'guest', 'over', 'tc-on', 'idle', 'has-keys');
    this.root.hidden = true;
    document.body.classList.remove('viewing');
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  }

  // The browser refused to start the sound by itself (the demo says so with ?sound=blocked).
  soundBlocked() {
    this.video.muted = true;
    this.$('soundPrompt').hidden = false;
    this._soundUi();
  }

  // --- controller state ---

  _push() {
    if (!this.canPlay || this.suspended) return;
    this.sender.update(mergeStates([this.inputs.gamepad, this.inputs.touch, this.inputs.keys]));
  }

  // Let go of everything at the Mac (reliably), and forget what the keyboard and touch held.
  _releasePad() {
    if (this.guest || !this.sender) return;
    this.keyboard?.clear();
    this.inputs.keys = NEUTRAL;
    if (this.touch?.fingers.size) this.touch.releaseAll();
    this.inputs.touch = NEUTRAL;
    this.sender.release();
  }

  // The page went to the background or lost focus: release everything until it's back.
  _suspend(on) {
    if (on === this.suspended || this.over) return;
    this.suspended = on;
    if (on) this._releasePad();
    else this._push();
  }

  _key(e, down) {
    if (!this.canPlay) return;
    const kb = this.keyboard;
    // A Mac says nothing when a key comes up while ⌘ is down, so ⌘ lets go of everything: nothing can get stuck.
    if (e.key === 'Meta' && kb.clear()) this._keysHeld();
    // Choosing a new key in the Controls panel: this press is for that.
    if (this.keysPanel.key(e, down)) { e.preventDefault(); e.stopPropagation(); return; }
    if (e.key === 'Escape' && down && (!this.$('controlsPanel').hidden || !this.$('soundPop').hidden)) {
      this._closePanels();
      e.preventDefault();
      return;
    }
    // Typing in our own fields, a focused button's Enter and Space, and walking through the buttons with Tab stay with
    // the page. (A key that is already down still has to come up.)
    if (down && !kb.held.has(e.code)) {
      if (isField(e.target)) return;
      const onButton = !!e.target?.closest?.('button, summary');
      if (onButton && ['Enter', 'Space', 'NumpadEnter'].includes(e.code)) return;
      if (e.code === 'Tab' && e.target !== this.surface && e.target !== document.body) return;
    }
    const mine = down ? kb.down(e.code, { shift: e.shiftKey, ctrl: e.ctrlKey, meta: e.metaKey, alt: e.altKey }) : kb.up(e.code);
    if (!mine) return;
    e.preventDefault();
    e.stopPropagation();
    if (down) this._activity(e);
    this.root.classList.add('has-keys'); // a keyboard on a phone or tablet: the panel shows its keys too
    this._keysHeld();
  }

  // What the keyboard holds changed: send it, and light it up in the panel.
  _keysHeld() {
    this.inputs.keys = this.keyboard.state;
    this._push();
    if (!this.$('controlsPanel').hidden) this.keysPanel.show(this.keyboard.actions);
  }

  _focusGame() { this.surface.focus({ preventScroll: true }); }

  // Another game, other keys, or the other way of moving.
  _layoutChanged() {
    const { current } = this.book;
    if (this.keyboard.use(current.map)) this._keysHeld();
    this.touch.setGame(current);
    this.keysPanel.render();
    this._fillGames();
  }

  // The game picker in the bar.
  _fillGames() {
    const wrap = this.$('tbGameWrap'), sel = this.$('tbGame');
    wrap.hidden = this.guest;
    if (this.guest) return;
    sel.replaceChildren(...this.book.list().map(p => new Option(p.name, p.id)), new Option('Change keys…', 'edit'));
    sel.value = this.book.active;
  }

  _gamepadUsed() {
    const first = !(this.gamepadUsedAt > 0);
    this.gamepadUsedAt = performance.now();
    if (first) this._applyTouchMode();
  }

  _touchUsed() {
    this.gamepadUsedAt = -Infinity;
    this._applyTouchMode();
  }

  _gamepadsChanged(gp, connected) {
    this._fillGamepadList();
    if (!connected) {
      // A controller that goes away mid-press must not leave anything held.
      this.inputs.gamepad = NEUTRAL;
      this.sender.release();
      this._push();
      this.gamepadUsedAt = -Infinity;
      this._applyTouchMode();
      this.banners.show('gamepad', { kind: 'warn', icon: 'gamepad', title: 'Controller disconnected.', body: 'Everything was let go.', dismissible: true });
      clearTimeout(this.gpNoteTimer);
      this.gpNoteTimer = setTimeout(() => this.banners.hide('gamepad'), 4000);
    } else {
      this.banners.show('gamepad', { kind: 'good', icon: 'gamepad', title: 'Controller connected.',
        body: `${gamepadName(gp?.id)} is ready to play.`, dismissible: true });
      clearTimeout(this.gpNoteTimer);
      this.gpNoteTimer = setTimeout(() => this.banners.hide('gamepad'), 3000);
    }
  }

  // Touch controls: shown on touch screens (or always, or never, as chosen), out of the way while a controller is used.
  _applyTouchMode() {
    const mode = this.prefs.get('touch');
    const wanted = !this.guest && !this.over && (mode === 'on' || (mode === 'auto' && !!this.touchFirst));
    // They step aside as soon as a controller is used; a touch on the screen brings them back.
    const show = wanted && (mode === 'on' || !(this.gamepadUsedAt > 0));
    if (!show && this.touch?.fingers.size) this.touch.releaseAll();
    this.$('touchControls').hidden = !show;
    this.root.classList.toggle('tc-on', show);
  }

  // --- messages from the Mac ---

  _message(m) {
    if (m.t === 'pong') {
      if (typeof m.ts === 'number') this.pingMs = Math.max(0, performance.now() - m.ts);
    } else if (m.t === 'status') {
      this._applyStatus(m);
    } else if (m.t === 'error') {
      this._showError(m.code, m.message);
    }
  }

  _applyStatus(st) {
    Object.assign(this.status, st);
    if ('link' in st) {
      if (st.link === 'slow' || st.link === 'bad') {
        const smooth = this.$('tbQuality').value === 'smooth';
        this.banners.show('slow', { kind: 'warn', icon: 'warn', title: 'The line is slow.',
          body: smooth ? 'The game may lag or look soft.' : 'Steady sends a smaller picture so the game keeps up.',
          action: smooth || this.guest ? undefined : { label: 'Switch to Steady', onClick: () => this._setQuality('smooth') },
          dismissible: true });
      } else {
        this.banners.hide('slow');
      }
    }
    if ('pad' in st) this._showPad(st.pad);
    if ('volume' in st) this._showVolume(st.volume);
    // Frames are flowing again: whatever stopped the capture card is sorted.
    if (st.fps > 0 && this.noticeCode && this.noticeCode !== 'no-camera-permission') this._hideNotice();
  }

  _showError(code, text) {
    const e = errorMessage(code, text);
    if (CAPTURE_ERRORS.includes(code)) {
      this.noticeCode = code;
      const $ = this.$;
      $('noticeTitle').textContent = e.title;
      $('noticeBody').textContent = e.body;
      setIcon($('noticeIcon'), code === 'no-camera-permission' ? 'camera' : 'card');
      $('notice').hidden = false;
      return;
    }
    this.banners.show('error', { kind: 'bad', icon: 'warn', title: e.title + '.', body: e.body, dismissible: true });
  }

  _hideNotice() {
    this.noticeCode = null;
    this.$('notice').hidden = true;
  }

  // The controller chip and the "pair with your Switch" card.
  _showPad(pad, { first = false } = {}) {
    if (pad !== undefined) this.pad = pad;
    const chip = this.$('padChip');
    if (this.guest) { chip.hidden = true; return; }
    const sum = padSummary(this.pad, { caps: this.session.caps ?? [] });
    chip.hidden = sum.kind === 'off';
    chip.dataset.kind = sum.kind;
    this.$('padChipText').textContent = sum.text;
    chip.title = sum.text;
    const was = this.padKind;
    this.padKind = sum.kind;
    // Ready: say so for a moment, then only along with the bar. Anything else stays up until it's sorted.
    clearTimeout(this.readyTimer);
    this.root.classList.toggle('pad-note', sum.kind !== 'good' || first || was !== 'good');
    if (sum.kind === 'good') this.readyTimer = setTimeout(() => this.root.classList.remove('pad-note'), READY_NOTE_MS);
    // The pairing card: while the Pi is there but not paired, or pairing.
    const card = this.$('padPair');
    const pairing = this.pad?.found && this.pad.console === 'pairing';
    if (sum.pair || pairing) {
      if (!this.pairDismissed || pairing) card.hidden = false;
      card.classList.toggle('busy', !!pairing);
      this.$('padPairBtn').disabled = !!pairing;
      this.$('padPairBtn').textContent = pairing ? 'Pairing…' : 'Pair';
    } else {
      card.hidden = true;
      this.pairDismissed = false;
    }
    this.$('optPairWrap').hidden = !(this.pad?.found);
  }

  _pairPad() {
    if (!this.canPlay) return;
    this.session.send({ t: 'pad-pair' });
    this.$('padPairBtn').disabled = true;
    this.$('padPairBtn').textContent = 'Pairing…';
    this.$('padPair').classList.add('busy');
  }

  // --- the top bar ---

  _wireToolbar() {
    const $ = this.$;
    const on = (id, ev, fn) => this._on($(id), ev, fn);
    on('tbQuality', 'change', () => { this._setQuality($('tbQuality').value); this.surface.focus({ preventScroll: true }); });
    on('tbGame', 'change', () => {
      const id = $('tbGame').value;
      if (id === 'edit') {
        $('tbGame').value = this.book.active;
        if ($('controlsPanel').hidden) this._togglePanel('controlsPanel', 'tbControls');
      } else {
        this.book.use(id);
      }
      this._focusGame();
    });
    // After a click on the bar the keyboard is the game's again (otherwise Space would press that button once more).
    on('toolbar', 'click', e => { if (e.detail > 0 && e.target.closest('button') && !this.over) this._focusGame(); });
    on('tbStats', 'click', () => {
      const p = $('stats');
      p.hidden = !p.hidden;
      this.prefs.set('stats', !p.hidden);
      $('tbStats').setAttribute('aria-pressed', String(!p.hidden));
      if (!p.hidden) this._stats();
    });
    on('tbFull', 'click', () => this._toggleFullscreen());
    on('tbBye', 'click', () => {
      this._releasePad();
      this.onLeave();
    });
    on('tbControls', 'click', () => this._togglePanel('controlsPanel', 'tbControls'));
    on('controlsClose', 'click', () => this._closePanels());
    on('handle', 'click', () => this._showBar());
    on('padChip', 'click', () => {
      if (this.padKind === 'warn' && this.pad?.found && this.pad.console === 'unpaired') {
        this.pairDismissed = false;
        $('padPair').hidden = false;
      } else {
        this._togglePanel('controlsPanel', 'tbControls');
      }
    });
    on('padPairBtn', 'click', () => this._pairPad());
    on('padPairClose', 'click', () => { this.pairDismissed = true; $('padPair').hidden = true; });
    on('noticeLeave', 'click', () => { this._releasePad(); this.onLeave(); });
    on('noticeHide', 'click', () => this._hideNotice());
    // A tap on the picture itself (not a control) shows or hides the bar.
    on('surface', 'click', () => {
      if (this.root.classList.contains('bar-on') && this.touchFirst) this._hideBar(); else this._showBar();
    });
    for (const id of ['toolbar', 'controlsPanel', 'soundPop']) {
      this._on($(id), 'pointerenter', () => { this.overBar = true; this._showBar(); });
      this._on($(id), 'pointerleave', () => { this.overBar = false; this._scheduleHide(); });
    }
    this.$('tbQuality').disabled = this.guest;
  }

  _activity(e) {
    if (this.over) return;
    if (e?.pointerType === 'mouse' || e?.type === 'pointermove') this._showBar();
    if (e?.pointerType === 'touch' && this.gamepadUsedAt > 0) this._touchUsed();
    this.root.classList.remove('idle');
    // A tap or key is what a browser needs before it plays sound.
    if (!this.$('soundPrompt').hidden && e?.type !== 'pointermove') this._unblockSound();
  }

  _showBar() {
    if (this.over) return;
    this.root.classList.add('bar-on');
    this.root.classList.remove('idle');
    this._scheduleHide();
  }

  _hideBar() {
    clearTimeout(this.hideTimer);
    if (this.overBar || !this.$('controlsPanel').hidden || !this.$('soundPop').hidden) return;
    if (this.root.contains(document.activeElement) && document.activeElement?.closest?.('#toolbar') && document.activeElement.tagName === 'SELECT') return;
    this.root.classList.remove('bar-on');
    this.root.classList.add('idle');
  }

  _scheduleHide() {
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this._hideBar(), HIDE_AFTER_MS);
  }

  _togglePanel(id, buttonId) {
    const p = this.$(id);
    const open = p.hidden;
    this._closePanels();
    p.hidden = !open;
    this.$(buttonId)?.setAttribute('aria-expanded', String(open));
    if (open) {
      if (id === 'controlsPanel') this._fillGamepadList();
      this._showBar();
    } else {
      this._focusGame();
    }
  }

  _closePanels() {
    const inside = document.activeElement?.closest?.('#controlsPanel, #soundPop');
    this.keysPanel?.close();
    for (const [id, b] of [['controlsPanel', 'tbControls'], ['soundPop', 'tbSound']]) {
      this.$(id).hidden = true;
      this.$(b).setAttribute('aria-expanded', 'false');
    }
    if (inside) this._focusGame();
    this._scheduleHide();
  }

  // --- the Controls panel: controllers, touch, keyboard ---

  _wireControlsPanel() {
    const $ = this.$;
    $('optLabels').checked = !!this.prefs.get('labels');
    this._on($('optLabels'), 'change', () => {
      this.prefs.set('labels', $('optLabels').checked);
      this.gamepads?.poll();
    });
    $('optTouch').value = this.prefs.get('touch');
    this._on($('optTouch'), 'change', () => {
      this.prefs.set('touch', $('optTouch').value);
      this.gamepadUsedAt = -Infinity;
      this._applyTouchMode();
    });
    $('hapticsWrap').hidden = typeof navigator.vibrate !== 'function';
    $('optHaptics').checked = !!this.prefs.get('haptics');
    this._on($('optHaptics'), 'change', () => this.prefs.set('haptics', $('optHaptics').checked));
    this._on($('optKeyframe'), 'click', () => { this.session.send({ t: 'keyframe' }); this._closePanels(); });
    this._on($('optPair'), 'click', () => { this._closePanels(); this.pairDismissed = false; $('padPair').hidden = false; });
    for (const [id, pref] of [['optTouchSize', 'touchSize'], ['optTouchLead', 'touchLead']]) {
      $(id).value = this.prefs.get(pref);
      this._on($(id), 'change', () => { this.prefs.set(pref, $(id).value); this.touch?.layout(); });
    }
    // What this device plays with comes first in the panel.
    const keys = $('keysSec'), touch = $('touchSec');
    if (this.touchFirst) $('controllerSec').before(keys, touch); else $('controllerSec').before(keys);
    keys.hidden = this.guest;
  }

  _fillGamepadList() {
    const ul = this.$('gamepadList');
    if (!ul) return;
    const pads = this.gamepads?.list() ?? [];
    ul.replaceChildren();
    for (const g of pads) {
      const li = document.createElement('li');
      li.textContent = g.name;
      ul.append(li);
    }
    this.$('gamepadNone').hidden = pads.length > 0;
  }

  // --- sound ---

  _wireSound() {
    const $ = this.$;
    this._on($('tbSound'), 'click', () => this._togglePanel('soundPop', 'tbSound'));
    this._on($('optMute'), 'change', () => this._setMuted(!$('optMute').checked));
    this._on($('soundPrompt'), 'click', () => this._unblockSound());
    const vol = $('tbVolume');
    const send = final => {
      const now = performance.now();
      if (!final && now - (this.volSentAt ?? 0) < 120) return;
      this.volSentAt = now;
      this.session.send({ t: 'volume', v: Math.round(Number(vol.value)) / 100 });
    };
    this._on(vol, 'input', () => { this.volDragged = performance.now(); $('tbVolumeOut').textContent = `${vol.value}%`; send(false); });
    this._on(vol, 'change', () => { this.volDragged = performance.now(); send(true); });
    const canVolume = !this.guest && (this.session.caps?.includes('volume') ?? false);
    $('volumeWrap').hidden = !canVolume;
  }

  _showVolume(v) {
    if (!Number.isFinite(v)) return;
    const vol = this.$('tbVolume');
    if (performance.now() - (this.volDragged ?? -Infinity) < 800 || document.activeElement === vol) return;
    vol.value = String(Math.round(Math.min(1.5, Math.max(0, v)) * 100));
    this.$('tbVolumeOut').textContent = `${vol.value}%`;
  }

  async _play() {
    const v = this.video;
    const hasAudio = this.ready.audio !== false && (v.srcObject?.getAudioTracks?.().length ?? 0) > 0;
    v.muted = !hasAudio || this.prefs.get('muted');
    try {
      await v.play();
    } catch (e) {
      if (e.name !== 'NotAllowedError') return;
      // The browser wants a tap before it plays sound: play silently now, and offer the tap.
      v.muted = true;
      try { await v.play(); } catch {}
      if (hasAudio && !this.prefs.get('muted')) this.$('soundPrompt').hidden = false;
    }
    // Over the Worker relay the sound waits for a tap too (the browser paused its audio context).
    if (hasAudio && !this.prefs.get('muted') && this.session.media?.soundPaused) {
      this.$('soundPrompt').hidden = false;
      clearInterval(this.soundCheck);
      this.soundCheck = setInterval(() => {
        if (this.session.media?.soundPaused) return;
        this.$('soundPrompt').hidden = true;
        clearInterval(this.soundCheck);
      }, 500);
      this.timers.push(this.soundCheck);
    }
    this._soundUi();
  }

  _unblockSound() {
    if (this.prefs.get('muted')) { this.$('soundPrompt').hidden = true; return; }
    this._setMuted(false);
  }

  _setMuted(muted) {
    const v = this.video;
    v.muted = muted;
    this.prefs.set('muted', muted);
    if (!muted) v.play().catch(() => {});
    if (!muted) this.session.media?.resume?.();
    this.$('soundPrompt').hidden = true;
    this._soundUi();
  }

  _soundUi() {
    const muted = this.video.muted;
    const b = this.$('tbSound');
    setIcon(b, muted ? 'muted' : 'sound');
    b.setAttribute('aria-label', muted ? 'Sound, now off' : 'Sound');
    b.title = muted ? 'Sound is off on this device' : 'Sound';
    this.$('optMute').checked = !muted;
  }

  // --- regular checks ---

  _ping() {
    this.session.send({ t: 'ping', n: ++this.pingN, ts: Math.round(performance.now() * 10) / 10 });
  }

  async _stats() {
    let report;
    try { report = await this.session.getStats(); } catch { return; }
    if (this.over) return;
    const snap = readStats(report);
    if (snap.video) {
      this.summary = summarize(this.lastSnap, snap);
      this.lastSnap = snap;
    }
    const sum = this.summary || summarize(null, snap);
    const q = linkQuality({ rttMs: this.pingMs ?? sum.rttMs, lossPct: sum.lossPct, macSaysSlow: this.status.link === 'slow' });
    const dot = this.$('dot');
    dot.className = `dot ${q}`;
    dot.setAttribute('aria-label', QUALITY_WORDS[q]);
    dot.title = QUALITY_WORDS[q];
    const panel = this.$('stats');
    if (panel.hidden) return;
    const route = this.session.via === 'relay' ? 'worker' : selectedRoute(report);
    const lines = statsLines(sum, { pingMs: this.pingMs, decoder: snap.video?.decoder, route });
    if (this.status.fps != null || this.status.kbps != null) {
      lines.push(['Mac sends', `${this.status.fps ?? '–'} fps, ${this.status.kbps ?? '–'} kbit/s`]);
    }
    if (!this.guest) lines.push(['Controller', `${this.sender.sent} states sent`]);
    const dl = document.createElement('dl');
    for (const [k, v] of lines) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.append(dt, dd);
    }
    panel.replaceChildren(dl);
  }

  // How big the game is on this screen, in device pixels (longest edge): the Mac never sends more pixels than that,
  // so a phone gets a smaller, smoother picture on the same link. The first report goes at once (the Mac waits for it
  // before starting the picture); later ones a moment after things settle, and only when it changed by over 8%.
  _reportView(first = false) {
    if (this.guest || !this.session.caps?.includes('view')) return;
    clearTimeout(this.viewTimer);
    const go = () => {
      if (this.over) return;
      const box = this.surface.getBoundingClientRect();
      const vw = this.video.videoWidth || 1920, vh = this.video.videoHeight || 1080;
      if (!(box.width > 0 && box.height > 0)) return;
      const scale = Math.min(box.width / vw, box.height / vh); // object-fit: contain
      const edge = Math.round(Math.max(vw, vh) * scale * (window.devicePixelRatio || 1));
      if (this.lastViewEdge && Math.abs(edge - this.lastViewEdge) < this.lastViewEdge * 0.08) return;
      this.lastViewEdge = edge;
      this.session.send({ t: 'view', edge });
    };
    if (first || !this.lastViewEdge) go();
    else this.viewTimer = setTimeout(go, 600);
  }

  _setQuality(preset) {
    if (!(preset in QUALITY) || this.guest) return;
    this.$('tbQuality').value = preset;
    this.prefs.set('quality', preset);
    this.session.send({ t: 'quality', preset });
    if (this.status.link === 'slow') this._applyStatus({ link: 'slow' });
  }

  async _keepAwake() {
    if (this.over || !navigator.wakeLock || (this.wakeLock && !this.wakeLock.released)) return;
    try { this.wakeLock = await navigator.wakeLock.request('screen'); } catch { /* not allowed here; no matter */ }
    if (this.over) this._letSleep();
  }

  _letSleep() {
    const w = this.wakeLock;
    this.wakeLock = null;
    w?.release?.().catch?.(() => {});
  }

  // --- full screen ---

  _toggleFullscreen() {
    const d = document;
    if (d.fullscreenElement || d.webkitFullscreenElement) {
      (d.exitFullscreen || d.webkitExitFullscreen).call(d)?.catch?.(() => {});
      return;
    }
    const el = this.root;
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!req) {
      // iPhone Safari has no full screen for pages: a home-screen app opens full screen instead.
      this.banners.show('fullscreen', { kind: 'info', icon: 'fullscreen', title: 'iPhones only do this from the home screen.',
        body: 'In Safari, use Share › Add to Home Screen, then start Farplay with its new icon.', dismissible: true });
      return;
    }
    Promise.resolve(req.call(el, { navigationUI: 'hide' })).then(() => {
      // Phones: turn to landscape and stay there while playing.
      if (this.touchFirst) screen.orientation?.lock?.('landscape').catch(() => {});
      navigator.keyboard?.lock?.(['Escape']).catch?.(() => {});
    }, () => {});
  }

  _fullscreenChanged() {
    const full = !!(document.fullscreenElement || document.webkitFullscreenElement);
    const b = this.$('tbFull');
    setIcon(b, full ? 'fullscreen-exit' : 'fullscreen');
    b.setAttribute('aria-label', full ? 'Leave full screen' : 'Full screen');
    b.title = full ? 'Leave full screen' : 'Full screen';
    if (!full) { try { screen.orientation?.unlock?.(); } catch {} navigator.keyboard?.unlock?.(); }
    this._reportView();
  }

  // --- small helpers ---

  _on(el, type, fn, opts) {
    el.addEventListener(type, fn, opts);
    this.listeners.push([el, type, fn, opts]);
  }

  _every(ms, fn) { this.timers.push(setInterval(fn, ms)); }

  _clearTimers() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }
}
