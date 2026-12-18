import { Button } from '../nes/controller.js';
import { NES_ACTIONS, HOTKEY_ACTIONS } from './keymap.js';

export const GAMEPAD_STORAGE_KEY = 'nes-web-gamepad-v1';

export const GAMEPAD_PRESETS = {
  thumb_roll: {
    id: 'thumb_roll',
    label: 'THUMB ROLL (X/□/RT=FIRE, A/✕/LT=JUMP)',
    B: ['B:2', 'B:3', 'B:7'],
    A: ['B:0', 'B:1', 'B:6'],
  },
  classic: {
    id: 'classic',
    label: 'CLASSIC NES (A/✕/RT=FIRE, B/◯/LT=JUMP)',
    B: ['B:0', 'B:2', 'B:7'],
    A: ['B:1', 'B:3', 'B:6'],
  },
};

const STANDARD_BTN_LABELS = {
  0: 'A / ✕',
  1: 'B / ◯',
  2: 'X / □',
  3: 'Y / △',
  4: 'LB / L1',
  5: 'RB / R1',
  6: 'LT / L2',
  7: 'RT / R2',
  8: 'BACK/SEL',
  9: 'START',
  10: 'L3',
  11: 'R3',
  12: 'D-UP',
  13: 'D-DOWN',
  14: 'D-LEFT',
  15: 'D-RIGHT',
  16: 'HOME',
  17: 'SHARE',
};

const AXIS_LABELS = {
  '0:-': 'LS LEFT',
  '0:+': 'LS RIGHT',
  '1:-': 'LS UP',
  '1:+': 'LS DOWN',
  '2:-': 'RS LEFT',
  '2:+': 'RS RIGHT',
  '3:-': 'RS UP',
  '3:+': 'RS DOWN',
};

function makeDefaultPlayerBindings(presetId = 'thumb_roll') {
  const preset = GAMEPAD_PRESETS[presetId] || GAMEPAD_PRESETS.thumb_roll;
  return {
    UP: ['B:12', 'A:1:-', null],
    DOWN: ['B:13', 'A:1:+', null],
    LEFT: ['B:14', 'A:0:-', null],
    RIGHT: ['B:15', 'A:0:+', null],
    A: [...preset.A],
    B: [...preset.B],
    SELECT: ['B:8', null, null],
    START: ['B:9', null, null],
  };
}

export function createDefaultGamepadConfig(presetId = 'thumb_roll') {
  const cleanPreset = GAMEPAD_PRESETS[presetId] ? presetId : 'thumb_roll';
  return {
    version: 2,
    preset: cleanPreset,
    autoMode: 'p1',
    deadzone: 0.35,
    useLeftStick: true,
    portAssignments: {},
    players: [
      makeDefaultPlayerBindings(cleanPreset),
      makeDefaultPlayerBindings(cleanPreset),
    ],
    hotkeys: {
      SAVE: [null, null],
      LOAD: [null, null],
      PAUSE: [null, null],
      TURBO: [null, null],
    },
  };
}

function isValidToken(token) {
  return (
    typeof token === 'string' &&
    (/^B:\d{1,2}$/.test(token) || /^A:\d{1,2}:[+-]$/.test(token) || /^T:\d{1,2}:[LH]$/.test(token))
  );
}

function collectUsedTokens(playerMap) {
  const used = new Set();
  for (const { key } of NES_ACTIONS) {
    const arr = playerMap?.[key];
    if (!Array.isArray(arr)) continue;
    for (const tok of arr) {
      if (tok) used.add(tok);
    }
  }
  return used;
}

