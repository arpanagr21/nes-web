/**
 * iNES Cartridge loader and Mappers:
 * - Mapper 0: NROM
 * - Mapper 1: MMC1 (SxROM)
 * - Mapper 2: UxROM
 * - Mapper 3: CNROM
 * - Mapper 4: MMC3 (TxROM, scanline IRQ)
 * - Mapper 7: AxROM
 * - Mapper 9: MMC2 (PxROM)
 * - Mapper 10: MMC4 (FxROM)
 * - Mapper 11: Color Dreams
 * - Mapper 66: GxROM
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
  constructor(cart) {
    this.cart = cart;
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
      const bank = this.prgBank % this.prgBankCount;
      return this.cart.prgRom[bank * 0x4000 + (addr - 0x8000)];
    }
    if (addr >= 0xc000) {
      const lastBank = this.prgBankCount - 1;
      return this.cart.prgRom[lastBank * 0x4000 + (addr - 0xc000)];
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
      this.prgBank = value & 0x0f;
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
  constructor(cart) {
    this.cart = cart;
    this.chrBank = 0;
    this.chrBankCount = Math.max(1, Math.floor(cart.chr.length / 0x2000));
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
      const bank = this.chrBank % this.chrBankCount;
      return this.cart.chr[bank * 0x2000 + addr];
    }
    return 0;
  }

  ppuWrite(addr, value) {
    if (addr < 0x2000 && this.cart.hasChrRam) {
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
  7: 'AxROM',
  9: 'MMC2',
  10: 'MMC4',
  11: 'Color Dreams',
  34: 'BNROM',
  66: 'GxROM',
  71: 'Camerica',
  206: 'DxROM',
};

class MapperMMC3 {
  constructor(cart, isDxRom = false) {
    this.cart = cart;
    this.isDxRom = isDxRom;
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
    this.updateBanks();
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
    return this.cart.chr[this.chrOffsets[addr >> 10] + (addr & 0x03ff)];
  }

  ppuWrite(addr, value) {
    if (addr >= 0x2000 || !this.cart.hasChrRam) return;
    this.cart.chr[this.chrOffsets[addr >> 10] + (addr & 0x03ff)] = value;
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
  constructor(cart, isGxRom) {
    this.cart = cart;
    this.isGxRom = isGxRom;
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
    if (addr >= 0x6000 && addr <= 0x7fff) {
      this.cart.prgRam[addr - 0x6000] = value;
      this.cart.sramDirty = true;
      return;
    }
    if (addr >= 0x8000) {
      if (this.isGxRom) {
        this.prgBank = (value >> 4) & 0x03;
        this.chrBank = value & 0x03;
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

    this.hasChrRam = chrBanks === 0;
    if (this.hasChrRam) {
      this.chr = new Uint8Array(8192);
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
      case 0:
        this.mapper = new MapperNROM(this);
        break;
      case 1:
        this.mapper = new MapperMMC1(this);
        break;
      case 2:
        this.mapper = new MapperUxROM(this);
        break;
      case 3:
        this.mapper = new MapperCNROM(this);
        break;
      case 4:
        this.mapper = new MapperMMC3(this, false);
        break;
      case 7:
        this.mapper = new MapperAxROM(this, true);
        break;
      case 9:
        this.mapper = new MapperMMC2or4(this, false);
        break;
      case 10:
        this.mapper = new MapperMMC2or4(this, true);
        break;
      case 11:
        this.mapper = new MapperColorOrGx(this, false);
        break;
      case 34:
        this.mapper = new MapperAxROM(this, false);
        break;
      case 66:
        this.mapper = new MapperColorOrGx(this, true);
        break;
      case 71:
        this.mapper = new MapperCamerica(this);
        break;
      case 206:
        this.mapper = new MapperMMC3(this, true);
        break;
      default:
        throw new Error(`Unsupported mapper #${mapperId} (supported: 0 NROM, 1 MMC1, 2 UxROM, 3 CNROM, 4 MMC3, 7 AxROM, 9 MMC2, 10 MMC4, 11 ColorDreams, 34 BNROM, 66 GxROM, 71 Camerica, 206 DxROM)`);
    }
  }

  onScanline() {
    this.mapper.onScanline?.();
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

  ppuRead(addr) {
    return this.mapper.ppuRead(addr);
  }

  ppuWrite(addr, value) {
    this.mapper.ppuWrite(addr, value);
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
