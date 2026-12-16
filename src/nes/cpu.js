/**
 * Ricoh 2A03 (MOS 6502 without BCD decimal arithmetic) CPU Core.
 * Implements all official 6502 opcodes plus common unofficial opcodes used in NES tests/games.
 */

export const FLAG_C = 0x01; // Carry
export const FLAG_Z = 0x02; // Zero
export const FLAG_I = 0x04; // Interrupt Disable
export const FLAG_D = 0x08; // Decimal (stored in P, ignored by 2A03 ALU)
export const FLAG_B = 0x10; // Break
export const FLAG_U = 0x20; // Unused (always 1 when pushed/internal)
export const FLAG_V = 0x40; // Overflow
export const FLAG_N = 0x80; // Negative

const AM = {
  IMP: 0,
  ACC: 1,
  IMM: 2,
  ZP0: 3,
  ZPX: 4,
  ZPY: 5,
  REL: 6,
  ABS: 7,
  ABX: 8,
  ABY: 9,
  IND: 10,
  IZX: 11,
  IZY: 12,
};

// Opcode lookup table: [mnemonic, addressingMode, baseCycles, pageCrossCycle?]
const OPCODES = new Array(256);
function def(op, name, mode, cycles, pageCross = false) {
  OPCODES[op] = { name, mode, cycles, pageCross };
}

// ADC
def(0x69, 'ADC', AM.IMM, 2);
def(0x65, 'ADC', AM.ZP0, 3);
def(0x75, 'ADC', AM.ZPX, 4);
def(0x6d, 'ADC', AM.ABS, 4);
def(0x7d, 'ADC', AM.ABX, 4, true);
def(0x79, 'ADC', AM.ABY, 4, true);
def(0x61, 'ADC', AM.IZX, 6);
def(0x71, 'ADC', AM.IZY, 5, true);

// AND
def(0x29, 'AND', AM.IMM, 2);
def(0x25, 'AND', AM.ZP0, 3);
def(0x35, 'AND', AM.ZPX, 4);
def(0x2d, 'AND', AM.ABS, 4);
def(0x3d, 'AND', AM.ABX, 4, true);
def(0x39, 'AND', AM.ABY, 4, true);
def(0x21, 'AND', AM.IZX, 6);
def(0x31, 'AND', AM.IZY, 5, true);

// ASL
def(0x0a, 'ASL', AM.ACC, 2);
def(0x06, 'ASL', AM.ZP0, 5);
def(0x16, 'ASL', AM.ZPX, 6);
def(0x0e, 'ASL', AM.ABS, 6);
def(0x1e, 'ASL', AM.ABX, 7);

// Branches
def(0x90, 'BCC', AM.REL, 2);
def(0xb0, 'BCS', AM.REL, 2);
def(0xf0, 'BEQ', AM.REL, 2);
def(0x30, 'BMI', AM.REL, 2);
def(0xd0, 'BNE', AM.REL, 2);
def(0x10, 'BPL', AM.REL, 2);
def(0x50, 'BVC', AM.REL, 2);
def(0x70, 'BVS', AM.REL, 2);

// BIT
def(0x24, 'BIT', AM.ZP0, 3);
def(0x2c, 'BIT', AM.ABS, 4);

// BRK
def(0x00, 'BRK', AM.IMP, 7);

// Flags
def(0x18, 'CLC', AM.IMP, 2);
def(0xd8, 'CLD', AM.IMP, 2);
def(0x58, 'CLI', AM.IMP, 2);
def(0xb8, 'CLV', AM.IMP, 2);
def(0x38, 'SEC', AM.IMP, 2);
def(0xf8, 'SED', AM.IMP, 2);
def(0x78, 'SEI', AM.IMP, 2);

// CMP
def(0xc9, 'CMP', AM.IMM, 2);
def(0xc5, 'CMP', AM.ZP0, 3);
def(0xd5, 'CMP', AM.ZPX, 4);
def(0xcd, 'CMP', AM.ABS, 4);
def(0xdd, 'CMP', AM.ABX, 4, true);
def(0xd9, 'CMP', AM.ABY, 4, true);
def(0xc1, 'CMP', AM.IZX, 6);
def(0xd1, 'CMP', AM.IZY, 5, true);