export function normalizeGamepadConfig(raw) {
  const presetId = raw && typeof raw === 'object' && GAMEPAD_PRESETS[raw.preset] ? raw.preset : 'thumb_roll';
  const def = createDefaultGamepadConfig(presetId);
  if (!raw || typeof raw !== 'object') return def;

  if (raw.autoMode === 'p1' || raw.autoMode === 'p2') {
    def.autoMode = raw.autoMode;
  }
  if (typeof raw.deadzone === 'number' && Number.isFinite(raw.deadzone)) {
    def.deadzone = Math.min(0.8, Math.max(0.1, Number(raw.deadzone.toFixed(2))));
  }
  if (typeof raw.useLeftStick === 'boolean') {
    def.useLeftStick = raw.useLeftStick;
  }

  if (raw.portAssignments && typeof raw.portAssignments === 'object') {
    for (const [k, v] of Object.entries(raw.portAssignments)) {
      if (!/^\d+$/.test(k)) continue;
      if (v === 'auto' || v === -1 || v === 0 || v === 1 || v === 2 || v === 3) {
        def.portAssignments[k] = v;
      }
    }
  }

  const sanitizeSlots = (pair, fallback, slotCount, allowUpgradeSlot3) => {
    if (!Array.isArray(pair)) return [...fallback];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < slotCount; i++) {
      let tok = isValidToken(pair[i]) ? pair[i] : null;
      if (i === 2 && pair.length < 3 && allowUpgradeSlot3) {
        tok = fallback[2] || null;
      }
      if (tok && seen.has(tok)) tok = null;
      if (tok) seen.add(tok);
      out.push(tok);
    }
    return out;
  };

  for (let p = 0; p < 2; p++) {
    const src = raw.players?.[p];
    if (!src || typeof src !== 'object') continue;
    const isV1 = !raw.version || raw.version < 2;
    for (const { key } of NES_ACTIONS) {
      if (key in src) {
        def.players[p][key] = sanitizeSlots(src[key], def.players[p][key], 3, isV1);
      }
    }
    // Prevent duplicate default trigger token if user had already mapped B:6 / B:7 elsewhere in v1
    if (isV1) {
      const used = collectUsedTokens(src);
      for (const key of ['A', 'B']) {
        const defaultTrig = def.players[p][key][2];
        if (defaultTrig && used.has(defaultTrig) && src[key]?.length < 3) {
          def.players[p][key][2] = null;
        }
      }
    }
  }

  if (raw.hotkeys && typeof raw.hotkeys === 'object') {
    for (const { key } of HOTKEY_ACTIONS) {
      if (key in raw.hotkeys) {
        def.hotkeys[key] = sanitizeSlots(raw.hotkeys[key], def.hotkeys[key], 2, false);
      }
    }
  }

  return def;
}

export function loadGamepadConfig(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return createDefaultGamepadConfig();
  try {
    const raw = storage.getItem(GAMEPAD_STORAGE_KEY);
    if (!raw) return createDefaultGamepadConfig();
    return normalizeGamepadConfig(JSON.parse(raw));
  } catch {
    return createDefaultGamepadConfig();
  }
}

export function saveGamepadConfig(config, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return;
  try {
    storage.setItem(GAMEPAD_STORAGE_KEY, JSON.stringify(config));
  } catch {}
}

export function applyGamepadPreset(config, presetId) {
  const preset = GAMEPAD_PRESETS[presetId] || GAMEPAD_PRESETS.thumb_roll;
  config.preset = preset.id;
  for (let p = 0; p < 2; p++) {
    if (!config.players[p]) continue;
    config.players[p].A = [...preset.A];
    config.players[p].B = [...preset.B];
  }
  return config;
}

/**
 * Assign a gamepad token (`B:<idx>` or `A:<idx>:<+|->`) to a binding slot and clear duplicates in the same scope.
 */
