import test from 'node:test';
import assert from 'node:assert/strict';
import { Cartridge, MirrorMode } from '../src/nes/cartridge.js';

function buildTestRom({ mapper = 0, prgBanks = 1, chrBanks = 1, mirror = 0, battery = false }) {
  const flags6 = ((mapper & 0x0f) << 4) | (mirror & 1) | (battery ? 0x02 : 0);
  const flags7 = mapper & 0xf0;
  const header = new Uint8Array([
    0x4e, 0x45, 0x53, 0x1a,
    prgBanks,
    chrBanks,
    flags6,
    flags7,
    0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const prg = new Uint8Array(prgBanks * 16384);
  for (let b = 0; b < prgBanks; b++) {
    prg[b * 16384] = b + 0x10;
    prg[b * 16384 + 0x3fff] = b + 0x80;
  }
  const chr = new Uint8Array(chrBanks * 8192);
  for (let b = 0; b < chrBanks; b++) {
    chr[b * 8192] = b + 0x30;
    chr[b * 8192 + 0x1000] = b + 0x40;
  }
  const out = new Uint8Array(header.length + prg.length + chr.length);
  out.set(header, 0);
  out.set(prg, header.length);
  out.set(chr, header.length + prg.length);
  return out;
}

test('Cartridge Mapper 0 (NROM) 16KB mirroring and SRAM', () => {
  const cart = new Cartridge(buildTestRom({ mapper: 0, prgBanks: 1, chrBanks: 1, battery: true }));
  assert.equal(cart.mapperId, 0);
  assert.equal(cart.hasBattery, true);
  assert.equal(cart.cpuRead(0x8000), 0x10);
  assert.equal(cart.cpuRead(0xc000), 0x10); // Mirrored 16KB

  cart.cpuWrite(0x6005, 0xab);
  assert.equal(cart.sramDirty, true);
  assert.equal(cart.cpuRead(0x6005), 0xab);
});

test('Cartridge Mapper 1 (MMC1) serial register switching and mirroring', () => {
  const cart = new Cartridge(buildTestRom({ mapper: 1, prgBanks: 4, chrBanks: 2 }));
  const writeMmc1 = (addr, val) => {
    for (let i = 0; i < 5; i++) {
      cart.cpuWrite(addr, (val >> i) & 1);
    }
  };

  // Control: mode 3 (fix last bank $C000, switch $8000), horizontal mirroring (3)
  writeMmc1(0x8000, 0x0f);
  assert.equal(cart.mirrorMode, MirrorMode.HORIZONTAL);

  // Switch PRG bank 2 at $8000
  writeMmc1(0xe000, 2);
  assert.equal(cart.cpuRead(0x8000), 0x12);
  assert.equal(cart.cpuRead(0xc000), 0x13); // Fixed last bank (bank 3)
});

test('Cartridge Mapper 2 (UxROM) and Mapper 3 (CNROM)', () => {
  const ux = new Cartridge(buildTestRom({ mapper: 2, prgBanks: 4, chrBanks: 0 }));
  assert.equal(ux.hasChrRam, true);
  assert.equal(ux.cpuRead(0xc000), 0x13); // Fixed last bank
  ux.cpuWrite(0x8000, 2);
  assert.equal(ux.cpuRead(0x8000), 0x12);

  const cn = new Cartridge(buildTestRom({ mapper: 3, prgBanks: 2, chrBanks: 4 }));
  assert.equal(cn.ppuRead(0x0000), 0x30);
  cn.cpuWrite(0x8000, 2);
  assert.equal(cn.ppuRead(0x0000), 0x32);
});
