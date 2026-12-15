import test from 'node:test';
import assert from 'node:assert/strict';
import { NES } from '../src/nes/nes.js';
import { Button } from '../src/nes/controller.js';
import { createBuiltInMazeRom } from '../src/nes/demo-rom.js';

test('PPU nametable mirroring and PPUDATA read buffer', () => {
  const nes = new NES();
  nes.loadROM(createBuiltInMazeRom());

  // Built-in ROM uses vertical mirroring: $2000 == $2800, $2400 == $2C00
  nes.ppu.ppuWrite(0x2010, 0x5a);
  assert.equal(nes.ppu.ppuRead(0x2810), 0x5a);

  // Palette write & immediate read at $3F00
  nes.ppu.cpuRead(0x02); // Reset w latch
  nes.ppu.cpuWrite(0x06, 0x3f);
  nes.ppu.cpuWrite(0x06, 0x01);
  nes.ppu.cpuWrite(0x07, 0x2a);

  nes.ppu.cpuWrite(0x06, 0x3f);
  nes.ppu.cpuWrite(0x06, 0x01);
  assert.equal(nes.ppu.cpuRead(0x07), 0x2a);
});

test('Built-in MOJ MAZE ROM boots, renders, plays audio, and supports save states', () => {
  const nes = new NES();
  nes.loadROM(createBuiltInMazeRom());

  for (let i = 0; i < 10; i++) nes.stepFrame();
  const startX = nes.bus.ram[0x02];
  const startGems = nes.bus.ram[0x07];
  assert.equal(startGems, 6);

  // Move right and hold A (dash)
  nes.setControllerButton(1, Button.RIGHT, true);
  nes.setControllerButton(1, Button.A, true);
  for (let i = 0; i < 10; i++) nes.stepFrame();
  nes.setControllerButton(1, Button.RIGHT, false);
  nes.setControllerButton(1, Button.A, false);

  const movedX = nes.bus.ram[0x02];
  assert.ok(movedX > startX, `Expected player X to increase (${startX} -> ${movedX})`);

  // Save state snapshot
  const snapshot = nes.saveState();

  // Move further down
  nes.setControllerButton(1, Button.DOWN, true);
  for (let i = 0; i < 12; i++) nes.stepFrame();
  nes.setControllerButton(1, Button.DOWN, false);
  const afterDownY = nes.bus.ram[0x03];
  assert.ok(afterDownY > 52);

  // Restore snapshot and confirm exact rollback
  nes.loadState(snapshot);
  assert.equal(nes.bus.ram[0x02], movedX);
  assert.equal(nes.bus.ram[0x03], 52);

  // Confirm APU emits audio samples
  nes.stepFrame();
  const samples = nes.consumeAudioSamples();
  assert.ok(samples.length > 500, `Expected >500 audio samples per frame, got ${samples.length}`);
});

test('Four Score 4-player inputs and zero-GC binary rollback determinism', () => {
  const nes = new NES();
  nes.loadROM(createBuiltInMazeRom());
  nes.setFourScore(true);

  for (let i = 0; i < 8; i++) nes.stepFrame();

  // Save binary state snapshot at frame 8
  const binSnap = new Uint8Array(24576);
  const bytesWritten = nes.saveBinaryState(binSnap);
  assert.ok(bytesWritten > 14000 && bytesWritten < 24576);

  // Move P2, P3, P4 simultaneously for 10 rendered frames
  nes.setControllerButton(2, Button.RIGHT, true);
  nes.setControllerButton(3, Button.DOWN, true);
  nes.setControllerButton(4, Button.LEFT, true);
  for (let i = 0; i < 10; i++) nes.stepFrame(true);

  // Verify P2, P3, P4 moved independently in RAM ($25..$2A)
  assert.ok(nes.bus.ram[0x25] > 36, 'Expected P2 X to move right');
  assert.ok(nes.bus.ram[0x28] > 52, 'Expected P3 Y to move down');
  assert.ok(nes.bus.ram[0x29] < 34, 'Expected P4 X to move left');

  const expectedHash = nes.stateHash();

  // Roll back to frame 8 and replay 10 frames headlessly (renderOutput = false)
  nes.loadBinaryState(binSnap);
  for (let i = 0; i < 10; i++) nes.stepFrame(false);

  assert.equal(nes.stateHash(), expectedHash, 'Headless rollback replay must match rendered run bit-for-bit');
});
