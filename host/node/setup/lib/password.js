// A plain-language strength hint for the backup password. Farplay's suggestion (five random words, about 50 bits) is
// the yardstick: anything shorter than 12 characters is refused, and only long or varied passwords count as strong.

export const MIN_LENGTH = 12;

// -> {ok, level: 'empty' | 'short' | 'weak' | 'ok' | 'strong', text}
export function passwordStrength(pw, macName = '') {
  const p = String(pw ?? '');
  if (!p) return { ok: false, level: 'empty', text: `${MIN_LENGTH} characters minimum, or press "Give me a strong one".` };
  const chars = [...p].length;
  if (chars < MIN_LENGTH) {
    const more = MIN_LENGTH - chars;
    return { ok: false, level: 'short', text: `${more} more character${more === 1 ? '' : 's'} to go.` };
  }
  const lower = p.toLowerCase();
  if (macName && lower.includes(macName.toLowerCase())) {
    return { ok: false, level: 'weak', text: 'Leave the Mac\'s name out: it\'s the other half of the sign-in.' };
  }
  if (new Set(lower).size <= 3 || /^(?:0123456789|1234567890|abcdefghijkl|qwertyuiop)/.test(lower)) {
    return { ok: false, level: 'weak', text: 'Too guessable. A suggested one is much safer.' };
  }
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(re => re.test(p)).length;
  const words = p.split(/[\s\-_.,]+/).filter(w => w.length >= 3).length;
  if (chars >= 20 || (chars >= 16 && (kinds >= 3 || words >= 4))) return { ok: true, level: 'strong', text: 'Strong.' };
  return { ok: true, level: 'ok', text: 'Good enough. Longer is safer, and the suggested ones are long.' };
}
