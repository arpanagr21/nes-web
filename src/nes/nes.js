import { Cartridge } from './cartridge.js';
import { CPU } from './cpu.js';
import { PPU } from './ppu.js';
import { APU } from './apu.js';
import { Controller } from './controller.js';
import { Bus } from './bus.js';

export const BINARY_STATE_MAX_BYTES = 24576;

export class NES {
  constructor() {
    this.ppu = new PPU();
    this.apu = new APU();
    this.controller1 = new Controller();
    this.controller2 = new Controller();
    this.controller3 = new Controller();
    this.controller4 = new Controller();
    this.controllers = [
      this.controller1,
      this.controller2,
      this.controller3,
      this.controller4,
    ];
    this.bus = new Bus({
      ppu: this.ppu,
      apu: this.apu,
      controller1: this.controller1,
      controller2: this.controller2,
      controller3: this.controller3,
      controller4: this.controller4,
    });
    this.cpu = new CPU(this.bus);
    this.bus.connectCpu(this.cpu);

    this.ppu.onNmi = () => this.cpu.triggerNMI();
    this.apu.readMemory = (addr) => this.bus.cpuRead(addr);

    this.cartridge = null;
    this.activeCheats = [];
    this.ramCheats = [];
    this.cheatsSuppressed = false;
  }

  setCheats(cheats) {
    this.activeCheats = Array.isArray(cheats) ? cheats.slice() : [];
    this.syncActiveCheats();
  }

  setCheatsSuppressed(suppressed) {
    const next = Boolean(suppressed);
    if (this.cheatsSuppressed === next) return;
    this.cheatsSuppressed = next;
    this.syncActiveCheats();
  }

  syncActiveCheats() {
    if (this.cheatsSuppressed) {
      this.bus.setRomCheats([]);
      this.ramCheats = [];
      return;
    }
    const romCheats = [];
    const ramCheats = [];
    for (let i = 0; i < this.activeCheats.length; i++) {
      const c = this.activeCheats[i];
      if (!c || c.enabled === false) continue;
      if (c.type === 'ram') {
        ramCheats.push({ addr: c.addr & 0x07ff, val: c.val & 0xff });
      } else if (c.type === 'rom') {
        romCheats.push(c);
      }
    }
    this.bus.setRomCheats(romCheats);
    this.ramCheats = ramCheats;
  }

  applyRamCheats() {
    if (this.cheatsSuppressed || this.ramCheats.length === 0) return;
    for (let i = 0; i < this.ramCheats.length; i++) {
      const c = this.ramCheats[i];
      this.bus.ram[c.addr] = c.val;
    }
  }

  setFourScore(enabled) {
    this.bus.setFourScore(enabled);
  }

  loadROM(romBytes) {
    const cart = new Cartridge(romBytes);
    this.cartridge = cart;
    this.bus.connectCartridge(cart);
    this.ppu.connectCartridge(cart);
    this.setCheats([]);
    this.reset(true);
    return cart;
  }

  reset(hard = false) {
    if (hard) {
      this.bus.reset();
    }
    if (this.cartridge) {
      this.cartridge.reset();
    }
    this.ppu.reset(hard);
    this.apu.reset();
    this.cpu.reset();
  }

  syncExternalIrq() {
    this.cpu.externalIrq = Boolean(
      (this.cartridge && this.cartridge.isIrqAsserted()) ||
      this.apu.isIrqAsserted()
    );
  }

  stepInstruction() {
    const cpuCycles = this.cpu.step();
    for (let i = 0; i < cpuCycles; i++) {
      this.apu.step();
    }
    this.ppu.stepDots(cpuCycles * 3);
    this.syncExternalIrq();
    return cpuCycles;
  }

  stepFrame(renderOutput = true, emitAudio = renderOutput) {
    if (!this.cartridge) return 0;
    this.applyRamCheats();
    const prevRender = this.ppu.renderEnabled;
    const prevAudio = this.apu.audioEnabled;
    this.ppu.renderEnabled = renderOutput;
    this.apu.audioEnabled = emitAudio;
    this.ppu.frameComplete = false;
    let totalCpuCycles = 0;
    // Safety cap (~45,000 cycles per frame; NTSC is ~29,780)
    while (!this.ppu.frameComplete && totalCpuCycles < 45000) {
      totalCpuCycles += this.stepInstruction();
    }
    this.ppu.renderEnabled = prevRender;
    this.apu.audioEnabled = prevAudio;
    return totalCpuCycles;
  }

