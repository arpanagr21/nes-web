/**
 * Ricoh 2A03 APU (Audio Processing Unit)
 * Channels: Pulse 1, Pulse 2, Triangle, Noise, DMC
 */

const LENGTH_TABLE = [
  10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14,
  12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30,
];

const DUTY_TABLE = [
  [0, 1, 0, 0, 0, 0, 0, 0], // 12.5%
  [0, 1, 1, 0, 0, 0, 0, 0], // 25%
  [0, 1, 1, 1, 1, 0, 0, 0], // 50%
  [1, 0, 0, 1, 1, 1, 1, 1], // 25% negated
];

const TRIANGLE_TABLE = [
  15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
];

const NOISE_PERIOD_TABLE = [
  4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068,
];

const DMC_RATE_TABLE = [
  428, 380, 340, 320, 286, 254, 226, 214, 190, 160, 142, 128, 106, 84, 72, 54,
];

const CPU_FREQ = 1789773;

class Envelope {
  constructor() {
    this.start = false;
    this.loop = false;
    this.constant = false;
    this.volume = 0;
    this.divider = 0;
    this.decay = 0;
  }

  clock() {
    if (this.start) {
      this.start = false;
      this.decay = 15;
      this.divider = this.volume;
    } else if (this.divider === 0) {
      this.divider = this.volume;
      if (this.decay > 0) {
        this.decay--;
      } else if (this.loop) {
        this.decay = 15;
      }
    } else {
      this.divider--;
    }
  }

  output() {
    return this.constant ? this.volume : this.decay;
  }
}

class PulseChannel {
  constructor(isChannel1) {
    this.isChannel1 = isChannel1;
    this.enabled = false;
    this.duty = 0;
    this.dutyPos = 0;
    this.timerPeriod = 0;
    this.timer = 0;
    this.lengthCounter = 0;
    this.lengthHalt = false;
    this.envelope = new Envelope();

    // Sweep
    this.sweepEnabled = false;
    this.sweepPeriod = 0;
    this.sweepNegate = false;
    this.sweepShift = 0;
    this.sweepReload = false;
    this.sweepDivider = 0;
  }

  targetPeriod() {
    const delta = this.timerPeriod >> this.sweepShift;
    if (this.sweepNegate) {
      return this.timerPeriod - delta - (this.isChannel1 ? 1 : 0);
    }
    return this.timerPeriod + delta;
  }

  isMuted() {
    return this.timerPeriod < 8 || this.targetPeriod() > 0x7ff;
  }

  clockTimer() {
    if (this.timer === 0) {
      this.timer = this.timerPeriod;
      this.dutyPos = (this.dutyPos + 1) & 7;
    } else {
      this.timer--;
    }
  }

  clockLength() {
    if (!this.lengthHalt && this.lengthCounter > 0) {
      this.lengthCounter--;
    }
  }

  clockSweep() {
    const target = this.targetPeriod();
    if (this.sweepDivider === 0 && this.sweepEnabled && !this.isMuted() && this.sweepShift > 0) {
      this.timerPeriod = target;
    }
    if (this.sweepDivider === 0 || this.sweepReload) {
      this.sweepDivider = this.sweepPeriod;
      this.sweepReload = false;
    } else {
      this.sweepDivider--;
    }
  }

  output() {
    if (!this.enabled || this.lengthCounter === 0 || this.isMuted()) return 0;
    if (DUTY_TABLE[this.duty][this.dutyPos] === 0) return 0;
    return this.envelope.output();
  }
}

class TriangleChannel {
  constructor() {
    this.enabled = false;
    this.controlFlag = false;
    this.linearReloadValue = 0;
    this.linearCounter = 0;
    this.linearReloadFlag = false;
    this.timerPeriod = 0;
    this.timer = 0;
    this.seqPos = 0;
    this.lengthCounter = 0;
  }

  clockTimer() {
    if (this.timer === 0) {
      this.timer = this.timerPeriod;
      if (this.lengthCounter > 0 && this.linearCounter > 0 && this.timerPeriod >= 2) {
        this.seqPos = (this.seqPos + 1) & 31;
      }
    } else {
      this.timer--;
    }
  }

