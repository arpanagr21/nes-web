class NesAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufferSize = 16384;
    this.ring = new Float32Array(this.bufferSize);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.count = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg && msg.type === 'samples' && msg.data) {
        const samples = msg.data;
        for (let i = 0; i < samples.length; i++) {
          if (this.count >= this.bufferSize) {
            // Drop oldest sample on overflow to keep latency bounded
            this.readIdx = (this.readIdx + 1) % this.bufferSize;
            this.count--;
          }
          this.ring[this.writeIdx] = samples[i];
          this.writeIdx = (this.writeIdx + 1) % this.bufferSize;
          this.count++;
        }
      } else if (msg && msg.type === 'clear') {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.count = 0;
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const left = output[0];
    const right = output[1];

    for (let i = 0; i < left.length; i++) {
      let sample = 0;
      if (this.count > 0) {
        sample = this.ring[this.readIdx];
        this.readIdx = (this.readIdx + 1) % this.bufferSize;
        this.count--;
      }
      left[i] = sample;
      if (right) right[i] = sample;
    }
    return true;
  }
}

registerProcessor('nes-audio-processor', NesAudioProcessor);
