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
  evaluateGamepads,
  resolvePadPorts,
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
  assert.deepEqual(cfg.players[0].B, ['B:2', 'B:3']);
  assert.deepEqual(cfg.players[0].A, ['B:0', 'B:1']);

  applyGamepadPreset(cfg, 'classic');
  assert.equal(cfg.preset, 'classic');
  assert.deepEqual(cfg.players[0].B, ['B:0', 'B:2']);
  assert.deepEqual(cfg.players[0].A, ['B:1', 'B:3']);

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
  assert.deepEqual(clamped.players[0].A, [null, 'B:4']);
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

test('detectNextPressedGamepadToken ignores rested -1.0 analog triggers via baseline calibration', () => {
  const idlePad = makePad(0, { axes: [0, 0, -1, -1] });
  const baseline = captureGamepadBaseline([idlePad]);
  assert.equal(detectNextPressedGamepadToken([idlePad], baseline), null);

  // Pulling RT (axis 3) from -1.0 to +0.8 triggers A:3:+ cleanly
  const triggerPulled = makePad(0, { axes: [0, 0, -1, 0.8] });
  assert.deepEqual(detectNextPressedGamepadToken([triggerPulled], baseline), { padIndex: 0, token: 'A:3:+' });

  // Button press takes precedence when pressed
  const btnPad = makePad(0, { pressedButtons: [7], axes: [0, 0, -1, -1] });
  assert.deepEqual(detectNextPressedGamepadToken([btnPad], baseline), { padIndex: 0, token: 'B:7' });
});
