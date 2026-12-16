/**
 * iNES Cartridge loader and Mappers:
 * - Mapper 0: NROM
 * - Mapper 1: MMC1 (SxROM)
 * - Mapper 2: UxROM (plus 94 UN1ROM, 180 UNROM-180)
 * - Mapper 3: CNROM (plus 13 CPROM)
 * - Mapper 4: MMC3 (TxROM; plus 118 TxSROM, 119 TQROM, 206 DxROM)
 * - Mapper 5: MMC5 (ExROM)
 * - Mapper 7: AxROM (plus 34 BNROM)
 * - Mapper 9/10: MMC2 / MMC4
 * - Mapper 11/66/79/140/240/241: Color Dreams / GxROM / NINA / JF-11
 * - Mapper 19: Namco 163 / N129
 * - Mapper 21/22/23/24/25/26: Konami VRC2 / VRC4 / VRC6
 * - Mapper 69: Sunsoft FME-7 / 5B
 * - Mapper 71: Camerica / Codemasters
 */

export const MirrorMode = {
  HORIZONTAL: 0,
  VERTICAL: 1,
  ONE_SCREEN_LOWER: 2,
  ONE_SCREEN_UPPER: 3,
  FOUR_SCREEN: 4,
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

class MapperNROM {
  constructor(cart) {
    this.cart = cart;
  }

  reset() {}

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      return this.cart.prgRam[addr - 0x6000];
    }
    if (addr >= 0x8000) {
      const mask = this.cart.prgRom.length > 0x4000 ? 0x7fff : 0x3fff;
      return this.cart.prgRom[(addr - 0x8000) & mask];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      this.cart.prgRam[addr - 0x6000] = value;
      this.cart.sramDirty = true;
    }
  }

  ppuRead(addr) {
    if (addr < 0x2000) {
      return this.cart.chr[addr];
    }
    return 0;
  }

  ppuWrite(addr, value) {
    if (addr < 0x2000 && this.cart.hasChrRam) {
      this.cart.chr[addr] = value;
    }
  }

  serialize() {
    return {};
  }

  deserialize() {}
}

class MapperMMC1 {
  constructor(cart) {
    this.cart = cart;
    this.shiftRegister = 0x10;
    this.control = 0x0c;
    this.chrBank0 = 0;
    this.chrBank1 = 0;
    this.prgBank = 0;
    this.prgRamEnabled = true;
    this.prgBankCount = Math.max(1, Math.floor(cart.prgRom.length / 0x4000));
    this.chrBankCount = Math.max(1, Math.floor(cart.chr.length / 0x1000));
    this.prgOffsets = new Int32Array(2);
    this.chrOffsets = new Int32Array(2);
    this.updateBanks();
  }

  updateBanks() {
    const prgMode = (this.control >> 2) & 0x03;
    const bank = this.prgBank & 0x0f;
    const prgLen = this.cart.prgRom.length;
    if (prgMode === 0 || prgMode === 1) {
      const bank32 = ((bank & 0x0e) % this.prgBankCount) * 0x4000;
      this.prgOffsets[0] = bank32 % prgLen;
      this.prgOffsets[1] = (bank32 + 0x4000) % prgLen;
    } else if (prgMode === 2) {
      this.prgOffsets[0] = 0;
      this.prgOffsets[1] = ((bank % this.prgBankCount) * 0x4000) % prgLen;
    } else {
      this.prgOffsets[0] = ((bank % this.prgBankCount) * 0x4000) % prgLen;
      this.prgOffsets[1] = ((this.prgBankCount - 1) * 0x4000) % prgLen;
    }

    const chrMode = (this.control >> 4) & 1;
    const chrLen = this.cart.chr.length;
    if (chrMode === 0) {
      const b0 = ((this.chrBank0 & 0x1e) % this.chrBankCount) * 0x1000;
      this.chrOffsets[0] = b0 % chrLen;
      this.chrOffsets[1] = (b0 + 0x1000) % chrLen;
    } else {
      this.chrOffsets[0] = ((this.chrBank0 % this.chrBankCount) * 0x1000) % chrLen;
      this.chrOffsets[1] = ((this.chrBank1 % this.chrBankCount) * 0x1000) % chrLen;
    }
  }

  reset() {
    this.shiftRegister = 0x10;
    this.control = 0x0c;
    this.chrBank0 = 0;
    this.chrBank1 = 0;
    this.prgBank = 0;
    this.prgRamEnabled = true;
    this.applyMirroring();
    this.updateBanks();
  }

  applyMirroring() {
    switch (this.control & 0x03) {
      case 0:
        this.cart.mirrorMode = MirrorMode.ONE_SCREEN_LOWER;
        break;
      case 1:
        this.cart.mirrorMode = MirrorMode.ONE_SCREEN_UPPER;
        break;
      case 2:
        this.cart.mirrorMode = MirrorMode.VERTICAL;
        break;
      case 3:
        this.cart.mirrorMode = MirrorMode.HORIZONTAL;
        break;
    }
  }

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      return this.prgRamEnabled ? this.cart.prgRam[addr - 0x6000] : 0;
    }
    if (addr >= 0x8000) {
      const slot = (addr >> 14) & 1;
      return this.cart.prgRom[this.prgOffsets[slot] + (addr & 0x3fff)];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      if (this.prgRamEnabled) {
        this.cart.prgRam[addr - 0x6000] = value;
        this.cart.sramDirty = true;
      }
      return;
    }
    if (addr < 0x8000) return;

    if (value & 0x80) {
      this.shiftRegister = 0x10;
      this.control |= 0x0c;
      this.applyMirroring();
      this.updateBanks();
      return;
    }

    const complete = (this.shiftRegister & 1) !== 0;
    this.shiftRegister = ((this.shiftRegister >> 1) | ((value & 1) << 4)) & 0x1f;

    if (complete) {
      const regValue = this.shiftRegister;
      if (addr <= 0x9fff) {
        this.control = regValue;
        this.applyMirroring();
      } else if (addr <= 0xbfff) {
        this.chrBank0 = regValue;
      } else if (addr <= 0xdfff) {
        this.chrBank1 = regValue;
      } else {
        this.prgBank = regValue & 0x0f;
        this.prgRamEnabled = (regValue & 0x10) === 0;
      }
      this.shiftRegister = 0x10;
      this.updateBanks();
    }
  }

  ppuRead(addr) {
    if (addr >= 0x2000) return 0;
    return this.cart.chr[this.chrOffsets[addr >> 12] + (addr & 0x0fff)];
  }

  ppuWrite(addr, value) {
    if (addr >= 0x2000 || !this.cart.hasChrRam) return;
    this.cart.chr[this.chrOffsets[addr >> 12] + (addr & 0x0fff)] = value;
  }

  serialize() {
    return {
      shiftRegister: this.shiftRegister,
      control: this.control,
      chrBank0: this.chrBank0,
      chrBank1: this.chrBank1,
      prgBank: this.prgBank,
      prgRamEnabled: this.prgRamEnabled,
    };
  }

  deserialize(data) {
    this.shiftRegister = data.shiftRegister;
    this.control = data.control;
    this.chrBank0 = data.chrBank0;
    this.chrBank1 = data.chrBank1;
    this.prgBank = data.prgBank;
    this.prgRamEnabled = data.prgRamEnabled;
    this.applyMirroring();
    this.updateBanks();
  }
}

class MapperUxROM {
  constructor(cart, variant = 'uxrom') {
    this.cart = cart;
    this.variant = variant; // 'uxrom' (2), 'un1rom' (94), 'unrom180' (180)
    this.prgBank = 0;
    this.prgBankCount = Math.max(1, Math.floor(cart.prgRom.length / 0x4000));
  }

  reset() {
    this.prgBank = 0;
  }

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      return this.cart.prgRam[addr - 0x6000];
    }
    if (addr >= 0x8000 && addr <= 0xbfff) {
      const bank = this.variant === 'unrom180' ? 0 : (this.prgBank % this.prgBankCount);
      return this.cart.prgRom[bank * 0x4000 + (addr - 0x8000)];
    }
    if (addr >= 0xc000) {
      const bank = this.variant === 'unrom180' ? (this.prgBank % this.prgBankCount) : (this.prgBankCount - 1);
      return this.cart.prgRom[bank * 0x4000 + (addr - 0xc000)];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      this.cart.prgRam[addr - 0x6000] = value;
      this.cart.sramDirty = true;
      return;
    }
    if (addr >= 0x8000) {
      this.prgBank = this.variant === 'un1rom' ? ((value >> 2) & 0x07) : (value & 0x0f);
    }
  }

  ppuRead(addr) {
    if (addr < 0x2000) {
      return this.cart.chr[addr % this.cart.chr.length];
    }
    return 0;
  }

  ppuWrite(addr, value) {
    if (addr < 0x2000 && this.cart.hasChrRam) {
      this.cart.chr[addr % this.cart.chr.length] = value;
    }
  }

  serialize() {
    return { prgBank: this.prgBank };
  }

  deserialize(data) {
    this.prgBank = data.prgBank;
  }
}