// CPX
def(0xe0, 'CPX', AM.IMM, 2);
def(0xe4, 'CPX', AM.ZP0, 3);
def(0xec, 'CPX', AM.ABS, 4);

// CPY
def(0xc0, 'CPY', AM.IMM, 2);
def(0xc4, 'CPY', AM.ZP0, 3);
def(0xcc, 'CPY', AM.ABS, 4);

// DEC
def(0xc6, 'DEC', AM.ZP0, 5);
def(0xd6, 'DEC', AM.ZPX, 6);
def(0xce, 'DEC', AM.ABS, 6);
def(0xde, 'DEC', AM.ABX, 7);

// DEX / DEY
def(0xca, 'DEX', AM.IMP, 2);
def(0x88, 'DEY', AM.IMP, 2);

// EOR
def(0x49, 'EOR', AM.IMM, 2);
def(0x45, 'EOR', AM.ZP0, 3);
def(0x55, 'EOR', AM.ZPX, 4);
def(0x4d, 'EOR', AM.ABS, 4);
def(0x5d, 'EOR', AM.ABX, 4, true);
def(0x59, 'EOR', AM.ABY, 4, true);
def(0x41, 'EOR', AM.IZX, 6);
def(0x51, 'EOR', AM.IZY, 5, true);

// INC
def(0xe6, 'INC', AM.ZP0, 5);
def(0xf6, 'INC', AM.ZPX, 6);
def(0xee, 'INC', AM.ABS, 6);
def(0xfe, 'INC', AM.ABX, 7);

// INX / INY
def(0xe8, 'INX', AM.IMP, 2);
def(0xc8, 'INY', AM.IMP, 2);

// JMP
def(0x4c, 'JMP', AM.ABS, 3);
def(0x6c, 'JMP', AM.IND, 5);

// JSR
def(0x20, 'JSR', AM.ABS, 6);

// LDA
def(0xa9, 'LDA', AM.IMM, 2);
def(0xa5, 'LDA', AM.ZP0, 3);
def(0xb5, 'LDA', AM.ZPX, 4);
def(0xad, 'LDA', AM.ABS, 4);
def(0xbd, 'LDA', AM.ABX, 4, true);
def(0xb9, 'LDA', AM.ABY, 4, true);
def(0xa1, 'LDA', AM.IZX, 6);
def(0xb1, 'LDA', AM.IZY, 5, true);

// LDX
def(0xa2, 'LDX', AM.IMM, 2);
def(0xa6, 'LDX', AM.ZP0, 3);
def(0xb6, 'LDX', AM.ZPY, 4);
def(0xae, 'LDX', AM.ABS, 4);
def(0xbe, 'LDX', AM.ABY, 4, true);

// LDY
def(0xa0, 'LDY', AM.IMM, 2);
def(0xa4, 'LDY', AM.ZP0, 3);
def(0xb4, 'LDY', AM.ZPX, 4);
def(0xac, 'LDY', AM.ABS, 4);
def(0xbc, 'LDY', AM.ABX, 4, true);

// LSR
def(0x4a, 'LSR', AM.ACC, 2);
def(0x46, 'LSR', AM.ZP0, 5);
def(0x56, 'LSR', AM.ZPX, 6);
def(0x4e, 'LSR', AM.ABS, 6);
def(0x5e, 'LSR', AM.ABX, 7);

// NOP
def(0xea, 'NOP', AM.IMP, 2);

// ORA
def(0x09, 'ORA', AM.IMM, 2);
def(0x05, 'ORA', AM.ZP0, 3);
def(0x15, 'ORA', AM.ZPX, 4);
def(0x0d, 'ORA', AM.ABS, 4);
def(0x1d, 'ORA', AM.ABX, 4, true);
def(0x19, 'ORA', AM.ABY, 4, true);
def(0x01, 'ORA', AM.IZX, 6);
def(0x11, 'ORA', AM.IZY, 5, true);

// Stack
def(0x48, 'PHA', AM.IMP, 3);
def(0x08, 'PHP', AM.IMP, 3);
def(0x68, 'PLA', AM.IMP, 4);
def(0x28, 'PLP', AM.IMP, 4);

