import { Cartridge } from './cartridge.js';
import { CPU } from './cpu.js';
import { PPU } from './ppu.js';
import { APU } from './apu.js';
import { Controller } from './controller.js';
import { Bus } from './bus.js';

export class NES {
  constructor() {
    this.ppu = new PPU();
    this.apu = new APU();
    this.controller1 = new Controller();
    this.controller2 = new Controller();
    this.bus = new Bus({
      ppu: this.ppu,
      apu: this.apu,
      controller1: this.controller1,
      controller2: this.controller2,
    });
    this.cpu = new CPU(this.bus);
    this.bus.connectCpu(this.cpu);

    this.ppu.onNmi = () => this.cpu.triggerNMI();
    this.apu.onIrq = () => this.cpu.triggerIRQ();
    this.apu.readMemory = (addr) => this.bus.cpuRead(addr);

    this.cartridge = null;
  }

  loadROM(romBytes) {
    const cart = new Cartridge(romBytes);
    this.cartridge = cart;
    this.bus.connectCartridge(cart);
    this.ppu.connectCartridge(cart);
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
    this.ppu.reset();
    this.apu.reset();
    this.cpu.reset();
  }

  stepInstruction() {
    const cpuCycles = this.cpu.step();
    for (let i = 0; i < cpuCycles; i++) {
      this.apu.step();
      this.ppu.step();
      this.ppu.step();
      this.ppu.step();
    }
    return cpuCycles;
  }

  stepFrame() {
    if (!this.cartridge) return 0;
    this.ppu.frameComplete = false;
    let totalCpuCycles = 0;
    // Safety cap (~40,000 cycles per frame; NTSC is ~29,780)
    while (!this.ppu.frameComplete && totalCpuCycles < 45000) {
      totalCpuCycles += this.stepInstruction();
    }
    return totalCpuCycles;
  }

  setControllerButton(player, button, pressed) {
    const ctrl = player === 2 ? this.controller2 : this.controller1;
    ctrl.setButton(button, pressed);
  }

  consumeAudioSamples() {
    return this.apu.consumeSamples();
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
  }
}