  clockLinear() {
    if (this.linearReloadFlag) {
      this.linearCounter = this.linearReloadValue;
    } else if (this.linearCounter > 0) {
      this.linearCounter--;
    }
    if (!this.controlFlag) {
      this.linearReloadFlag = false;
    }
  }

  clockLength() {
    if (!this.controlFlag && this.lengthCounter > 0) {
      this.lengthCounter--;
    }
  }

  output() {
    if (!this.enabled || this.lengthCounter === 0 || this.linearCounter === 0) return 0;
    return TRIANGLE_TABLE[this.seqPos];
  }
}

class NoiseChannel {
  constructor() {
    this.enabled = false;
    this.lengthHalt = false;
    this.mode = false;
    this.timerPeriod = NOISE_PERIOD_TABLE[0];
    this.timer = 0;
    this.shiftReg = 1;
    this.lengthCounter = 0;
    this.envelope = new Envelope();
  }

  clockTimer() {
    if (this.timer === 0) {
      this.timer = this.timerPeriod;
      const bit = this.mode ? 6 : 1;
      const feedback = (this.shiftReg & 1) ^ ((this.shiftReg >> bit) & 1);
      this.shiftReg = (this.shiftReg >> 1) | (feedback << 14);
    } else {
      this.timer--;
    }
  }

  clockLength() {
    if (!this.lengthHalt && this.lengthCounter > 0) {
      this.lengthCounter--;
    }
  }

  output() {
    if (!this.enabled || this.lengthCounter === 0 || (this.shiftReg & 1) !== 0) return 0;
    return this.envelope.output();
  }
}

class DMCChannel {
  constructor(apu) {
    this.apu = apu;
    this.enabled = false;
    this.irqEnabled = false;
    this.loop = false;
    this.rate = DMC_RATE_TABLE[0];
    this.timer = 0;
    this.outputLevel = 0;
    this.sampleAddr = 0xc000;
    this.sampleLen = 1;
    this.currentAddr = 0xc000;
    this.bytesRemaining = 0;
    this.sampleBuffer = 0;
    this.hasSampleBuffer = false;
    this.shiftReg = 0;
    this.bitsRemaining = 8;
    this.silence = true;
    this.irqFlag = false;
  }

  restart() {
    this.currentAddr = this.sampleAddr;
    this.bytesRemaining = this.sampleLen;
  }

  fillBuffer() {
    if (!this.hasSampleBuffer && this.bytesRemaining > 0 && this.apu.readMemory) {
      this.sampleBuffer = this.apu.readMemory(this.currentAddr);
      this.hasSampleBuffer = true;
      this.currentAddr = this.currentAddr === 0xffff ? 0x8000 : (this.currentAddr + 1);
      this.bytesRemaining--;
      if (this.bytesRemaining === 0) {
        if (this.loop) {
          this.restart();
        } else if (this.irqEnabled) {
          this.irqFlag = true;
          if (this.apu.onIrq) this.apu.onIrq();
        }
      }
    }
  }

  clockTimer() {
    this.fillBuffer();
    if (this.timer === 0) {
      this.timer = this.rate;
      if (!this.silence) {
        if (this.shiftReg & 1) {
          if (this.outputLevel <= 125) this.outputLevel += 2;
        } else {
          if (this.outputLevel >= 2) this.outputLevel -= 2;
        }
        this.shiftReg >>= 1;
      }
      this.bitsRemaining--;
      if (this.bitsRemaining === 0) {
        this.bitsRemaining = 8;
        if (!this.hasSampleBuffer) {
          this.silence = true;
        } else {
          this.silence = false;
          this.shiftReg = this.sampleBuffer;
          this.hasSampleBuffer = false;
          this.fillBuffer();
        }
      }
    } else {
      this.timer--;
    }
  }

  output() {
    return this.outputLevel;
  }
}

export class APU {
  constructor() {
    this.pulse1 = new PulseChannel(true);
    this.pulse2 = new PulseChannel(false);
    this.triangle = new TriangleChannel();
    this.noise = new NoiseChannel();
    this.dmc = new DMCChannel(this);

    this.onIrq = null;
    this.readMemory = null;

    this.cycle = 0;
    this.frameMode5 = false;
    this.irqInhibit = false;
    this.frameIrq = false;

    this.sampleRate = 44100;
    this.sampleAccumulator = 0;
    this.samples = [];
    this.audioEnabled = true;

    // Simple DC blocker & smoothing filter state
    this.prevIn = 0;
    this.prevOut = 0;
    this.lpState = 0;
  }