export function assignGamepadBinding(config, scope, action, slotIndex, token) {
  if (!isValidToken(token)) return config;

  if (scope === 'hotkey') {
    const idx = Math.max(0, Math.min(1, slotIndex | 0));
    for (const { key } of HOTKEY_ACTIONS) {
      const pair = config.hotkeys[key];
      if (!pair) continue;
      for (let i = 0; i < pair.length; i++) {
        if (pair[i] === token) pair[i] = null;
      }
    }
    if (config.hotkeys[action]) {
      config.hotkeys[action][idx] = token;
    }
    return config;
  }

  const p = scope === 1 ? 1 : 0;
  const idx = Math.max(0, Math.min(2, slotIndex | 0));
  for (const { key } of NES_ACTIONS) {
    const pair = config.players[p]?.[key];
    if (!pair) continue;
    for (let i = 0; i < pair.length; i++) {
      if (pair[i] === token) pair[i] = null;
    }
  }
  if (config.players[p]?.[action]) {
    while (config.players[p][action].length < 3) config.players[p][action].push(null);
    config.players[p][action][idx] = token;
  }
  return config;
}

export function clearGamepadBinding(config, scope, action, slotIndex) {
  if (scope === 'hotkey') {
    const idx = Math.max(0, Math.min(1, slotIndex | 0));
    if (config.hotkeys[action]) config.hotkeys[action][idx] = null;
  } else {
    const p = scope === 1 ? 1 : 0;
    const idx = Math.max(0, Math.min(2, slotIndex | 0));
    if (config.players[p]?.[action]) config.players[p][action][idx] = null;
  }
  return config;
}

export function formatGamepadToken(token) {
  if (!token) return 'NONE';
  if (token.startsWith('B:')) {
    const idx = Number(token.slice(2));
    return STANDARD_BTN_LABELS[idx] || `BTN ${idx}`;
  }
  if (token.startsWith('T:')) {
    const [, idx] = token.split(':');
    return `TRIG AX${idx}`;
  }
  if (token.startsWith('A:')) {
    const rest = token.slice(2);
    if (AXIS_LABELS[rest]) return AXIS_LABELS[rest];
    const [idx, dir] = rest.split(':');
    return `AXIS ${idx}${dir}`;
  }
  return token;
}

/**
 * Decode HID D-Pad hat switches often mapped on axis 9 when `pad.mapping !== 'standard'`.
 */
export function readHatMask(pad) {
  if (!pad || pad.mapping === 'standard' || !Array.isArray(pad.axes) && !pad.axes?.length) return 0;
  if (pad.axes.length < 10) return 0;
  const v = pad.axes[9];
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1.05) return 0;
  // Standard 8-way HID hat normalized values in [-1..+1]:
  // -1.00 = N, -0.71 = NE, -0.43 = E, -0.14 = SE, +0.14 = S, +0.43 = SW, +0.71 = W, +1.00 = NW
  const angleIdx = Math.round(((v + 1) / 2) * 7);
  let mask = 0;
  if (angleIdx === 0 || angleIdx === 1 || angleIdx === 7) mask |= (1 << Button.UP);
  if (angleIdx >= 1 && angleIdx <= 3) mask |= (1 << Button.RIGHT);
  if (angleIdx >= 3 && angleIdx <= 5) mask |= (1 << Button.DOWN);
  if (angleIdx >= 5 && angleIdx <= 7) mask |= (1 << Button.LEFT);
  return mask;
}

export function isGamepadTokenPressed(pad, token, { deadzone = 0.35, useLeftStick = true } = {}) {
  if (!pad || !token) return false;
  if (token.startsWith('B:')) {
    const idx = Number(token.slice(2));
    const b = pad.buttons?.[idx];
    return Boolean(b && (b.pressed || (typeof b.value === 'number' && b.value >= 0.3)));
  }
  if (token.startsWith('T:')) {
    const [, idxStr, edge] = token.split(':');
    const idx = Number(idxStr);
    const val = pad.axes?.[idx];
    if (typeof val !== 'number' || !Number.isFinite(val)) return false;
    const travel = Math.min(1.1, Math.max(0.35, deadzone * 1.5));
    return edge === 'L' ? val >= -1 + travel : val <= 1 - travel;
  }
  if (token.startsWith('A:')) {
    const [, idxStr, dir] = token.split(':');
    const idx = Number(idxStr);
    if (!useLeftStick && (idx === 0 || idx === 1)) return false;
    const val = pad.axes?.[idx];
    if (typeof val !== 'number' || !Number.isFinite(val)) return false;
    return dir === '-' ? val < -deadzone : val > deadzone;
  }
  return false;
}