  setControllerButton(player, button, pressed) {
    const ctrl = this.controllers[(player - 1) & 3];
    if (ctrl) ctrl.setButton(button, pressed);
  }

  setControllerMask(player, mask) {
    const ctrl = this.controllers[(player - 1) & 3];
    if (ctrl) ctrl.setMask(mask);
  }

  consumeAudioSamples() {
    return this.apu.consumeSamples();
  }

  /**
   * Fast FNV-1a 32-bit state hash for netplay desync detection.
   */
  stateHash() {
    let h = 0x811c9dc5;
    const mix = (v) => {
      h ^= v & 0xff;
      h = Math.imul(h, 0x01000193) >>> 0;
    };
    const ram = this.bus.ram;
    for (let i = 0; i < ram.length; i++) mix(ram[i]);
    mix(this.cpu.a);
    mix(this.cpu.x);
    mix(this.cpu.y);
    mix(this.cpu.sp);
    mix(this.cpu.p);
    mix(this.cpu.pc);
    mix(this.cpu.pc >> 8);
    mix(this.ppu.v);
    mix(this.ppu.v >> 8);
    mix(this.ppu.status);
    mix(this.ppu.oamAddr);
    const oam = this.ppu.oam;
    for (let i = 0; i < oam.length; i += 4) {
      mix(oam[i]);
      mix(oam[i + 3]);
    }
    return h >>> 0;
  }

