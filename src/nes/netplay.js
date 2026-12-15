import { BINARY_STATE_MAX_BYTES } from './nes.js';

export const NET_MSG = {
  INPUT: 0x01,
  HASH: 0x02,
  STATE_SYNC: 0x03,
  ROOM_INFO: 0x04,
  PING: 0x05,
  PONG: 0x06,
  FOUR_SCORE: 0x07,
  RESET: 0x08,
  RESYNC_REQ: 0x09,
};

const RING_SIZE = 16;

/**
 * Zero-GC deterministic rollback netplay engine for 2..4 players.
 * Exchanges 7-byte binary controller inputs over WebSocket.
 */
export class NetplayClient {
  constructor(nes, callbacks = {}) {
    this.nes = nes;
    this.onStatus = callbacks.onStatus || (() => {});
    this.onRoomInfo = callbacks.onRoomInfo || (() => {});
    this.onError = callbacks.onError || (() => {});
    this.onReset = callbacks.onReset || (() => {});

    this.ws = null;
    this.connected = false;
    this.mySlot = 0;
    this.playerMask = 1;
    this.fourScore = false;
    this.inputDelay = 2;
    this.frame = 0;
    this.rttMs = 0;
    this.rollbackCount = 0;

    // Pre-allocated ring buffer (zero GC during 60fps play)
    this.stateRing = Array.from({ length: RING_SIZE }, () => new Uint8Array(BINARY_STATE_MAX_BYTES));
    this.stateLen = new Int32Array(RING_SIZE);
    this.stateFrame = new Int32Array(RING_SIZE).fill(-1);

    // 256-frame circular input buffers per player (P1..P4)
    this.inputs = [
      new Uint8Array(256),
      new Uint8Array(256),
      new Uint8Array(256),
      new Uint8Array(256),
    ];
    this.confirmedFrame = new Int32Array(4).fill(-1);
    this.rollbackToFrame = null;

    // Reusable binary packet buffers
    this.inputPkt = new Uint8Array(7);
    this.inputDv = new DataView(this.inputPkt.buffer);
    this.pingPkt = new Uint8Array(9);
    this.pingDv = new DataView(this.pingPkt.buffer);
    this.hashPkt = new Uint8Array(9);
    this.hashDv = new DataView(this.hashPkt.buffer);
    this.syncBuf = new Uint8Array(5 + BINARY_STATE_MAX_BYTES);
    this.syncDv = new DataView(this.syncBuf.buffer);

    this.pingTimer = null;
  }

  resetSyncState(startFrame = 0) {
    this.frame = startFrame;
    this.stateFrame.fill(-1);
    this.rollbackToFrame = null;
    for (let s = 0; s < 4; s++) {
      this.inputs[s].fill(0);
      this.confirmedFrame[s] = -1;
    }
  }