class MapperCNROM {
  constructor(cart, isCprom = false) {
    this.cart = cart;
    this.isCprom = isCprom;
    this.chrBank = 0;
    this.chrBankCount = Math.max(1, Math.floor(cart.chr.length / (isCprom ? 0x1000 : 0x2000)));
  }

  reset() {
    this.chrBank = 0;
  }

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      return this.cart.prgRam[addr - 0x6000];
    }
    if (addr >= 0x8000) {
      const mask = this.cart.prgRom.length > 0x4000 ? 0x7fff : 0x3fff;
      return this.cart.prgRom[(addr - 0x8000) & mask];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      this.cart.prgRam[addr - 0x6000] = value;
      this.cart.sramDirty = true;
      return;
    }
    if (addr >= 0x8000) {
      this.chrBank = value & 0x03;
    }
  }

  ppuRead(addr) {
    if (addr < 0x2000) {
      if (this.isCprom) {
        const offset = addr < 0x1000 ? addr : ((this.chrBank % this.chrBankCount) * 0x1000 + (addr - 0x1000));
        return this.cart.chr[offset % this.cart.chr.length];
      }
      const bank = this.chrBank % this.chrBankCount;
      return this.cart.chr[bank * 0x2000 + addr];
    }
    return 0;
  }

  ppuWrite(addr, value) {
    if (addr < 0x2000 && this.cart.hasChrRam) {
      if (this.isCprom) {
        const offset = addr < 0x1000 ? addr : ((this.chrBank % this.chrBankCount) * 0x1000 + (addr - 0x1000));
        this.cart.chr[offset % this.cart.chr.length] = value;
        return;
      }
      const bank = this.chrBank % this.chrBankCount;
      this.cart.chr[bank * 0x2000 + addr] = value;
    }
  }

  serialize() {
    return { chrBank: this.chrBank };
  }

  deserialize(data) {
    this.chrBank = data.chrBank;
  }
}

const MAPPER_NAMES = {
  0: 'NROM',
  1: 'MMC1',
  2: 'UxROM',
  3: 'CNROM',
  4: 'MMC3',
  5: 'MMC5',
  7: 'AxROM',
  9: 'MMC2',
  10: 'MMC4',
  11: 'Color Dreams',
  13: 'CPROM',
  19: 'Namco 163',
  21: 'VRC4a/4c',
  22: 'VRC2a',
  23: 'VRC2b/4e',
  24: 'VRC6a',
  25: 'VRC4b/4d',
  26: 'VRC6b',
  34: 'BNROM',
  66: 'GxROM',
  69: 'FME-7',
  71: 'Camerica',
  79: 'NINA-003/006',
  94: 'UN1ROM',
  118: 'TxSROM',
  119: 'TQROM',
  140: 'JF-11',
  180: 'UNROM-180',
  206: 'DxROM',
  240: 'C&E 240',
  241: 'BxROM 241',
};

class MapperMMC3 {
  constructor(cart, variant = 'mmc3') {
    this.cart = cart;
    this.variant = variant; // 'mmc3' (4), 'dxrom' (206), 'txsrom' (118), 'tqrom' (119)
    this.isDxRom = variant === 'dxrom';
    this.hasCustomNametable = variant === 'txsrom';
    this.chrRam = variant === 'tqrom' ? new Uint8Array(8192) : null;
    this.regs = new Uint8Array(8);
    this.bankSelect = 0;
    this.prgRamEnabled = true;
    this.prgRamWriteProtect = false;
    this.irqLatch = 0;
    this.irqCounter = 0;
    this.irqReload = false;
    this.irqEnabled = false;
    this.irqAsserted = false;
    this.prgBankCount8 = Math.max(1, Math.floor(cart.prgRom.length / 0x2000));
    this.chrBankCount1 = Math.max(1, Math.floor(cart.chr.length / 0x0400));
    this.prgOffsets = new Int32Array(4);
    this.chrOffsets = new Int32Array(8);
    this.updateBanks();
  }

  updateBanks() {
    const prgLen = this.cart.prgRom.length;
    for (let slot = 0; slot < 4; slot++) {
      this.prgOffsets[slot] = (this.resolvePrgBank(slot) * 0x2000) % prgLen;
    }
    const chrLen = this.cart.chr.length;
    for (let slot = 0; slot < 8; slot++) {
      this.chrOffsets[slot] = (this.resolveChrBank(slot) * 0x0400) % chrLen;
    }
  }

  reset() {
    this.regs.fill(0);
    this.bankSelect = 0;
    this.prgRamEnabled = true;
    this.prgRamWriteProtect = false;
    this.irqLatch = 0;
    this.irqCounter = 0;
    this.irqReload = false;
    this.irqEnabled = false;
    this.irqAsserted = false;
    this.chrRam?.fill(0);
    this.updateBanks();
  }

  rawChrForSlot(slot1k) {
    const chrMode = (this.bankSelect >> 7) & 1;
    if (chrMode === 0) {
      if (slot1k === 0) return this.regs[0] & 0xfe;
      if (slot1k === 1) return (this.regs[0] & 0xfe) + 1;
      if (slot1k === 2) return this.regs[1] & 0xfe;
      if (slot1k === 3) return (this.regs[1] & 0xfe) + 1;
      return this.regs[slot1k - 2];
    }
    if (slot1k < 4) return this.regs[slot1k + 2];
    if (slot1k === 4) return this.regs[0] & 0xfe;
    if (slot1k === 5) return (this.regs[0] & 0xfe) + 1;
    if (slot1k === 6) return this.regs[1] & 0xfe;
    return (this.regs[1] & 0xfe) + 1;
  }

  txsromNtPage(ntAddr) {
    const table = (ntAddr >> 10) & 3;
    const chrMode = (this.bankSelect >> 7) & 1;
    const reg = chrMode === 0 ? this.regs[table < 2 ? 0 : 1] : this.regs[table + 2];
    return ((reg >> 7) & 1) * 0x400 + (ntAddr & 0x3ff);
  }

  readNametable(ntAddr, vram) {
    return vram[this.txsromNtPage(ntAddr)];
  }

  writeNametable(ntAddr, val, vram) {
    vram[this.txsromNtPage(ntAddr)] = val;
  }

  onScanline() {
    if (this.irqCounter === 0 || this.irqReload) {
      this.irqCounter = this.irqLatch;
      this.irqReload = false;
    } else {
      this.irqCounter = (this.irqCounter - 1) & 0xff;
    }
    if (this.irqCounter === 0 && this.irqEnabled) {
      this.irqAsserted = true;
    }
  }

  resolvePrgBank(slot) {
    const prgMode = (this.bankSelect >> 6) & 1;
    const n = this.prgBankCount8;
    const secondLast = Math.max(0, n - 2);
    const last = Math.max(0, n - 1);
    if (slot === 0) return prgMode === 0 ? (this.regs[6] % n) : secondLast;
    if (slot === 1) return this.regs[7] % n;
    if (slot === 2) return prgMode === 0 ? secondLast : (this.regs[6] % n);
    return last;
  }

