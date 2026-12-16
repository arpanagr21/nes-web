import { MirrorMode } from './cartridge.js';

/**
 * Authentic 2C02 NTSC NES Master Palette (64 RGB entries).
 */
export const NES_PALETTE = [
  [84, 84, 84], [0, 30, 116], [8, 16, 144], [48, 0, 136],
  [68, 0, 100], [92, 0, 48], [84, 4, 0], [60, 24, 0],
  [32, 42, 0], [8, 58, 0], [0, 64, 0], [0, 60, 0],
  [0, 50, 60], [0, 0, 0], [0, 0, 0], [0, 0, 0],

  [152, 150, 152], [8, 76, 196], [48, 50, 236], [92, 30, 228],
  [136, 20, 176], [160, 20, 100], [152, 34, 32], [120, 60, 0],
  [84, 90, 0], [40, 114, 0], [8, 124, 0], [0, 118, 40],
  [0, 102, 120], [0, 0, 0], [0, 0, 0], [0, 0, 0],

  [236, 238, 236], [76, 154, 236], [120, 124, 236], [176, 98, 236],
  [228, 84, 236], [236, 88, 180], [236, 106, 100], [212, 136, 32],
  [160, 170, 0], [116, 196, 0], [76, 208, 32], [56, 204, 108],
  [56, 180, 204], [60, 60, 60], [0, 0, 0], [0, 0, 0],

  [236, 238, 236], [168, 204, 236], [188, 188, 236], [212, 178, 236],
  [236, 174, 236], [236, 174, 212], [236, 180, 176], [228, 196, 144],
  [204, 210, 120], [180, 222, 120], [168, 226, 144], [152, 226, 180],
  [160, 214, 228], [160, 162, 160], [0, 0, 0], [0, 0, 0],
];

const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const NES_PALETTE_32 = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  const [r, g, b] = NES_PALETTE[i];
  NES_PALETTE_32[i] = IS_LE
    ? (((255 << 24) | (b << 16) | (g << 8) | r) >>> 0)
    : (((r << 24) | (g << 16) | (b << 8) | 255) >>> 0);
}

export class PPU {
  constructor() {
    this.cartridge = null;
    this.onNmi = null;

    // 256x240 RGBA framebuffer + 32-bit fast view
    this.frameBuffer = new Uint8ClampedArray(256 * 240 * 4);
    this.frameBuffer32 = new Uint32Array(this.frameBuffer.buffer);
    this.frameBuffer32.fill(IS_LE ? 0xff000000 : 0x000000ff);

    // Memory
    this.vram = new Uint8Array(4096); // 2KB standard, 4KB for four-screen
    this.paletteRam = new Uint8Array(32);
    this.oam = new Uint8Array(256);

    // Registers
    this.ctrl = 0; // $2000
    this.mask = 0; // $2001
    this.status = 0; // $2002
    this.oamAddr = 0; // $2003
    this.dataBuffer = 0;

    // Loopy scrolling registers
    this.v = 0;
    this.t = 0;
    this.fineX = 0;
    this.w = 0;

    // Scanline/dot counters
    this.scanline = 261;
    this.cycle = 0;
    this.frameCount = 0;
    this.frameComplete = false;
    this.renderEnabled = true;
    this.lastA12 = false;
    this.a12LowDots = 0;
    this.isSpriteFetch = false;

    // Per-scanline tile cache
    this.bgTileLo = 0;
    this.bgTileHi = 0;
    this.bgAttr = 0;

    // Pre-evaluated sprites for current scanline (max 8)
    this.scanlineSprites = new Array(8);
    for (let i = 0; i < 8; i++) {
      this.scanlineSprites[i] = { x: 0, lo: 0, hi: 0, attr: 0, isSprite0: false };
    }
    this.spriteCount = 0;
  }

  connectCartridge(cartridge) {
    this.cartridge = cartridge;
  }