// ROL
def(0x2a, 'ROL', AM.ACC, 2);
def(0x26, 'ROL', AM.ZP0, 5);
def(0x36, 'ROL', AM.ZPX, 6);
def(0x2e, 'ROL', AM.ABS, 6);
def(0x3e, 'ROL', AM.ABX, 7);

// ROR
def(0x6a, 'ROR', AM.ACC, 2);
def(0x66, 'ROR', AM.ZP0, 5);
def(0x76, 'ROR', AM.ZPX, 6);
def(0x6e, 'ROR', AM.ABS, 6);
def(0x7e, 'ROR', AM.ABX, 7);

// RTI / RTS
def(0x40, 'RTI', AM.IMP, 6);
def(0x60, 'RTS', AM.IMP, 6);

// SBC
def(0xe9, 'SBC', AM.IMM, 2);
def(0xe5, 'SBC', AM.ZP0, 3);
def(0xf5, 'SBC', AM.ZPX, 4);
def(0xed, 'SBC', AM.ABS, 4);
def(0xfd, 'SBC', AM.ABX, 4, true);
def(0xf9, 'SBC', AM.ABY, 4, true);
def(0xe1, 'SBC', AM.IZX, 6);
def(0xf1, 'SBC', AM.IZY, 5, true);

// STA
def(0x85, 'STA', AM.ZP0, 3);
def(0x95, 'STA', AM.ZPX, 4);
def(0x8d, 'STA', AM.ABS, 4);
def(0x9d, 'STA', AM.ABX, 5);
def(0x99, 'STA', AM.ABY, 5);
def(0x81, 'STA', AM.IZX, 6);
def(0x91, 'STA', AM.IZY, 6);

// STX
def(0x86, 'STX', AM.ZP0, 3);
def(0x96, 'STX', AM.ZPY, 4);
def(0x8e, 'STX', AM.ABS, 4);

// STY
def(0x84, 'STY', AM.ZP0, 3);
def(0x94, 'STY', AM.ZPX, 4);
def(0x8c, 'STY', AM.ABS, 4);

// Transfers
def(0xaa, 'TAX', AM.IMP, 2);
def(0xa8, 'TAY', AM.IMP, 2);
def(0xba, 'TSX', AM.IMP, 2);
def(0x8a, 'TXA', AM.IMP, 2);
def(0x9a, 'TXS', AM.IMP, 2);
def(0x98, 'TYA', AM.IMP, 2);

// Common Unofficial Opcodes
// NOP variants
for (const op of [0x1a, 0x3a, 0x5a, 0x7a, 0xda, 0xfa]) def(op, 'NOP', AM.IMP, 2);
for (const op of [0x80, 0x82, 0x89, 0xc2, 0xe2]) def(op, 'NOP', AM.IMM, 2);
for (const op of [0x04, 0x44, 0x64]) def(op, 'NOP', AM.ZP0, 3);
for (const op of [0x14, 0x34, 0x54, 0x74, 0xd4, 0xf4]) def(op, 'NOP', AM.ZPX, 4);
def(0x0c, 'NOP', AM.ABS, 4);
for (const op of [0x1c, 0x3c, 0x5c, 0x7c, 0xdc, 0xfc]) def(op, 'NOP', AM.ABX, 4, true);

// Unofficial SBC mirror
def(0xeb, 'SBC', AM.IMM, 2);

// LAX
def(0xa7, 'LAX', AM.ZP0, 3);
def(0xb7, 'LAX', AM.ZPY, 4);
def(0xaf, 'LAX', AM.ABS, 4);
def(0xbf, 'LAX', AM.ABY, 4, true);
def(0xa3, 'LAX', AM.IZX, 6);
def(0xb3, 'LAX', AM.IZY, 5, true);

// SAX
def(0x87, 'SAX', AM.ZP0, 3);
def(0x97, 'SAX', AM.ZPY, 4);
def(0x8f, 'SAX', AM.ABS, 4);
def(0x83, 'SAX', AM.IZX, 6);

