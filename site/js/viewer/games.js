// The keyboard layouts Farplay comes with: one per game, each in two versions, moving with W A S D or with the arrow
// keys. Which game calls which button what is in `names`, so the Controls panel can say "Dash" instead of "ZR", and the
// touch controls can print it on the button.
//
// A layout is written the way you'd read it, what → keys, and turned into the table the keyboard uses (key code →
// what) by build(). `stick`, `look` and `pad` take four keys: up, left, down, right (a key may be "A/ArrowLeft": both).
const WASD = 'W A S D';
const ARROWS = 'ArrowUp ArrowLeft ArrowDown ArrowRight';
const NUMBERS = '1 2 3 4';
const GROUPS = {
  stick: ['L:up', 'L:left', 'L:down', 'L:right'],
  look: ['R:up', 'R:left', 'R:down', 'R:right'],
  pad: ['UP', 'LEFT', 'DOWN', 'RIGHT'],
};
export const MOVES = ['wasd', 'arrows'];

const code = k => {
  if (k.startsWith('Shift+')) return `Shift+${code(k.slice(6))}`;
  return /^[A-Z]$/.test(k) ? `Key${k}` : /^[0-9]$/.test(k) ? `Digit${k}` : k;
};

export function build(spec) {
  const map = {};
  const put = (k, what) => {
    const c = code(k);
    if (map[c]) throw new Error(`${c} is used twice: ${map[c]} and ${what}`);
    map[c] = what;
  };
  for (const [what, keys] of Object.entries(spec)) {
    if (GROUPS[what]) keys.split(' ').forEach((k, i) => { for (const one of k.split('/')) put(one, GROUPS[what][i]); });
    else for (const k of keys.split(' ')) put(k, what);
  }
  return Object.freeze(map);
}

// What every game layout shares, then the two starting points for 3D games: one hand moves, the other looks around,
// and everything else sits right next to one of them.
const SYSTEM = { PLUS: 'Escape Equal', HOME: '0', CAPTURE: '9' };
const LEFT_MOVES = {
  ...SYSTEM, stick: WASD, look: 'I J K L', pad: ARROWS, A: 'E Enter', B: 'ShiftLeft', X: 'Space', Y: 'U', L: 'F', R: 'R', ZL: 'Q', ZR: 'O',
  LSTICK: 'C', RSTICK: 'V', MINUS: 'Tab',
};
const RIGHT_MOVES = {
  ...SYSTEM, stick: ARROWS, look: WASD, pad: NUMBERS, A: 'E Enter', B: 'ShiftRight ShiftLeft', X: 'Space', Y: 'F', L: 'G', R: 'T', ZL: 'Q', ZR: 'R',
  LSTICK: 'C', RSTICK: 'V', MINUS: 'Tab',
};
// Side-on games by Team Cherry: the PC version's own keys (arrows with Z X C and A S D F), and the same two rows of
// keys under the right hand when the left one moves. They move with the D-pad: eight exact directions, like keys.
const KNIGHT = {
  arrows: { ...SYSTEM, pad: ARROWS, B: 'Z', Y: 'X', ZR: 'C', A: 'A Enter', ZL: 'S', X: 'D', R: 'F E', L: 'Tab', MINUS: 'I' },
  wasd: { ...SYSTEM, pad: WASD, B: 'J Space', Y: 'K', ZR: 'L ShiftLeft', A: 'U Enter', ZL: 'I', X: 'O', R: 'P F', L: 'Tab', MINUS: 'E' },
};
const ZELDA = {
  A: 'Action', B: 'Sprint', X: 'Jump', Y: 'Attack', R: 'Throw', ZL: 'Shield', ZR: 'Bow', LSTICK: 'Crouch', RSTICK: 'Scope',
  LEFT: 'Shields', RIGHT: 'Weapons', DOWN: 'Whistle', PLUS: 'Inventory', MINUS: 'Map', stick: 'Move', look: 'Camera',
};

const game = (id, name, { names = {}, tip = '', padFirst = false, wasd, arrows }) =>
  Object.freeze({ id, name, names: Object.freeze(names), tip, padFirst, wasd: build(wasd), arrows: build(arrows) });