  reset(hard = false) {
    if (hard) {
      this.vram.fill(0);
      this.paletteRam.fill(0);
      this.oam.fill(0);
      this.frameBuffer32.fill(IS_LE ? 0xff000000 : 0x000000ff);
    }
    this.ctrl = 0;
    this.mask = 0;
    this.status = 0;
    this.oamAddr = 0;
    this.dataBuffer = 0;
    this.v = 0;
    this.t = 0;
    this.fineX = 0;
    this.w = 0;
    this.scanline = 261;
    this.cycle = 0;
    this.frameCount = 0;
    this.frameComplete = false;
    this.renderEnabled = true;
    this.lastA12 = false;
    this.a12LowDots = 0;
    this.isSpriteFetch = false;
  }

  notifyManualA12(addr) {
    const a12 = (addr & 0x1000) !== 0;
    if (!a12) {
      if (this.a12LowDots < 16) this.a12LowDots++;
    } else {
      if (!this.lastA12 && this.a12LowDots >= 9 && this.cartridge) {
        this.cartridge.onScanline();
      }
      this.a12LowDots = 0;
    }
    this.lastA12 = a12;
  }

  isRenderingEnabled() {
    return (this.mask & 0x18) !== 0;
  }

  mapNametableAddr(addr) {
    const a = (addr - 0x2000) & 0x0fff;
    const table = a >> 10; // 0..3
    const offset = a & 0x03ff;
    const mode = this.cartridge ? this.cartridge.mirrorMode : MirrorMode.HORIZONTAL;

    switch (mode) {
      case MirrorMode.HORIZONTAL:
        return ((table >> 1) * 0x400) + offset;
      case MirrorMode.VERTICAL:
        return ((table & 1) * 0x400) + offset;
      case MirrorMode.ONE_SCREEN_LOWER:
        return offset;
      case MirrorMode.ONE_SCREEN_UPPER:
        return 0x400 + offset;
      case MirrorMode.FOUR_SCREEN:
        return a;
      default:
        return offset;
    }
  }

  mapPaletteAddr(addr) {
    let a = addr & 0x1f;
    if (a >= 0x10 && (a & 0x03) === 0) {
      a -= 0x10;
    }
    return a;
  }

  ppuRead(addr) {
    const a = addr & 0x3fff;
    if (a < 0x2000) {
      return this.cartridge ? this.cartridge.ppuRead(a, this.isSpriteFetch) : 0;
    }
    if (a < 0x3f00) {
      if (this.cartridge && this.cartridge.hasCustomNametable) {
        return this.cartridge.readNametable(a, this.vram);
      }
      return this.vram[this.mapNametableAddr(a)];
    }
    return this.paletteRam[this.mapPaletteAddr(a)];
  }

  ppuWrite(addr, value) {
    const a = addr & 0x3fff;
    const v = value & 0xff;
    if (a < 0x2000) {
      if (this.cartridge) this.cartridge.ppuWrite(a, v);
    } else if (a < 0x3f00) {
      if (this.cartridge && this.cartridge.hasCustomNametable) {
        this.cartridge.writeNametable(a, v, this.vram);
      } else {
        this.vram[this.mapNametableAddr(a)] = v;
      }
    } else {
      this.paletteRam[this.mapPaletteAddr(a)] = v;
    }
  }

  cpuRead(reg) {
    switch (reg & 0x07) {
      case 0x02: { // PPUSTATUS
        const data = this.status & 0xe0;
        this.status &= ~0x80;
        this.w = 0;
        return data;
      }
      case 0x04: // OAMDATA
        return this.oam[this.oamAddr];
      case 0x07: { // PPUDATA
        let data = this.dataBuffer;
        const vAddr = this.v & 0x3fff;
        this.dataBuffer = this.ppuRead(vAddr);
        if (vAddr >= 0x3f00) {
          data = this.dataBuffer;
          this.dataBuffer = this.ppuRead(vAddr - 0x1000);
        }
        this.v = (this.v + ((this.ctrl & 0x04) ? 32 : 1)) & 0x7fff;
        if (!this.isRenderingEnabled() || this.scanline >= 240) {
          this.notifyManualA12(this.v);
        }
        return data;
      }
      default:
        return 0;
    }
  }