export function readConfiguredPadMask(pad, playerBindings, options = {}) {
  if (!pad || !playerBindings) return 0;
  let mask = readHatMask(pad);
  for (const { key, button } of NES_ACTIONS) {
    const slots = playerBindings[key];
    if (!Array.isArray(slots)) continue;
    for (let i = 0; i < slots.length; i++) {
      if (isGamepadTokenPressed(pad, slots[i], options)) {
        mask |= (1 << button);
        break;
      }
    }
  }
  return mask;
}

export function setGamepadAutoMode(config, mode) {
  config.autoMode = mode === 'p2' ? 'p2' : 'p1';
  if (config.portAssignments && typeof config.portAssignments === 'object') {
    for (const [idx, port] of Object.entries(config.portAssignments)) {
      if (typeof port === 'number' && port >= 0) {
        delete config.portAssignments[idx];
      }
    }
  }
  return config;
}

/**
 * Resolve each connected gamepad's assigned NES port (`0..3`) or `-1` (disabled).
 */
export function resolvePadPorts(pads, portAssignments = {}, autoStartPort = 0) {
  const assignments = new Map();
  const usedPorts = new Set();

  for (const pad of pads) {
    if (!pad) continue;
    const raw = portAssignments[String(pad.index)];
    if (typeof raw === 'number' && (raw === -1 || (raw >= 0 && raw < 4))) {
      assignments.set(pad.index, raw);
      if (raw >= 0) usedPorts.add(raw);
    }
  }

  const start = autoStartPort === 1 ? 1 : 0;
  for (const pad of pads) {
    if (!pad || assignments.has(pad.index)) continue;
    let chosen = -1;
    for (let port = start; port < 4; port++) {
      if (!usedPorts.has(port)) {
        chosen = port;
        usedPorts.add(port);
        break;
      }
    }
    assignments.set(pad.index, chosen);
  }

  return assignments;
}

/**
 * Evaluate all connected gamepads into per-port NES masks `[p1, p2, p3, p4]` and active hotkeys.
 */
export function evaluateGamepads(pads, config, options = {}) {
  const masks = [0, 0, 0, 0];
  const perPadMasks = new Map();
  const hotkeys = { SAVE: false, LOAD: false, PAUSE: false, TURBO: false };
  const autoStartPort = options.autoStartPort ?? (config?.autoMode === 'p2' ? 1 : 0);
  const assignments = resolvePadPorts(pads, config?.portAssignments || {}, autoStartPort);
  const opts = {
    deadzone: config?.deadzone ?? 0.35,
    useLeftStick: config?.useLeftStick !== false,
  };

  for (const pad of pads) {
    if (!pad) continue;
    const assignedPort = assignments.get(pad.index) ?? -1;
    // Preview P1 bindings when assigned OFF so CONFIG live tester still lights up cleanly
    const bindingIdx = assignedPort >= 0 ? (assignedPort % 2) : 0;
    const playerBindings = config?.players?.[bindingIdx] || config?.players?.[0];
    const padMask = readConfiguredPadMask(pad, playerBindings, opts);
    perPadMasks.set(pad.index, padMask);

    if (assignedPort >= 0 && assignedPort < 4) {
      masks[assignedPort] |= padMask;
      for (const { key } of HOTKEY_ACTIONS) {
        const pair = config?.hotkeys?.[key];
        if (!pair) continue;
        if (isGamepadTokenPressed(pad, pair[0], { deadzone: opts.deadzone, useLeftStick: true }) ||
            isGamepadTokenPressed(pad, pair[1], { deadzone: opts.deadzone, useLeftStick: true })) {
          hotkeys[key] = true;
        }
      }
    }
  }

  return {
    masks,
    perPadMasks,
    hotkeys,
    assignments,
    activePadCount: pads.length,
  };
}

