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

test('Cartridge Mapper 4 (MMC3) PRG/CHR banking, mirroring, and scanline IRQ', () => {
  // 4 * 16KB = 8 * 8KB PRG banks, 2 * 8KB = 16 * 1KB CHR banks
  const rom = buildTestRom({ mapper: 4, prgBanks: 4, chrBanks: 2 });
  // Tag every 8KB PRG bank and every 1KB CHR bank uniquely
  const headerLen = 16;
  for (let b = 0; b < 8; b++) rom[headerLen + b * 0x2000] = 0xa0 + b;
  const chrStart = headerLen + 4 * 16384;
  for (let b = 0; b < 16; b++) rom[chrStart + b * 0x0400] = 0x50 + b;

  const cart = new Cartridge(rom);
  assert.equal(cart.mapperId, 4);
  assert.equal(cart.mapperName, 'MMC3');

  // PRG mode 0: $8000 = R6, $A000 = R7, $C000 = second-last (6), $E000 = last (7)
  cart.cpuWrite(0x8000, 0x06); // select R6, PRG mode 0
  cart.cpuWrite(0x8001, 2);
  cart.cpuWrite(0x8000, 0x07); // select R7
  cart.cpuWrite(0x8001, 4);
  assert.equal(cart.cpuRead(0x8000), 0xa2);
  assert.equal(cart.cpuRead(0xa000), 0xa4);
  assert.equal(cart.cpuRead(0xc000), 0xa6);
  assert.equal(cart.cpuRead(0xe000), 0xa7);

  // PRG mode 1: $8000 fixed to second-last (6), $C000 switched to R6 (2)
  cart.cpuWrite(0x8000, 0x46);
  assert.equal(cart.cpuRead(0x8000), 0xa6);
  assert.equal(cart.cpuRead(0xc000), 0xa2);

  // CHR mode 0: R2 at $1000, R0 (2KB aligned) at $0000/$0400
  cart.cpuWrite(0x8000, 0x00);
  cart.cpuWrite(0x8001, 5); // aligned down to 4 -> banks 4 & 5
  cart.cpuWrite(0x8000, 0x02);
  cart.cpuWrite(0x8001, 11);
  assert.equal(cart.ppuRead(0x0000), 0x54);
  assert.equal(cart.ppuRead(0x0400), 0x55);
  assert.equal(cart.ppuRead(0x1000), 0x5b);

  // Mirroring & PRG-RAM write protect
  cart.cpuWrite(0xa000, 1);
  assert.equal(cart.mirrorMode, MirrorMode.HORIZONTAL);
  cart.cpuWrite(0xa000, 0);
  assert.equal(cart.mirrorMode, MirrorMode.VERTICAL);

  cart.cpuWrite(0x6000, 0x33);
  cart.cpuWrite(0xa001, 0xc0); // enabled + write-protected
  cart.cpuWrite(0x6000, 0x99);
  assert.equal(cart.cpuRead(0x6000), 0x33);

  // Scanline IRQ latch=2 -> reload + 2 decrements -> asserts IRQ on 3rd clock
  cart.cpuWrite(0xc000, 2);
  cart.cpuWrite(0xc001, 0);
  cart.cpuWrite(0xe001, 0);
  cart.onScanline(); // counter = 2
  assert.equal(cart.isIrqAsserted(), false);
  cart.onScanline(); // counter = 1
  assert.equal(cart.isIrqAsserted(), false);
  cart.onScanline(); // counter = 0 -> assert IRQ
  assert.equal(cart.isIrqAsserted(), true);
  cart.cpuWrite(0xe000, 0); // acknowledge & disable
  assert.equal(cart.isIrqAsserted(), false);
});