  cpuWrite(reg, value) {
    const val = value & 0xff;
    switch (reg & 0x07) {
      case 0x00: { // PPUCTRL
        const prevNmi = (this.ctrl & 0x80) !== 0;
        this.ctrl = val;
        this.t = (this.t & 0xf3ff) | ((val & 0x03) << 10);
        const nowNmi = (this.ctrl & 0x80) !== 0;
        if (!prevNmi && nowNmi && (this.status & 0x80) !== 0) {
          if (this.onNmi) this.onNmi();
        }
        break;
      }
      case 0x01: // PPUMASK
        this.mask = val;
        break;
      case 0x03: // OAMADDR
        this.oamAddr = val;
        break;
      case 0x04: // OAMDATA
        this.oam[this.oamAddr] = val;
        this.oamAddr = (this.oamAddr + 1) & 0xff;
        break;
      case 0x05: // PPUSCROLL
        if (this.w === 0) {
          this.fineX = val & 0x07;
          this.t = (this.t & 0xffe0) | (val >> 3);
          this.w = 1;
        } else {
          this.t = (this.t & 0x8fff) | ((val & 0x07) << 12);
          this.t = (this.t & 0xfc1f) | ((val & 0xf8) << 2);
          this.w = 0;
        }
        break;
      case 0x06: // PPUADDR
        if (this.w === 0) {
          this.t = (this.t & 0x00ff) | ((val & 0x3f) << 8);
          this.w = 1;
        } else {
          this.t = (this.t & 0xff00) | val;
          this.v = this.t;
          this.w = 0;
          if (!this.isRenderingEnabled() || this.scanline >= 240) {
            this.notifyManualA12(this.v);
          }
        }
        break;
      case 0x07: // PPUDATA
        this.ppuWrite(this.v, val);
        this.v = (this.v + ((this.ctrl & 0x04) ? 32 : 1)) & 0x7fff;
        if (!this.isRenderingEnabled() || this.scanline >= 240) {
          this.notifyManualA12(this.v);
        }
        break;
    }
  }

  incCoarseX() {
    if ((this.v & 0x001f) === 31) {
      this.v &= ~0x001f;
      this.v ^= 0x0400;
    } else {
      this.v += 1;
    }
  }

  incY() {
    if ((this.v & 0x7000) !== 0x7000) {
      this.v += 0x1000;
    } else {
      this.v &= ~0x7000;
      let y = (this.v & 0x03e0) >> 5;
      if (y === 29) {
        y = 0;
        this.v ^= 0x0800;
      } else if (y === 31) {
        y = 0;
      } else {
        y += 1;
      }
      this.v = (this.v & ~0x03e0) | (y << 5);
    }
  }

  copyHorizontal() {
    this.v = (this.v & ~0x041f) | (this.t & 0x041f);
  }

  copyVertical() {
    this.v = (this.v & ~0x7be0) | (this.t & 0x7be0);
  }

  fetchBackgroundTile() {
    const ntAddr = 0x2000 | (this.v & 0x0fff);
    const tileIndex = this.ppuRead(ntAddr);
    const attrAddr = 0x23c0 | (this.v & 0x0c00) | ((this.v >> 4) & 0x38) | ((this.v >> 2) & 0x07);
    const attrByte = this.ppuRead(attrAddr);
    const shift = ((this.v >> 4) & 0x04) | (this.v & 0x02);
    this.bgAttr = (attrByte >> shift) & 0x03;

    const fineY = (this.v >> 12) & 0x07;
    const bgTable = (this.ctrl & 0x10) ? 0x1000 : 0x0000;
    const tileAddr = bgTable + tileIndex * 16 + fineY;
    this.bgTileLo = this.ppuRead(tileAddr);
    this.bgTileHi = this.ppuRead(tileAddr + 8);
  }