// DCP
def(0xc7, 'DCP', AM.ZP0, 5);
def(0xd7, 'DCP', AM.ZPX, 6);
def(0xcf, 'DCP', AM.ABS, 6);
def(0xdf, 'DCP', AM.ABX, 7);
def(0xdb, 'DCP', AM.ABY, 7);
def(0xc3, 'DCP', AM.IZX, 8);
def(0xd3, 'DCP', AM.IZY, 8);

// ISB (ISC)
def(0xe7, 'ISB', AM.ZP0, 5);
def(0xf7, 'ISB', AM.ZPX, 6);
def(0xef, 'ISB', AM.ABS, 6);
def(0xff, 'ISB', AM.ABX, 7);
def(0xfb, 'ISB', AM.ABY, 7);
def(0xe3, 'ISB', AM.IZX, 8);
def(0xf3, 'ISB', AM.IZY, 8);

// SLO
def(0x07, 'SLO', AM.ZP0, 5);
def(0x17, 'SLO', AM.ZPX, 6);
def(0x0f, 'SLO', AM.ABS, 6);
def(0x1f, 'SLO', AM.ABX, 7);
def(0x1b, 'SLO', AM.ABY, 7);
def(0x03, 'SLO', AM.IZX, 8);
def(0x13, 'SLO', AM.IZY, 8);

// RLA
def(0x27, 'RLA', AM.ZP0, 5);
def(0x37, 'RLA', AM.ZPX, 6);
def(0x2f, 'RLA', AM.ABS, 6);
def(0x3f, 'RLA', AM.ABX, 7);
def(0x3b, 'RLA', AM.ABY, 7);
def(0x23, 'RLA', AM.IZX, 8);
def(0x33, 'RLA', AM.IZY, 8);

// SRE
def(0x47, 'SRE', AM.ZP0, 5);
def(0x57, 'SRE', AM.ZPX, 6);
def(0x4f, 'SRE', AM.ABS, 6);
def(0x5f, 'SRE', AM.ABX, 7);
def(0x5b, 'SRE', AM.ABY, 7);
def(0x43, 'SRE', AM.IZX, 8);
def(0x53, 'SRE', AM.IZY, 8);

// RRA
def(0x67, 'RRA', AM.ZP0, 5);
def(0x77, 'RRA', AM.ZPX, 6);
def(0x6f, 'RRA', AM.ABS, 6);
def(0x7f, 'RRA', AM.ABX, 7);
def(0x7b, 'RRA', AM.ABY, 7);
def(0x63, 'RRA', AM.IZX, 8);
def(0x73, 'RRA', AM.IZY, 8);

def(0x0b, 'ANC', AM.IMM, 2);
def(0x2b, 'ANC', AM.IMM, 2);
def(0x4b, 'ALR', AM.IMM, 2);
def(0x6b, 'ARR', AM.IMM, 2);
def(0xcb, 'AXS', AM.IMM, 2);

export class CPU {
  constructor(bus) {
    this.bus = bus;
    this.a = 0;
    this.x = 0;
    this.y = 0;
    this.sp = 0xfd;
    this.pc = 0;
    this.p = FLAG_U | FLAG_I;
    this.cycles = 0;
    this.stallCycles = 0;
    this.nmiPending = false;
    this.irqPending = false;
    this.externalIrq = false;
    this.resolvedAddr = 0;
    this.pageCrossed = false;
  }

  read(addr) {
    return this.bus.cpuRead(addr & 0xffff);
  }

  write(addr, value) {
    this.bus.cpuWrite(addr & 0xffff, value & 0xff);
  }

  read16(addr) {
    const lo = this.read(addr);
    const hi = this.read((addr + 1) & 0xffff);
    return lo | (hi << 8);
  }

  push(value) {
    this.write(0x0100 | this.sp, value & 0xff);
    this.sp = (this.sp - 1) & 0xff;
  }

  pop() {
    this.sp = (this.sp + 1) & 0xff;
    return this.read(0x0100 | this.sp);
  }

  push16(value) {
    this.push((value >> 8) & 0xff);
    this.push(value & 0xff);
  }

  pop16() {
    const lo = this.pop();
    const hi = this.pop();
    return lo | (hi << 8);
  }

  setFlag(flag, cond) {
    if (cond) {
      this.p |= flag;
    } else {
      this.p &= ~flag;
    }
  }