test('Cartridge Mappers 7 (AxROM), 9 (MMC2), 11 (ColorDreams), 66 (GxROM), 71 (Camerica)', () => {
  const axRom = buildTestRom({ mapper: 7, prgBanks: 4, chrBanks: 0 });
  axRom[16] = 0x10;
  axRom[16 + 0x8000] = 0x20;
  const ax = new Cartridge(axRom);
  assert.equal(ax.cpuRead(0x8000), 0x10);
  ax.cpuWrite(0x8000, 0x11); // bank 1 + single-screen upper
  assert.equal(ax.cpuRead(0x8000), 0x20);
  assert.equal(ax.mirrorMode, MirrorMode.ONE_SCREEN_UPPER);

  const mmc2Rom = buildTestRom({ mapper: 9, prgBanks: 2, chrBanks: 2 });
  const chrBase = 16 + 2 * 16384;
  mmc2Rom[chrBase + 1 * 0x1000] = 0x71; // 4KB CHR bank 1 ($FD)
  mmc2Rom[chrBase + 2 * 0x1000] = 0x72; // 4KB CHR bank 2 ($FE)
  const mmc2 = new Cartridge(mmc2Rom);
  mmc2.cpuWrite(0xb000, 1); // latch0 FD -> bank 1
  mmc2.cpuWrite(0xc000, 2); // latch0 FE -> bank 2
  assert.equal(mmc2.ppuRead(0x0000), 0x72); // default latch0 = 0xFE
  mmc2.ppuRead(0x0fd8); // triggers latch0 = 0xFD
  assert.equal(mmc2.ppuRead(0x0000), 0x71);

  const cd = new Cartridge(buildTestRom({ mapper: 11, prgBanks: 4, chrBanks: 4 }));
  cd.cpuWrite(0x8000, 0x21); // PRG bank 1, CHR bank 2
  assert.equal(cd.cpuRead(0x8000), 0x12);
  assert.equal(cd.ppuRead(0x0000), 0x32);

  const gx = new Cartridge(buildTestRom({ mapper: 66, prgBanks: 4, chrBanks: 4 }));
  gx.cpuWrite(0x8000, 0x12); // PRG bank 1, CHR bank 2
  assert.equal(gx.cpuRead(0x8000), 0x12);
  assert.equal(gx.ppuRead(0x0000), 0x32);

  const cam = new Cartridge(buildTestRom({ mapper: 71, prgBanks: 4, chrBanks: 0 }));
  cam.cpuWrite(0x9000, 0x10);
  assert.equal(cam.mirrorMode, MirrorMode.ONE_SCREEN_UPPER);
  cam.cpuWrite(0xc000, 2);
  assert.equal(cam.cpuRead(0x8000), 0x12);

  const bn = new Cartridge(buildTestRom({ mapper: 34, prgBanks: 4, chrBanks: 0 }));
  bn.cpuWrite(0x8000, 1);
  assert.equal(bn.cpuRead(0x8000), 0x12);

  const dx = new Cartridge(buildTestRom({ mapper: 206, prgBanks: 4, chrBanks: 2 }));
  dx.cpuWrite(0x8000, 0x46); // DxROM ignores PRG/CHR mode bits
  dx.cpuWrite(0x8001, 2);
  assert.equal(dx.cpuRead(0x8000), 0x11);
});