  evaluateSprites(scanline) {
    this.spriteCount = 0;
    const spriteHeight = (this.ctrl & 0x20) ? 16 : 8;
    const sprTableBase = (this.ctrl & 0x08) ? 0x1000 : 0x0000;
    this.isSpriteFetch = true;

    for (let i = 0; i < 64; i++) {
      const oamIdx = i * 4;
      const sprY = this.oam[oamIdx] + 1;
      const diff = scanline - sprY;
      if (diff >= 0 && diff < spriteHeight) {
        if (this.spriteCount < 8) {
          const tileIndex = this.oam[oamIdx + 1];
          const attr = this.oam[oamIdx + 2];
          const sprX = this.oam[oamIdx + 3];
          const flipV = (attr & 0x80) !== 0;

          let row = flipV ? (spriteHeight - 1 - diff) : diff;
          let addr;
          if (spriteHeight === 8) {
            addr = sprTableBase + tileIndex * 16 + row;
          } else {
            const table = (tileIndex & 0x01) ? 0x1000 : 0x0000;
            let tile = tileIndex & 0xfe;
            if (row >= 8) {
              tile += 1;
              row -= 8;
            }
            addr = table + tile * 16 + row;
          }

          const slot = this.scanlineSprites[this.spriteCount];
          slot.x = sprX;
          slot.attr = attr;
          slot.lo = this.ppuRead(addr);
          slot.hi = this.ppuRead(addr + 8);
          slot.isSprite0 = i === 0;
          this.spriteCount++;
        } else {
          this.status |= 0x20; // Sprite overflow
          break;
        }
      }
    }
    this.isSpriteFetch = false;
  }

  renderPixel(x, y) {
    const showBg = (this.mask & 0x08) !== 0 && (x >= 8 || (this.mask & 0x02) !== 0);
    const showSpr = (this.mask & 0x10) !== 0 && (x >= 8 || (this.mask & 0x04) !== 0);

    let bgPixel = 0;
    let bgPalette = 0;
    const fine = (x + this.fineX) & 7;
    if (this.isRenderingEnabled() && x > 0 && fine === 0) {
      this.incCoarseX();
      this.fetchBackgroundTile();
    }
    if (showBg) {
      const bit = 7 - fine;
      const p0 = (this.bgTileLo >> bit) & 1;
      const p1 = (this.bgTileHi >> bit) & 1;
      bgPixel = (p1 << 1) | p0;
      bgPalette = this.bgAttr;
    }

    let sprPixel = 0;
    let sprPalette = 0;
    let sprPriority = false; // false = front of BG
    let isSpr0 = false;

    if (showSpr) {
      for (let i = 0; i < this.spriteCount; i++) {
        const spr = this.scanlineSprites[i];
        const dx = x - spr.x;
        if (dx >= 0 && dx < 8) {
          const flipH = (spr.attr & 0x40) !== 0;
          const bit = flipH ? dx : (7 - dx);
          const p0 = (spr.lo >> bit) & 1;
          const p1 = (spr.hi >> bit) & 1;
          const pixel = (p1 << 1) | p0;
          if (pixel !== 0) {
            sprPixel = pixel;
            sprPalette = (spr.attr & 0x03) + 4;
            sprPriority = (spr.attr & 0x20) !== 0;
            isSpr0 = spr.isSprite0;
            break;
          }
        }
      }
    }

    let finalColorAddr = 0;
    if (bgPixel === 0 && sprPixel === 0) {
      finalColorAddr = 0;
    } else if (bgPixel === 0 && sprPixel > 0) {
      finalColorAddr = (sprPalette << 2) | sprPixel;
    } else if (bgPixel > 0 && sprPixel === 0) {
      finalColorAddr = (bgPalette << 2) | bgPixel;
    } else {
      // Both opaque -> check Sprite 0 hit
      if (isSpr0 && x < 255 && (this.mask & 0x18) === 0x18) {
        this.status |= 0x40;
      }
      if (!this.renderEnabled) return;
      if (!sprPriority) {
        finalColorAddr = (sprPalette << 2) | sprPixel;
      } else {
        finalColorAddr = (bgPalette << 2) | bgPixel;
      }
    }

    if (!this.renderEnabled) return;

    let colorIdx = this.paletteRam[finalColorAddr & 0x1f] & 0x3f;
    if (this.mask & 0x01) {
      colorIdx &= 0x30; // Greyscale
    }

    const pIdx = (y << 8) | x;
    const emphasis = (this.mask >> 5) & 0x07;
    if (emphasis === 0) {
      this.frameBuffer32[pIdx] = NES_PALETTE_32[colorIdx];
      return;
    }

    const rgb = NES_PALETTE[colorIdx];
    let r = rgb[0];
    let g = rgb[1];
    let b = rgb[2];
    if (emphasis & 0x01) { g = (g * 0.85) | 0; b = (b * 0.85) | 0; }
    if (emphasis & 0x02) { r = (r * 0.85) | 0; b = (b * 0.85) | 0; }
    if (emphasis & 0x04) { r = (r * 0.85) | 0; g = (g * 0.85) | 0; }
    this.frameBuffer32[pIdx] = IS_LE
      ? (((255 << 24) | (b << 16) | (g << 8) | r) >>> 0)
      : (((r << 24) | (g << 16) | (b << 8) | 255) >>> 0);
  }

