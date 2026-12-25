// Small viewer preferences remembered in this browser: picture quality, local sound, how controllers and the touch
// controls behave, whether the stats show, the last backup Mac name. Nothing here is secret. Missing or blocked
// storage just means the defaults every time.
import { safeStorage } from './macs.js';
import { QUALITY, DEFAULT_QUALITY } from '../shared/proto.js';

export const PREFS_KEY = 'farplay.prefs.v2';
export const TOUCH_MODES = ['auto', 'on', 'off'];
const CHOICES = { touch: TOUCH_MODES, touchSize: ['small', 'medium', 'large'], touchLead: ['auto', 'stick', 'pad'] };

export function defaultPrefs() {
  return {
    quality: DEFAULT_QUALITY,
    backupName: '',
    muted: false,          // this device's sound (the game's volume itself is set on the Mac: `volume` messages)
    stats: false,
    labels: false,         // a controller's buttons by their letters, not their position
    touch: 'auto',         // the on-screen controls: 'auto' (touch screens), 'on', 'off'
    touchSize: 'medium',   // how big they are
    touchLead: 'auto',     // what sits under the left thumb: 'auto' (what the game moves with), 'stick', 'pad'
    haptics: true,         // a short buzz on a touch-control press, where the device can
  };
}

export class Prefs {
  constructor({ storage = safeStorage() } = {}) {
    this.storage = storage;
    this.values = defaultPrefs();
    this.chosen = {};
    try {
      const saved = JSON.parse(storage.getItem(PREFS_KEY) || '{}');
      if (saved && typeof saved === 'object') {
        this.chosen = { ...saved };
        if (saved.quality in QUALITY) this.values.quality = saved.quality;
        if (typeof saved.backupName === 'string') this.values.backupName = saved.backupName.slice(0, 40);
        for (const k of ['muted', 'stats', 'labels', 'haptics']) if (typeof saved[k] === 'boolean') this.values[k] = saved[k];
        for (const [k, ok] of Object.entries(CHOICES)) if (ok.includes(saved[k])) this.values[k] = saved[k];
      }
    } catch { /* keep the defaults */ }
  }
  get(k) { return this.values[k]; }
  set(k, v) {
    this.values[k] = v;
    this.chosen[k] = v;
    try { this.storage.setItem(PREFS_KEY, JSON.stringify(this.chosen)); } catch { /* not remembered, that's all */ }
  }
}