  getFlag(flag) {
    return (this.p & flag) !== 0;
  }

  setZN(value) {
    const v = value & 0xff;
    this.setFlag(FLAG_Z, v === 0);
    this.setFlag(FLAG_N, (v & 0x80) !== 0);
    return v;
  }

  reset() {
    this.a = 0;
    this.x = 0;
    this.y = 0;
    this.sp = 0xfd;
    this.p = FLAG_U | FLAG_I;
    this.pc = this.read16(0xfffc);
    this.cycles = 7;
    this.stallCycles = 0;
    this.nmiPending = false;
    this.irqPending = false;
    this.externalIrq = false;
    this.resolvedAddr = 0;
    this.pageCrossed = false;
  }

  triggerNMI() {
    this.nmiPending = true;
  }

  triggerIRQ() {
    this.irqPending = true;
  }

  handleNMI() {
    this.nmiPending = false;
    this.push16(this.pc);
    this.push((this.p & ~FLAG_B) | FLAG_U);
    this.setFlag(FLAG_I, true);
    this.pc = this.read16(0xfffa);
    this.cycles += 7;
    return 7;
  }

  handleIRQ() {
    this.irqPending = false;
    this.push16(this.pc);
    this.push((this.p & ~FLAG_B) | FLAG_U);
    this.setFlag(FLAG_I, true);
    this.pc = this.read16(0xfffe);
    this.cycles += 7;
    return 7;
  }

  resolveAddress(mode) {
    let addr = 0;
    let pageCrossed = false;
    switch (mode) {
      case AM.IMP:
      case AM.ACC:
        break;
      case AM.IMM:
        addr = this.pc;
        this.pc = (this.pc + 1) & 0xffff;
        break;
      case AM.ZP0:
        addr = this.read(this.pc);
        this.pc = (this.pc + 1) & 0xffff;
        break;
      case AM.ZPX:
        addr = (this.read(this.pc) + this.x) & 0xff;
        this.pc = (this.pc + 1) & 0xffff;
        break;
      case AM.ZPY:
        addr = (this.read(this.pc) + this.y) & 0xff;
        this.pc = (this.pc + 1) & 0xffff;
        break;
      case AM.REL: {
        const offset = this.read(this.pc);
        this.pc = (this.pc + 1) & 0xffff;
        const signed = offset < 0x80 ? offset : offset - 256;
        addr = (this.pc + signed) & 0xffff;
        pageCrossed = (addr & 0xff00) !== (this.pc & 0xff00);
        break;
      }
      case AM.ABS:
        addr = this.read16(this.pc);
        this.pc = (this.pc + 2) & 0xffff;
        break;
      case AM.ABX: {
        const base = this.read16(this.pc);
        this.pc = (this.pc + 2) & 0xffff;
        addr = (base + this.x) & 0xffff;
        pageCrossed = (addr & 0xff00) !== (base & 0xff00);
        break;
      }
      case AM.ABY: {
        const base = this.read16(this.pc);
        this.pc = (this.pc + 2) & 0xffff;
        addr = (base + this.y) & 0xffff;
        pageCrossed = (addr & 0xff00) !== (base & 0xff00);
        break;
      }
      case AM.IND: {
        const ptr = this.read16(this.pc);
        this.pc = (this.pc + 2) & 0xffff;
        // 6502 page boundary bug
        const lo = this.read(ptr);
        const hiAddr = (ptr & 0xff00) | ((ptr + 1) & 0x00ff);
        const hi = this.read(hiAddr);
        addr = lo | (hi << 8);
        break;
      }
      case AM.IZX: {
        const zp = (this.read(this.pc) + this.x) & 0xff;
        this.pc = (this.pc + 1) & 0xffff;
        const lo = this.read(zp);
        const hi = this.read((zp + 1) & 0xff);
        addr = lo | (hi << 8);
        break;
      }
      case AM.IZY: {
        const zp = this.read(this.pc);
        this.pc = (this.pc + 1) & 0xffff;
        const lo = this.read(zp);
        const hi = this.read((zp + 1) & 0xff);
        const base = lo | (hi << 8);
        addr = (base + this.y) & 0xffff;
        pageCrossed = (addr & 0xff00) !== (base & 0xff00);
        break;
      }
    }
    this.resolvedAddr = addr;
    this.pageCrossed = pageCrossed;
  }