  resolveChrBank(slot1k) {
    const chrMode = (this.bankSelect >> 7) & 1;
    let raw;
    if (chrMode === 0) {
      if (slot1k === 0) raw = this.regs[0] & 0xfe;
      else if (slot1k === 1) raw = (this.regs[0] & 0xfe) + 1;
      else if (slot1k === 2) raw = this.regs[1] & 0xfe;
      else if (slot1k === 3) raw = (this.regs[1] & 0xfe) + 1;
      else raw = this.regs[slot1k - 2];
    } else {
      if (slot1k < 4) raw = this.regs[slot1k + 2];
      else if (slot1k === 4) raw = this.regs[0] & 0xfe;
      else if (slot1k === 5) raw = (this.regs[0] & 0xfe) + 1;
      else if (slot1k === 6) raw = this.regs[1] & 0xfe;
      else raw = (this.regs[1] & 0xfe) + 1;
    }
    return raw % this.chrBankCount1;
  }

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      return this.prgRamEnabled ? this.cart.prgRam[addr - 0x6000] : 0;
    }
    if (addr >= 0x8000) {
      return this.cart.prgRom[this.prgOffsets[(addr - 0x8000) >> 13] + (addr & 0x1fff)];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      if (this.prgRamEnabled && !this.prgRamWriteProtect) {
        this.cart.prgRam[addr - 0x6000] = value;
        this.cart.sramDirty = true;
      }
      return;
    }
    if (addr < 0x8000) return;
    if (this.isDxRom && addr >= 0xa000) return;
    const isOdd = (addr & 1) !== 0;
    if (addr <= 0x9fff) {
      if (!isOdd) {
        this.bankSelect = this.isDxRom ? (value & 0x07) : value;
      } else {
        const reg = this.bankSelect & 0x07;
        const mask = this.isDxRom ? (reg >= 6 ? 0x0f : 0x3f) : (reg >= 6 ? 0x3f : 0xff);
        this.regs[reg] = value & mask;
      }
      this.updateBanks();
    } else if (addr <= 0xbfff) {
      if (!isOdd) {
        if (this.cart.baseMirrorMode !== MirrorMode.FOUR_SCREEN) {
          this.cart.mirrorMode = (value & 1) ? MirrorMode.HORIZONTAL : MirrorMode.VERTICAL;
        }
      } else {
        this.prgRamEnabled = (value & 0x80) !== 0;
        this.prgRamWriteProtect = (value & 0x40) !== 0;
      }
    } else if (addr <= 0xdfff) {
      if (!isOdd) {
        this.irqLatch = value;
      } else {
        this.irqCounter = 0;
        this.irqReload = true;
      }
    } else {
      if (!isOdd) {
        this.irqEnabled = false;
        this.irqAsserted = false;
      } else {
        this.irqEnabled = true;
      }
    }
  }

  ppuRead(addr) {
    if (addr >= 0x2000) return 0;
    const slot = addr >> 10;
    if (this.chrRam) {
      const raw = this.rawChrForSlot(slot);
      if (raw & 0x40) return this.chrRam[((raw & 0x07) << 10) | (addr & 0x03ff)];
      return this.cart.chr[((raw & 0x3f) % this.chrBankCount1) * 0x0400 + (addr & 0x03ff)];
    }
    return this.cart.chr[this.chrOffsets[slot] + (addr & 0x03ff)];
  }

  ppuWrite(addr, value) {
    if (addr >= 0x2000) return;
    const slot = addr >> 10;
    if (this.chrRam) {
      const raw = this.rawChrForSlot(slot);
      if (raw & 0x40) this.chrRam[((raw & 0x07) << 10) | (addr & 0x03ff)] = value;
      return;
    }
    if (!this.cart.hasChrRam) return;
    this.cart.chr[this.chrOffsets[slot] + (addr & 0x03ff)] = value;
  }

  serialize() {
    return {
      regs: Array.from(this.regs),
      bankSelect: this.bankSelect,
      prgRamEnabled: this.prgRamEnabled,
      prgRamWriteProtect: this.prgRamWriteProtect,
      irqLatch: this.irqLatch,
      irqCounter: this.irqCounter,
      irqReload: this.irqReload,
      irqEnabled: this.irqEnabled,
      irqAsserted: this.irqAsserted,
      chrRam: this.chrRam ? Array.from(this.chrRam) : null,
    };
  }

  deserialize(data) {
    this.regs.set(data.regs);
    this.bankSelect = data.bankSelect;
    this.prgRamEnabled = data.prgRamEnabled;
    this.prgRamWriteProtect = data.prgRamWriteProtect;
    this.irqLatch = data.irqLatch;
    this.irqCounter = data.irqCounter;
    this.irqReload = data.irqReload;
    this.irqEnabled = data.irqEnabled;
    this.irqAsserted = data.irqAsserted;
    if (this.chrRam && data.chrRam) this.chrRam.set(data.chrRam);
    this.updateBanks();
  }
}

class MapperAxROM {
  constructor(cart, singleScreen = true) {
    this.cart = cart;
    this.singleScreen = singleScreen;
    this.prgBank = 0;
    this.prgBankCount32 = Math.max(1, Math.floor(cart.prgRom.length / 0x8000));
  }

  reset() {
    this.prgBank = 0;
    if (this.singleScreen) {
      this.cart.mirrorMode = MirrorMode.ONE_SCREEN_LOWER;
    }
  }

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) return this.cart.prgRam[addr - 0x6000];
    if (addr >= 0x8000) {
      const bank = this.prgBank % this.prgBankCount32;
      return this.cart.prgRom[(bank * 0x8000 + (addr - 0x8000)) % this.cart.prgRom.length];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      this.cart.prgRam[addr - 0x6000] = value;
      this.cart.sramDirty = true;
      return;
    }
    if (addr >= 0x8000) {
      if (this.singleScreen) {
        this.prgBank = value & 0x07;
        this.cart.mirrorMode = (value & 0x10) ? MirrorMode.ONE_SCREEN_UPPER : MirrorMode.ONE_SCREEN_LOWER;
      } else {
        this.prgBank = value & 0x0f;
      }
    }
  }

  ppuRead(addr) {
    return addr < 0x2000 ? this.cart.chr[addr % this.cart.chr.length] : 0;
  }

  ppuWrite(addr, value) {
    if (addr < 0x2000 && this.cart.hasChrRam) this.cart.chr[addr % this.cart.chr.length] = value;
  }

  serialize() { return { prgBank: this.prgBank }; }
  deserialize(data) { this.prgBank = data.prgBank; }
}

class MapperMMC2or4 {
  constructor(cart, isMmc4) {
    this.cart = cart;
    this.isMmc4 = isMmc4;
    this.prgBank = 0;
    this.chrFd0 = 0;
    this.chrFe0 = 0;
    this.chrFd1 = 0;
    this.chrFe1 = 0;
    this.latch0 = 0xfe;
    this.latch1 = 0xfe;
    this.prgUnit = isMmc4 ? 0x4000 : 0x2000;
    this.prgCount = Math.max(1, Math.floor(cart.prgRom.length / this.prgUnit));
    this.chrCount4 = Math.max(1, Math.floor(cart.chr.length / 0x1000));
  }

  reset() {
    this.prgBank = 0;
    this.chrFd0 = 0;
    this.chrFe0 = 0;
    this.chrFd1 = 0;
    this.chrFe1 = 0;
    this.latch0 = 0xfe;
    this.latch1 = 0xfe;
  }

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) return this.cart.prgRam[addr - 0x6000];
    if (addr >= 0x8000) {
      if (this.isMmc4) {
        if (addr < 0xc000) {
          const bank = this.prgBank % this.prgCount;
          return this.cart.prgRom[(bank * 0x4000 + (addr - 0x8000)) % this.cart.prgRom.length];
        }
        const last = (this.prgCount - 1) * 0x4000;
        return this.cart.prgRom[(last + (addr - 0xc000)) % this.cart.prgRom.length];
      }
      if (addr < 0xa000) {
        const bank = this.prgBank % this.prgCount;
        return this.cart.prgRom[(bank * 0x2000 + (addr - 0x8000)) % this.cart.prgRom.length];
      }
      const tailOffset = Math.max(0, this.prgCount - 3) * 0x2000;
      return this.cart.prgRom[(tailOffset + (addr - 0xa000)) % this.cart.prgRom.length];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      this.cart.prgRam[addr - 0x6000] = value;
      this.cart.sramDirty = true;
      return;
    }
    if (addr >= 0xa000 && addr <= 0xafff) this.prgBank = value & 0x0f;
    else if (addr >= 0xb000 && addr <= 0xbfff) this.chrFd0 = value & 0x1f;
    else if (addr >= 0xc000 && addr <= 0xcfff) this.chrFe0 = value & 0x1f;
    else if (addr >= 0xd000 && addr <= 0xdfff) this.chrFd1 = value & 0x1f;
    else if (addr >= 0xe000 && addr <= 0xefff) this.chrFe1 = value & 0x1f;
    else if (addr >= 0xf000) {
      this.cart.mirrorMode = (value & 1) ? MirrorMode.HORIZONTAL : MirrorMode.VERTICAL;
    }
  }

  ppuRead(addr) {
    if (addr >= 0x2000) return 0;
    const bank = addr < 0x1000
      ? (this.latch0 === 0xfd ? this.chrFd0 : this.chrFe0) % this.chrCount4
      : (this.latch1 === 0xfd ? this.chrFd1 : this.chrFe1) % this.chrCount4;
    const val = this.cart.chr[(bank * 0x1000 + (addr & 0x0fff)) % this.cart.chr.length];
    if (!this.isMmc4 && addr === 0x0fd8) this.latch0 = 0xfd;
    else if (!this.isMmc4 && addr === 0x0fe8) this.latch0 = 0xfe;
    else if (this.isMmc4 && addr >= 0x0fd8 && addr <= 0x0fdf) this.latch0 = 0xfd;
    else if (this.isMmc4 && addr >= 0x0fe8 && addr <= 0x0fef) this.latch0 = 0xfe;
    else if (addr >= 0x1fd8 && addr <= 0x1fdf) this.latch1 = 0xfd;
    else if (addr >= 0x1fe8 && addr <= 0x1fef) this.latch1 = 0xfe;
    return val;
  }

  ppuWrite(addr, value) {
    if (addr >= 0x2000 || !this.cart.hasChrRam) return;
    this.cart.chr[addr % this.cart.chr.length] = value;
  }

  serialize() {
    return {
      prgBank: this.prgBank,
      chrFd0: this.chrFd0,
      chrFe0: this.chrFe0,
      chrFd1: this.chrFd1,
      chrFe1: this.chrFe1,
      latch0: this.latch0,
      latch1: this.latch1,
    };
  }

  deserialize(data) {
    this.prgBank = data.prgBank;
    this.chrFd0 = data.chrFd0;
    this.chrFe0 = data.chrFe0;
    this.chrFd1 = data.chrFd1;
    this.chrFe1 = data.chrFe1;
    this.latch0 = data.latch0;
    this.latch1 = data.latch1;
  }
}