  /**
   * Clock MMC3 A12 scanline counter on the true rising-edge dot for current pattern tables.
   */
  clockScanlineMmc3(cy) {
    if (!this.cartridge || !this.isRenderingEnabled()) return;
    const bgHigh = (this.ctrl & 0x10) !== 0;
    const spr8x16 = (this.ctrl & 0x20) !== 0;
    const sprHigh = spr8x16 || (this.ctrl & 0x08) !== 0;
    const sprLow = spr8x16 || (this.ctrl & 0x08) === 0;
    if (cy === 260 && !bgHigh && sprHigh) {
      this.cartridge.onScanline();
      this.lastA12 = true;
      this.a12LowDots = 0;
    } else if (cy === 324 && bgHigh && sprLow) {
      this.cartridge.onScanline();
      this.lastA12 = true;
      this.a12LowDots = 0;
    }
  }

  /**
   * Fast dot-accurate PPU advancement, skipping idle VBlank/HBlank spans in O(1).
   */
  stepDots(dots) {
    while (dots > 0) {
      const sl = this.scanline;
      const cy = this.cycle;

      if (sl >= 242 && sl <= 260) {
        const rem = (261 - sl) * 341 - cy;
        if (dots < rem) {
          const total = cy + dots;
          this.scanline = sl + ((total / 341) | 0);
          this.cycle = total % 341;
          if ((!this.isRenderingEnabled() || (this.v & 0x1000) === 0) && this.a12LowDots < 16) {
            this.a12LowDots = Math.min(16, this.a12LowDots + dots);
          }
          return;
        }
        if ((!this.isRenderingEnabled() || (this.v & 0x1000) === 0) && this.a12LowDots < 16) {
          this.a12LowDots = Math.min(16, this.a12LowDots + rem);
        }
        dots -= rem;
        this.scanline = 261;
        this.cycle = 0;
        continue;
      }

      if (sl === 240) {
        const rem = 341 - cy;
        if (dots < rem) {
          this.cycle = cy + dots;
          return;
        }
        dots -= rem;
        this.scanline = 241;
        this.cycle = 0;
        continue;
      }

      if (sl < 240) {
        if (cy >= 1 && cy < 256 && dots > 1) {
          if (cy === 1) {
            if (this.cartridge && this.cartridge.onVisibleScanline) {
              this.cartridge.onVisibleScanline(sl, this.isRenderingEnabled());
            }
            if (this.isRenderingEnabled()) {
              this.fetchBackgroundTile();
              this.evaluateSprites(sl);
            } else {
              this.spriteCount = 0;
            }
          }
          const chunk = Math.min(dots, 256 - cy);
          const endX = cy - 1 + chunk;
          for (let x = cy - 1; x < endX; x++) {
            this.renderPixel(x, sl);
          }
          this.cycle += chunk;
          dots -= chunk;
          continue;
        }
        if (cy >= 261 && cy < 324 && dots > 1) {
          const skip = Math.min(dots, 324 - cy);
          this.cycle += skip;
          dots -= skip;
          continue;
        }
        if (cy >= 325 && dots > 1) {
          const skip = Math.min(dots, 341 - cy);
          this.cycle += skip;
          dots -= skip;
          if (this.cycle >= 341) {
            this.cycle = 0;
            this.scanline++;
          }
          continue;
        }
      }

      this.step();
      dots--;
    }
  }