  setSampleRate(rate) {
    if (rate > 8000 && rate <= 96000) {
      this.sampleRate = rate;
    }
  }

  isIrqAsserted() {
    return this.frameIrq || this.dmc.irqFlag;
  }

  reset() {
    this.pulse1 = new PulseChannel(true);
    this.pulse2 = new PulseChannel(false);
    this.triangle = new TriangleChannel();
    this.noise = new NoiseChannel();
    this.dmc = new DMCChannel(this);
    this.cycle = 0;
    this.frameMode5 = false;
    this.irqInhibit = false;
    this.frameIrq = false;
    this.sampleAccumulator = 0;
    this.samples = [];
    this.prevIn = 0;
    this.prevOut = 0;
    this.lpState = 0;
  }

  cpuRead(addr) {
    if (addr === 0x4015) {
      let status = 0;
      if (this.pulse1.lengthCounter > 0) status |= 0x01;
      if (this.pulse2.lengthCounter > 0) status |= 0x02;
      if (this.triangle.lengthCounter > 0) status |= 0x04;
      if (this.noise.lengthCounter > 0) status |= 0x08;
      if (this.dmc.bytesRemaining > 0) status |= 0x10;
      if (this.frameIrq) status |= 0x40;
      if (this.dmc.irqFlag) status |= 0x80;
      this.frameIrq = false;
      return status;
    }
    return 0;
  }