class MapperColorOrGx {
  constructor(cart, variant = 'cd') {
    this.cart = cart;
    this.variant = variant; // 'cd' (11), 'gx' (66), 'jf11' (140), 'nina' (79), '240' (240), '241' (241)
    this.prgBank = 0;
    this.chrBank = 0;
    this.prgCount32 = Math.max(1, Math.floor(cart.prgRom.length / 0x8000));
    this.chrCount8 = Math.max(1, Math.floor(cart.chr.length / 0x2000));
  }

  reset() {
    this.prgBank = 0;
    this.chrBank = 0;
  }

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) return this.cart.prgRam[addr - 0x6000];
    if (addr >= 0x8000) {
      const bank = this.prgBank % this.prgCount32;
      return this.cart.prgRom[(bank * 0x8000 + (addr - 0x8000)) % this.cart.prgRom.length];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (this.variant === 'nina') {
      if (addr >= 0x4100 && addr <= 0x5fff && (addr & 0x0100) !== 0) {
        this.prgBank = (value >> 3) & 0x01;
        this.chrBank = value & 0x07;
      }
      return;
    }
    if (this.variant === '240') {
      if (addr >= 0x4020 && addr <= 0x5fff) {
        this.prgBank = (value >> 4) & 0x0f;
        this.chrBank = value & 0x0f;
      }
      return;
    }
    if (addr >= 0x6000 && addr <= 0x7fff) {
      if (this.variant === 'jf11') {
        this.prgBank = (value >> 4) & 0x03;
        this.chrBank = value & 0x03;
      } else {
        this.cart.prgRam[addr - 0x6000] = value;
        this.cart.sramDirty = true;
      }
      return;
    }
    if (addr >= 0x8000) {
      if (this.variant === 'gx') {
        this.prgBank = (value >> 4) & 0x03;
        this.chrBank = value & 0x03;
      } else if (this.variant === '241') {
        this.prgBank = value & 0x0f;
      } else {
        this.prgBank = value & 0x03;
        this.chrBank = (value >> 4) & 0x0f;
      }
    }
  }

  ppuRead(addr) {
    if (addr >= 0x2000) return 0;
    const bank = this.chrBank % this.chrCount8;
    return this.cart.chr[(bank * 0x2000 + addr) % this.cart.chr.length];
  }

  ppuWrite(addr, value) {
    if (addr < 0x2000 && this.cart.hasChrRam) {
      const bank = this.chrBank % this.chrCount8;
      this.cart.chr[(bank * 0x2000 + addr) % this.cart.chr.length] = value;
    }
  }

  serialize() { return { prgBank: this.prgBank, chrBank: this.chrBank }; }
  deserialize(data) { this.prgBank = data.prgBank; this.chrBank = data.chrBank; }
}

class MapperCamerica {
  constructor(cart) {
    this.cart = cart;
    this.prgBank = 0;
    this.prgBankCount = Math.max(1, Math.floor(cart.prgRom.length / 0x4000));
  }

  reset() { this.prgBank = 0; }

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) return this.cart.prgRam[addr - 0x6000];
    if (addr >= 0x8000 && addr <= 0xbfff) {
      const bank = this.prgBank % this.prgBankCount;
      return this.cart.prgRom[(bank * 0x4000 + (addr - 0x8000)) % this.cart.prgRom.length];
    }
    if (addr >= 0xc000) {
      const last = this.prgBankCount - 1;
      return this.cart.prgRom[(last * 0x4000 + (addr - 0xc000)) % this.cart.prgRom.length];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x9000 && addr <= 0x9fff) {
      this.cart.mirrorMode = (value & 0x10) ? MirrorMode.ONE_SCREEN_UPPER : MirrorMode.ONE_SCREEN_LOWER;
    } else if (addr >= 0xc000) {
      this.prgBank = value & 0x0f;
    }
  }

  ppuRead(addr) { return addr < 0x2000 ? this.cart.chr[addr % this.cart.chr.length] : 0; }
  ppuWrite(addr, value) {
    if (addr < 0x2000 && this.cart.hasChrRam) this.cart.chr[addr % this.cart.chr.length] = value;
  }

  serialize() { return { prgBank: this.prgBank }; }
  deserialize(data) { this.prgBank = data.prgBank; }
}

class MapperMMC5 {
  constructor(cart) {
    this.cart = cart;
    this.hasCustomNametable = true;
    this.exRam = new Uint8Array(1024);
    this.prgRegs = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
    this.chrA = new Uint16Array(8);
    this.chrB = new Uint16Array(4);
    this.prgBankCount8 = Math.max(1, Math.floor(cart.prgRom.length / 0x2000));
    this.chrBankCount1 = Math.max(1, Math.floor(cart.chr.length / 0x0400));
    this.reset();
  }

  reset() {
    this.exRam.fill(0);
    this.prgMode = 3;
    this.chrMode = 0;
    this.exRamMode = 0;
    this.ntMap = 0;
    this.fillTile = 0;
    this.fillAttr = 0;
    this.prgRamBank = 0;
    this.prgRegs.fill(0xff);
    this.chrA.fill(0);
    this.chrB.fill(0);
    this.upperChr = 0;
    this.lastChrSet = 0;
    this.irqScanline = 0;
    this.irqEnabled = false;
    this.irqAsserted = false;
    this.inFrame = false;
    this.mulA = 0xff;
    this.mulB = 0xff;
  }

  onVblankStart() {
    this.inFrame = false;
  }

  onVisibleScanline(sl, rendering) {
    if (!rendering) {
      this.inFrame = false;
      return;
    }
    this.inFrame = true;
    if (this.irqScanline !== 0 && sl === this.irqScanline && this.irqEnabled) {
      this.irqAsserted = true;
    }
  }

  readPrgSlot(slot8k, addr) {
    const off = addr & 0x1fff;
    const readRom = (bank8k) => this.cart.prgRom[((bank8k % this.prgBankCount8) << 13) | off];
    const readRamOrRom = (regVal, shiftMask = 0x7f) => {
      if ((regVal & 0x80) === 0) return this.cart.prgRam[off];
      return readRom(regVal & shiftMask);
    };
    const r = this.prgRegs;
    if (this.prgMode === 0) {
      return readRom((r[3] & 0x7c) | slot8k);
    }
    if (this.prgMode === 1) {
      if (slot8k < 2) return readRamOrRom((r[1] & 0xfe) | slot8k);
      return readRom((r[3] & 0xfe) | (slot8k - 2));
    }
    if (this.prgMode === 2) {
      if (slot8k < 2) return readRamOrRom((r[1] & 0xfe) | slot8k);
      if (slot8k === 2) return readRamOrRom(r[2]);
      return readRom(r[3] & 0x7f);
    }
    if (slot8k < 3) return readRamOrRom(r[slot8k]);
    return readRom(r[3] & 0x7f);
  }

