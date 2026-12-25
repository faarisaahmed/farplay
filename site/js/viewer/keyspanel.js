// The Game part of the Controls panel: pick the game, choose W A S D or the arrow keys, and change what a key does by
// clicking it and pressing another. Everything it changes goes through the KeyBook (keybook.js), which remembers it.
import { keyName, canBind } from './keymap.js';
import { NAME_MAX } from './keybook.js';

const GROUP = {
  stick: { name: 'Left stick', keys: ['L:up', 'L:left', 'L:down', 'L:right'] },
  look: { name: 'Right stick', keys: ['R:up', 'R:left', 'R:down', 'R:right'] },
  pad: { name: 'D-pad', keys: ['UP', 'LEFT', 'DOWN', 'RIGHT'] },
};
const ARROW = ['↑', '←', '↓', '→'];
const BUTTONS = ['A', 'B', 'X', 'Y', 'L', 'ZL', 'R', 'ZR', 'PLUS', 'MINUS', 'LSTICK', 'RSTICK', 'HOME', 'CAPTURE'];
const PLAIN = { PLUS: '+', MINUS: '−', LSTICK: 'Left stick press', RSTICK: 'Right stick press', HOME: 'Home', CAPTURE: 'Capture' };
const BADGE = { PLUS: '+', MINUS: '−', LSTICK: 'L3', RSTICK: 'R3', UP: 'D ↑', LEFT: 'D ←', DOWN: 'D ↓', RIGHT: 'D →' };

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// What a layout calls an action: "Dash", or the button's own name.
export function actionName(names, what) {
  for (const [g, { name, keys }] of Object.entries(GROUP)) {
    const i = keys.indexOf(what);
    if (i >= 0) return names[what] ?? `${names[g] ?? name} ${ARROW[i]}`;
  }
  return names[what] ?? PLAIN[what] ?? what;
}