export const GAMES = Object.freeze([
  game('standard', 'Any game', {
    tip: 'The plain layout. Hold Shift with the arrow keys for the D-pad.',
    names: { stick: 'Left stick', look: 'Right stick', pad: 'D-pad' },
    wasd: {
      stick: WASD, look: ARROWS, pad: 'Shift+ArrowUp Shift+ArrowLeft Shift+ArrowDown Shift+ArrowRight',
      A: 'L', B: 'K', X: 'I', Y: 'J', L: 'Q', ZL: 'E', R: 'O', ZR: 'U', PLUS: 'Enter NumpadEnter Equal', MINUS: 'Backspace Minus',
      HOME: 'H', CAPTURE: 'C', LSTICK: 'F', RSTICK: 'Slash',
    },
    arrows: {
      stick: ARROWS, look: 'I J K L', pad: 'Shift+ArrowUp Shift+ArrowLeft Shift+ArrowDown Shift+ArrowRight',
      A: 'X', B: 'Z', X: 'S', Y: 'A', L: 'Q', ZL: 'W', R: 'R', ZR: 'E', PLUS: 'Enter NumpadEnter Equal', MINUS: 'Backspace Minus',
      HOME: 'H', CAPTURE: 'C', LSTICK: 'F', RSTICK: 'V',
    },
  }),
  game('hollow-knight', 'Hollow Knight', {
    tip: 'The PC keys. In menus, Enter picks and the jump key goes back.', padFirst: true,
    names: {
      pad: 'Move', B: 'Jump', Y: 'Nail', ZR: 'Dash', A: 'Focus', ZL: 'Super dash', X: 'Dream nail', R: 'Quick cast', L: 'Quick map',
      MINUS: 'Inventory', PLUS: 'Pause',
    },
    ...KNIGHT,
  }),
  game('silksong', 'Silksong', {
    tip: 'The PC keys. In menus, Enter picks and the jump key goes back.', padFirst: true,
    names: {
      pad: 'Move', B: 'Jump', Y: 'Needle', ZR: 'Sprint', A: 'Bind', ZL: 'Harpoon', X: 'Needolin', R: 'Skill, tool', L: 'Quick map',
      MINUS: 'Inventory', PLUS: 'Pause',
    },
    ...KNIGHT,
  }),
  game('totk', 'Tears of the Kingdom', {
    names: { ...ZELDA, L: 'Ability', UP: 'Materials' }, wasd: LEFT_MOVES, arrows: RIGHT_MOVES,
  }),
  game('botw', 'Breath of the Wild', {
    names: { ...ZELDA, L: 'Use rune', UP: 'Pick rune' }, wasd: LEFT_MOVES, arrows: RIGHT_MOVES,
  }),
  game('mk8dx', 'Mario Kart 8 Deluxe', {
    tip: 'Drive with one hand. In menus, move with the other four direction keys; Enter picks, Backspace goes back. Hold one of those up or down as you let go of an item to aim it.',
    names: { stick: 'Steer, aim', A: 'Go', B: 'Brake', ZR: 'Drift, hop', ZL: 'Item', X: 'Look back', L: 'Item', R: 'Drift, hop', PLUS: 'Pause' },
    wasd: {
      ...SYSTEM, A: 'W Enter', B: 'S Backspace', stick: 'ArrowUp A/ArrowLeft ArrowDown D/ArrowRight', ZR: 'Space', ZL: 'ShiftLeft E', X: 'Q',
      Y: 'F', L: 'R', R: 'T', MINUS: 'Tab',
    },
    arrows: {
      ...SYSTEM, A: 'ArrowUp Enter', B: 'ArrowDown Backspace', stick: 'W A/ArrowLeft S D/ArrowRight', ZR: 'Space', ZL: 'ShiftLeft ShiftRight E',
      X: 'Q', Y: 'F', L: 'R', R: 'T', MINUS: 'Tab',
    },
  }),
  game('odyssey', 'Super Mario Odyssey', {
    names: { stick: 'Move', look: 'Camera', B: 'Jump', A: 'Jump', Y: 'Throw cap', X: 'Throw cap', ZL: 'Crouch', ZR: 'Crouch', MINUS: 'Map', PLUS: 'Pause' },
    wasd: { ...LEFT_MOVES, B: 'Space', X: 'O', ZL: 'ShiftLeft', ZR: 'X', L: 'Q', R: 'R' },
    arrows: { ...RIGHT_MOVES, B: 'Space', X: 'R', ZL: 'ShiftLeft ShiftRight', ZR: 'X', L: 'Q' },
  }),
  game('smash', 'Smash Bros. Ultimate', {
    names: {
      stick: 'Move', look: 'Smash', pad: 'Taunts', A: 'Attack', B: 'Special', X: 'Jump', Y: 'Jump', L: 'Grab', R: 'Grab', ZL: 'Shield', ZR: 'Shield',
      PLUS: 'Pause',
    },
    wasd: {
      ...SYSTEM, stick: WASD, look: ARROWS, pad: NUMBERS, A: 'J Enter', B: 'K Backspace', X: 'Space', Y: 'I', L: 'L', R: 'U', ZL: 'ShiftLeft', ZR: 'O',
      MINUS: 'Tab', LSTICK: 'C', RSTICK: 'V',
    },
    arrows: {
      ...SYSTEM, stick: ARROWS, look: WASD, pad: NUMBERS, A: 'Z Enter', B: 'X Backspace', X: 'Space', Y: 'V', L: 'C', R: 'F', ZL: 'ShiftLeft ShiftRight',
      ZR: 'Q', MINUS: 'Tab', LSTICK: 'R', RSTICK: 'T',
    },
  }),
  game('splatoon-3', 'Splatoon 3', {
    tip: "Turn motion controls off in the game's settings first: keys can't tilt, and with motion on you can't aim up or down.",
    names: {
      stick: 'Move', look: 'Aim', ZR: 'Shoot', ZL: 'Swim', R: 'Sub weapon', RSTICK: 'Special', B: 'Jump', X: 'Map', Y: 'Recentre', UP: 'This way!',
      DOWN: 'Booyah!', PLUS: 'Menu',
    },
    wasd: { ...LEFT_MOVES, ZR: 'U', ZL: 'ShiftLeft', R: 'O', RSTICK: 'F', B: 'Space', X: 'Tab', Y: 'R', L: 'Q', MINUS: 'M' },
    arrows: { ...RIGHT_MOVES, ZR: 'F', ZL: 'ShiftRight ShiftLeft', R: 'G', RSTICK: 'R', B: 'Space', X: 'Tab', Y: 'Q', L: 'T', MINUS: 'M' },
  }),
  game('pokemon-sv', 'Pokémon Scarlet, Violet', {
    names: {
      stick: 'Move', look: 'Camera', A: 'Talk, pick', B: 'Back, crouch', X: 'Menu', Y: 'Map', ZL: 'Lock on', ZR: 'Throw ball', R: "Let's go", L: 'Camera',
      LSTICK: 'Dash', RSTICK: 'Zoom', PLUS: 'Ride',
    },
    wasd: { ...LEFT_MOVES, B: 'Space', LSTICK: 'ShiftLeft', X: 'X', Y: 'Tab M', PLUS: 'C Escape Equal', MINUS: 'G' },
    arrows: { ...RIGHT_MOVES, B: 'Space', LSTICK: 'ShiftLeft ShiftRight', X: 'X', Y: 'Tab M', ZR: 'F', R: 'R', L: 'T', PLUS: 'C Escape Equal', MINUS: 'G' },
  }),
  game('animal-crossing', 'Animal Crossing', {
    names: {
      stick: 'Move', look: 'Camera', A: 'Use, talk', B: 'Run, back', X: 'Pockets', Y: 'Pick up', ZL: 'NookPhone', ZR: 'Reactions', R: 'Chat',
      UP: 'Tool ring', LEFT: 'Last tool', RIGHT: 'Next tool', DOWN: 'Put away', MINUS: 'Save',
    },
    wasd: { ...LEFT_MOVES, X: 'Tab', Y: 'Space F', ZR: 'R', R: 'T', L: 'G', MINUS: 'M' },
    arrows: { ...RIGHT_MOVES, X: 'Tab', Y: 'Space F', MINUS: 'M' },
  }),
]);
