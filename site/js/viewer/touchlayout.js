// Where the on-screen controls go, worked out from the size of the screen. Pure: numbers in, numbers out, so the tests
// can try it on many phones and tablets.
//
// Everything is a centre and a size in CSS pixels, from the top left of the screen. The big pair (the stick, or the
// D-pad for games that move with it, and A B X Y) sits where the thumbs rest; the small pair goes under it.
//   Upright: the game is on top, and the controls get a deck of their own below it, using all of it.
//   Sideways: the controls lie over the game, along both edges, leaving the middle free.
export const SIZES = { small: 0.86, medium: 1, large: 1.14 };
export const MIDDLE = ['LSTICK', 'MINUS', 'CAPTURE', 'HOME', 'PLUS', 'RSTICK'];
const clamp = (lo, v, hi) => Math.max(lo, Math.min(hi, v));

export function touchLayout({ w, h, safe = {}, bar = 58, size = 'medium', padFirst = false }) {
  const { t = 0, r = 0, b = 0, l = 0 } = safe;
  const k = SIZES[size] ?? 1;
  const upright = h > w;
  const g = upright ? uprightLayout({ w, h, t, r, b, l, bar, k }) : sidewaysLayout({ w, h, t, r, b, l, k });
  const { big, small, faceAt, rightAt, bigAt, smallAt } = g;
  const stick = padFirst ? { ...smallAt, d: small } : { ...bigAt, d: big };
  const dpad = padFirst ? { ...bigAt, d: big } : { ...smallAt, d: small };
  // Where a thumb can land to take a stick: much more than the stick itself, since it comes to the thumb.
  const under = smallAt.y - small / 2 - 10;
  const leftZone = padFirst ? { x: 0, y: under, w: g.half, h: h - under } : { x: 0, y: g.zoneTop, w: g.half, h: h - g.zoneTop };
  return {
    upright, deck: g.deck, buttons: g.buttons,
    stick, dpad, face: { ...faceAt, d: big }, look: { ...rightAt, d: small },
    leftZone, rightZone: { x: w - g.half, y: under, w: g.half, h: h - under },
  };
}

function uprightLayout({ w, h, t, r, b, l, bar, k }) {
  const deck = Math.round(t + bar + w * 9 / 16);
  const H = h - deck - Math.max(b, 6);
  const inner = w - l - r;
  const gap = clamp(6, H * 0.024, 16);
  const mid = clamp(34, H * 0.085, 46), shoulder = clamp(38, H * 0.115, 62);
  const free = H - mid - shoulder - gap * 5;
  const big = Math.min(free * 0.585, inner / 2 - 18, clamp(130, inner * 0.43, 200) * k);
  const small = Math.min(free * 0.415, inner / 2 - 30, big * 0.84);
  // What is left over goes above and below in turn, so the big pair ends up under the thumbs on a tall phone.
  const spare = Math.max(0, free - big - small);
  const cx = Math.min(inner / 4, big / 2 + 44);
  let y = deck + gap + mid / 2;
  const buttons = {};
  const step = Math.min((inner - 24) / 6, mid + 18);
  MIDDLE.forEach((n, i) => { buttons[n] = { x: l + inner / 2 + (i - 2.5) * step, y, w: Math.min(step - 6, mid + 6), h: mid }; });
  y += mid / 2 + gap + spare * 0.3 + shoulder / 2;
  const sw = Math.min((inner / 2 - 26) / 2, 104);
  shoulders(buttons, { y, sw, sh: shoulder, left: l + Math.max(10, cx - sw - 4), right: w - r - Math.max(10, cx - sw - 4) });
  const zoneTop = y + shoulder / 2 + 4;
  y += shoulder / 2 + gap + spare * 0.12 + big / 2;
  const bigY = y;
  y += big / 2 + gap + spare * 0.16 + small / 2;
  return {
    deck, big, small, buttons, zoneTop, half: w / 2,
    bigAt: { x: l + cx, y: bigY }, faceAt: { x: w - r - cx, y: bigY }, smallAt: { x: l + cx, y }, rightAt: { x: w - r - cx, y },
  };
}

function sidewaysLayout({ w, h, t, r, b, l, k }) {
  const edge = 16, gap = 8;
  const sh = clamp(38, h * 0.125, 56), sw = clamp(56, w * 0.09, 96);
  const top = t + 8;
  let big, small, bx, sx, by, sy;
  for (let s = k; ; s -= 0.02) {
    big = Math.min(h * 0.43 * s, 200 * s);
    small = Math.min(h * 0.345 * s, 158 * s);
    bx = edge + big / 2;
    sx = bx + big * 0.42;
    sy = h - Math.max(b, 8) - 4 - small / 2;
    by = sy - Math.sqrt((big / 2 + small / 2 + gap) ** 2 - (sx - bx) ** 2);
    if (s < 0.5 || (by - big / 2 >= top + sh + gap && l + sx + small / 2 < w * 0.4)) break;
  }
  // On a tablet the shoulder buttons come down to just above the thumbs instead of staying in the far corners.
  const shoulderY = Math.max(top, by - big / 2 - 28 - sh) + sh / 2;
  const buttons = {};
  shoulders(buttons, { y: shoulderY, sw, sh, left: l + edge, right: w - r - edge });
  // The small buttons along the bottom, in the space between the sticks: one row, or two where that is too narrow.
  const room = (w - r - sx - small / 2) - (l + sx + small / 2) - 20;
  const d = clamp(34, h * 0.105, 44), step = d + 8;
  const rows = room >= step * 6 - 8 ? 1 : 2;
  const each = 6 / rows, middle = (l + w - r) / 2, bottom = h - Math.max(b, 8) - 2 - d / 2;
  const order = rows === 1 ? MIDDLE : ['MINUS', 'HOME', 'PLUS', 'LSTICK', 'CAPTURE', 'RSTICK'];
  order.forEach((n, i) => {
    const row = Math.floor(i / each), col = i % each;
    buttons[n] = { x: middle + (col - (each - 1) / 2) * step, y: bottom - (rows - 1 - row) * step, w: d, h: d };
  });
  return {
    deck: null, big, small, buttons, zoneTop: shoulderY + sh / 2 + 4, half: Math.min(w * 0.42, Math.max(300, l + sx + small / 2 + 30)),
    bigAt: { x: l + bx, y: by }, faceAt: { x: w - r - bx, y: by }, smallAt: { x: l + sx, y: sy }, rightAt: { x: w - r - sx, y: sy },
  };
}

function shoulders(out, { y, sw, sh, left, right }) {
  out.ZL = { x: left + sw / 2, y, w: sw, h: sh };
  out.L = { x: left + sw * 1.5 + 8, y, w: sw, h: sh };
  out.ZR = { x: right - sw / 2, y, w: sw, h: sh };
  out.R = { x: right - sw * 1.5 - 8, y, w: sw, h: sh };
}
