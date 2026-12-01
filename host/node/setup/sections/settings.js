// Settings, in three cards (the 6-digit code switches, video quality, and "This Mac"): each change is saved straight
// away (no Save button). If Farplay refuses one, the control goes back to what it was and the reason is shown in that
// control's own card.
import { $, setText, show, say } from '../lib/dom.js';

const IDLE_LABEL = (m) => (m === 0 ? 'Never' : m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`);

export function settings(ctx) {
  const idle = $('setIdle');
  const pending = new Set(); // settings being saved right now: live updates don't overwrite them meanwhile
  const savedTimers = new Map();

  async function save(control, key, value, revert) {
    const card = control.closest('.card');
    const saved = card.querySelector('.saved');
    const error = card.querySelector('.msg.bad');
    pending.add(key);
    say(error, '');
    setText(saved, 'Saving…');
    try {
      await ctx.post('updateSettings', { patch: { [key]: value } });
      setText(saved, 'Saved.');
      clearTimeout(savedTimers.get(card));
      savedTimers.set(card, setTimeout(() => setText(saved, ''), 2500));
    } catch (e) {
      revert();
      setText(saved, '');
      say(error, e?.message || 'That setting couldn\'t be changed. Please try again.');
    } finally {
      pending.delete(key);
      render(ctx.state);
    }
  }

  const switches = [...document.querySelectorAll('input[data-setting]')];
  // The game volume slider: shown as a percentage, saved when let go (0–1.5).
  const sliders = [...document.querySelectorAll('input[type=range][data-level]')];
  const showLevel = (input) => setText($(`${input.id}Out`), Number(input.value) === 0 ? 'Silent' : `${input.value}%`);
  for (const input of sliders) {
    input.addEventListener('input', () => showLevel(input));
    input.addEventListener('change', () => {
      const before = ctx.state?.settings?.[input.dataset.level];
      save(input, input.dataset.level, Number(input.value) / 100, () => {
        if (typeof before === 'number') input.value = String(Math.round(before * 100));
        showLevel(input);
      });
    });
  }
  for (const input of switches) {
    input.addEventListener('change', () => {
      const want = input.checked;
      save(input, input.dataset.setting, want, () => { input.checked = !want; });
    });
  }
  idle.addEventListener('change', () => {
    const before = String(ctx.state?.settings?.idleMinutes ?? '');
    save(idle, 'idleMinutes', Number(idle.value), () => { idle.value = before; });
  });
  for (const radio of document.querySelectorAll('#setQuality input[type=radio]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      const before = ctx.state?.settings?.quality;
      save(radio, 'quality', radio.value, () => {
        for (const r of document.querySelectorAll('#setQuality input[type=radio]')) r.checked = r.value === before;
      });
    });
  }

  function render(st) {
    if (!st) return;
    const s = st.settings ?? {};
    for (const input of switches) {
      if (!pending.has(input.dataset.setting)) input.checked = s[input.dataset.setting] === true;
    }
    for (const input of sliders) {
      const v = s[input.dataset.level];
      // Not while it's being dragged or saved: a live update would snap it back.
      if (typeof v === 'number' && !pending.has(input.dataset.level) && document.activeElement !== input) {
        input.value = String(Math.round(v * 100));
      }
      showLevel(input);
    }
    if (!pending.has('idleMinutes') && typeof s.idleMinutes === 'number') {
      const v = String(s.idleMinutes);
      // A value Farplay allows but this list doesn't offer still shows correctly.
      if (![...idle.options].some(o => o.value === v)) idle.append(new Option(IDLE_LABEL(s.idleMinutes), v));
      idle.value = v;
    }
    if (!pending.has('quality')) {
      const q = s.quality;
      for (const r of document.querySelectorAll('#setQuality input[type=radio]')) r.checked = r.value === q;
    }
    // macOS can hold a login item back until it's approved in System Settings.
    const needsApproval = s.loginItem === true && /approval/i.test(st.loginItem?.status ?? '');
    const loginHint = $('loginItemHint');
    setText(loginHint, needsApproval
      ? 'macOS wants your OK: in System Settings, open General › Login Items and switch on Farplay.' : '');
    show(loginHint, needsApproval);
  }

  return { render };
}