  step() {
    const sl = this.scanline;
    const cy = this.cycle;

    if (sl >= 0 && sl < 240) {
      if (cy === 1) {
        if (this.cartridge && this.cartridge.onVisibleScanline) {
          this.cartridge.onVisibleScanline(sl, this.isRenderingEnabled());
        }
        if (this.isRenderingEnabled()) {
          this.fetchBackgroundTile();
          this.evaluateSprites(sl);
        } else {
          this.spriteCount = 0;
        }
      }
      if (cy >= 1 && cy <= 256) {
        this.renderPixel(cy - 1, sl);
      }
      if (cy === 256 && this.isRenderingEnabled()) {
        this.incY();
      } else if (cy === 257 && this.isRenderingEnabled()) {
        this.oamAddr = 0;
        this.copyHorizontal();
      } else if (cy === 260 || cy === 324) {
        this.clockScanlineMmc3(cy);
      }
    } else if (sl === 241 && cy === 1) {
      this.status |= 0x80; // VBlank start
      if (this.cartridge && this.cartridge.onVblankStart) {
        this.cartridge.onVblankStart();
      }
      if ((this.ctrl & 0x80) !== 0 && this.onNmi) {
        this.onNmi();
      }
    } else if (sl === 261) {
      if (cy === 1) {
        this.status &= ~0xe0; // Clear VBlank, Sprite 0 Hit, Overflow
      } else if (cy === 257 && this.isRenderingEnabled()) {
        this.oamAddr = 0;
        this.copyHorizontal();
      } else if (cy === 260 || cy === 324) {
        this.clockScanlineMmc3(cy);
      } else if (cy >= 280 && cy <= 304 && this.isRenderingEnabled()) {
        this.copyVertical();
      }
    }

    this.cycle++;
    if (this.cycle >= 341) {
      this.cycle = 0;
      this.scanline++;
      if (this.scanline >= 262) {
        this.scanline = 0;
        this.frameCount++;
        this.frameComplete = true;
      }
    }
  }

  /**
   * Helper for the Hardware Inspector ("How It Works" UI):
   * Decodes one of the two 128x128 pattern tables into an RGBA buffer.
   */
  renderPatternTable(tableIndex, paletteIndex = 0) {
    const out = new Uint8ClampedArray(128 * 128 * 4);
    const base = (tableIndex & 1) * 0x1000;
    for (let tileY = 0; tileY < 16; tileY++) {
      for (let tileX = 0; tileX < 16; tileX++) {
        const tileOffset = base + (tileY * 16 + tileX) * 16;
        for (let row = 0; row < 8; row++) {
          const lo = this.ppuRead(tileOffset + row);
          const hi = this.ppuRead(tileOffset + row + 8);
          for (let col = 0; col < 8; col++) {
            const bit = 7 - col;
            const pixel = (((hi >> bit) & 1) << 1) | ((lo >> bit) & 1);
            const colorAddr = pixel === 0 ? 0 : ((paletteIndex & 7) << 2) | pixel;
            const rgb = NES_PALETTE[this.paletteRam[colorAddr] & 0x3f];
            const px = tileX * 8 + col;
            const py = tileY * 8 + row;
            const idx = (py * 128 + px) * 4;
            out[idx] = rgb[0];
            out[idx + 1] = rgb[1];
            out[idx + 2] = rgb[2];
            out[idx + 3] = 255;
          }
        }
      }
    }
    return out;
  }

  serialize() {
    return {
      vram: Array.from(this.vram),
      paletteRam: Array.from(this.paletteRam),
      oam: Array.from(this.oam),
      ctrl: this.ctrl,
      mask: this.mask,
      status: this.status,
      oamAddr: this.oamAddr,
      dataBuffer: this.dataBuffer,
      v: this.v,
      t: this.t,
      fineX: this.fineX,
      w: this.w,
      scanline: this.scanline,
      cycle: this.cycle,
      frameCount: this.frameCount,
      lastA12: this.lastA12,
      a12LowDots: this.a12LowDots,
    };
  }

  deserialize(data) {
    this.vram.set(data.vram);
    this.paletteRam.set(data.paletteRam);
    this.oam.set(data.oam);
    this.ctrl = data.ctrl;
    this.mask = data.mask;
    this.status = data.status;
    this.oamAddr = data.oamAddr;
    this.dataBuffer = data.dataBuffer;
    this.v = data.v;
    this.t = data.t;
    this.fineX = data.fineX;
    this.w = data.w;
    this.scanline = data.scanline;
    this.cycle = data.cycle;
    this.frameCount = data.frameCount;
    this.lastA12 = Boolean(data.lastA12);
    this.a12LowDots = data.a12LowDots ?? 0;
  }
}