  connect({ wsUrl }) {
    this.disconnect();
    this.resetSyncState(0);

    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      this.connected = true;
      this.onStatus('connected');
      this.sendPing();
      this.pingTimer = setInterval(() => this.sendPing(), 2500);
    };

    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      this.handlePacket(new Uint8Array(ev.data));
    };

    ws.onerror = () => {
      this.onError('WebSocket connection error');
    };

    ws.onclose = (ev) => {
      const wasConnected = this.connected;
      this.cleanup();
      if (wasConnected || ev.code !== 1000) {
        this.onStatus('disconnected');
      }
    };
  }

  disconnect() {
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close(1000, 'bye');
      } catch {
        // ignore
      }
    }
    this.cleanup();
    this.onStatus('disconnected');
  }

  cleanup() {
    this.connected = false;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  sendBytes(bytes) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(bytes);
    }
  }

  sendPing() {
    this.pingPkt[0] = NET_MSG.PING;
    this.pingDv.setFloat64(1, performance.now(), true);
    this.sendBytes(this.pingPkt);
  }

  sendFourScore(enabled) {
    if (this.mySlot !== 0) return;
    this.sendBytes(new Uint8Array([NET_MSG.FOUR_SCORE, enabled ? 1 : 0]));
  }

  sendReset() {
    if (this.mySlot !== 0) return;
    this.resetSyncState(0);
    this.sendBytes(new Uint8Array([NET_MSG.RESET]));
  }

  sendStateSync() {
    if (this.mySlot !== 0 || !this.nes.cartridge) return;
    const len = this.nes.saveBinaryState(this.syncBuf.subarray(5));
    this.syncBuf[0] = NET_MSG.STATE_SYNC;
    this.syncDv.setUint32(1, this.frame >>> 0, true);
    this.sendBytes(this.syncBuf.subarray(0, 5 + len));
  }

  handlePacket(pkt) {
    if (pkt.length === 0) return;
    const type = pkt[0];
    const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);

    switch (type) {
      case NET_MSG.ROOM_INFO: {
        if (pkt.length < 4) return;
        this.mySlot = pkt[1];
        this.playerMask = pkt[2];
        this.fourScore = pkt[3] !== 0;
        this.nes.setFourScore(this.fourScore);
        this.onRoomInfo({
          mySlot: this.mySlot,
          playerMask: this.playerMask,
          fourScore: this.fourScore,
        });
        break;
      }

      case NET_MSG.PONG: {
        if (pkt.length !== 9) return;
        const sentAt = dv.getFloat64(1, true);
        this.rttMs = Math.max(1, Math.round(performance.now() - sentAt));
        break;
      }

      case NET_MSG.INPUT: {
        if (pkt.length !== 7) return;
        const slot = pkt[1];
        const frame = dv.getUint32(2, true);
        const mask = pkt[6];
        this.onRemoteInput(slot, frame, mask);
        break;
      }

      case NET_MSG.RESYNC_REQ: {
        if (this.mySlot === 0) {
          this.sendStateSync();
        }
        break;
      }

      case NET_MSG.STATE_SYNC: {
        if (this.mySlot === 0 || pkt.length < 6) return;
        const hostFrame = dv.getUint32(1, true);
        this.nes.loadBinaryState(pkt.subarray(5));
        this.resetSyncState(hostFrame);
        this.onStatus('synced');
        break;
      }

      case NET_MSG.HASH: {
        if (this.mySlot === 0 || pkt.length !== 9) return;
        const hostFrame = dv.getUint32(1, true);
        const hostHash = dv.getUint32(5, true);
        if (hostFrame === this.frame && this.nes.stateHash() !== hostHash) {
          this.sendBytes(new Uint8Array([NET_MSG.RESYNC_REQ]));
        }
        break;
      }

      case NET_MSG.RESET: {
        if (this.mySlot === 0) return;
        this.nes.reset(false);
        this.resetSyncState(0);
        this.onReset();
        break;
      }
    }
  }

  onRemoteInput(slot, frame, mask) {
    if (slot === this.mySlot || slot >= 4) return;
    if (frame <= this.confirmedFrame[slot]) return;

    // Fill any unconfirmed intermediate frames with last known value so predictions stay contiguous
    const last = this.confirmedFrame[slot] >= 0 ? this.inputs[slot][this.confirmedFrame[slot] & 255] : 0;
    for (let f = this.confirmedFrame[slot] + 1; f < frame; f++) {
      if (f >= this.frame) {
        this.inputs[slot][f & 255] = last;
      }
    }

    if (frame < this.frame && this.inputs[slot][frame & 255] !== mask) {
      this.inputs[slot][frame & 255] = mask;
      if (this.rollbackToFrame === null || frame < this.rollbackToFrame) {
        this.rollbackToFrame = frame;
      }
    } else {
      this.inputs[slot][frame & 255] = mask;
    }
    this.confirmedFrame[slot] = frame;
  }

  applyInputsForFrame(f) {
    for (let s = 0; s < 4; s++) {
      if ((this.playerMask & (1 << s)) === 0) {
        this.nes.setControllerMask(s + 1, 0);
        continue;
      }
      let mask;
      if (f <= this.confirmedFrame[s]) {
        mask = this.inputs[s][f & 255];
      } else {
        mask = this.confirmedFrame[s] >= 0 ? this.inputs[s][this.confirmedFrame[s] & 255] : 0;
        this.inputs[s][f & 255] = mask;
      }
      this.nes.setControllerMask(s + 1, mask);
    }
  }

  stepFrame(localMask) {
    if (!this.nes.cartridge) return;

    // 1. Record & send local input at (frame + inputDelay)
    const targetFrame = this.frame + this.inputDelay;
    this.inputs[this.mySlot][targetFrame & 255] = localMask & 0xff;
    this.confirmedFrame[this.mySlot] = targetFrame;

    this.inputPkt[0] = NET_MSG.INPUT;
    this.inputPkt[1] = this.mySlot;
    this.inputDv.setUint32(2, targetFrame >>> 0, true);
    this.inputPkt[6] = localMask & 0xff;
    this.sendBytes(this.inputPkt);

    // 2. Rollback & headless catch-up if any remote input mispredicted
    if (this.rollbackToFrame !== null && this.rollbackToFrame < this.frame) {
      const rb = this.rollbackToFrame;
      this.rollbackToFrame = null;
      const slotIdx = rb & (RING_SIZE - 1);
      if (this.frame - rb < RING_SIZE && this.stateFrame[slotIdx] === rb) {
        this.nes.loadBinaryState(this.stateRing[slotIdx].subarray(0, this.stateLen[slotIdx]));
        for (let f = rb; f < this.frame; f++) {
          const idx = f & (RING_SIZE - 1);
          this.stateLen[idx] = this.nes.saveBinaryState(this.stateRing[idx]);
          this.stateFrame[idx] = f;
          this.applyInputsForFrame(f);
          this.nes.stepFrame(false); // Headless fast-forward
        }
        this.rollbackCount++;
      }
    }

    // 3. Snapshot current frame into ring buffer & advance 1 rendered frame
    const curIdx = this.frame & (RING_SIZE - 1);
    this.stateLen[curIdx] = this.nes.saveBinaryState(this.stateRing[curIdx]);
    this.stateFrame[curIdx] = this.frame;

    this.applyInputsForFrame(this.frame);
    this.nes.stepFrame(true);
    this.frame++;

    // 4. Periodic state hash check from Host
    if (this.mySlot === 0 && (this.frame % 120) === 0) {
      this.hashPkt[0] = NET_MSG.HASH;
      this.hashDv.setUint32(1, this.frame >>> 0, true);
      this.hashDv.setUint32(5, this.nes.stateHash() >>> 0, true);
      this.sendBytes(this.hashPkt);
    }
  }
}
