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
  CHECKPOINT: 0x0a,
  SIGNAL: 0x0b,
};

const RING_SIZE = 64;

function makePlayerKey() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Zero-GC deterministic rollback netplay engine for 2..4 players.
 * Supports automatic reconnect, slot reclamation, host authority migration, and server checkpoints.
 */
export class NetplayClient {
  constructor(nes, callbacks = {}) {
    this.nes = nes;
    this.onStatus = callbacks.onStatus || (() => {});
    this.onRoomInfo = callbacks.onRoomInfo || (() => {});
    this.onError = callbacks.onError || (() => {});
    this.onReset = callbacks.onReset || (() => {});

    this.ws = null;
    this.wsUrl = '';
    this.manualDisconnect = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.playerKey = makePlayerKey();

    this.connected = false;
    this.roomJoined = false;
    this.mySlot = 0;
    this.authoritySlot = 0;
    this.playerMask = 1;
    this.fourScore = false;
    this.inputDelay = 0;
    this.frame = 0;
    this.rttMs = 0;
    this.rollbackCount = 0;
    this.lastHeardAt = new Float64Array(4);
    this.lastResyncReqAt = 0;
    this.lastResyncSentAt = 0;
    this.needsSyncOnJoin = false;
    this.peers = new Map();
    this.textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
    this.textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

    // Pre-allocated ring buffer (zero GC during 60fps play)
    this.stateRing = Array.from({ length: RING_SIZE }, () => new Uint8Array(BINARY_STATE_MAX_BYTES));
    this.stateLen = new Int32Array(RING_SIZE);
    this.stateFrame = new Int32Array(RING_SIZE).fill(-1);
    this.stateHashRing = new Uint32Array(RING_SIZE);

    // 256-frame circular input buffers per player (P1..P4)
    this.inputs = [
      new Uint8Array(256),
      new Uint8Array(256),
      new Uint8Array(256),
      new Uint8Array(256),
    ];
    this.receivedFrame = Array.from({ length: 4 }, () => new Int32Array(256).fill(-1));
    this.confirmedFrame = new Int32Array(4).fill(-1);
    this.rollbackToFrame = null;

    // Reusable binary packet buffers
    this.inputPkt = new Uint8Array(10);
    this.inputDv = new DataView(this.inputPkt.buffer);
    this.pingPkt = new Uint8Array(9);
    this.pingDv = new DataView(this.pingPkt.buffer);
    this.hashPkt = new Uint8Array(9);
    this.hashDv = new DataView(this.hashPkt.buffer);
    this.syncBuf = new Uint8Array(5 + BINARY_STATE_MAX_BYTES);
    this.syncDv = new DataView(this.syncBuf.buffer);

    this.pingTimer = null;
  }

  isActive() {
    return Boolean(this.wsUrl && !this.manualDisconnect);
  }

  resetSyncState(startFrame = 0) {
    this.frame = startFrame;
    this.stateFrame.fill(-1);
    this.stateHashRing.fill(0);
    this.rollbackToFrame = null;
    this.lastHeardAt.fill(0);
    for (let s = 0; s < 4; s++) {
      this.inputs[s].fill(0);
      this.receivedFrame[s].fill(-1);
      this.confirmedFrame[s] = -1;
    }
  }

  detachSocket(ws) {
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try { ws.close(1000, 'replaced'); } catch {}
  }

  connect({ wsUrl }) {
    this.clearTimers();
    this.closeAllPeers();
    if (this.ws) {
      this.detachSocket(this.ws);
      this.ws = null;
    }
    this.manualDisconnect = false;
    this.roomJoined = false;
    const sep = wsUrl.includes('?') ? '&' : '?';
    this.wsUrl = wsUrl.includes('pk=') ? wsUrl : `${wsUrl}${sep}pk=${encodeURIComponent(this.playerKey)}`;
    this.openSocket(true);
  }