  cpuRead(addr) {
    if (addr >= 0x5c00 && addr <= 0x5fff) return this.exRam[addr - 0x5c00];
    if (addr === 0x5204) {
      const status = (this.irqAsserted ? 0x80 : 0) | (this.inFrame ? 0x40 : 0);
      this.irqAsserted = false;
      return status;
    }
    if (addr === 0x5205) return (this.mulA * this.mulB) & 0xff;
    if (addr === 0x5206) return ((this.mulA * this.mulB) >> 8) & 0xff;
    if (addr >= 0x6000 && addr <= 0x7fff) return this.cart.prgRam[addr - 0x6000];
    if (addr >= 0x8000) return this.readPrgSlot((addr - 0x8000) >> 13, addr);
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x5c00 && addr <= 0x5fff) {
      this.exRam[addr - 0x5c00] = value;
      return;
    }
    if (addr >= 0x6000 && addr <= 0x7fff) {
      this.cart.prgRam[addr - 0x6000] = value;
      this.cart.sramDirty = true;
      return;
    }
    switch (addr) {
      case 0x5100: this.prgMode = value & 0x03; break;
      case 0x5101: this.chrMode = value & 0x03; break;
      case 0x5104: this.exRamMode = value & 0x03; break;
      case 0x5105: this.ntMap = value; break;
      case 0x5106: this.fillTile = value; break;
      case 0x5107: this.fillAttr = (value & 0x03) * 0x55; break;
      case 0x5113: this.prgRamBank = value & 0x07; break;
      case 0x5114: case 0x5115: case 0x5116: case 0x5117:
        this.prgRegs[addr - 0x5114] = addr === 0x5117 ? (value | 0x80) : value;
        break;
      case 0x5120: case 0x5121: case 0x5122: case 0x5123:
      case 0x5124: case 0x5125: case 0x5126: case 0x5127:
        this.chrA[addr - 0x5120] = (this.upperChr << 8) | value;
        this.lastChrSet = 0;
        break;
      case 0x5128: case 0x5129: case 0x512a: case 0x512b:
        this.chrB[addr - 0x5128] = (this.upperChr << 8) | value;
        this.lastChrSet = 1;
        break;
      case 0x5130: this.upperChr = value & 0x03; break;
      case 0x5203: this.irqScanline = value; break;
      case 0x5204: this.irqEnabled = (value & 0x80) !== 0; break;
      case 0x5205: this.mulA = value; break;
      case 0x5206: this.mulB = value; break;
    }
  }

  resolveChrBank(slot1k, isSprite) {
    const useB = !isSprite && this.lastChrSet === 1;
    const m = this.chrMode;
    if (m === 0) {
      const base = useB ? this.chrB[3] : this.chrA[7];
      return base * 8 + slot1k;
    }
    if (m === 1) {
      const idx = slot1k < 4 ? 3 : 7;
      const base = useB ? this.chrB[3] : this.chrA[idx];
      return base * 4 + (slot1k & 3);
    }
    if (m === 2) {
      const idx = (slot1k & ~1) + 1;
      const base = useB ? this.chrB[(slot1k & 3) | 1] : this.chrA[idx];
      return base * 2 + (slot1k & 1);
    }
    return useB ? this.chrB[slot1k & 3] : this.chrA[slot1k];
  }

  ppuRead(addr, isSprite = false) {
    if (addr >= 0x2000) return 0;
    const bank = this.resolveChrBank(addr >> 10, isSprite) % this.chrBankCount1;
    return this.cart.chr[(bank * 0x0400 + (addr & 0x03ff)) % this.cart.chr.length];
  }

  ppuWrite() {}

  readNametable(ntAddr, vram) {
    const table = (ntAddr >> 10) & 3;
    const off = ntAddr & 0x03ff;
    const mode = (this.ntMap >> (table * 2)) & 0x03;
    if (mode === 0) return vram[off];
    if (mode === 1) return vram[0x400 + off];
    if (mode === 2) return this.exRamMode < 2 ? this.exRam[off] : 0;
    return off < 0x3c0 ? this.fillTile : this.fillAttr;
  }

  writeNametable(ntAddr, val, vram) {
    const table = (ntAddr >> 10) & 3;
    const off = ntAddr & 0x03ff;
    const mode = (this.ntMap >> (table * 2)) & 0x03;
    if (mode === 0) vram[off] = val;
    else if (mode === 1) vram[0x400 + off] = val;
    else if (mode === 2 && this.exRamMode < 2) this.exRam[off] = val;
  }

  serialize() {
    return {
      exRam: Array.from(this.exRam),
      prgMode: this.prgMode, chrMode: this.chrMode, exRamMode: this.exRamMode,
      ntMap: this.ntMap, fillTile: this.fillTile, fillAttr: this.fillAttr, prgRamBank: this.prgRamBank,
      prgRegs: Array.from(this.prgRegs), chrA: Array.from(this.chrA), chrB: Array.from(this.chrB),
      upperChr: this.upperChr, lastChrSet: this.lastChrSet, irqScanline: this.irqScanline,
      irqEnabled: this.irqEnabled, irqAsserted: this.irqAsserted, inFrame: this.inFrame,
      mulA: this.mulA, mulB: this.mulB,
    };
  }

  deserialize(d) {
    this.exRam.set(d.exRam);
    this.prgMode = d.prgMode; this.chrMode = d.chrMode; this.exRamMode = d.exRamMode;
    this.ntMap = d.ntMap; this.fillTile = d.fillTile; this.fillAttr = d.fillAttr; this.prgRamBank = d.prgRamBank;
    this.prgRegs.set(d.prgRegs); this.chrA.set(d.chrA); this.chrB.set(d.chrB);
    this.upperChr = d.upperChr; this.lastChrSet = d.lastChrSet; this.irqScanline = d.irqScanline;
    this.irqEnabled = d.irqEnabled; this.irqAsserted = d.irqAsserted; this.inFrame = d.inFrame;
    this.mulA = d.mulA; this.mulB = d.mulB;
  }
}

class MapperVRC {
  constructor(cart, mapperId) {
    this.cart = cart;
    this.mapperId = mapperId;
    this.isVrc6 = mapperId === 24 || mapperId === 26;
    this.prgBankCount8 = Math.max(1, Math.floor(cart.prgRom.length / 0x2000));
    this.chrBankCount1 = Math.max(1, Math.floor(cart.chr.length / 0x0400));
    this.chrRegs = new Uint16Array(8);
    this.reset();
  }

  reset() {
    this.prg0 = 0;
    this.prg1 = 1;
    this.prgSwap = false;
    this.chrRegs.fill(0);
    this.irqLatch = 0;
    this.irqCounter = 0;
    this.irqPrescaler = 341;
    this.irqEnabled = false;
    this.irqEnableAck = false;
    this.irqCycleMode = false;
    this.irqAsserted = false;
  }

  decodeReg(addr) {
    const hi = addr & 0xf000;
    const lo = addr & 0x0fff;
    let b0 = 0;
    let b1 = 0;
    switch (this.mapperId) {
      case 21: b0 = ((lo >> 1) | (lo >> 6)) & 1; b1 = ((lo >> 2) | (lo >> 7)) & 1; break;
      case 22: b0 = (lo >> 1) & 1; b1 = lo & 1; break;
      case 23: b0 = (lo | (lo >> 2)) & 1; b1 = ((lo >> 1) | (lo >> 3)) & 1; break;
      case 25: b0 = ((lo >> 1) | (lo >> 3)) & 1; b1 = (lo | (lo >> 2)) & 1; break;
      case 26: b0 = (lo >> 1) & 1; b1 = lo & 1; break;
      default: b0 = lo & 1; b1 = (lo >> 1) & 1; break;
    }
    return hi | (b1 << 1) | b0;
  }

  onCpuCycles(cycles) {
    if (!this.irqEnabled) return;
    if (this.irqCycleMode) {
      for (let i = 0; i < cycles; i++) this.clockIrq();
      return;
    }
    this.irqPrescaler -= cycles * 3;
    while (this.irqPrescaler <= 0) {
      this.irqPrescaler += 341;
      this.clockIrq();
    }
  }

