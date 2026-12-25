// Which keyboard layout is on, and everything the player changed: keys edited in a built-in game, layouts of their
// own, games taken off the list. Remembered in this browser only. Damaged storage just means the built-in layouts.
import { GAMES, MOVES } from './games.js';
import { ACTIONS, canBind } from './keymap.js';
import { safeStorage } from '../ui/macs.js';

export const KEYS_STORE = 'farplay.keys.v1';
export const NAME_MAX = 28;
const MINE_MAX = 40;
const HOME = GAMES[0]; // always on the list
const builtIn = id => GAMES.find(g => g.id === id);
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const cleanName = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);

function cleanMap(raw) {
  if (!isObject(raw)) return null;
  const map = {};
  for (const [code, what] of Object.entries(raw)) if (canBind(code) && ACTIONS.includes(what)) map[code] = what;
  return map;
}

export class KeyBook {
  constructor({ storage = safeStorage(), onChange = () => {} } = {}) {
    Object.assign(this, { storage, onChange });
    this.active = HOME.id;
    this.move = 'wasd';
    this.edits = {};     // built-in id -> {wasd?, arrows?}
    this.mine = [];      // [{id, name, base, wasd, arrows}]
    this.hidden = [];    // built-in ids taken off the list
    this._load();
  }

  _load() {
    let d;
    try { d = JSON.parse(this.storage.getItem(KEYS_STORE) || '{}'); } catch { return; }
    if (!isObject(d)) return;
    if (MOVES.includes(d.move)) this.move = d.move;
    if (isObject(d.edits)) {
      for (const g of GAMES) {
        const e = d.edits[g.id];
        if (!isObject(e)) continue;
        const kept = {};
        for (const m of MOVES) { const map = cleanMap(e[m]); if (map) kept[m] = map; }
        if (Object.keys(kept).length) this.edits[g.id] = kept;
      }
    }
    for (const p of Array.isArray(d.mine) ? d.mine.slice(0, MINE_MAX) : []) {
      const name = cleanName(p?.name), wasd = cleanMap(p?.wasd), arrows = cleanMap(p?.arrows);
      if (!/^my-\d{1,6}$/.test(p?.id) || !name || !wasd || !arrows || this.mine.some(o => o.id === p.id)) continue;
      this.mine.push({ id: p.id, name, base: builtIn(p.base) ? p.base : HOME.id, wasd, arrows });
    }
    if (Array.isArray(d.hidden)) this.hidden = GAMES.map(g => g.id).filter(id => id !== HOME.id && d.hidden.includes(id));
    if (this.list().some(p => p.id === d.active)) this.active = d.active;
  }

  _save() {
    const { active, move, edits, mine, hidden } = this;
    try { this.storage.setItem(KEYS_STORE, JSON.stringify({ active, move, edits, mine, hidden })); } catch { /* not remembered, that's all */ }
    this.onChange();
  }

  // Everything on the list: [{id, name, mine}].
  list() {
    return [...GAMES.filter(g => !this.hidden.includes(g.id)).map(g => ({ id: g.id, name: g.name, mine: false })),
      ...this.mine.map(p => ({ id: p.id, name: p.name, mine: true }))];
  }

  _mine(id = this.active) { return this.mine.find(p => p.id === id); }
  _maps(id = this.active) {
    const own = this._mine(id);
    if (own) return own;
    const g = builtIn(id);
    return { wasd: this.edits[id]?.wasd ?? g.wasd, arrows: this.edits[id]?.arrows ?? g.arrows };
  }

  // The layout that is on: {id, name, mine, names, tip, padFirst, map, edited}.
  get current() {
    const own = this._mine();
    const g = builtIn(own?.base ?? this.active);
    return {
      id: this.active, name: own?.name ?? g.name, mine: !!own, names: g.names, tip: g.tip, padFirst: g.padFirst,
      map: this._maps()[this.move], edited: !own && !!this.edits[this.active]?.[this.move],
    };
  }

  use(id) {
    if (id === this.active || !this.list().some(p => p.id === id)) return false;
    this.active = id;
    this._save();
    return true;
  }

  setMove(move) {
    if (move === this.move || !MOVES.includes(move)) return false;
    this.move = move;
    this._save();
    return true;
  }

  _write(map) {
    const own = this._mine();
    if (own) own[this.move] = map;
    else (this.edits[this.active] ??= {})[this.move] = map;
    this._save();
  }

  // Gives `what` the key `code`, instead of its key `old` if there is one. A key does one thing: if it did something
  // else, that is returned ({took: what it did}), and it no longer does.
  bind(what, code, old = null) {
    if (!ACTIONS.includes(what) || !canBind(code)) return null;
    const map = { ...this.current.map };
    const took = map[code] && map[code] !== what ? map[code] : null;
    if (old && old !== code && map[old] === what) delete map[old];
    map[code] = what;
    this._write(map);
    return { took };
  }

  unbind(code) {
    const map = { ...this.current.map };
    if (!map[code]) return false;
    delete map[code];
    this._write(map);
    return true;
  }

  // A built-in game's own keys again, for the way of moving that is on.
  reset() {
    const e = this.edits[this.active];
    if (!e?.[this.move]) return false;
    delete e[this.move];
    if (!Object.keys(e).length) delete this.edits[this.active];
    this._save();
    return true;
  }

  // A layout of the player's own, starting as a copy of the one that is on (both ways of moving), and switched to.
  add(name) {
    name = cleanName(name);
    if (!name || this.mine.length >= MINE_MAX) return null;
    const from = this._maps();
    const n = Math.max(0, ...this.mine.map(p => Number(p.id.slice(3)))) + 1;
    const p = { id: `my-${n}`, name, base: this._mine()?.base ?? this.active, wasd: { ...from.wasd }, arrows: { ...from.arrows } };
    this.mine.push(p);
    this.active = p.id;
    this._save();
    return p.id;
  }

  rename(name) {
    const own = this._mine();
    name = cleanName(name);
    if (!own || !name) return false;
    own.name = name;
    this._save();
    return true;
  }

  get canRemove() { return this.active !== HOME.id; }

  // Takes the layout that is on off the list. Returns a function that puts everything back as it was.
  remove() {
    if (!this.canRemove) return null;
    const id = this.active;
    const at = this.mine.findIndex(p => p.id === id);
    const own = at >= 0 ? this.mine.splice(at, 1)[0] : null;
    if (!own) this.hidden.push(id);
    this.active = HOME.id;
    this._save();
    return () => {
      if (own) { if (!this._mine(own.id)) this.mine.splice(Math.min(at, this.mine.length), 0, own); }
      else this.hidden = this.hidden.filter(h => h !== id);
      this.active = id;
      this._save();
    };
  }

  // Built-in games that were taken off the list, all back.
  bringBack() {
    if (!this.hidden.length) return false;
    this.hidden = [];
    this._save();
    return true;
  }
}