  openSocket(isInitial) {
    if (this.ws) {
      this.detachSocket(this.ws);
      this.ws = null;
    }
    if (isInitial) {
      this.resetSyncState(0);
      this.reconnectAttempts = 0;
    }
    const ws = new WebSocket(this.wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.reconnectAttempts = 0;
      this.needsSyncOnJoin = true;
      this.onStatus('connected');
      this.sendPing();
      this.pingTimer = setInterval(() => this.sendPing(), 2500);
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      if (!(ev.data instanceof ArrayBuffer)) return;
      this.handlePacket(new Uint8Array(ev.data));
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      if (!this.manualDisconnect && this.reconnectAttempts === 0) {
        this.onError('Connection hiccup — auto-reconnecting...');
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connected = false;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (!this.manualDisconnect && this.wsUrl && this.reconnectAttempts < 6) {
        const delayMs = Math.min(8000, 500 * (1 << this.reconnectAttempts));
        this.reconnectAttempts++;
        this.onStatus('reconnecting');
        this.reconnectTimer = setTimeout(() => {
          if (!this.manualDisconnect) this.openSocket(false);
        }, delayMs);
      } else {
        this.onStatus('disconnected');
      }
    };
  }

  disconnect() {
    this.manualDisconnect = true;
    this.wsUrl = '';
    this.roomJoined = false;
    this.clearTimers();
    this.closeAllPeers();
    if (this.ws) {
      this.detachSocket(this.ws);
      this.ws = null;
    }
    this.connected = false;
    this.onStatus('disconnected');
  }

  clearTimers() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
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
    if (this.mySlot !== this.authoritySlot) return;
    this.sendBytes(new Uint8Array([NET_MSG.FOUR_SCORE, enabled ? 1 : 0]));
  }

  sendReset() {
    if (this.mySlot !== this.authoritySlot) return;
    this.resetSyncState(0);
    this.sendBytes(new Uint8Array([NET_MSG.RESET]));
  }

  sendStatePacket(msgType) {
    if (this.mySlot !== this.authoritySlot || !this.nes.cartridge) return;
    const len = this.nes.saveBinaryState(this.syncBuf.subarray(5));
    this.syncBuf[0] = msgType;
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
        const firstJoin = !this.roomJoined;
        this.mySlot = pkt[1];
        this.playerMask = pkt[2];
        this.fourScore = pkt[3] !== 0;
        this.authoritySlot = pkt.length >= 5 ? pkt[4] : 0;
        this.roomJoined = true;
        if (firstJoin) {
          this.resetSyncState(this.frame);
        }
        this.nes.setFourScore(this.fourScore);
        this.syncWebRTCPeers();
        if (
          this.needsSyncOnJoin &&
          this.mySlot !== this.authoritySlot &&
          (this.playerMask & (1 << this.authoritySlot)) !== 0
        ) {
          this.needsSyncOnJoin = false;
          this.requestResync(true);
        } else {
          this.needsSyncOnJoin = false;
        }
        this.onRoomInfo({
          mySlot: this.mySlot,
          playerMask: this.playerMask,
          fourScore: this.fourScore,
          authoritySlot: this.authoritySlot,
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
        if (pkt.length !== 7 && pkt.length !== 10) return;
        const slot = pkt[1];
        const frame = dv.getUint32(2, true);
        if (pkt.length === 10) {
          for (let k = 3; k >= 1; k--) {
            if (frame >= k) this.onRemoteInput(slot, frame - k, pkt[6 + k]);
          }
        }
        this.onRemoteInput(slot, frame, pkt[6]);
        break;
      }
      case NET_MSG.SIGNAL: {
        if (pkt.length < 4) return;
        const fromSlot = pkt[1];
        const toSlot = pkt[2];
        if (toSlot !== this.mySlot || fromSlot === this.mySlot || fromSlot >= 4) return;
        this.handleSignal(fromSlot, pkt.subarray(3));
        break;
      }

      case NET_MSG.RESYNC_REQ: {
        if (this.mySlot === this.authoritySlot) {
          const now = Date.now();
          if (now - this.lastResyncSentAt >= 250) {
            this.lastResyncSentAt = now;
            this.sendStatePacket(NET_MSG.STATE_SYNC);
          }
        }
        break;
      }

      case NET_MSG.STATE_SYNC: {
        if (pkt.length < 6) return;
        // Accept sync if we're not the authority (or if server sent escrow checkpoint on solo reconnect)
        if (this.mySlot === this.authoritySlot && this.frame > 0 && (this.playerMask & ~(1 << this.mySlot)) !== 0) {
          return;
        }
        const hostFrame = dv.getUint32(1, true);
        this.nes.loadBinaryState(pkt.subarray(5));
        this.resetSyncState(hostFrame);
        this.onStatus('synced');
        break;
      }

      case NET_MSG.HASH: {
        if (this.mySlot === this.authoritySlot || pkt.length !== 9) return;
        const hostFrame = dv.getUint32(1, true);
        const hostHash = dv.getUint32(5, true);

        // Snap immediately if frame clock drifted too far from authority
        if (hostFrame > this.frame + 10 || this.frame > hostFrame + 16) {
          this.requestResync(false);
          break;
        }

        if (hostFrame === this.frame) {
          if (
            this.allActivePeersConfirmedThrough(hostFrame - 1) &&
            this.nes.stateHash() !== hostHash
          ) {
            this.requestResync(false);
          }
          break;
        }

        const slotIdx = hostFrame & (RING_SIZE - 1);
        if (
          hostFrame < this.frame &&
          this.stateFrame[slotIdx] === hostFrame &&
          this.allActivePeersConfirmedThrough(hostFrame - 1) &&
          this.stateHashRing[slotIdx] !== hostHash
        ) {
          this.requestResync(false);
        }
        break;
      }

      case NET_MSG.RESET: {
        if (this.mySlot === this.authoritySlot) return;
        this.nes.reset(false);
        this.resetSyncState(0);
        this.onReset();
        break;
      }
    }
  }