  clockIrq() {
    if (this.irqCounter === 0xff) {
      this.irqCounter = this.irqLatch;
      this.irqAsserted = true;
    } else {
      this.irqCounter++;
    }
  }

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) return this.cart.prgRam[addr - 0x6000];
    if (addr >= 0x8000) {
      const slot = (addr - 0x8000) >> 13;
      let bank;
      if (this.isVrc6) {
        if (slot < 2) bank = (this.prg0 * 2 + slot) % this.prgBankCount8;
        else if (slot === 2) bank = this.prg1 % this.prgBankCount8;
        else bank = this.prgBankCount8 - 1;
      } else {
        if (slot === 0) bank = (this.prgSwap ? Math.max(0, this.prgBankCount8 - 2) : this.prg0) % this.prgBankCount8;
        else if (slot === 1) bank = this.prg1 % this.prgBankCount8;
        else if (slot === 2) bank = (this.prgSwap ? this.prg0 : Math.max(0, this.prgBankCount8 - 2)) % this.prgBankCount8;
        else bank = this.prgBankCount8 - 1;
      }
      return this.cart.prgRom[(bank * 0x2000 + (addr & 0x1fff)) % this.cart.prgRom.length];
    }
    return 0;
  }

  setMirror(m) {
    if (m === 0) this.cart.mirrorMode = MirrorMode.VERTICAL;
    else if (m === 1) this.cart.mirrorMode = MirrorMode.HORIZONTAL;
    else if (m === 2) this.cart.mirrorMode = MirrorMode.ONE_SCREEN_LOWER;
    else this.cart.mirrorMode = MirrorMode.ONE_SCREEN_UPPER;
  }

  writeIrq(reg, value) {
    if (reg === 0) {
      this.irqLatch = value;
    } else if (reg === 1) {
      this.irqEnableAck = (value & 1) !== 0;
      this.irqEnabled = (value & 2) !== 0;
      this.irqCycleMode = (value & 4) !== 0;
      if (this.irqEnabled) {
        this.irqCounter = this.irqLatch;
        this.irqPrescaler = 341;
      }
      this.irqAsserted = false;
    } else if (reg === 2) {
      this.irqEnabled = this.irqEnableAck;
      this.irqAsserted = false;
    }
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      this.cart.prgRam[addr - 0x6000] = value;
      this.cart.sramDirty = true;
      return;
    }
    if (addr < 0x8000) return;
    const r = this.decodeReg(addr);
    const sub = r & 3;
    const hi = r & 0xf000;
    if (this.isVrc6) {
      if (hi === 0x8000) this.prg0 = value & 0x0f;
      else if (hi === 0xc000) this.prg1 = value & 0x1f;
      else if (hi === 0xb000 && sub === 3) this.setMirror((value >> 2) & 0x03);
      else if (hi === 0xd000) this.chrRegs[sub] = value;
      else if (hi === 0xe000) this.chrRegs[4 + sub] = value;
      else if (hi === 0xf000) this.writeIrq(sub, value);
      return;
    }
    if (hi === 0x8000) this.prg0 = value & 0x1f;
    else if (hi === 0xa000) this.prg1 = value & 0x1f;
    else if (hi === 0x9000) {
      if (sub === 0) this.setMirror(value & 0x03);
      else if (sub === 2) this.prgSwap = (value & 0x02) !== 0;
    } else if (hi >= 0xb000 && hi <= 0xe000) {
      const idx = ((hi - 0xb000) >> 11) + ((sub >> 1) & 1);
      if ((sub & 1) === 0) this.chrRegs[idx] = (this.chrRegs[idx] & 0xf0) | (value & 0x0f);
      else this.chrRegs[idx] = (this.chrRegs[idx] & 0x0f) | ((value & 0x1f) << 4);
    } else if (hi === 0xf000) {
      if (sub === 0) this.irqLatch = (this.irqLatch & 0xf0) | (value & 0x0f);
      else if (sub === 1) this.irqLatch = (this.irqLatch & 0x0f) | ((value & 0x0f) << 4);
      else if (sub === 2) this.writeIrq(1, value);
      else this.writeIrq(2, value);
    }
  }

  ppuRead(addr) {
    if (addr >= 0x2000) return 0;
    let reg = this.chrRegs[addr >> 10];
    if (this.mapperId === 22) reg >>= 1;
    const bank = reg % this.chrBankCount1;
    return this.cart.chr[(bank * 0x0400 + (addr & 0x03ff)) % this.cart.chr.length];
  }

  ppuWrite(addr, value) {
    if (addr >= 0x2000 || !this.cart.hasChrRam) return;
    this.cart.chr[addr % this.cart.chr.length] = value;
  }

  serialize() {
    return {
      prg0: this.prg0, prg1: this.prg1, prgSwap: this.prgSwap,
      chrRegs: Array.from(this.chrRegs),
      irqLatch: this.irqLatch, irqCounter: this.irqCounter, irqPrescaler: this.irqPrescaler,
      irqEnabled: this.irqEnabled, irqEnableAck: this.irqEnableAck, irqCycleMode: this.irqCycleMode,
      irqAsserted: this.irqAsserted,
    };
  }

  deserialize(d) {
    this.prg0 = d.prg0; this.prg1 = d.prg1; this.prgSwap = d.prgSwap;
    this.chrRegs.set(d.chrRegs);
    this.irqLatch = d.irqLatch; this.irqCounter = d.irqCounter; this.irqPrescaler = d.irqPrescaler;
    this.irqEnabled = d.irqEnabled; this.irqEnableAck = d.irqEnableAck; this.irqCycleMode = d.irqCycleMode;
    this.irqAsserted = d.irqAsserted;
  }
}

class MapperFME7 {
  constructor(cart) {
    this.cart = cart;
    this.regs = new Uint8Array(16);
    this.prgBankCount8 = Math.max(1, Math.floor(cart.prgRom.length / 0x2000));
    this.chrBankCount1 = Math.max(1, Math.floor(cart.chr.length / 0x0400));
    this.reset();
  }

  reset() {
    this.command = 0;
    this.regs.fill(0);
    this.irqCounter = 0;
    this.irqEnabled = false;
    this.irqCounterEnabled = false;
    this.irqAsserted = false;
  }

  onCpuCycles(cycles) {
    if (!this.irqCounterEnabled) return;
    const prev = this.irqCounter;
    this.irqCounter = (this.irqCounter - cycles) & 0xffff;
    if (this.irqEnabled && prev < cycles) {
      this.irqAsserted = true;
    }
  }

  cpuRead(addr) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      const r8 = this.regs[8];
      if ((r8 & 0x40) !== 0) return (r8 & 0x80) !== 0 ? this.cart.prgRam[addr - 0x6000] : 0;
      const bank = (r8 & 0x3f) % this.prgBankCount8;
      return this.cart.prgRom[(bank * 0x2000 + (addr - 0x6000)) % this.cart.prgRom.length];
    }
    if (addr >= 0x8000) {
      const slot = (addr - 0x8000) >> 13;
      const bank = slot < 3 ? ((this.regs[9 + slot] & 0x3f) % this.prgBankCount8) : (this.prgBankCount8 - 1);
      return this.cart.prgRom[(bank * 0x2000 + (addr & 0x1fff)) % this.cart.prgRom.length];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr <= 0x7fff) {
      if ((this.regs[8] & 0xc0) === 0xc0) {
        this.cart.prgRam[addr - 0x6000] = value;
        this.cart.sramDirty = true;
      }
      return;
    }
    if (addr >= 0x8000 && addr <= 0x9fff) {
      this.command = value & 0x0f;
    } else if (addr >= 0xa000 && addr <= 0xbfff) {
      const cmd = this.command;
      this.regs[cmd] = value;
      if (cmd === 12) {
        const m = value & 0x03;
        this.cart.mirrorMode = m === 0 ? MirrorMode.VERTICAL : m === 1 ? MirrorMode.HORIZONTAL :
          m === 2 ? MirrorMode.ONE_SCREEN_LOWER : MirrorMode.ONE_SCREEN_UPPER;
      } else if (cmd === 13) {
        this.irqEnabled = (value & 0x01) !== 0;
        this.irqCounterEnabled = (value & 0x80) !== 0;
        this.irqAsserted = false;
      } else if (cmd === 14) {
        this.irqCounter = (this.irqCounter & 0xff00) | value;
      } else if (cmd === 15) {
        this.irqCounter = (this.irqCounter & 0x00ff) | (value << 8);
      }
    }
  }

  ppuRead(addr) {
    if (addr >= 0x2000) return 0;
    const bank = this.regs[addr >> 10] % this.chrBankCount1;
    return this.cart.chr[(bank * 0x0400 + (addr & 0x03ff)) % this.cart.chr.length];
  }

  ppuWrite(addr, value) {
    if (addr >= 0x2000 || !this.cart.hasChrRam) return;
    const bank = this.regs[addr >> 10] % this.chrBankCount1;
    this.cart.chr[(bank * 0x0400 + (addr & 0x03ff)) % this.cart.chr.length] = value;
  }

  serialize() {
    return {
      command: this.command, regs: Array.from(this.regs),
      irqCounter: this.irqCounter, irqEnabled: this.irqEnabled,
      irqCounterEnabled: this.irqCounterEnabled, irqAsserted: this.irqAsserted,
    };
  }

  deserialize(d) {
    this.command = d.command; this.regs.set(d.regs);
    this.irqCounter = d.irqCounter; this.irqEnabled = d.irqEnabled;
    this.irqCounterEnabled = d.irqCounterEnabled; this.irqAsserted = d.irqAsserted;
  }
}

class MapperNamco163 {
  constructor(cart) {
    this.cart = cart;
    this.hasCustomNametable = true;
    this.chrBanks = new Uint8Array(12);
    this.prgBanks = new Uint8Array(3);
    this.prgBankCount8 = Math.max(1, Math.floor(cart.prgRom.length / 0x2000));
    this.chrBankCount1 = Math.max(1, Math.floor(cart.chr.length / 0x0400));
    this.reset();
  }

  reset() {
    this.chrBanks.fill(0);
    this.prgBanks.fill(0);
    this.chrNtsDisabledLo = false;
    this.chrNtsDisabledHi = false;
    this.irqCounter = 0;
    this.irqEnabled = false;
    this.irqAsserted = false;
  }

  onCpuCycles(cycles) {
    if (!this.irqEnabled) return;
    if (this.irqCounter < 0x7fff) {
      this.irqCounter += cycles;
      if (this.irqCounter >= 0x7fff) {
        this.irqCounter = 0x7fff;
        this.irqAsserted = true;
      }
    }
  }