export function captureGamepadBaseline(pads) {
  const baseline = new Map();
  for (const pad of pads) {
    if (!pad) continue;
    baseline.set(pad.index, {
      buttons: Array.from(pad.buttons || [], (b) => (typeof b?.value === 'number' ? b.value : 0)),
      axes: Array.from(pad.axes || [], (v) => (typeof v === 'number' ? v : 0)),
    });
  }
  return baseline;
}

export function detectNextPressedGamepadToken(pads, baseline, threshold = 0.45) {
  for (const pad of pads) {
    if (!pad) continue;
    const baseEntry = baseline?.get(pad.index);
    const baseButtons = Array.isArray(baseEntry) ? [] : (baseEntry?.buttons || []);
    const baseAxes = Array.isArray(baseEntry) ? baseEntry : (baseEntry?.axes || []);

    const btns = pad.buttons || [];
    for (let i = 0; i < btns.length; i++) {
      const b = btns[i];
      if (!b) continue;
      const val = typeof b.value === 'number' ? b.value : (b.pressed ? 1 : 0);
      const idleBtn = typeof baseButtons[i] === 'number' ? baseButtons[i] : 0;
      if (b.pressed || (val >= 0.3 && val - idleBtn >= 0.2)) {
        return { padIndex: pad.index, token: `B:${i}` };
      }
    }

    const axes = pad.axes || [];
    for (let a = 0; a < axes.length; a++) {
      if (pad.mapping !== 'standard' && a === 9) continue; // HID hat axis handled automatically
      const val = typeof axes[a] === 'number' ? axes[a] : 0;
      const idle = typeof baseAxes[a] === 'number' ? baseAxes[a] : 0;
      if (Math.abs(idle) >= 0.75) {
        if (Math.abs(val - idle) >= threshold) {
          return { padIndex: pad.index, token: `T:${a}:${idle < 0 ? 'L' : 'H'}` };
        }
      } else if (Math.abs(val - idle) >= threshold && Math.abs(val) >= threshold) {
        return { padIndex: pad.index, token: `A:${a}:${val < 0 ? '-' : '+'}` };
      }
    }
  }
  return null;
}

export function describeActiveGamepadInputs(pad, deadzone = 0.35) {
  if (!pad) return '';
  const active = [];
  const btns = pad.buttons || [];
  for (let i = 0; i < btns.length; i++) {
    const b = btns[i];
    if (!b) continue;
    const val = typeof b.value === 'number' ? b.value : (b.pressed ? 1 : 0);
    if (b.pressed || val >= 0.3) {
      const lbl = STANDARD_BTN_LABELS[i] || `BTN ${i}`;
      active.push(val > 0 && val < 0.99 ? `${lbl} (${Math.round(val * 100)}%)` : lbl);
    }
  }
  const axes = pad.axes || [];
  for (let a = 0; a < axes.length; a++) {
    const val = axes[a];
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    if ((a <= 1 || (pad.mapping === 'standard' && a <= 3)) && Math.abs(val) >= deadzone) {
      active.push(formatGamepadToken(`A:${a}:${val < 0 ? '-' : '+'}`));
    }
  }
  return active.join(', ');
}

export function getConnectedGamepads() {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return [];
  try {
    const raw = navigator.getGamepads();
    const list = [];
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] && raw[i].connected !== false) list.push(raw[i]);
    }
    list.sort((a, b) => a.index - b.index);
    return list;
  } catch {
    return [];
  }
}

export async function rumbleGamepad(pad, { duration = 90, weakMagnitude = 0.35, strongMagnitude = 0.55 } = {}) {
  const act = pad?.vibrationActuator;
  if (!act || typeof act.playEffect !== 'function') return false;
  try {
    await act.playEffect('dual-rumble', {
      startDelay: 0,
      duration,
      weakMagnitude,
      strongMagnitude,
    });
    return true;
  } catch {
    return false;
  }
}