  cpuWrite(addr, value) {
    const val = value & 0xff;
    switch (addr) {
      // Pulse 1
      case 0x4000:
        this.pulse1.duty = (val >> 6) & 0x03;
        this.pulse1.lengthHalt = (val & 0x20) !== 0;
        this.pulse1.envelope.loop = this.pulse1.lengthHalt;
        this.pulse1.envelope.constant = (val & 0x10) !== 0;
        this.pulse1.envelope.volume = val & 0x0f;
        break;
      case 0x4001:
        this.pulse1.sweepEnabled = (val & 0x80) !== 0;
        this.pulse1.sweepPeriod = (val >> 4) & 0x07;
        this.pulse1.sweepNegate = (val & 0x08) !== 0;
        this.pulse1.sweepShift = val & 0x07;
        this.pulse1.sweepReload = true;
        break;
      case 0x4002:
        this.pulse1.timerPeriod = (this.pulse1.timerPeriod & 0x700) | val;
        break;
      case 0x4003:
        this.pulse1.timerPeriod = (this.pulse1.timerPeriod & 0x0ff) | ((val & 0x07) << 8);
        if (this.pulse1.enabled) {
          this.pulse1.lengthCounter = LENGTH_TABLE[val >> 3];
        }
        this.pulse1.dutyPos = 0;
        this.pulse1.envelope.start = true;
        break;

      // Pulse 2
      case 0x4004:
        this.pulse2.duty = (val >> 6) & 0x03;
        this.pulse2.lengthHalt = (val & 0x20) !== 0;
        this.pulse2.envelope.loop = this.pulse2.lengthHalt;
        this.pulse2.envelope.constant = (val & 0x10) !== 0;
        this.pulse2.envelope.volume = val & 0x0f;
        break;
      case 0x4005:
        this.pulse2.sweepEnabled = (val & 0x80) !== 0;
        this.pulse2.sweepPeriod = (val >> 4) & 0x07;
        this.pulse2.sweepNegate = (val & 0x08) !== 0;
        this.pulse2.sweepShift = val & 0x07;
        this.pulse2.sweepReload = true;
        break;
      case 0x4006:
        this.pulse2.timerPeriod = (this.pulse2.timerPeriod & 0x700) | val;
        break;
      case 0x4007:
        this.pulse2.timerPeriod = (this.pulse2.timerPeriod & 0x0ff) | ((val & 0x07) << 8);
        if (this.pulse2.enabled) {
          this.pulse2.lengthCounter = LENGTH_TABLE[val >> 3];
        }
        this.pulse2.dutyPos = 0;
        this.pulse2.envelope.start = true;
        break;

      // Triangle
      case 0x4008:
        this.triangle.controlFlag = (val & 0x80) !== 0;
        this.triangle.linearReloadValue = val & 0x7f;
        break;
      case 0x400a:
        this.triangle.timerPeriod = (this.triangle.timerPeriod & 0x700) | val;
        break;
      case 0x400b:
        this.triangle.timerPeriod = (this.triangle.timerPeriod & 0x0ff) | ((val & 0x07) << 8);
        if (this.triangle.enabled) {
          this.triangle.lengthCounter = LENGTH_TABLE[val >> 3];
        }
        this.triangle.linearReloadFlag = true;
        break;

      // Noise
      case 0x400c:
        this.noise.lengthHalt = (val & 0x20) !== 0;
        this.noise.envelope.loop = this.noise.lengthHalt;
        this.noise.envelope.constant = (val & 0x10) !== 0;
        this.noise.envelope.volume = val & 0x0f;
        break;
      case 0x400e:
        this.noise.mode = (val & 0x80) !== 0;
        this.noise.timerPeriod = NOISE_PERIOD_TABLE[val & 0x0f];
        break;
      case 0x400f:
        if (this.noise.enabled) {
          this.noise.lengthCounter = LENGTH_TABLE[val >> 3];
        }
        this.noise.envelope.start = true;
        break;

      // DMC
      case 0x4010:
        this.dmc.irqEnabled = (val & 0x80) !== 0;
        if (!this.dmc.irqEnabled) this.dmc.irqFlag = false;
        this.dmc.loop = (val & 0x40) !== 0;
        this.dmc.rate = DMC_RATE_TABLE[val & 0x0f];
        break;
      case 0x4011:
        this.dmc.outputLevel = val & 0x7f;
        break;
      case 0x4012:
        this.dmc.sampleAddr = 0xc000 + (val << 6);
        break;
      case 0x4013:
        this.dmc.sampleLen = (val << 4) + 1;
        break;

      // Status
      case 0x4015:
        this.pulse1.enabled = (val & 0x01) !== 0;
        if (!this.pulse1.enabled) this.pulse1.lengthCounter = 0;
        this.pulse2.enabled = (val & 0x02) !== 0;
        if (!this.pulse2.enabled) this.pulse2.lengthCounter = 0;
        this.triangle.enabled = (val & 0x04) !== 0;
        if (!this.triangle.enabled) this.triangle.lengthCounter = 0;
        this.noise.enabled = (val & 0x08) !== 0;
        if (!this.noise.enabled) this.noise.lengthCounter = 0;

        this.dmc.enabled = (val & 0x10) !== 0;
        this.dmc.irqFlag = false;
        if (!this.dmc.enabled) {
          this.dmc.bytesRemaining = 0;
        } else if (this.dmc.bytesRemaining === 0) {
          this.dmc.restart();
        }
        break;

      // Frame Counter
      case 0x4017:
        this.frameMode5 = (val & 0x80) !== 0;
        this.irqInhibit = (val & 0x40) !== 0;
        if (this.irqInhibit) this.frameIrq = false;
        this.cycle = 0;
        if (this.frameMode5) {
          this.clockQuarterFrame();
          this.clockHalfFrame();
        }
        break;
    }
  }

  clockQuarterFrame() {
    this.pulse1.envelope.clock();
    this.pulse2.envelope.clock();
    this.triangle.clockLinear();
    this.noise.envelope.clock();
  }

  clockHalfFrame() {
    this.pulse1.clockLength();
    this.pulse1.clockSweep();
    this.pulse2.clockLength();
    this.pulse2.clockSweep();
    this.triangle.clockLength();
    this.noise.clockLength();
  }

  mix() {
    const p1 = this.pulse1.output();
    const p2 = this.pulse2.output();
    const tri = this.triangle.output();
    const noi = this.noise.output();
    const dmc = this.dmc.output();

    const pulseSum = p1 + p2;
    const pulseOut = pulseSum === 0 ? 0 : 95.88 / (8128.0 / pulseSum + 100.0);
    const tndDenom = tri / 8227.0 + noi / 12241.0 + dmc / 22638.0;
    const tndOut = tndDenom === 0 ? 0 : 159.79 / (1.0 / tndDenom + 100.0);

    const raw = pulseOut + tndOut;

    // Gentle high-pass DC blocker + low-pass smoothing
    const hp = raw - this.prevIn + 0.996 * this.prevOut;
    this.prevIn = raw;
    this.prevOut = hp;
    this.lpState += 0.65 * (hp - this.lpState);
    return Math.max(-0.95, Math.min(0.95, this.lpState));
  }