export class KeysPanel {
  // root: #keysSec. focusGame(): hands the keyboard back to the game.
  constructor({ root, book, focusGame = () => {} }) {
    Object.assign(this, { root, book, focusGame });
    this.$ = id => root.querySelector(`#${id}`);
    this.listening = null; // {what, old}: the next key pressed is for this action
    this.lit = new Set();
    this.off = [];
    const on = (id, type, fn) => {
      const node = this.$(id);
      node.addEventListener(type, fn);
      this.off.push(() => node.removeEventListener(type, fn));
    };
    on('gameList', 'click', e => {
      const b = e.target.closest('[data-id]');
      if (b) { this._quiet(); this.book.use(b.dataset.id); }
    });
    on('moveWasd', 'click', () => { this._quiet(); this.book.setMove('wasd'); });
    on('moveArrows', 'click', () => { this._quiet(); this.book.setMove('arrows'); });
    on('keyList', 'click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.clear) this._clear(b.dataset.clear);
      else this._listen(b.dataset.what, b.dataset.code || null);
    });
    on('keysReset', 'click', () => { this._quiet(); this.book.reset(); this.say(`${this.book.current.name} has its own keys again.`); });
    on('keysNew', 'click', () => this._ask('new'));
    on('keysRename', 'click', () => this._ask('rename'));
    on('keysRemove', 'click', () => this._remove());
    on('keysBack', 'click', () => { this._quiet(); this.book.bringBack(); });
    on('keysNameCancel', 'click', () => this._ask(null));
    on('keysNameForm', 'submit', e => { e.preventDefault(); this._named(); });
    this.$('keysName').maxLength = NAME_MAX;
    this.render();
  }

  destroy() {
    for (const f of this.off) f();
    this.off = [];
    this._quiet();
    this._ask(null);
  }

  // The panel closed: a half-finished change is dropped.
  close() {
    this._ask(null);
    if (this.listening) this._stop();
    this._quiet();
  }

  // --- changing a key ---

  _listen(what, old) {
    const again = this.listening?.what === what && this.listening.old === old;
    this._quiet();
    this.listening = again ? null : { what, old };
    this.render();
    if (this.listening) this.say(`Press the key for ${actionName(this.book.current.names, what)}.`, { label: 'Cancel', onClick: () => this._stop() });
  }

  _stop() {
    this.listening = null;
    this._quiet();
    this.render();
  }

  _clear(code) {
    this.listening = null;
    this._quiet();
    this.book.unbind(code);
  }

  // Every key event comes here first (viewer.js). True when it was meant for this panel and the game mustn't see it.
  key(e, down) {
    if (this.swallow === e.code && !down) { this.swallow = null; return true; }
    if (!this.listening) return false;
    if (e.repeat) return true;
    const shift = /^Shift(Left|Right)$/.test(e.code);
    // Shift by itself is taken when it comes up again; with another key it makes a pair, unless the layout already
    // uses Shift as a key of its own.
    if (shift && down) { this.shift = e.code; return true; }
    if (shift && this.shift !== e.code) return true;
    if (!shift && !down) return false; // let go of something pressed before
    let code = e.code;
    if (!shift && e.shiftKey && !this.book.current.map.ShiftLeft && !this.book.current.map.ShiftRight) code = `Shift+${code}`;
    this.shift = null;
    if (!canBind(code) || e.ctrlKey || e.metaKey || e.altKey) {
      this.say('That key belongs to your computer. Press a different one.', { label: 'Cancel', onClick: () => this._stop() });
      return true;
    }
    const { what, old } = this.listening;
    this.listening = null;
    if (!shift) this.swallow = e.code;
    const { took } = this.book.bind(what, code, old) ?? {};
    const { names, map } = this.book.current;
    const none = took && !Object.values(map).includes(took);
    this.say(`${keyName(code)} is now ${actionName(names, what)}.${took ? ` It was ${actionName(names, took)}${none ? ', which has no key now' : ''}.` : ''}`);
    this.focusGame(); // so it can be tried at once
    return true;
  }

  // --- the list of layouts ---

  _ask(mode) {
    this.asking = mode;
    const form = this.$('keysNameForm');
    form.hidden = !mode;
    if (!mode) return;
    this.listening = null;
    this._quiet();
    this.render();
    const input = this.$('keysName');
    const { name } = this.book.current;
    input.value = mode === 'rename' ? name : `${name} 2`.slice(0, NAME_MAX);
    this.$('keysNameLabel').textContent = mode === 'rename' ? 'New name' : `Name (starts as a copy of ${name})`;
    input.focus();
    input.select();
  }

  _named() {
    const name = this.$('keysName').value.trim();
    if (!name) return;
    const isNew = this.asking === 'new';
    const ok = isNew ? this.book.add(name) : this.book.rename(name);
    this._ask(null);
    if (!ok) this.say('That is as many layouts as fit. Remove one first.');
    else if (isNew) this.say(`${this.book.current.name} is ready. Click any key to change it.`);
  }

  _remove() {
    this._ask(null);
    const { name } = this.book.current;
    const undo = this.book.remove();
    if (undo) this.say(`${name} is off the list.`, { label: 'Undo', onClick: () => { this._quiet(); undo(); } });
  }

  // A line at the foot of the section, with at most one thing to press.
  say(text, action) {
    const p = this.$('keyNote');
    p.replaceChildren(el('span', '', text));
    if (action) {
      const b = el('button', 'link', action.label);
      b.type = 'button';
      b.addEventListener('click', action.onClick);
      p.append(b);
    }
    p.hidden = false;
  }

  _quiet() { this.$('keyNote').hidden = true; }

  // --- drawing ---

  render() {
    const { book, $ } = this;
    const cur = book.current;
    const list = this.$('gameList');
    list.replaceChildren(...book.list().map(p => {
      const b = el('button', p.mine ? 'game mine' : 'game', p.name);
      b.type = 'button';
      b.dataset.id = p.id;
      b.setAttribute('aria-pressed', String(p.id === cur.id));
      return b;
    }));
    this.$('moveWasd').setAttribute('aria-pressed', String(book.move === 'wasd'));
    this.$('moveArrows').setAttribute('aria-pressed', String(book.move === 'arrows'));
    this.$('keyTip').textContent = cur.tip;
    this.$('keyTip').hidden = !cur.tip;
    this.$('keysReset').hidden = !cur.edited;
    this.$('keysRename').hidden = !cur.mine;
    this.$('keysRemove').hidden = !book.canRemove;
    this.$('keysBack').hidden = !book.hidden.length;

    const keysOf = {};
    for (const [code, what] of Object.entries(cur.map)) (keysOf[what] ??= []).push(code);
    this.chips = {};
    const used = [], spare = [];
    for (const [g, { name, keys }] of Object.entries(GROUP)) {
      if (keys.some(k => cur.names[k])) { // each direction does its own thing: a line each
        for (const k of keys) (keysOf[k] ? used : spare).push(this._row(cur.names[k] ?? actionName({}, k), BADGE[k], [k], keysOf));
        continue;
      }
      const row = this._row(cur.names[g] ?? name, cur.names[g] && cur.names[g] !== name ? name : '', keys, keysOf);
      if (keys.some(k => keysOf[k])) used.unshift(row); else spare.push(row);
    }
    // Moving comes first, then looking round.
    used.sort((a, b) => (b.dataset.wide ? 1 : 0) - (a.dataset.wide ? 1 : 0));
    const wide = used.filter(r => r.dataset.wide).sort((a, b) => a.dataset.order - b.dataset.order);
    const rest = used.filter(r => !r.dataset.wide);
    const named = [], plain = [];
    for (const n of BUTTONS) {
      const row = this._row(cur.names[n] ?? PLAIN[n] ?? n, cur.names[n] ? BADGE[n] ?? n : '', [n], keysOf);
      if (!keysOf[n] && !cur.names[n]) spare.push(row); else (cur.names[n] ? named : plain).push(row);
    }
    const box = this.$('keyList');
    const wasOpen = box.querySelector('details')?.open;
    box.replaceChildren(...wide, ...named, ...rest, ...plain);
    if (spare.length) {
      const d = el('details', 'keyspare');
      d.open = !!wasOpen;
      d.append(el('summary', '', `Not used by this layout (${spare.length})`), ...spare);
      box.append(d);
    }
    this._light();
  }

  _row(name, badge, whats, keysOf) {
    const row = el('div', 'krow');
    if (whats.length > 1) {
      row.dataset.wide = '1';
      row.dataset.order = String(Object.values(GROUP).findIndex(g => g.keys[0] === whats[0]));
    }
    const label = el('span', 'kname', name);
    if (badge) label.append(el('i', 'kbtn', badge));
    const caps = el('span', 'kcaps');
    whats.forEach((what, i) => {
      const slot = el('span', 'kslot');
      if (whats.length > 1) slot.append(el('i', 'kdir', ARROW[i]));
      const codes = keysOf[what] ?? [];
      const full = actionName(this.book.current.names, what);
      const l = this.listening?.what === what ? this.listening : null;
      for (const c of codes) slot.append(...this._chip(what, c, full, l?.old === c));
      if (l && !l.old) slot.append(...this._chip(what, null, full, true));
      else if (!codes.length) slot.append(...this._chip(what, null, full, false));
      else if (whats.length === 1 && codes.length < 3) {
        const add = el('button', 'kadd', '+');
        add.type = 'button';
        add.dataset.what = what;
        add.title = 'Add another key';
        add.setAttribute('aria-label', `Add another key for ${full}`);
        slot.append(add);
      }
      caps.append(slot);
    });
    row.append(label, caps);
    return row;
  }

  _chip(what, code, full, listening) {
    const b = el('button', 'kcap', listening ? 'Press…' : code ? keyName(code) : 'None');
    b.type = 'button';
    b.dataset.what = what;
    if (code) b.dataset.code = code;
    b.classList.toggle('empty', !code && !listening);
    b.classList.toggle('hear', listening);
    b.setAttribute('aria-label', listening ? `Waiting for the key for ${full}` : `${full}: ${code ? keyName(code) : 'no key'}. Change it`);
    (this.chips[what] ??= []).push(b);
    if (!listening || !code) return [b];
    const x = el('button', 'kclear', '×');
    x.type = 'button';
    x.dataset.clear = code;
    x.title = 'Take this key off';
    x.setAttribute('aria-label', `Take ${keyName(code)} off ${full}`);
    return [b, x];
  }

  // Lights the keys that are being pressed (the actions held right now).
  show(actions) {
    this.lit = new Set(actions);
    this._light();
  }

  _light() {
    for (const [what, chips] of Object.entries(this.chips)) for (const c of chips) c.classList.toggle('on', this.lit.has(what));
  }
}