  requestResync(force = false) {
    const now = Date.now();
    if (!force && now - this.lastResyncReqAt < 400) return;
    this.lastResyncReqAt = now;
    this.sendBytes(new Uint8Array([NET_MSG.RESYNC_REQ]));
  }

  allActivePeersConfirmedThrough(targetFrame) {
    if (targetFrame < 0) return true;
    for (let s = 0; s < 4; s++) {
      if (s === this.mySlot || (this.playerMask & (1 << s)) === 0) continue;
      if (this.confirmedFrame[s] < targetFrame) return false;
    }
    return true;
  }

  getPaceMultiplier() {
    if (!this.roomJoined) return 1;
    const now = Date.now();
    if (
      this.mySlot !== this.authoritySlot &&
      (this.playerMask & (1 << this.authoritySlot)) !== 0 &&
      this.confirmedFrame[this.authoritySlot] >= 0 &&
      now - this.lastHeardAt[this.authoritySlot] < 1000
    ) {
      const behind = this.confirmedFrame[this.authoritySlot] - this.frame;
      if (behind >= 2) return Math.min(1.4, 1 + behind * 0.08);
      if (behind <= -3) return 0.86;
      return 1;
    }

    if (this.mySlot === this.authoritySlot) {
      for (let s = 0; s < 4; s++) {
        if (s === this.mySlot || (this.playerMask & (1 << s)) === 0) continue;
        if (this.confirmedFrame[s] >= 0 && now - this.lastHeardAt[s] < 1000) {
          if (this.frame - this.confirmedFrame[s] > 2) {
            return 0.9;
          }
        }
      }
    }
    return 1;
  }

  onRemoteInput(slot, frame, mask) {
    if (slot === this.mySlot || slot >= 4) return;
    const now = Date.now();
    this.lastHeardAt[slot] = now;

    // If our tab lagged >12 frames (~200ms) behind authority, request an instant state snapshot
    if (this.mySlot !== this.authoritySlot && slot === this.authoritySlot && frame > this.frame + 12) {
      this.requestResync(false);
    }

    if (frame <= this.frame - RING_SIZE) return;
    if (this.receivedFrame[slot][frame & 255] === frame) return;

    const cleanMask = mask & 0xff;
    this.receivedFrame[slot][frame & 255] = frame;

    if (frame > this.confirmedFrame[slot]) {
      const last = this.confirmedFrame[slot] >= 0 ? this.inputs[slot][this.confirmedFrame[slot] & 255] : 0;
      const startFill = Math.max(this.frame, this.confirmedFrame[slot] + 1);
      const fillLimit = Math.min(frame, startFill + 256);
      for (let f = startFill; f < fillLimit; f++) {
        if (this.receivedFrame[slot][f & 255] !== f) {
          this.inputs[slot][f & 255] = last;
        }
      }
      this.confirmedFrame[slot] = frame;
    }

    if (frame < this.frame && this.inputs[slot][frame & 255] !== cleanMask) {
      this.inputs[slot][frame & 255] = cleanMask;
      if (this.rollbackToFrame === null || frame < this.rollbackToFrame) {
        this.rollbackToFrame = frame;
      }
    } else {
      this.inputs[slot][frame & 255] = cleanMask;
    }
  }

