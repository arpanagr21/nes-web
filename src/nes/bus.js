export class Bus {
  constructor({ ppu, apu, controller1, controller2 }) {
    this.ram = new Uint8Array(2048);
    this.ppu = ppu;
    this.apu = apu;
    this.controller1 = controller1;
    this.controller2 = controller2;
    this.cartridge = null;
    this.cpu = null;
    this.openBus = 0;
  }

  connectCpu(cpu) {
    this.cpu = cpu;
  }

  connectCartridge(cartridge) {
    this.cartridge = cartridge;
  }

  reset() {
    this.ram.fill(0);
    this.openBus = 0;
  }

  cpuRead(addr) {
    const a = addr & 0xffff;
    let val = this.openBus;

    if (a < 0x2000) {
      val = this.ram[a & 0x07ff];
    } else if (a < 0x4000) {
      val = this.ppu.cpuRead(a & 0x07);
    } else if (a === 0x4015) {
      val = this.apu.cpuRead(a);
    } else if (a === 0x4016) {
      val = (this.openBus & 0xe0) | this.controller1.read();
    } else if (a === 0x4017) {
      val = (this.openBus & 0xe0) | this.controller2.read();
    } else if (a >= 0x4020) {
      val = this.cartridge ? this.cartridge.cpuRead(a) : 0;
    }

    this.openBus = val;
    return val;
  }

  cpuWrite(addr, value) {
    const a = addr & 0xffff;
    const val = value & 0xff;
    this.openBus = val;

    if (a < 0x2000) {
      this.ram[a & 0x07ff] = val;
    } else if (a < 0x4000) {
      this.ppu.cpuWrite(a & 0x07, val);
    } else if (a === 0x4014) {
      // OAM DMA transfer
      const base = val << 8;
      for (let i = 0; i < 256; i++) {
        this.ppu.oam[(this.ppu.oamAddr + i) & 0xff] = this.cpuRead(base + i);
      }
      if (this.cpu) {
        this.cpu.stallCycles += 513 + (this.cpu.cycles & 1);
      }
    } else if (a === 0x4016) {
      this.controller1.write(val);
      this.controller2.write(val);
    } else if ((a >= 0x4000 && a <= 0x4013) || a === 0x4015 || a === 0x4017) {
      this.apu.cpuWrite(a, val);
    } else if (a >= 0x4020) {
      if (this.cartridge) this.cartridge.cpuWrite(a, val);
    }
  }
}