  step() {
    // Triangle clocks at CPU speed; Pulse/Noise/DMC clock every 2 CPU cycles
    this.triangle.clockTimer();
    if ((this.cycle & 1) === 0) {
      this.pulse1.clockTimer();
      this.pulse2.clockTimer();
      this.noise.clockTimer();
      this.dmc.clockTimer();
    }

    // Frame counter (~240 Hz quarter-frames)
    const c = this.cycle;
    if (!this.frameMode5) {
      if (c === 7457 || c === 22371) {
        this.clockQuarterFrame();
      } else if (c === 14913) {
        this.clockQuarterFrame();
        this.clockHalfFrame();
      } else if (c === 29829) {
        this.clockQuarterFrame();
        this.clockHalfFrame();
        if (!this.irqInhibit) {
          this.frameIrq = true;
          if (this.onIrq) this.onIrq();
        }
        this.cycle = 0;
      }
    } else {
      if (c === 7457 || c === 22371) {
        this.clockQuarterFrame();
      } else if (c === 14913 || c === 37281) {
        this.clockQuarterFrame();
        this.clockHalfFrame();
        if (c === 37281) this.cycle = 0;
      }
    }

    this.cycle++;

    // Sample emission (always advance filter state so headless rollback stays bit-identical)
    this.sampleAccumulator += this.sampleRate;
    if (this.sampleAccumulator >= CPU_FREQ) {
      this.sampleAccumulator -= CPU_FREQ;
      const sample = this.mix();
      if (this.audioEnabled && this.samples.length < 8192) {
        this.samples.push(sample);
      }
    }
  }

  consumeSamples() {
    if (this.samples.length === 0) return new Float32Array(0);
    const out = new Float32Array(this.samples);
    this.samples.length = 0;
    return out;
  }

  serialize() {
    return {
      cycle: this.cycle,
      frameMode5: this.frameMode5,
      irqInhibit: this.irqInhibit,
      frameIrq: this.frameIrq,
      pulse1: { ...this.pulse1, envelope: { ...this.pulse1.envelope } },
      pulse2: { ...this.pulse2, envelope: { ...this.pulse2.envelope } },
      triangle: { ...this.triangle },
      noise: { ...this.noise, envelope: { ...this.noise.envelope } },
      dmc: {
        enabled: this.dmc.enabled,
        irqEnabled: this.dmc.irqEnabled,
        loop: this.dmc.loop,
        rate: this.dmc.rate,
        timer: this.dmc.timer,
        outputLevel: this.dmc.outputLevel,
        sampleAddr: this.dmc.sampleAddr,
        sampleLen: this.dmc.sampleLen,
        currentAddr: this.dmc.currentAddr,
        bytesRemaining: this.dmc.bytesRemaining,
        sampleBuffer: this.dmc.sampleBuffer,
        hasSampleBuffer: this.dmc.hasSampleBuffer,
        shiftReg: this.dmc.shiftReg,
        bitsRemaining: this.dmc.bitsRemaining,
        silence: this.dmc.silence,
        irqFlag: this.dmc.irqFlag,
      },
    };
  }

  deserialize(data) {
    this.cycle = data.cycle;
    this.frameMode5 = data.frameMode5;
    this.irqInhibit = data.irqInhibit;
    this.frameIrq = data.frameIrq;
    Object.assign(this.pulse1, data.pulse1, { envelope: Object.assign(new Envelope(), data.pulse1.envelope) });
    Object.assign(this.pulse2, data.pulse2, { envelope: Object.assign(new Envelope(), data.pulse2.envelope) });
    Object.assign(this.triangle, data.triangle);
    Object.assign(this.noise, data.noise, { envelope: Object.assign(new Envelope(), data.noise.envelope) });
    Object.assign(this.dmc, data.dmc);
    this.samples.length = 0;
  }
}
