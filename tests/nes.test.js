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

test('NES MMC3 (Mapper 4) PPU scanline IRQ fires CPU IRQ and preserves binary rollback state', () => {
  const header = new Uint8Array([0x4e, 0x45, 0x53, 0x1a, 2, 1, 0x40, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
  const prg = new Uint8Array(2 * 16384);
  const chr = new Uint8Array(8192);
  // Program at $8000 (last bank mapped at $E000 also mirrors vector table at end of bank 3)
  const code = [
    0x78,             // SEI
    0xa9, 0x05,       // LDA #$05
    0x8d, 0x00, 0xc0, // STA $C000 (IRQ latch = 5)
    0x8d, 0x01, 0xc0, // STA $C001 (IRQ reload)
    0x8d, 0x01, 0xe0, // STA $E001 (IRQ enable)
    0xa9, 0x08,       // LDA #$08
    0x8d, 0x00, 0x20, // STA $2000 (SPR=$1000, BG=$0000 so A12 rises at dot 260)
    0xa9, 0x18,       // LDA #$18
    0x8d, 0x01, 0x20, // STA $2001 (enable BG + sprite rendering)
    0x58,             // CLI
    0x4c, 0x17, 0x80, // JMP $8017 (spin waiting for IRQ)
  ];
  prg.set(code, 0); // Bank 0 at $8000
  // Put same code + vectors in last 8KB bank (offset 0x6000) so $E000..$FFFF has reset/IRQ vectors
  prg[0x7ffc] = 0x00;
  prg[0x7ffd] = 0x80; // Reset -> $8000
  prg[0x7ffe] = 0x00;
  prg[0x7fff] = 0xe1; // IRQ -> $E100
  // IRQ handler at $E100 (offset 0x6100): INC $0010, STA $E000 (ack), RTI
  prg.set([
    0xe6, 0x10,       // INC $10
    0x8d, 0x00, 0xe0, // STA $E000
    0x40,             // RTI
  ], 0x6100);

  const rom = new Uint8Array(16 + prg.length + chr.length);
  rom.set(header, 0);
  rom.set(prg, 16);
  rom.set(chr, 16 + prg.length);

  const nes = new NES();
  nes.loadROM(rom);
  nes.stepFrame(); // Warmup completes pre-render scanline 261 -> frameComplete at scanline 0
  nes.stepFrame(); // Full 262-scanline frame runs scanlines 0..239
  assert.ok(nes.bus.ram[0x10] >= 1, `Expected MMC3 scanline IRQ handler to run, count=${nes.bus.ram[0x10]}`);

  const snap = new Uint8Array(24576);
  const written = nes.saveBinaryState(snap);
  assert.ok(written > 14000 && written < 24576);
  const hashBefore = nes.stateHash();

  // Dirty MMC3 registers then restore binary snapshot
  nes.cartridge.cpuWrite(0x8000, 0x06);
  nes.cartridge.cpuWrite(0x8001, 1);
  nes.loadBinaryState(snap);
  assert.equal(nes.stateHash(), hashBefore);

  // Acknowledging MMC3 IRQ ($E000) clears CPU externalIrq immediately without spurious IRQ
  nes.bus.cpuWrite(0x4017, 0x40); // Inhibit APU frame IRQ so only cartridge IRQ line is tested
  nes.cartridge.mapper.irqAsserted = true;
  nes.stepInstruction();
  assert.equal(nes.cpu.externalIrq, true);
  nes.cartridge.cpuWrite(0xe000, 0);
  nes.stepInstruction();
  assert.equal(nes.cpu.externalIrq, false);

  // Loading another ROM performs a hard PPU reset clearing stale VRAM/OAM
  nes.ppu.vram[0x123] = 0x77;
  nes.ppu.oam[12] = 0x55;
  nes.loadROM(createBuiltInMazeRom());
  assert.equal(nes.ppu.vram[0x123], 0);
  assert.equal(nes.ppu.oam[12], 0);
});
