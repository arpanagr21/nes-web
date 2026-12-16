import { Button } from '../nes/controller.js';

export const KEYMAP_STORAGE_KEY = 'nes-web-keymap-v1';

export const NES_ACTIONS = [
  { key: 'UP', label: 'D-PAD UP', button: Button.UP },
  { key: 'DOWN', label: 'D-PAD DOWN', button: Button.DOWN },
  { key: 'LEFT', label: 'D-PAD LEFT', button: Button.LEFT },
  { key: 'RIGHT', label: 'D-PAD RIGHT', button: Button.RIGHT },
  { key: 'A', label: 'A (JUMP/ACT)', button: Button.A },
  { key: 'B', label: 'B (RUN/FIRE)', button: Button.B },
  { key: 'SELECT', label: 'SELECT', button: Button.SELECT },
  { key: 'START', label: 'START', button: Button.START },
];

export const HOTKEY_ACTIONS = [
  { key: 'SAVE', label: 'QUICK SAVE' },
  { key: 'LOAD', label: 'QUICK LOAD' },
  { key: 'PAUSE', label: 'PAUSE / RESUME' },
  { key: 'TURBO', label: 'HOLD 2X TURBO' },
];

export function createDefaultKeyConfig() {
  return {
    version: 1,
    players: [
      {
        UP: ['ArrowUp', 'KeyW'],
        DOWN: ['ArrowDown', 'KeyS'],
        LEFT: ['ArrowLeft', 'KeyA'],
        RIGHT: ['ArrowRight', 'KeyD'],
        A: ['KeyZ', 'KeyJ'],
        B: ['KeyX', 'KeyK'],
        SELECT: ['ShiftLeft', 'ShiftRight'],
        START: ['Enter', null],
      },
      {
        UP: [null, null],
        DOWN: [null, null],
        LEFT: [null, null],
        RIGHT: [null, null],
        A: [null, null],
        B: [null, null],
        SELECT: [null, null],
        START: [null, null],
      },
    ],
    hotkeys: {
      SAVE: ['F5', null],
      LOAD: ['F8', null],
      PAUSE: ['Space', null],
      TURBO: [null, null],
    },
  };
}

export function normalizeKeyConfig(raw) {
  const def = createDefaultKeyConfig();
  if (!raw || typeof raw !== 'object') return def;

  const sanitizePair = (pair, fallback) => {
    if (!Array.isArray(pair)) return [...fallback];
    const p0 = typeof pair[0] === 'string' && pair[0] ? pair[0] : null;
    const p1 = typeof pair[1] === 'string' && pair[1] && pair[1] !== p0 ? pair[1] : null;
    return [p0, p1];
  };

  for (let p = 0; p < 2; p++) {
    const src = raw.players?.[p];
    if (!src || typeof src !== 'object') continue;
    for (const { key } of NES_ACTIONS) {
      if (key in src) {
        def.players[p][key] = sanitizePair(src[key], def.players[p][key]);
      }
    }
  }

  if (raw.hotkeys && typeof raw.hotkeys === 'object') {
    for (const { key } of HOTKEY_ACTIONS) {
      if (key in raw.hotkeys) {
        def.hotkeys[key] = sanitizePair(raw.hotkeys[key], def.hotkeys[key]);
      }
    }
  }

  return def;
}

export function loadKeyConfig(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return createDefaultKeyConfig();
  try {
    const raw = storage.getItem(KEYMAP_STORAGE_KEY);
    if (!raw) return createDefaultKeyConfig();
    return normalizeKeyConfig(JSON.parse(raw));
  } catch {
    return createDefaultKeyConfig();
  }
}

export function saveKeyConfig(config, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return;
  try {
    storage.setItem(KEYMAP_STORAGE_KEY, JSON.stringify(config));
  } catch {}
}

/**
 * Assign a key code to a binding slot and clear any duplicate usage across P1, P2, and hotkeys.
 */
export function assignKeyBinding(config, scope, action, slotIndex, code) {
  if (!code || typeof code !== 'string') return config;
  const idx = slotIndex === 1 ? 1 : 0;

  for (let p = 0; p < 2; p++) {
    for (const { key } of NES_ACTIONS) {
      const pair = config.players[p][key];
      if (pair[0] === code) pair[0] = null;
      if (pair[1] === code) pair[1] = null;
    }
  }
  for (const { key } of HOTKEY_ACTIONS) {
    const pair = config.hotkeys[key];
    if (pair[0] === code) pair[0] = null;
    if (pair[1] === code) pair[1] = null;
  }

  if (scope === 'hotkey') {
    if (config.hotkeys[action]) {
      config.hotkeys[action][idx] = code;
    }
  } else {
    const p = scope === 1 ? 1 : 0;
    if (config.players[p]?.[action]) {
      config.players[p][action][idx] = code;
    }
  }
  return config;
}

export function clearKeyBinding(config, scope, action, slotIndex) {
  const idx = slotIndex === 1 ? 1 : 0;
  if (scope === 'hotkey') {
    if (config.hotkeys[action]) config.hotkeys[action][idx] = null;
  } else {
    const p = scope === 1 ? 1 : 0;
    if (config.players[p]?.[action]) config.players[p][action][idx] = null;
  }
  return config;
}

export function buildKeyLookup(config) {
  const controls = new Map();
  const hotkeys = new Map();

  for (let p = 0; p < 2; p++) {
    for (const { key, button } of NES_ACTIONS) {
      const pair = config.players[p]?.[key] || [];
      for (let i = 0; i < pair.length; i++) {
        const code = pair[i];
        if (code && !controls.has(code)) {
          controls.set(code, { player: p, button });
        }
      }
    }
  }

  for (const { key } of HOTKEY_ACTIONS) {
    const pair = config.hotkeys?.[key] || [];
    for (let i = 0; i < pair.length; i++) {
      const code = pair[i];
      if (code && !hotkeys.has(code)) {
        hotkeys.set(code, key);
      }
    }
  }

  return { controls, hotkeys };
}

const CODE_LABELS = {
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  ShiftLeft: 'L-SHFT',
  ShiftRight: 'R-SHFT',
  ControlLeft: 'L-CTRL',
  ControlRight: 'R-CTRL',
  AltLeft: 'L-ALT',
  AltRight: 'R-ALT',
  Space: 'SPACE',
  Enter: 'ENTER',
  Tab: 'TAB',
  Backspace: 'BKSP',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  NumpadEnter: 'NUM-ENT',
  NumpadAdd: 'NUM+',
  NumpadSubtract: 'NUM-',
  NumpadMultiply: 'NUM*',
  NumpadDivide: 'NUM/',
  NumpadDecimal: 'NUM.',
};

export function formatKeyCode(code) {
  if (!code) return '---';
  if (CODE_LABELS[code]) return CODE_LABELS[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return `NUM${code.slice(6)}`;
  return code.toUpperCase();
}
