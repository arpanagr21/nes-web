import test from 'node:test';
import assert from 'node:assert/strict';
import { Button } from '../src/nes/controller.js';
import {
  GAMEPAD_STORAGE_KEY,
  createDefaultGamepadConfig,
  normalizeGamepadConfig,
  loadGamepadConfig,
  saveGamepadConfig,
  applyGamepadPreset,
  assignGamepadBinding,
  clearGamepadBinding,
  formatGamepadToken,
  readHatMask,
  isGamepadTokenPressed,
  evaluateGamepads,
  resolvePadPorts,
  setGamepadAutoMode,
  captureGamepadBaseline,
  detectNextPressedGamepadToken,
} from '../src/web/gamepad.js';

function makePad(index, { mapping = 'standard', id = `Pad ${index}`, pressedButtons = [], axes = [0, 0, 0, 0] } = {}) {
  const buttons = Array.from({ length: 17 }, (_, i) => ({
    pressed: pressedButtons.includes(i),
    value: pressedButtons.includes(i) ? 1 : 0,
  }));
  return { index, id, mapping, connected: true, buttons, axes };
}

test('gamepad config defaults, normalization, presets, and storage round-trip', () => {
  const store = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
  };

  const cfg = createDefaultGamepadConfig();
  assert.equal(cfg.preset, 'thumb_roll');
  assert.deepEqual(cfg.players[0].B, ['B:2', 'B:3', 'B:7']);
  assert.deepEqual(cfg.players[0].A, ['B:0', 'B:1', 'B:6']);

  applyGamepadPreset(cfg, 'classic');
  assert.equal(cfg.preset, 'classic');
  assert.deepEqual(cfg.players[0].B, ['B:0', 'B:2', 'B:7']);
  assert.deepEqual(cfg.players[0].A, ['B:1', 'B:3', 'B:6']);

  cfg.deadzone = 0.45;
  cfg.useLeftStick = false;
  cfg.portAssignments['0'] = 1;
  saveGamepadConfig(cfg, mockStorage);
  assert.ok(store.has(GAMEPAD_STORAGE_KEY));

  const reloaded = loadGamepadConfig(mockStorage);
  assert.equal(reloaded.preset, 'classic');
  assert.equal(reloaded.deadzone, 0.45);
  assert.equal(reloaded.useLeftStick, false);
  assert.equal(reloaded.portAssignments['0'], 1);

  const clamped = normalizeGamepadConfig({ deadzone: 5, players: [{ A: ['BAD_TOKEN', 'B:4'] }] });
  assert.equal(clamped.deadzone, 0.8);
  assert.deepEqual(clamped.players[0].A, [null, 'B:4', 'B:6']);
});

test('assignGamepadBinding deduplicates tokens within scope and formats readable labels', () => {
  const cfg = createDefaultGamepadConfig();
  assignGamepadBinding(cfg, 0, 'START', 1, 'B:5');
  assert.equal(cfg.players[0].START[1], 'B:5');
  assignGamepadBinding(cfg, 0, 'A', 0, 'B:5');
  assert.equal(cfg.players[0].START[1], null);
  assert.equal(cfg.players[0].A[0], 'B:5');

  assignGamepadBinding(cfg, 'hotkey', 'PAUSE', 0, 'B:4');
  assert.equal(cfg.hotkeys.PAUSE[0], 'B:4');
  clearGamepadBinding(cfg, 'hotkey', 'PAUSE', 0);
  assert.equal(cfg.hotkeys.PAUSE[0], null);

  assert.equal(formatGamepadToken('B:0'), 'A / ✕');
  assert.equal(formatGamepadToken('B:4'), 'LB / L1');
  assert.equal(formatGamepadToken('A:1:-'), 'LS UP');
});

