import test from 'node:test';
import assert from 'node:assert/strict';
import { Button } from '../src/nes/controller.js';
import {
  createDefaultKeyConfig,
  assignKeyBinding,
  clearKeyBinding,
  buildKeyLookup,
  formatKeyCode,
  loadKeyConfig,
  saveKeyConfig,
} from '../src/web/keymap.js';

test('keymap defaults and lookup map P1 buttons and hotkeys cleanly', () => {
  const cfg = createDefaultKeyConfig();
  const lookup = buildKeyLookup(cfg);

  assert.deepEqual(lookup.controls.get('KeyZ'), { player: 0, button: Button.A });
  assert.deepEqual(lookup.controls.get('ArrowUp'), { player: 0, button: Button.UP });
  assert.equal(lookup.hotkeys.get('F5'), 'SAVE');
  assert.equal(lookup.hotkeys.get('Space'), 'PAUSE');
});

test('assignKeyBinding strips conflicting bindings across P1, P2, and hotkeys', () => {
  const cfg = createDefaultKeyConfig();

  // Move KeyW (originally P1 UP alt) to P2 A
  assignKeyBinding(cfg, 1, 'A', 0, 'KeyW');
  assert.equal(cfg.players[0].UP[1], null);
  assert.equal(cfg.players[1].A[0], 'KeyW');

  // Rebind Space (originally PAUSE) to P1 START
  assignKeyBinding(cfg, 0, 'START', 0, 'Space');
  assert.equal(cfg.hotkeys.PAUSE[0], null);
  assert.equal(cfg.players[0].START[0], 'Space');

  clearKeyBinding(cfg, 0, 'START', 0);
  const lookup = buildKeyLookup(cfg);
  assert.equal(lookup.controls.get('Space'), undefined);
  assert.deepEqual(lookup.controls.get('KeyW'), { player: 1, button: Button.A });
});

test('loadKeyConfig / saveKeyConfig round-trip custom layouts and formatKeyCode', () => {
  const store = new Map();
  const mockStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };

  const cfg = createDefaultKeyConfig();
  assignKeyBinding(cfg, 0, 'A', 0, 'KeyQ');
  assignKeyBinding(cfg, 'hotkey', 'TURBO', 0, 'Tab');
  saveKeyConfig(cfg, mockStorage);

  const restored = loadKeyConfig(mockStorage);
  const lookup = buildKeyLookup(restored);
  assert.deepEqual(lookup.controls.get('KeyQ'), { player: 0, button: Button.A });
  assert.equal(lookup.hotkeys.get('Tab'), 'TURBO');
  assert.equal(formatKeyCode('ArrowRight'), '→');
  assert.equal(formatKeyCode('ShiftLeft'), 'L-SHFT');
  assert.equal(formatKeyCode(null), '---');
});
