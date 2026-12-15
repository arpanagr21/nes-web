import test from 'node:test';
import assert from 'node:assert/strict';
import { CPU, FLAG_C, FLAG_D, FLAG_I, FLAG_N, FLAG_V, FLAG_Z } from '../src/nes/cpu.js';

class MockBus {
  constructor() {
    this.mem = new Uint8Array(65536);
  }
  cpuRead(addr) {
    return this.mem[addr & 0xffff];
  }
  cpuWrite(addr, val) {
    this.mem[addr & 0xffff] = val & 0xff;
  }
}

function makeCpu(program, start = 0x8000) {
  const bus = new MockBus();
  bus.mem[0xfffc] = start & 0xff;
  bus.mem[0xfffd] = (start >> 8) & 0xff;
  bus.mem.set(program, start);
  const cpu = new CPU(bus);
  cpu.reset();
  return { cpu, bus };
}

test('CPU ADC/SBC binary arithmetic, carry, overflow, and 2A03 decimal ignore', () => {
  const { cpu } = makeCpu([
    0xf8,       // SED (set decimal flag - 2A03 must still do binary ADC)
    0x18,       // CLC
    0xa9, 0x50, // LDA #$50
    0x69, 0x50, // ADC #$50 -> $A0, V=1, N=1, C=0
    0x38,       // SEC
    0xe9, 0x10, // SBC #$10 -> $90
  ]);

  cpu.step(); // SED
  assert.equal(cpu.getFlag(FLAG_D), true);
  cpu.step(); // CLC
  cpu.step(); // LDA
  cpu.step(); // ADC
  assert.equal(cpu.a, 0xa0);
  assert.equal(cpu.getFlag(FLAG_V), true);
  assert.equal(cpu.getFlag(FLAG_N), true);
  assert.equal(cpu.getFlag(FLAG_C), false);

  cpu.step(); // SEC
  cpu.step(); // SBC
  assert.equal(cpu.a, 0x90);
  assert.equal(cpu.getFlag(FLAG_C), true);
});

test('CPU JMP indirect honors 6502 page-boundary bug', () => {
  const { cpu, bus } = makeCpu([
    0x6c, 0xff, 0x02, // JMP ($02FF)
  ]);
  bus.mem[0x02ff] = 0x34;
  bus.mem[0x0300] = 0x99; // Should NOT be read
  bus.mem[0x0200] = 0x12; // Wrapped within page $02

  const cycles = cpu.step();
  assert.equal(cycles, 5);
  assert.equal(cpu.pc, 0x1234);
});

test('CPU ZPX wraparound and IZY page cross cycle', () => {
  const { cpu, bus } = makeCpu([
    0xa2, 0x10,       // LDX #$10
    0xa9, 0x42,       // LDA #$42
    0x95, 0xf5,       // STA $F5,X -> $0005 (wraps in ZP)
    0xa0, 0x10,       // LDY #$10
    0xb1, 0x20,       // LDA ($20),Y -> base $02F5 + $10 = $0305 (page cross -> 6 cycles)
  ]);
  bus.mem[0x0020] = 0xf5;
  bus.mem[0x0021] = 0x02;
  bus.mem[0x0305] = 0x77;

  cpu.step(); // LDX
  cpu.step(); // LDA
  cpu.step(); // STA $F5,X
  assert.equal(bus.mem[0x0005], 0x42);

  cpu.step(); // LDY
  const cycles = cpu.step(); // LDA ($20),Y
  assert.equal(cycles, 6);
  assert.equal(cpu.a, 0x77);
});

test('CPU JSR/RTS and NMI/IRQ handling', () => {
  const { cpu, bus } = makeCpu([
    0x20, 0x06, 0x80, // JSR $8006
    0xa9, 0x55,       // LDA #$55
    0xea,             // NOP
    0xa9, 0x11,       // $8006: LDA #$11
    0x60,             // RTS
  ]);
  bus.mem[0xfffa] = 0x00;
  bus.mem[0xfffb] = 0x90; // NMI -> $9000
  bus.mem[0x9000] = 0xa9;
  bus.mem[0x9001] = 0xaa; // LDA #$AA
  bus.mem[0x9002] = 0x40; // RTI

  cpu.step(); // JSR
  assert.equal(cpu.pc, 0x8006);
  cpu.step(); // LDA #$11
  cpu.step(); // RTS
  assert.equal(cpu.pc, 0x8003);

  cpu.triggerNMI();
  cpu.step(); // NMI vector jump
  assert.equal(cpu.pc, 0x9000);
  assert.equal(cpu.getFlag(FLAG_I), true);
  cpu.step(); // LDA #$AA
  assert.equal(cpu.a, 0xaa);
  cpu.step(); // RTI
  assert.equal(cpu.pc, 0x8003);
  cpu.step(); // LDA #$55
  assert.equal(cpu.a, 0x55);
  assert.equal(cpu.getFlag(FLAG_Z), false);
});