  cpuRead(addr) {
    if (addr === 0x5000) {
      this.irqAsserted = false;
      return this.irqCounter & 0xff;
    }
    if (addr === 0x5800) {
      this.irqAsserted = false;
      return ((this.irqCounter >> 8) & 0x7f) | (this.irqEnabled ? 0x80 : 0);
    }
    if (addr >= 0x6000 && addr <= 0x7fff) return this.cart.prgRam[addr - 0x6000];
    if (addr >= 0x8000) {
      const slot = (addr - 0x8000) >> 13;
      const bank = slot < 3 ? ((this.prgBanks[slot] & 0x3f) % this.prgBankCount8) : (this.prgBankCount8 - 1);
      return this.cart.prgRom[(bank * 0x2000 + (addr & 0x1fff)) % this.cart.prgRom.length];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr === 0x5000) {
      this.irqCounter = (this.irqCounter & 0x7f00) | value;
      this.irqAsserted = false;
    } else if (addr === 0x5800) {
      this.irqCounter = (this.irqCounter & 0x00ff) | ((value & 0x7f) << 8);
      this.irqEnabled = (value & 0x80) !== 0;
      this.irqAsserted = false;
    } else if (addr >= 0x6000 && addr <= 0x7fff) {
      this.cart.prgRam[addr - 0x6000] = value;
      this.cart.sramDirty = true;
    } else if (addr >= 0x8000 && addr <= 0xdfff) {
      this.chrBanks[(addr - 0x8000) >> 11] = value;
    } else if (addr >= 0xe000 && addr <= 0xe7ff) {
      this.prgBanks[0] = value & 0x3f;
      this.chrNtsDisabledLo = (value & 0x40) !== 0;
      this.chrNtsDisabledHi = (value & 0x80) !== 0;
    } else if (addr >= 0xe800 && addr <= 0xefff) {
      this.prgBanks[1] = value & 0x3f;
    } else if (addr >= 0xf000 && addr <= 0xf7ff) {
      this.prgBanks[2] = value & 0x3f;
    }
  }

  ppuRead(addr) {
    if (addr >= 0x2000) return 0;
    const bank = this.chrBanks[addr >> 10] % this.chrBankCount1;
    return this.cart.chr[(bank * 0x0400 + (addr & 0x03ff)) % this.cart.chr.length];
  }

  ppuWrite(addr, value) {
    if (addr >= 0x2000 || !this.cart.hasChrRam) return;
    this.cart.chr[addr % this.cart.chr.length] = value;
  }

  readNametable(ntAddr, vram) {
    const table = (ntAddr >> 10) & 3;
    const reg = this.chrBanks[8 + table];
    if (reg >= 0xe0) return vram[(reg & 1) * 0x400 + (ntAddr & 0x3ff)];
    const bank = reg % this.chrBankCount1;
    return this.cart.chr[(bank * 0x0400 + (ntAddr & 0x3ff)) % this.cart.chr.length];
  }

  writeNametable(ntAddr, val, vram) {
    const table = (ntAddr >> 10) & 3;
    const reg = this.chrBanks[8 + table];
    if (reg >= 0xe0) vram[(reg & 1) * 0x400 + (ntAddr & 0x3ff)] = val;
  }

  serialize() {
    return {
      chrBanks: Array.from(this.chrBanks), prgBanks: Array.from(this.prgBanks),
      chrNtsDisabledLo: this.chrNtsDisabledLo, chrNtsDisabledHi: this.chrNtsDisabledHi,
      irqCounter: this.irqCounter, irqEnabled: this.irqEnabled, irqAsserted: this.irqAsserted,
    };
  }

  deserialize(d) {
    this.chrBanks.set(d.chrBanks); this.prgBanks.set(d.prgBanks);
    this.chrNtsDisabledLo = d.chrNtsDisabledLo; this.chrNtsDisabledHi = d.chrNtsDisabledHi;
    this.irqCounter = d.irqCounter; this.irqEnabled = d.irqEnabled; this.irqAsserted = d.irqAsserted;
  }
}

export class Cartridge {
  constructor(romBytes) {
    const bytes = romBytes instanceof Uint8Array ? romBytes : new Uint8Array(romBytes);
    if (bytes.length < 16 || bytes[0] !== 0x4e || bytes[1] !== 0x45 || bytes[2] !== 0x53 || bytes[3] !== 0x1a) {
      throw new Error('Invalid iNES ROM header (missing NES\\x1A signature)');
    }

    const prgBanks = bytes[4];
    const chrBanks = bytes[5];
    const flags6 = bytes[6];
    const flags7 = bytes[7];

    const isNes2 = (flags7 & 0x0c) === 0x08;
    const dirtyHeader = !isNes2 && (bytes[12] | bytes[13] | bytes[14] | bytes[15]) !== 0;
    const mapperId = isNes2
      ? ((flags7 & 0xf0) | (flags6 >> 4) | ((bytes[8] & 0x0f) << 8))
      : (((dirtyHeader ? 0 : (flags7 & 0xf0)) | (flags6 >> 4)));

    const hasTrainer = (flags6 & 0x04) !== 0;
    this.hasBattery = (flags6 & 0x02) !== 0;

    if (flags6 & 0x08) {
      this.baseMirrorMode = MirrorMode.FOUR_SCREEN;
    } else if (flags6 & 0x01) {
      this.baseMirrorMode = MirrorMode.VERTICAL;
    } else {
      this.baseMirrorMode = MirrorMode.HORIZONTAL;
    }
    this.mirrorMode = this.baseMirrorMode;

    let offset = 16 + (hasTrainer ? 512 : 0);
    const prgSize = Math.max(1, prgBanks) * 16384;
    if (offset + prgSize > bytes.length) {
      throw new Error(`Truncated ROM: expected ${offset + prgSize} bytes, got ${bytes.length}`);
    }

    this.prgRom = bytes.slice(offset, offset + prgSize);
    offset += prgSize;

    this.hasChrRam = chrBanks === 0 || mapperId === 13;
    if (this.hasChrRam) {
      this.chr = new Uint8Array(mapperId === 13 ? 16384 : 8192);
    } else {
      const chrSize = chrBanks * 8192;
      this.chr = bytes.slice(offset, offset + chrSize);
      if (this.chr.length < chrSize) {
        const padded = new Uint8Array(chrSize);
        padded.set(this.chr);
        this.chr = padded;
      }
    }

    this.prgRam = new Uint8Array(8192);
    this.sramDirty = false;
    this.mapperId = mapperId;
    this.mapperName = MAPPER_NAMES[mapperId] || `Mapper ${mapperId}`;
    this.crc32 = computeCrc32(bytes);
    this.prgBanks = prgBanks;
    this.chrBanks = chrBanks;

    switch (mapperId) {
      case 0: this.mapper = new MapperNROM(this); break;
      case 1: this.mapper = new MapperMMC1(this); break;
      case 2: this.mapper = new MapperUxROM(this, 'uxrom'); break;
      case 3: this.mapper = new MapperCNROM(this, false); break;
      case 4: this.mapper = new MapperMMC3(this, 'mmc3'); break;
      case 5: this.mapper = new MapperMMC5(this); break;
      case 7: this.mapper = new MapperAxROM(this, true); break;
      case 9: this.mapper = new MapperMMC2or4(this, false); break;
      case 10: this.mapper = new MapperMMC2or4(this, true); break;
      case 11: this.mapper = new MapperColorOrGx(this, 'cd'); break;
      case 13: this.mapper = new MapperCNROM(this, true); break;
      case 19: this.mapper = new MapperNamco163(this); break;
      case 21: case 22: case 23: case 24: case 25: case 26:
        this.mapper = new MapperVRC(this, mapperId); break;
      case 34: this.mapper = new MapperAxROM(this, false); break;
      case 66: this.mapper = new MapperColorOrGx(this, 'gx'); break;
      case 69: this.mapper = new MapperFME7(this); break;
      case 71: this.mapper = new MapperCamerica(this); break;
      case 79: this.mapper = new MapperColorOrGx(this, 'nina'); break;
      case 94: this.mapper = new MapperUxROM(this, 'un1rom'); break;
      case 118: this.mapper = new MapperMMC3(this, 'txsrom'); break;
      case 119: this.mapper = new MapperMMC3(this, 'tqrom'); break;
      case 140: this.mapper = new MapperColorOrGx(this, 'jf11'); break;
      case 180: this.mapper = new MapperUxROM(this, 'unrom180'); break;
      case 206: this.mapper = new MapperMMC3(this, 'dxrom'); break;
      case 240: this.mapper = new MapperColorOrGx(this, '240'); break;
      case 241: this.mapper = new MapperColorOrGx(this, '241'); break;
      default:
        throw new Error(`Unsupported mapper #${mapperId} (supported: ${Object.keys(MAPPER_NAMES).join(', ')})`);
    }
    this.hasCustomNametable = Boolean(this.mapper.hasCustomNametable);
    this.hasCpuIrq = typeof this.mapper.onCpuCycles === 'function';
  }