  shouldWaitForPeers() {
    const now = Date.now();
    for (let s = 0; s < 4; s++) {
      if (s === this.mySlot || (this.playerMask & (1 << s)) === 0) continue;
      if (this.confirmedFrame[s] >= 0 && now - this.lastHeardAt[s] < 1200) {
        if (this.frame - this.confirmedFrame[s] > 6) {
          return true;
        }
      }
    }
    return false;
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
    if (!this.nes.cartridge || !this.roomJoined) return;

    // 1. Record & send local input at (frame + inputDelay)
    const targetFrame = this.frame + this.inputDelay;
    this.inputs[this.mySlot][targetFrame & 255] = localMask & 0xff;
    this.confirmedFrame[this.mySlot] = targetFrame;

    this.inputPkt[0] = NET_MSG.INPUT;
    this.inputPkt[1] = this.mySlot;
    this.inputDv.setUint32(2, targetFrame >>> 0, true);
    this.inputPkt[6] = localMask & 0xff;
    this.inputPkt[7] = targetFrame >= 1 ? this.inputs[this.mySlot][(targetFrame - 1) & 255] : 0;
    this.inputPkt[8] = targetFrame >= 2 ? this.inputs[this.mySlot][(targetFrame - 2) & 255] : 0;
    this.inputPkt[9] = targetFrame >= 3 ? this.inputs[this.mySlot][(targetFrame - 3) & 255] : 0;
    this.sendInputPacket();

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
          this.stateHashRing[idx] = this.nes.stateHash();
          this.applyInputsForFrame(f);
          this.nes.stepFrame(false);
        }
        this.rollbackCount++;
      }
    }

    // Pace local simulation if an active peer is >6 frames behind
    if (this.shouldWaitForPeers()) {
      return;
    }

    // 3. Snapshot current frame into ring buffer & advance 1 rendered frame
    const curIdx = this.frame & (RING_SIZE - 1);
    this.stateLen[curIdx] = this.nes.saveBinaryState(this.stateRing[curIdx]);
    this.stateFrame[curIdx] = this.frame;
    this.stateHashRing[curIdx] = this.nes.stateHash();

    this.applyInputsForFrame(this.frame);
    this.nes.stepFrame(true);
    this.frame++;

    // 4. Periodic state hash (0.5s) + server checkpoint escrow (5s) from current authority
    if (this.mySlot === this.authoritySlot) {
      if ((this.frame % 30) === 0) {
        this.hashPkt[0] = NET_MSG.HASH;
        this.hashDv.setUint32(1, this.frame >>> 0, true);
        this.hashDv.setUint32(5, this.nes.stateHash() >>> 0, true);
        this.sendBytes(this.hashPkt);
      }
      if ((this.frame % 300) === 0) {
        this.sendStatePacket(NET_MSG.CHECKPOINT);
      }
    }
  }

  getTransportLabel() {
    let remoteCount = 0;
    let p2pOpen = 0;
    for (let s = 0; s < 4; s++) {
      if (s === this.mySlot || (this.playerMask & (1 << s)) === 0) continue;
      remoteCount++;
      const peer = this.peers.get(s);
      if (peer?.dc?.readyState === 'open') p2pOpen++;
    }
    if (remoteCount > 0 && p2pOpen === remoteCount) return 'P2P';
    if (p2pOpen > 0) return 'P2P+WS';
    return 'WS';
  }

  sendInputPacket() {
    let needWsFallback = false;
    let anyRemote = false;
    for (let s = 0; s < 4; s++) {
      if (s === this.mySlot || (this.playerMask & (1 << s)) === 0) continue;
      anyRemote = true;
      const peer = this.peers.get(s);
      if (peer?.dc?.readyState === 'open' && peer.dc.bufferedAmount < 65536) {
        try {
          peer.dc.send(this.inputPkt);
          continue;
        } catch {}
      }
      needWsFallback = true;
    }
    if (needWsFallback || !anyRemote) {
      this.sendBytes(this.inputPkt);
    }
  }

  sendSignal(toSlot, payload) {
    if (!this.textEncoder || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const encoded = this.textEncoder.encode(JSON.stringify(payload));
    const pkt = new Uint8Array(3 + encoded.length);
    pkt[0] = NET_MSG.SIGNAL;
    pkt[1] = this.mySlot;
    pkt[2] = toSlot;
    pkt.set(encoded, 3);
    this.sendBytes(pkt);
  }

  syncWebRTCPeers() {
    if (typeof RTCPeerConnection === 'undefined' || !this.roomJoined) return;
    for (let s = 0; s < 4; s++) {
      const active = s !== this.mySlot && (this.playerMask & (1 << s)) !== 0;
      if (!active) {
        this.closePeer(s);
      } else if (!this.peers.has(s)) {
        this.createPeer(s, this.mySlot < s);
      }
    }
  }

  closePeer(slot) {
    const state = this.peers.get(slot);
    if (!state) return;
    this.peers.delete(slot);
    if (state.dc) {
      state.dc.onopen = null;
      state.dc.onclose = null;
      state.dc.onerror = null;
      state.dc.onmessage = null;
      try { state.dc.close(); } catch {}
    }
    state.pc.onnegotiationneeded = null;
    state.pc.onicecandidate = null;
    state.pc.ondatachannel = null;
    state.pc.onconnectionstatechange = null;
    try { state.pc.close(); } catch {}
  }

  closeAllPeers() {
    for (const slot of Array.from(this.peers.keys())) {
      this.closePeer(slot);
    }
  }

  createPeer(peerSlot, isInitiator) {
    if (typeof RTCPeerConnection === 'undefined') return null;
    let pc;
    try {
      pc = new RTCPeerConnection({
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
        ],
      });
    } catch {
      return null;
    }

    const state = {
      pc,
      dc: null,
      polite: this.mySlot > peerSlot,
      makingOffer: false,
      ignoreOffer: false,
    };
    this.peers.set(peerSlot, state);

    pc.onicecandidate = ({ candidate }) => {
      if (this.peers.get(peerSlot) !== state || !candidate) return;
      this.sendSignal(peerSlot, { candidate });
    };

    pc.onnegotiationneeded = async () => {
      if (this.peers.get(peerSlot) !== state) return;
      try {
        state.makingOffer = true;
        await pc.setLocalDescription();
        if (this.peers.get(peerSlot) !== state || !pc.localDescription) return;
        this.sendSignal(peerSlot, { sdp: pc.localDescription });
      } catch {
      } finally {
        state.makingOffer = false;
      }
    };

    pc.ondatachannel = (ev) => {
      if (this.peers.get(peerSlot) !== state) return;
      this.attachDataChannel(peerSlot, state, ev.channel);
    };

    pc.onconnectionstatechange = () => {
      if (this.peers.get(peerSlot) !== state) return;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.closePeer(peerSlot);
      }
    };

    if (isInitiator) {
      try {
        const dc = pc.createDataChannel('nes-input', { ordered: false, maxRetransmits: 0 });
        this.attachDataChannel(peerSlot, state, dc);
      } catch {}
    }

    return state;
  }

  attachDataChannel(peerSlot, state, dc) {
    dc.binaryType = 'arraybuffer';
    state.dc = dc;
    dc.onmessage = (ev) => {
      if (this.peers.get(peerSlot) !== state) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handlePacket(new Uint8Array(ev.data));
      }
    };
    dc.onclose = () => {
      if (this.peers.get(peerSlot) === state && state.dc === dc) {
        state.dc = null;
      }
    };
  }

  async handleSignal(fromSlot, payloadBytes) {
    if (!this.textDecoder || typeof RTCPeerConnection === 'undefined') return;
    let data;
    try {
      data = JSON.parse(this.textDecoder.decode(payloadBytes));
    } catch {
      return;
    }

    let state = this.peers.get(fromSlot);
    if (state && (state.pc.connectionState === 'failed' || state.pc.connectionState === 'closed')) {
      this.closePeer(fromSlot);
      state = null;
    }
    if (!state) {
      state = this.createPeer(fromSlot, false);
      if (!state) return;
    }

    const { pc } = state;
    try {
      if (data.sdp) {
        const offerCollision =
          data.sdp.type === 'offer' &&
          (state.makingOffer || pc.signalingState !== 'stable');
        state.ignoreOffer = !state.polite && offerCollision;
        if (state.ignoreOffer) return;

        await pc.setRemoteDescription(data.sdp);
        if (this.peers.get(fromSlot) !== state) return;
        if (data.sdp.type === 'offer') {
          await pc.setLocalDescription();
          if (this.peers.get(fromSlot) !== state || !pc.localDescription) return;
          this.sendSignal(fromSlot, { sdp: pc.localDescription });
        }
      } else if (data.candidate) {
        try {
          await pc.addIceCandidate(data.candidate);
        } catch (err) {
          if (!state.ignoreOffer) throw err;
        }
      }
    } catch {}
  }
}