  /**
   * Zero-allocation binary snapshot into pre-allocated Uint8Array (<= 24 KB).
   * Used by rollback netplay to snapshot/restore in < 0.05ms with zero GC pressure.
   */
  saveBinaryState(outBuf) {
    if (!this.cartridge) throw new Error('No cartridge loaded');
    const dv = new DataView(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength);
    let o = 0;
    const w8 = (v) => { outBuf[o++] = v & 0xff; };
    const w16 = (v) => { dv.setUint16(o, v & 0xffff, true); o += 2; };
    const w32 = (v) => { dv.setUint32(o, v >>> 0, true); o += 4; };
    const wF64 = (v) => { dv.setFloat64(o, v, true); o += 8; };
    const wBytes = (arr) => { outBuf.set(arr, o); o += arr.length; };

    // Magic + Version
    w8(0x4e); w8(0x53); w8(0x01); w8(this.cartridge.hasChrRam ? 1 : 0);

    // RAM / PPU memory
    wBytes(this.bus.ram);        // 2048
    wBytes(this.ppu.vram);       // 4096
    wBytes(this.ppu.paletteRam); // 32
    wBytes(this.ppu.oam);        // 256

    // CPU
    const c = this.cpu;
    w8(c.a); w8(c.x); w8(c.y); w8(c.sp); w8(c.p);
    w8((c.nmiPending ? 1 : 0) | (c.irqPending ? 2 : 0));
    w16(c.pc); w16(c.stallCycles);
    wF64(c.cycles);

    // PPU registers
    const p = this.ppu;
    w8(p.ctrl); w8(p.mask); w8(p.status); w8(p.oamAddr); w8(p.dataBuffer);
    w8(p.fineX); w8(p.w); w8(p.bgTileLo); w8(p.bgTileHi); w8(p.bgAttr);
    w8((p.lastA12 ? 0x80 : 0) | (p.a12LowDots & 0x1f));
    w16(p.v); w16(p.t); w16(p.scanline); w16(p.cycle);
    w32(p.frameCount);

    // APU registers
    const a = this.apu;
    w32(a.cycle);
    w8((a.frameMode5 ? 1 : 0) | (a.irqInhibit ? 2 : 0) | (a.frameIrq ? 4 : 0));
    wF64(a.sampleAccumulator);
    wF64(a.prevIn); wF64(a.prevOut); wF64(a.lpState);

    const writeEnv = (e) => {
      w8((e.start ? 1 : 0) | (e.loop ? 2 : 0) | (e.constant ? 4 : 0));
      w8(e.volume); w8(e.divider); w8(e.decay);
    };
    const writePulse = (ch) => {
      w8((ch.enabled ? 1 : 0) | (ch.lengthHalt ? 2 : 0) | (ch.sweepEnabled ? 4 : 0) |
         (ch.sweepNegate ? 8 : 0) | (ch.sweepReload ? 16 : 0));
      w8(ch.duty); w8(ch.dutyPos); w8(ch.lengthCounter);
      w8(ch.sweepPeriod); w8(ch.sweepShift); w8(ch.sweepDivider);
      w16(ch.timerPeriod); w16(ch.timer);
      writeEnv(ch.envelope);
    };
    writePulse(a.pulse1);
    writePulse(a.pulse2);

    const t = a.triangle;
    w8((t.enabled ? 1 : 0) | (t.controlFlag ? 2 : 0) | (t.linearReloadFlag ? 4 : 0));
    w8(t.linearReloadValue); w8(t.linearCounter); w8(t.seqPos); w8(t.lengthCounter);
    w16(t.timerPeriod); w16(t.timer);

    const n = a.noise;
    w8((n.enabled ? 1 : 0) | (n.lengthHalt ? 2 : 0) | (n.mode ? 4 : 0));
    w8(n.lengthCounter);
    w16(n.timerPeriod); w16(n.timer); w16(n.shiftReg);
    writeEnv(n.envelope);

    const d = a.dmc;
    w8((d.enabled ? 1 : 0) | (d.irqEnabled ? 2 : 0) | (d.loop ? 4 : 0) |
       (d.hasSampleBuffer ? 8 : 0) | (d.silence ? 16 : 0) | (d.irqFlag ? 32 : 0));
    w8(d.outputLevel); w8(d.sampleBuffer); w8(d.shiftReg); w8(d.bitsRemaining);
    w16(d.rate); w16(d.timer); w16(d.sampleAddr); w16(d.sampleLen);
    w16(d.currentAddr); w16(d.bytesRemaining);

    // Cartridge + Mapper
    const cart = this.cartridge;
    w8(cart.mirrorMode);
    w8(cart.mapperId);
    const m = cart.mapper;
    if (cart.mapperId === 1) {
      w8(m.shiftRegister); w8(m.control); w8(m.chrBank0); w8(m.chrBank1);
      w8(m.prgBank); w8(m.prgRamEnabled ? 1 : 0);
    } else if (cart.mapperId === 2 || cart.mapperId === 7 || cart.mapperId === 34 || cart.mapperId === 71) {
      w8(m.prgBank);
    } else if (cart.mapperId === 3) {
      w8(m.chrBank);
    } else if (cart.mapperId === 4 || cart.mapperId === 206) {
      wBytes(m.regs);
      w8(m.bankSelect); w8(m.prgRamEnabled ? 1 : 0); w8(m.prgRamWriteProtect ? 1 : 0);
      w8(m.irqLatch); w8(m.irqCounter); w8(m.irqReload ? 1 : 0);
      w8(m.irqEnabled ? 1 : 0); w8(m.irqAsserted ? 1 : 0);
    } else if (cart.mapperId === 9 || cart.mapperId === 10) {
      w8(m.prgBank); w8(m.chrFd0); w8(m.chrFe0); w8(m.chrFd1); w8(m.chrFe1);
      w8(m.latch0); w8(m.latch1);
    } else if (cart.mapperId === 11 || cart.mapperId === 66) {
      w8(m.prgBank); w8(m.chrBank);
    }
    wBytes(cart.prgRam); // 8192
    if (cart.hasChrRam) {
      wBytes(cart.chr); // 8192
    }

    // Bus open-bus & internal controller shift/strobe latches (preserve live ctrl.state input masks)
    w8(this.bus.openBus);
    for (let i = 0; i < 4; i++) {
      const ctrl = this.controllers[i];
      w8(ctrl.shiftReg);
      w8(ctrl.strobe ? 1 : 0);
    }
    for (const port of [this.bus.port1, this.bus.port2]) {
      w8((port.fourScore ? 1 : 0) | (port.strobe ? 2 : 0));
      w8(port.readIndex);
      w8(port.latchedPrimary);
      w8(port.latchedSecondary);
    }

    return o;
  }

