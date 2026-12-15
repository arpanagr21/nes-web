/**
 * iNES Cartridge loader and Mappers:
 * - Mapper 0: NROM
 * - Mapper 1: MMC1 (SxROM)
 * - Mapper 2: UxROM
 * - Mapper 3: CNROM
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
  }

  reset() {
    this.shiftRegister = 0x10;
    this.control = 0x0c;
    this.chrBank0 = 0;
    this.chrBank1 = 0;
    this.prgBank = 0;
    this.prgRamEnabled = true;
    this.applyMirroring();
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
      const prgMode = (this.control >> 2) & 0x03;
      const bank = this.prgBank & 0x0f;
      if (prgMode === 0 || prgMode === 1) {
        // 32KB mode, ignore low bit
        const bank32 = ((bank & 0x0e) % this.prgBankCount) * 0x4000;
        return this.cart.prgRom[(bank32 + (addr - 0x8000)) % this.cart.prgRom.length];
      } else if (prgMode === 2) {
        // Fix first bank at $8000, switch $C000
        if (addr < 0xc000) {
          return this.cart.prgRom[(addr - 0x8000) % this.cart.prgRom.length];
        }
        const offset = (bank % this.prgBankCount) * 0x4000 + (addr - 0xc000);
        return this.cart.prgRom[offset % this.cart.prgRom.length];
      } else {
        // Fix last bank at $C000, switch $8000
        if (addr < 0xc000) {
          const offset = (bank % this.prgBankCount) * 0x4000 + (addr - 0x8000);
          return this.cart.prgRom[offset % this.cart.prgRom.length];
        }
        const lastBankOffset = (this.prgBankCount - 1) * 0x4000 + (addr - 0xc000);
        return this.cart.prgRom[lastBankOffset % this.cart.prgRom.length];
      }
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
    }
  }

  ppuRead(addr) {
    if (addr >= 0x2000) return 0;
    const chrMode = (this.control >> 4) & 1;
    if (chrMode === 0) {
      // 8KB mode
      const bank = (this.chrBank0 & 0x1e) % this.chrBankCount;
      return this.cart.chr[(bank * 0x1000 + addr) % this.cart.chr.length];
    }
    // 4KB mode
    if (addr < 0x1000) {
      const bank = this.chrBank0 % this.chrBankCount;
      return this.cart.chr[(bank * 0x1000 + addr) % this.cart.chr.length];
    }
    const bank = this.chrBank1 % this.chrBankCount;
    return this.cart.chr[(bank * 0x1000 + (addr - 0x1000)) % this.cart.chr.length];
  }

  ppuWrite(addr, value) {
    if (addr >= 0x2000 || !this.cart.hasChrRam) return;
    const chrMode = (this.control >> 4) & 1;
    if (chrMode === 0) {
      const bank = (this.chrBank0 & 0x1e) % this.chrBankCount;
      this.cart.chr[(bank * 0x1000 + addr) % this.cart.chr.length] = value;
    } else if (addr < 0x1000) {
      const bank = this.chrBank0 % this.chrBankCount;
      this.cart.chr[(bank * 0x1000 + addr) % this.cart.chr.length] = value;
    } else {
      const bank = this.chrBank1 % this.chrBankCount;
      this.cart.chr[(bank * 0x1000 + (addr - 0x1000)) % this.cart.chr.length] = value;
    }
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
};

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
    const mapperId = isNes2
      ? ((flags7 & 0xf0) | (flags6 >> 4) | ((bytes[8] & 0x0f) << 8))
      : ((flags7 & 0xf0) | (flags6 >> 4));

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
      default:
        throw new Error(`Unsupported mapper #${mapperId} (supported: 0 NROM, 1 MMC1, 2 UxROM, 3 CNROM)`);
    }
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
