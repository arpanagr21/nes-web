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