  adc(val) {
    const carry = this.getFlag(FLAG_C) ? 1 : 0;
    const sum = this.a + val + carry;
    const res = sum & 0xff;
    this.setFlag(FLAG_C, sum > 0xff);
    this.setFlag(FLAG_V, (~(this.a ^ val) & (this.a ^ res) & 0x80) !== 0);
    this.a = this.setZN(res);
  }

  cmp(reg, val) {
    const diff = reg - val;
    this.setFlag(FLAG_C, reg >= val);
    this.setZN(diff & 0xff);
  }

  step() {
    if (this.stallCycles > 0) {
      this.stallCycles--;
      this.cycles++;
      return 1;
    }

    if (this.nmiPending) {
      return this.handleNMI();
    }
    if ((this.irqPending || this.externalIrq) && !this.getFlag(FLAG_I)) {
      return this.handleIRQ();
    }

    const opcode = this.read(this.pc);
    this.pc = (this.pc + 1) & 0xffff;

    const info = OPCODES[opcode];
    if (!info) {
      // Treat unknown opcode as 2-cycle NOP so weird ROMs don't hard-crash
      this.cycles += 2;
      return 2;
    }

    this.resolveAddress(info.mode);
    const addr = this.resolvedAddr;
    const pageCrossed = this.pageCrossed;
    let extraCycles = info.pageCross && pageCrossed ? 1 : 0;

    switch (info.name) {
      case 'ADC':
        this.adc(this.read(addr));
        break;
      case 'AND':
        this.a = this.setZN(this.a & this.read(addr));
        break;
      case 'ASL':
        if (info.mode === AM.ACC) {
          this.setFlag(FLAG_C, (this.a & 0x80) !== 0);
          this.a = this.setZN((this.a << 1) & 0xff);
        } else {
          const val = this.read(addr);
          this.setFlag(FLAG_C, (val & 0x80) !== 0);
          this.write(addr, this.setZN((val << 1) & 0xff));
        }
        break;
      case 'BCC':
        if (!this.getFlag(FLAG_C)) { extraCycles += 1 + (pageCrossed ? 1 : 0); this.pc = addr; }
        break;
      case 'BCS':
        if (this.getFlag(FLAG_C)) { extraCycles += 1 + (pageCrossed ? 1 : 0); this.pc = addr; }
        break;
      case 'BEQ':
        if (this.getFlag(FLAG_Z)) { extraCycles += 1 + (pageCrossed ? 1 : 0); this.pc = addr; }
        break;
      case 'BMI':
        if (this.getFlag(FLAG_N)) { extraCycles += 1 + (pageCrossed ? 1 : 0); this.pc = addr; }
        break;
      case 'BNE':
        if (!this.getFlag(FLAG_Z)) { extraCycles += 1 + (pageCrossed ? 1 : 0); this.pc = addr; }
        break;
      case 'BPL':
        if (!this.getFlag(FLAG_N)) { extraCycles += 1 + (pageCrossed ? 1 : 0); this.pc = addr; }
        break;
      case 'BVC':
        if (!this.getFlag(FLAG_V)) { extraCycles += 1 + (pageCrossed ? 1 : 0); this.pc = addr; }
        break;
      case 'BVS':
        if (this.getFlag(FLAG_V)) { extraCycles += 1 + (pageCrossed ? 1 : 0); this.pc = addr; }
        break;
      case 'BIT': {
        const val = this.read(addr);
        this.setFlag(FLAG_Z, (this.a & val) === 0);
        this.setFlag(FLAG_V, (val & 0x40) !== 0);
        this.setFlag(FLAG_N, (val & 0x80) !== 0);
        break;
      }
      case 'BRK':
        this.pc = (this.pc + 1) & 0xffff;
        this.push16(this.pc);
        this.push(this.p | FLAG_B | FLAG_U);
        this.setFlag(FLAG_I, true);
        this.pc = this.read16(0xfffe);
        break;
      case 'CLC':
        this.setFlag(FLAG_C, false);
        break;
      case 'CLD':
        this.setFlag(FLAG_D, false);
        break;
      case 'CLI':
        this.setFlag(FLAG_I, false);
        break;
      case 'CLV':
        this.setFlag(FLAG_V, false);
        break;
      case 'SEC':
        this.setFlag(FLAG_C, true);
        break;
      case 'SED':
        this.setFlag(FLAG_D, true);
        break;
      case 'SEI':
        this.setFlag(FLAG_I, true);
        break;
      case 'CMP':
        this.cmp(this.a, this.read(addr));
        break;
      case 'CPX':
        this.cmp(this.x, this.read(addr));
        break;
      case 'CPY':
        this.cmp(this.y, this.read(addr));
        break;
      case 'DEC': {
        const val = (this.read(addr) - 1) & 0xff;
        this.write(addr, this.setZN(val));
        break;
      }
      case 'DEX':
        this.x = this.setZN((this.x - 1) & 0xff);
        break;
      case 'DEY':
        this.y = this.setZN((this.y - 1) & 0xff);
        break;
      case 'EOR':
        this.a = this.setZN(this.a ^ this.read(addr));
        break;
      case 'INC': {
        const val = (this.read(addr) + 1) & 0xff;
        this.write(addr, this.setZN(val));
        break;
      }
      case 'INX':
        this.x = this.setZN((this.x + 1) & 0xff);
        break;
      case 'INY':
        this.y = this.setZN((this.y + 1) & 0xff);
        break;
      case 'JMP':
        this.pc = addr;
        break;
      case 'JSR':
        this.push16((this.pc - 1) & 0xffff);
        this.pc = addr;
        break;
      case 'LDA':
        this.a = this.setZN(this.read(addr));
        break;
      case 'LDX':
        this.x = this.setZN(this.read(addr));
        break;
      case 'LDY':
        this.y = this.setZN(this.read(addr));
        break;
      case 'LSR':
        if (info.mode === AM.ACC) {
          this.setFlag(FLAG_C, (this.a & 0x01) !== 0);
          this.a = this.setZN(this.a >> 1);
        } else {
          const val = this.read(addr);
          this.setFlag(FLAG_C, (val & 0x01) !== 0);
          this.write(addr, this.setZN(val >> 1));
        }
        break;
      case 'NOP':
        break;
      case 'ORA':
        this.a = this.setZN(this.a | this.read(addr));
        break;
      case 'PHA':
        this.push(this.a);
        break;
      case 'PHP':
        this.push(this.p | FLAG_B | FLAG_U);
        break;
      case 'PLA':
        this.a = this.setZN(this.pop());
        break;
      case 'PLP':
        this.p = (this.pop() & ~FLAG_B) | FLAG_U;
        break;
      case 'ROL': {
        const c = this.getFlag(FLAG_C) ? 1 : 0;
        if (info.mode === AM.ACC) {
          this.setFlag(FLAG_C, (this.a & 0x80) !== 0);
          this.a = this.setZN(((this.a << 1) | c) & 0xff);
        } else {
          const val = this.read(addr);
          this.setFlag(FLAG_C, (val & 0x80) !== 0);
          this.write(addr, this.setZN(((val << 1) | c) & 0xff));
        }
        break;
      }
      case 'ROR': {
        const c = this.getFlag(FLAG_C) ? 0x80 : 0;
        if (info.mode === AM.ACC) {
          this.setFlag(FLAG_C, (this.a & 0x01) !== 0);
          this.a = this.setZN((this.a >> 1) | c);
        } else {
          const val = this.read(addr);
          this.setFlag(FLAG_C, (val & 0x01) !== 0);
          this.write(addr, this.setZN((val >> 1) | c));
        }
        break;
      }
      case 'RTI':
        this.p = (this.pop() & ~FLAG_B) | FLAG_U;
        this.pc = this.pop16();
        break;
      case 'RTS':
        this.pc = (this.pop16() + 1) & 0xffff;
        break;
      case 'SBC':
        this.adc(this.read(addr) ^ 0xff);
        break;
      case 'STA':
        this.write(addr, this.a);
        break;
      case 'STX':
        this.write(addr, this.x);
        break;
      case 'STY':
        this.write(addr, this.y);
        break;
      case 'TAX':
        this.x = this.setZN(this.a);
        break;
      case 'TAY':
        this.y = this.setZN(this.a);
        break;
      case 'TSX':
        this.x = this.setZN(this.sp);
        break;
      case 'TXA':
        this.a = this.setZN(this.x);
        break;
      case 'TXS':
        this.sp = this.x;
        break;
      case 'TYA':
        this.a = this.setZN(this.y);
        break;
      // Unofficial opcodes
      case 'LAX': {
        const val = this.setZN(this.read(addr));
        this.a = val;
        this.x = val;
        break;
      }
      case 'SAX':
        this.write(addr, this.a & this.x);
        break;
      case 'DCP': {
        const val = (this.read(addr) - 1) & 0xff;
        this.write(addr, val);
        this.cmp(this.a, val);
        break;
      }
      case 'ISB': {
        const val = (this.read(addr) + 1) & 0xff;
        this.write(addr, val);
        this.adc(val ^ 0xff);
        break;
      }
      case 'SLO': {
        const val = this.read(addr);
        this.setFlag(FLAG_C, (val & 0x80) !== 0);
        const shifted = (val << 1) & 0xff;
        this.write(addr, shifted);
        this.a = this.setZN(this.a | shifted);
        break;
      }
      case 'RLA': {
        const c = this.getFlag(FLAG_C) ? 1 : 0;
        const val = this.read(addr);
        this.setFlag(FLAG_C, (val & 0x80) !== 0);
        const rotated = ((val << 1) | c) & 0xff;
        this.write(addr, rotated);
        this.a = this.setZN(this.a & rotated);
        break;
      }
      case 'SRE': {
        const val = this.read(addr);
        this.setFlag(FLAG_C, (val & 0x01) !== 0);
        const shifted = val >> 1;
        this.write(addr, shifted);
        this.a = this.setZN(this.a ^ shifted);
        break;
      }
      case 'RRA': {
        const c = this.getFlag(FLAG_C) ? 0x80 : 0;
        const val = this.read(addr);
        this.setFlag(FLAG_C, (val & 0x01) !== 0);
        const rotated = (val >> 1) | c;
        this.write(addr, rotated);
        this.adc(rotated);
        break;
      }
      case 'ANC': {
        const val = this.read(addr);
        this.a = this.setZN(this.a & val);
        this.setFlag(FLAG_C, (this.a & 0x80) !== 0);
        break;
      }
      case 'ALR': {
        const val = this.a & this.read(addr);
        this.setFlag(FLAG_C, (val & 0x01) !== 0);
        this.a = this.setZN(val >> 1);
        break;
      }
      case 'ARR': {
        const t = this.a & this.read(addr);
        const c = this.getFlag(FLAG_C) ? 0x80 : 0;
        const res = ((t >> 1) | c) & 0xff;
        this.a = this.setZN(res);
        this.setFlag(FLAG_C, (res & 0x40) !== 0);
        this.setFlag(FLAG_V, (((res >> 6) ^ (res >> 5)) & 1) !== 0);
        break;
      }
      case 'AXS': {
        const val = this.read(addr);
        const ax = this.a & this.x;
        this.setFlag(FLAG_C, ax >= val);
        this.x = this.setZN((ax - val) & 0xff);
        break;
      }
    }

    const total = info.cycles + extraCycles;
    this.cycles += total;
    return total;
  }

  serialize() {
    return {
      a: this.a,
      x: this.x,
      y: this.y,
      sp: this.sp,
      pc: this.pc,
      p: this.p,
      cycles: this.cycles,
      stallCycles: this.stallCycles,
      nmiPending: this.nmiPending,
      irqPending: this.irqPending,
    };
  }

  deserialize(data) {
    this.a = data.a;
    this.x = data.x;
    this.y = data.y;
    this.sp = data.sp;
    this.pc = data.pc;
    this.p = data.p;
    this.cycles = data.cycles;
    this.stallCycles = data.stallCycles;
    this.nmiPending = data.nmiPending;
    this.irqPending = data.irqPending;
  }
}