test('evaluateGamepads handles port assignment, deadzone, stick toggle, hat switch, and hotkeys', () => {
  const cfg = createDefaultGamepadConfig('thumb_roll');
  cfg.portAssignments = { '0': 1 }; // Put controller #0 on P2; #1 auto-gets P1
  assignGamepadBinding(cfg, 'hotkey', 'PAUSE', 0, 'B:4');
  assignGamepadBinding(cfg, 'hotkey', 'TURBO', 0, 'B:6');

  const pad0 = makePad(0, { pressedButtons: [2, 4], axes: [0.2, 0.7, 0, 0] }); // X(B) + LB(PAUSE) + LS DOWN
  const pad1 = makePad(1, { pressedButtons: [0, 12], axes: [0, 0, 0, 0] }); // A + D-UP
  const ports = resolvePadPorts([pad0, pad1], cfg.portAssignments);
  assert.equal(ports.get(0), 1);
  assert.equal(ports.get(1), 0);

  const res = evaluateGamepads([pad0, pad1], cfg);
  assert.equal(res.masks[1], (1 << Button.B) | (1 << Button.DOWN));
  assert.equal(res.masks[0], (1 << Button.A) | (1 << Button.UP));
  assert.equal(res.hotkeys.PAUSE, true);
  assert.equal(res.hotkeys.TURBO, false);

  // Disabling Left Stick ignores LS DOWN axis while preserving digital D-pad
  cfg.useLeftStick = false;
  const resNoStick = evaluateGamepads([pad0, pad1], cfg);
  assert.equal(resNoStick.masks[1], 1 << Button.B);

  // Raw Bluetooth HID axis 9 hat-switch decoding
  const hatUpRight = makePad(2, { mapping: '', axes: [0, 0, 0, 0, 0, 0, 0, 0, 0, -0.714] });
  assert.equal(readHatMask(hatUpRight), (1 << Button.UP) | (1 << Button.RIGHT));
  const hatNeutral = makePad(2, { mapping: '', axes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 3.285] });
  assert.equal(readHatMask(hatNeutral), 0);
});

test('detectNextPressedGamepadToken and Xbox analog/HID triggers bind and actuate cleanly', () => {
  const idlePad = makePad(0, { axes: [0, 0, -1, -1] });
  const baseline = captureGamepadBaseline([idlePad]);
  assert.equal(detectNextPressedGamepadToken([idlePad], baseline), null);

  // Light pull on RT (axis 3 resting at -1.0) from -1.0 to -0.45 captures trigger token T:3:L
  const trigPullAxis = makePad(0, { axes: [0, 0, -1, -0.45] });
  assert.deepEqual(detectNextPressedGamepadToken([trigPullAxis], baseline), { padIndex: 0, token: 'T:3:L' });
  assert.equal(isGamepadTokenPressed(idlePad, 'T:3:L', { deadzone: 0.35 }), false);
  assert.equal(isGamepadTokenPressed(trigPullAxis, 'T:3:L', { deadzone: 0.35 }), true);

  // Light squeeze on Standard Xbox RT button (buttons[7].value = 0.35, pressed = false) binds & triggers Fire
  const lightTrigBtn = makePad(0, { axes: [0, 0, -1, -1] });
  lightTrigBtn.buttons[7] = { pressed: false, value: 0.35 };
  assert.deepEqual(detectNextPressedGamepadToken([lightTrigBtn], baseline), { padIndex: 0, token: 'B:7' });
  const cfg = createDefaultGamepadConfig();
  assert.equal(evaluateGamepads([lightTrigBtn], cfg).masks[0], 1 << Button.B);
});

test('setGamepadAutoMode toggles between 1P (PAD=P1) and 2P (PC=P1, PAD=P2) while keeping OFF exclusions', () => {
  const cfg = createDefaultGamepadConfig();
  cfg.portAssignments = { '0': 2, '1': -1 }; // pad 0 manually forced to P3, pad 1 disabled (OFF)
  const pad0 = makePad(0, { pressedButtons: [0] }); // A
  const pad1 = makePad(1, { pressedButtons: [2] }); // X (ignored via -1 OFF)

  // Switch to 2P split mode: clears non-negative manual ports so pad0 becomes P2 while pad1 stays OFF
  setGamepadAutoMode(cfg, 'p2');
  assert.equal(cfg.autoMode, 'p2');
  assert.equal(cfg.portAssignments['0'], undefined);
  assert.equal(cfg.portAssignments['1'], -1);

  const p2Res = evaluateGamepads([pad0, pad1], cfg);
  assert.equal(p2Res.assignments.get(0), 1); // P2
  assert.equal(p2Res.masks[0], 0); // P1 reserved for PC keyboard
  assert.equal(p2Res.masks[1], 1 << Button.A);

  // Override option (used by Phone Pad mode) keeps auto start on P1
  const forcedP1Res = evaluateGamepads([pad0], cfg, { autoStartPort: 0 });
  assert.equal(forcedP1Res.masks[0], 1 << Button.A);

  // Switch back to 1P solo mode -> pad0 returns to P1
  setGamepadAutoMode(cfg, 'p1');
  const p1Res = evaluateGamepads([pad0], cfg);
  assert.equal(p1Res.assignments.get(0), 0); // P1
  assert.equal(p1Res.masks[0], 1 << Button.A);
});