  loadBinaryState(inBuf) {
    if (!this.cartridge) throw new Error('No cartridge loaded');
    const dv = new DataView(inBuf.buffer, inBuf.byteOffset, inBuf.byteLength);
    let o = 0;
    const r8 = () => inBuf[o++];
    const r16 = () => { const v = dv.getUint16(o, true); o += 2; return v; };
    const r32 = () => { const v = dv.getUint32(o, true); o += 4; return v; };
    const rF64 = () => { const v = dv.getFloat64(o, true); o += 8; return v; };
    const rBytes = (target) => {
      target.set(inBuf.subarray(o, o + target.length));
      o += target.length;
    };

    if (r8() !== 0x4e || r8() !== 0x53 || r8() !== 0x01) {
      throw new Error('Invalid binary state snapshot');
    }
    const hasChrRam = r8() !== 0;

    rBytes(this.bus.ram);
    rBytes(this.ppu.vram);
    rBytes(this.ppu.paletteRam);
    rBytes(this.ppu.oam);

    const c = this.cpu;
    c.a = r8(); c.x = r8(); c.y = r8(); c.sp = r8(); c.p = r8();
    const cFlags = r8();
    c.nmiPending = (cFlags & 1) !== 0;
    c.irqPending = (cFlags & 2) !== 0;
    c.pc = r16(); c.stallCycles = r16();
    c.cycles = rF64();

    const p = this.ppu;
    p.ctrl = r8(); p.mask = r8(); p.status = r8(); p.oamAddr = r8(); p.dataBuffer = r8();
    p.fineX = r8(); p.w = r8(); p.bgTileLo = r8(); p.bgTileHi = r8(); p.bgAttr = r8();
    const a12State = r8();
    p.lastA12 = (a12State & 0x80) !== 0;
    p.a12LowDots = a12State & 0x1f;
    p.v = r16(); p.t = r16(); p.scanline = r16(); p.cycle = r16();
    p.frameCount = r32();

    const a = this.apu;
    a.cycle = r32();
    const aFlags = r8();
    a.frameMode5 = (aFlags & 1) !== 0;
    a.irqInhibit = (aFlags & 2) !== 0;
    a.frameIrq = (aFlags & 4) !== 0;
    a.sampleAccumulator = rF64();
    a.prevIn = rF64(); a.prevOut = rF64(); a.lpState = rF64();

    const readEnv = (e) => {
      const f = r8();
      e.start = (f & 1) !== 0;
      e.loop = (f & 2) !== 0;
      e.constant = (f & 4) !== 0;
      e.volume = r8(); e.divider = r8(); e.decay = r8();
    };
    const readPulse = (ch) => {
      const f = r8();
      ch.enabled = (f & 1) !== 0;
      ch.lengthHalt = (f & 2) !== 0;
      ch.sweepEnabled = (f & 4) !== 0;
      ch.sweepNegate = (f & 8) !== 0;
      ch.sweepReload = (f & 16) !== 0;
      ch.duty = r8(); ch.dutyPos = r8(); ch.lengthCounter = r8();
      ch.sweepPeriod = r8(); ch.sweepShift = r8(); ch.sweepDivider = r8();
      ch.timerPeriod = r16(); ch.timer = r16();
      readEnv(ch.envelope);
    };
    readPulse(a.pulse1);
    readPulse(a.pulse2);

    const t = a.triangle;
    const tf = r8();
    t.enabled = (tf & 1) !== 0;
    t.controlFlag = (tf & 2) !== 0;
    t.linearReloadFlag = (tf & 4) !== 0;
    t.linearReloadValue = r8(); t.linearCounter = r8(); t.seqPos = r8(); t.lengthCounter = r8();
    t.timerPeriod = r16(); t.timer = r16();

    const n = a.noise;
    const nf = r8();
    n.enabled = (nf & 1) !== 0;
    n.lengthHalt = (nf & 2) !== 0;
    n.mode = (nf & 4) !== 0;
    n.lengthCounter = r8();
    n.timerPeriod = r16(); n.timer = r16(); n.shiftReg = r16();
    readEnv(n.envelope);

    const d = a.dmc;
    const df = r8();
    d.enabled = (df & 1) !== 0;
    d.irqEnabled = (df & 2) !== 0;
    d.loop = (df & 4) !== 0;
    d.hasSampleBuffer = (df & 8) !== 0;
    d.silence = (df & 16) !== 0;
    d.irqFlag = (df & 32) !== 0;
    d.outputLevel = r8(); d.sampleBuffer = r8(); d.shiftReg = r8(); d.bitsRemaining = r8();
    d.rate = r16(); d.timer = r16(); d.sampleAddr = r16(); d.sampleLen = r16();
    d.currentAddr = r16(); d.bytesRemaining = r16();

    const cart = this.cartridge;
    cart.mirrorMode = r8();
    const savedMapper = r8();
    const m = cart.mapper;
    if (savedMapper === 1 && cart.mapperId === 1) {
      m.shiftRegister = r8(); m.control = r8(); m.chrBank0 = r8(); m.chrBank1 = r8();
      m.prgBank = r8(); m.prgRamEnabled = r8() !== 0;
    } else if ((savedMapper === 2 || savedMapper === 7 || savedMapper === 34 || savedMapper === 71) && cart.mapperId === savedMapper) {
      m.prgBank = r8();
    } else if (savedMapper === 3 && cart.mapperId === 3) {
      m.chrBank = r8();
    } else if ((savedMapper === 4 || savedMapper === 206) && cart.mapperId === savedMapper) {
      rBytes(m.regs);
      m.bankSelect = r8(); m.prgRamEnabled = r8() !== 0; m.prgRamWriteProtect = r8() !== 0;
      m.irqLatch = r8(); m.irqCounter = r8(); m.irqReload = r8() !== 0;
      m.irqEnabled = r8() !== 0; m.irqAsserted = r8() !== 0;
    } else if ((savedMapper === 9 || savedMapper === 10) && cart.mapperId === savedMapper) {
      m.prgBank = r8(); m.chrFd0 = r8(); m.chrFe0 = r8(); m.chrFd1 = r8(); m.chrFe1 = r8();
      m.latch0 = r8(); m.latch1 = r8();
    } else if ((savedMapper === 11 || savedMapper === 66) && cart.mapperId === savedMapper) {
      m.prgBank = r8(); m.chrBank = r8();
    }
    m.updateBanks?.();
    rBytes(cart.prgRam);
    if (hasChrRam && cart.hasChrRam) {
      rBytes(cart.chr);
    }

    if (o + 17 <= inBuf.length) {
      this.bus.openBus = r8();
      for (let i = 0; i < 4; i++) {
        const ctrl = this.controllers[i];
        ctrl.shiftReg = r8();
        ctrl.strobe = r8() !== 0;
      }
      for (const port of [this.bus.port1, this.bus.port2]) {
        const pf = r8();
        port.fourScore = (pf & 1) !== 0;
        port.strobe = (pf & 2) !== 0;
        port.readIndex = r8();
        port.latchedPrimary = r8();
        port.latchedSecondary = r8();
      }
    }
    a.samples.length = 0;
    this.syncExternalIrq();
  }

  saveState() {
    if (!this.cartridge) {
      throw new Error('No cartridge loaded');
    }
    return {
      version: 1,
      crc32: this.cartridge.crc32,
      timestamp: Date.now(),
      ram: Array.from(this.bus.ram),
      cpu: this.cpu.serialize(),
      ppu: this.ppu.serialize(),
      apu: this.apu.serialize(),
      cartridge: this.cartridge.serialize(),
    };
  }

  loadState(state) {
    if (!this.cartridge) {
      throw new Error('No cartridge loaded');
    }
    if (!state || state.version !== 1) {
      throw new Error('Incompatible save state format');
    }
    if (state.crc32 && state.crc32 !== this.cartridge.crc32) {
      throw new Error('Save state belongs to a different ROM');
    }
    this.bus.ram.set(state.ram);
    this.cpu.deserialize(state.cpu);
    this.ppu.deserialize(state.ppu);
    this.apu.deserialize(state.apu);
    this.cartridge.deserialize(state.cartridge);
    this.syncExternalIrq();
  }
}