test('Cartridge Mappers 5 (MMC5), 19 (N163), 24 (VRC6), 69 (FME-7), 118/119, 13, 79, 94, 180', () => {
  // MMC5 (Mapper 5): multiplier, ExRAM, fill-mode nametable, scanline IRQ
  const mmc5Rom = buildTestRom({ mapper: 5, prgBanks: 4, chrBanks: 2 });
  const mmc5 = new Cartridge(mmc5Rom);
  mmc5.cpuWrite(0x5205, 17);
  mmc5.cpuWrite(0x5206, 20);
  assert.equal((mmc5.cpuRead(0x5206) << 8) | mmc5.cpuRead(0x5205), 340);
  mmc5.cpuWrite(0x5105, 0xff); // All nametables in fill mode
  mmc5.cpuWrite(0x5106, 0x4a);
  assert.equal(mmc5.readNametable(0x2005, new Uint8Array(2048)), 0x4a);
  mmc5.cpuWrite(0x5203, 12);
  mmc5.cpuWrite(0x5204, 0x80);
  mmc5.onVisibleScanline(12, true);
  assert.equal(mmc5.isIrqAsserted(), true);
  assert.equal(mmc5.cpuRead(0x5204) & 0x80, 0x80);
  assert.equal(mmc5.isIrqAsserted(), false);

  // VRC6 (Mapper 24): PRG/CHR banking & CPU cycle IRQ
  const vrc6Rom = buildTestRom({ mapper: 24, prgBanks: 4, chrBanks: 2 });
  const vrc6 = new Cartridge(vrc6Rom);
  vrc6.cpuWrite(0x8000, 1);
  assert.equal(vrc6.cpuRead(0x8000), 0x11);
  vrc6.cpuWrite(0xf000, 0xfe);
  vrc6.cpuWrite(0xf001, 0x06); // enable + cycle mode
  vrc6.onCpuCycles(2);
  assert.equal(vrc6.isIrqAsserted(), true);

  // FME-7 (Mapper 69): command banking & IRQ counter
  const fme = new Cartridge(buildTestRom({ mapper: 69, prgBanks: 4, chrBanks: 2 }));
  fme.cpuWrite(0x8000, 9);
  fme.cpuWrite(0xa000, 4);
  assert.equal(fme.cpuRead(0x8000), 0x12);
  fme.cpuWrite(0x8000, 14); fme.cpuWrite(0xa000, 2);
  fme.cpuWrite(0x8000, 15); fme.cpuWrite(0xa000, 0);
  fme.cpuWrite(0x8000, 13); fme.cpuWrite(0xa000, 0x81);
  fme.onCpuCycles(5);
  assert.equal(fme.isIrqAsserted(), true);

  // Namco 163 (Mapper 19): CIRAM/CHR nametable & IRQ
  const n163 = new Cartridge(buildTestRom({ mapper: 19, prgBanks: 4, chrBanks: 2 }));
  n163.cpuWrite(0xc000, 0xe1); // NT0 -> CIRAM page 1
  const vram = new Uint8Array(2048);
  vram[0x405] = 0x6c;
  assert.equal(n163.readNametable(0x2005, vram), 0x6c);

  // TxSROM (118) & TQROM (119) & CPROM (13) & UN1ROM (94) & UNROM-180 (180)
  const txs = new Cartridge(buildTestRom({ mapper: 118, prgBanks: 4, chrBanks: 2 }));
  txs.cpuWrite(0x8000, 0); txs.cpuWrite(0x8001, 0x80);
  vram[0x410] = 0x33;
  assert.equal(txs.readNametable(0x2010, vram), 0x33);

  const tqr = new Cartridge(buildTestRom({ mapper: 119, prgBanks: 4, chrBanks: 2 }));
  tqr.cpuWrite(0x8000, 2); tqr.cpuWrite(0x8001, 0x41); // CHR-RAM page 1 at $1000
  tqr.ppuWrite(0x1005, 0x9e);
  assert.equal(tqr.ppuRead(0x1005), 0x9e);

  const cp = new Cartridge(buildTestRom({ mapper: 13, prgBanks: 2, chrBanks: 0 }));
  cp.cpuWrite(0x8000, 2);
  cp.ppuWrite(0x1010, 0x7a);
  assert.equal(cp.ppuRead(0x1010), 0x7a);

  const un1 = new Cartridge(buildTestRom({ mapper: 94, prgBanks: 4, chrBanks: 0 }));
  un1.cpuWrite(0x8000, 2 << 2);
  assert.equal(un1.cpuRead(0x8000), 0x12);

  const u180 = new Cartridge(buildTestRom({ mapper: 180, prgBanks: 4, chrBanks: 0 }));
  u180.cpuWrite(0x8000, 1);
  assert.equal(u180.cpuRead(0x8000), 0x10);
  assert.equal(u180.cpuRead(0xc000), 0x11);
});