  onScanline() {
    this.mapper.onScanline?.();
  }

  onVisibleScanline(sl, rendering) {
    this.mapper.onVisibleScanline?.(sl, rendering);
  }

  onVblankStart() {
    this.mapper.onVblankStart?.();
  }

  onCpuCycles(cycles) {
    this.mapper.onCpuCycles?.(cycles);
  }

  readNametable(addr, vram) {
    return this.mapper.readNametable(addr, vram);
  }

  writeNametable(addr, value, vram) {
    this.mapper.writeNametable(addr, value, vram);
  }

  isIrqAsserted() {
    return Boolean(this.mapper.irqAsserted);
  }

  reset() {
    this.mirrorMode = this.baseMirrorMode;
    this.mapper.reset();
  }

  cpuRead(addr) {
    return this.mapper.cpuRead(addr);
  }

  cpuWrite(addr, value) {
    this.mapper.cpuWrite(addr, value);
  }

  ppuRead(addr, isSprite = false) {
    return this.mapper.ppuRead(addr, isSprite);
  }

  ppuWrite(addr, value) {
    this.mapper.ppuWrite(addr, value);
  }

  writeBinaryMapperState(w8, w16, wBytes) {
    const id = this.mapperId;
    const m = this.mapper;
    if (id === 1) {
      w8(m.shiftRegister); w8(m.control); w8(m.chrBank0); w8(m.chrBank1);
      w8(m.prgBank); w8(m.prgRamEnabled ? 1 : 0);
    } else if (id === 2 || id === 7 || id === 34 || id === 71 || id === 94 || id === 180) {
      w8(m.prgBank);
    } else if (id === 3 || id === 13) {
      w8(m.chrBank);
    } else if (id === 4 || id === 118 || id === 119 || id === 206) {
      wBytes(m.regs);
      w8(m.bankSelect); w8(m.prgRamEnabled ? 1 : 0); w8(m.prgRamWriteProtect ? 1 : 0);
      w8(m.irqLatch); w8(m.irqCounter); w8(m.irqReload ? 1 : 0);
      w8(m.irqEnabled ? 1 : 0); w8(m.irqAsserted ? 1 : 0);
      if (m.chrRam) wBytes(m.chrRam);
    } else if (id === 5) {
      wBytes(m.exRam);
      wBytes(m.prgRegs);
      for (let i = 0; i < 8; i++) w16(m.chrA[i]);
      for (let i = 0; i < 4; i++) w16(m.chrB[i]);
      w8(m.prgMode); w8(m.chrMode); w8(m.exRamMode); w8(m.ntMap);
      w8(m.fillTile); w8(m.fillAttr); w8(m.prgRamBank); w8(m.upperChr);
      w8(m.lastChrSet); w8(m.irqScanline); w8((m.irqEnabled ? 1 : 0) | (m.irqAsserted ? 2 : 0) | (m.inFrame ? 4 : 0));
      w8(m.mulA); w8(m.mulB);
    } else if (id === 9 || id === 10) {
      w8(m.prgBank); w8(m.chrFd0); w8(m.chrFe0); w8(m.chrFd1); w8(m.chrFe1);
      w8(m.latch0); w8(m.latch1);
    } else if (id === 11 || id === 66 || id === 79 || id === 140 || id === 240 || id === 241) {
      w8(m.prgBank); w8(m.chrBank);
    } else if (id === 19) {
      wBytes(m.chrBanks); wBytes(m.prgBanks);
      w16(m.irqCounter);
      w8((m.chrNtsDisabledLo ? 1 : 0) | (m.chrNtsDisabledHi ? 2 : 0) | (m.irqEnabled ? 4 : 0) | (m.irqAsserted ? 8 : 0));
    } else if (id >= 21 && id <= 26) {
      w8(m.prg0); w8(m.prg1); w8(m.irqLatch); w8(m.irqCounter); w16(m.irqPrescaler);
      for (let i = 0; i < 8; i++) w16(m.chrRegs[i]);
      w8((m.prgSwap ? 1 : 0) | (m.irqEnabled ? 2 : 0) | (m.irqEnableAck ? 4 : 0) | (m.irqCycleMode ? 8 : 0) | (m.irqAsserted ? 16 : 0));
    } else if (id === 69) {
      w8(m.command); wBytes(m.regs); w16(m.irqCounter);
      w8((m.irqEnabled ? 1 : 0) | (m.irqCounterEnabled ? 2 : 0) | (m.irqAsserted ? 4 : 0));
    }
  }

  readBinaryMapperState(savedMapper, r8, r16, rBytes) {
    const m = this.mapper;
    const match = savedMapper === this.mapperId;
    if (!match) return;
    const id = savedMapper;
    if (id === 1) {
      m.shiftRegister = r8(); m.control = r8(); m.chrBank0 = r8(); m.chrBank1 = r8();
      m.prgBank = r8(); m.prgRamEnabled = r8() !== 0;
    } else if (id === 2 || id === 7 || id === 34 || id === 71 || id === 94 || id === 180) {
      m.prgBank = r8();
    } else if (id === 3 || id === 13) {
      m.chrBank = r8();
    } else if (id === 4 || id === 118 || id === 119 || id === 206) {
      rBytes(m.regs);
      m.bankSelect = r8(); m.prgRamEnabled = r8() !== 0; m.prgRamWriteProtect = r8() !== 0;
      m.irqLatch = r8(); m.irqCounter = r8(); m.irqReload = r8() !== 0;
      m.irqEnabled = r8() !== 0; m.irqAsserted = r8() !== 0;
      if (m.chrRam) rBytes(m.chrRam);
    } else if (id === 5) {
      rBytes(m.exRam);
      rBytes(m.prgRegs);
      for (let i = 0; i < 8; i++) m.chrA[i] = r16();
      for (let i = 0; i < 4; i++) m.chrB[i] = r16();
      m.prgMode = r8(); m.chrMode = r8(); m.exRamMode = r8(); m.ntMap = r8();
      m.fillTile = r8(); m.fillAttr = r8(); m.prgRamBank = r8(); m.upperChr = r8();
      m.lastChrSet = r8(); m.irqScanline = r8();
      const f = r8();
      m.irqEnabled = (f & 1) !== 0; m.irqAsserted = (f & 2) !== 0; m.inFrame = (f & 4) !== 0;
      m.mulA = r8(); m.mulB = r8();
    } else if (id === 9 || id === 10) {
      m.prgBank = r8(); m.chrFd0 = r8(); m.chrFe0 = r8(); m.chrFd1 = r8(); m.chrFe1 = r8();
      m.latch0 = r8(); m.latch1 = r8();
    } else if (id === 11 || id === 66 || id === 79 || id === 140 || id === 240 || id === 241) {
      m.prgBank = r8(); m.chrBank = r8();
    } else if (id === 19) {
      rBytes(m.chrBanks); rBytes(m.prgBanks);
      m.irqCounter = r16();
      const f = r8();
      m.chrNtsDisabledLo = (f & 1) !== 0; m.chrNtsDisabledHi = (f & 2) !== 0;
      m.irqEnabled = (f & 4) !== 0; m.irqAsserted = (f & 8) !== 0;
    } else if (id >= 21 && id <= 26) {
      m.prg0 = r8(); m.prg1 = r8(); m.irqLatch = r8(); m.irqCounter = r8(); m.irqPrescaler = r16();
      for (let i = 0; i < 8; i++) m.chrRegs[i] = r16();
      const f = r8();
      m.prgSwap = (f & 1) !== 0; m.irqEnabled = (f & 2) !== 0; m.irqEnableAck = (f & 4) !== 0;
      m.irqCycleMode = (f & 8) !== 0; m.irqAsserted = (f & 16) !== 0;
    } else if (id === 69) {
      m.command = r8(); rBytes(m.regs); m.irqCounter = r16();
      const f = r8();
      m.irqEnabled = (f & 1) !== 0; m.irqCounterEnabled = (f & 2) !== 0; m.irqAsserted = (f & 4) !== 0;
    }
    m.updateBanks?.();
  }

  loadSram(sramBytes) {
    if (!sramBytes) return;
    const len = Math.min(this.prgRam.length, sramBytes.length);
    this.prgRam.set(sramBytes.subarray(0, len));
    this.sramDirty = false;
  }

  exportSram() {
    return new Uint8Array(this.prgRam);
  }

  serialize() {
    return {
      mirrorMode: this.mirrorMode,
      prgRam: Array.from(this.prgRam),
      chrRam: this.hasChrRam ? Array.from(this.chr) : null,
      mapper: this.mapper.serialize(),
    };
  }

  deserialize(data) {
    this.mirrorMode = data.mirrorMode;
    this.prgRam.set(data.prgRam);
    if (this.hasChrRam && data.chrRam) {
      this.chr.set(data.chrRam);
    }
    this.mapper.deserialize(data.mapper);
  }
}
