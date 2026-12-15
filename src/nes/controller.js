export const Button = {
  A: 0,
  B: 1,
  SELECT: 2,
  START: 3,
  UP: 4,
  DOWN: 5,
  LEFT: 6,
  RIGHT: 7,
};

export class Controller {
  constructor() {
    this.state = 0;
    this.shiftReg = 0;
    this.strobe = false;
  }

  setButton(buttonIndex, pressed) {
    if (pressed) {
      this.state |= (1 << buttonIndex);
    } else {
      this.state &= ~(1 << buttonIndex);
    }
    if (this.strobe) {
      this.shiftReg = this.state;
    }
  }

  setMask(mask) {
    this.state = mask & 0xff;
    if (this.strobe) {
      this.shiftReg = this.state;
    }
  }

  write(value) {
    const newStrobe = (value & 1) !== 0;
    if (this.strobe && !newStrobe) {
      this.shiftReg = this.state;
    }
    this.strobe = newStrobe;
    if (this.strobe) {
      this.shiftReg = this.state;
    }
  }

  read() {
    if (this.strobe) {
      return this.state & 1;
    }
    const bit = this.shiftReg & 1;
    this.shiftReg = (this.shiftReg >> 1) | 0x80;
    return bit;
  }
}

/**
 * Multiplexed NES Port supporting both Standard 2-Player and NES Four Score (4-Player).
 * In Four Score mode:
 * - Port 1 ($4016): P1 (bits 0..7) -> P3 (bits 8..15) -> Signature 0x10 (bits 16..23)
 * - Port 2 ($4017): P2 (bits 0..7) -> P4 (bits 8..15) -> Signature 0x20 (bits 16..23)
 */
export class FourScorePort {
  constructor(primary, secondary, signature) {
    this.primary = primary;
    this.secondary = secondary;
    this.signature = signature;
    this.fourScore = false;
    this.strobe = false;
    this.readIndex = 0;
    this.latchedPrimary = 0;
    this.latchedSecondary = 0;
  }

  write(value) {
    const newStrobe = (value & 1) !== 0;
    if (this.strobe && !newStrobe) {
      this.readIndex = 0;
      this.latchedPrimary = this.primary.state;
      this.latchedSecondary = this.secondary.state;
    }
    this.strobe = newStrobe;
    if (this.strobe) {
      this.readIndex = 0;
      this.latchedPrimary = this.primary.state;
      this.latchedSecondary = this.secondary.state;
    }
    this.primary.write(value);
    this.secondary.write(value);
  }

  read() {
    if (!this.fourScore) {
      return this.primary.read();
    }
    if (this.strobe) {
      return this.primary.state & 1;
    }
    const idx = this.readIndex;
    this.readIndex++;
    if (idx < 8) {
      return (this.latchedPrimary >> idx) & 1;
    }
    if (idx < 16) {
      return (this.latchedSecondary >> (idx - 8)) & 1;
    }
    if (idx < 24) {
      return (this.signature >> (23 - idx)) & 1;
    }
    return 1;
  }
}
