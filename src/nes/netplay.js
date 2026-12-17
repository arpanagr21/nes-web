import { BINARY_STATE_MAX_BYTES } from './nes.js';
import { computeCrc32 } from './cartridge.js';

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
  P2P_INPUT: 0x0c,
  JOIN_REQ: 0x0d,
  ROM_REQ: 0x0e,
  ROM_META: 0x0f,
  ROM_CHUNK: 0x10,
  PAD_INPUT: 0x11,
  HOST_MODE: 0x12,
  LEAVE: 0x13,
  HOST_DIAG: 0x14,
};

const MAX_P2P_ROM_BYTES = 2 * 1024 * 1024;
const ROM_CHUNK_BYTES = 16384;

const RING_SIZE = 64;

export function compressZeroRLE(src, dst) {
  let o = 0;
  const n = src.length;
  for (let i = 0; i < n; ) {
    const b = src[i];
    if (b === 0) {
      let run = 1;
      while (i + run < n && src[i + run] === 0 && run < 255) {
        run++;
      }
      dst[o++] = 0;
      dst[o++] = run;
      i += run;
    } else {
      dst[o++] = b;
      i++;
    }
  }
  return o;
}

export function decompressZeroRLE(src, dst, expectedLen) {
  let o = 0;
  const n = src.length;
  for (let i = 0; i < n && o < expectedLen; i++) {
    const b = src[i];
    if (b === 0) {
      const count = src[++i];
      if (count === undefined) break;
      const end = Math.min(expectedLen, o + count);
      dst.fill(0, o, end);
      o = end;
    } else {
      dst[o++] = b;
    }
  }
  return o;
}

function makePlayerKey() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const existing = sessionStorage.getItem('nes-web-pk');
      if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) return existing;
    }
  } catch {}
  let created;
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    created = crypto.randomUUID().replace(/-/g, '');
  } else {
    created = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem('nes-web-pk', created);
    }
  } catch {}
  return created;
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
    this.onJoinRequest = callbacks.onJoinRequest || (() => {});
    this.onRomReceived = callbacks.onRomReceived || (() => {});
    this.onRomProgress = callbacks.onRomProgress || (() => {});
    this.onPadInput = callbacks.onPadInput || (() => {});
    this.onTransportChange = callbacks.onTransportChange || (() => {});

    this.controllerOnly = false;
    this.tvMode = false;
    this.remoteTvOnly = false;
    this.padPeerMask = 0;
    this.padSlotMasks = new Uint8Array(4);
    this.padSlotPorts = new Uint8Array(4);
    this.padPkt = new Uint8Array(3);
    this.lastPadMask = 0;
    this.lastDispatchedPadMask = -1;
    this.padKeepaliveTimer = null;

    this.localRomBytes = null;
    this.localRomName = '';
    this.localRomCrc = '';
    this.roomCrc = '';
    this.rxRom = null;
    this.romRequestedForRoom = false;
    this.romWsFallbackTimer = null;
    this.romWsRetryTimer = null;
    this.romTxSeq = 0;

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
    this.autoInputDelay = false;
    this.lastEagerMask = -1;
    this.frame = 0;
    this.rttMs = 0;
    this.rollbackCount = 0;
    this.lastHeardAt = new Float64Array(4);
    this.lastResyncReqAt = 0;
    this.lastResyncSentAt = 0;
    this.lastStateSyncAt = 0;
    this.lastSyncedFrame = 0;
    this.needsSyncOnJoin = false;
    this.peers = new Map();
    this.queuedSignals = [];
    this.lastTransportTag = '';
    this.lastNetworkResetAt = 0;
    this.lanIpUnlocked = false;
    this.lanUnlockPromise = null;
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
    this.p2pInputPkt = new Uint8Array(7);
    this.p2pInputDv = new DataView(this.p2pInputPkt.buffer);
    this.pingPkt = new Uint8Array(9);
    this.pingDv = new DataView(this.pingPkt.buffer);
    this.pongPkt = new Uint8Array(9);
    this.hashPkt = new Uint8Array(9);
    this.hashDv = new DataView(this.hashPkt.buffer);
    this.rawSyncScratch = new Uint8Array(BINARY_STATE_MAX_BYTES);
    this.decompBuf = new Uint8Array(BINARY_STATE_MAX_BYTES);
    this.syncBuf = new Uint8Array(12 + BINARY_STATE_MAX_BYTES * 2);
    this.syncDv = new DataView(this.syncBuf.buffer);

    this.pingTimer = null;
    this.p2pWatchdogTimer = null;
    this.pageUnloading = false;
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('beforeunload', () => {
        this.pageUnloading = true;
      });
      window.addEventListener('online', () => this.onNetworkChanged('online'));
    }
    if (typeof navigator !== 'undefined' && navigator.connection?.addEventListener) {
      navigator.connection.addEventListener('change', () => this.onNetworkChanged('connection'));
    }
  }

  isActive() {
    return Boolean(this.wsUrl && !this.manualDisconnect);
  }

  resetSyncState(startFrame = 0, preserveFuture = false) {
    this.frame = startFrame;
    this.stateFrame.fill(-1);
    this.stateHashRing.fill(0);
    this.rollbackToFrame = null;
    if (!preserveFuture) {
      this.lastHeardAt.fill(0);
      for (let s = 0; s < 4; s++) {
        this.inputs[s].fill(0);
        this.receivedFrame[s].fill(-1);
        this.confirmedFrame[s] = -1;
      }
      return;
    }
    for (let s = 0; s < 4; s++) {
      let maxKept = -1;
      for (let i = 0; i < 256; i++) {
        const tag = this.receivedFrame[s][i];
        if (tag >= startFrame && tag < startFrame + 256) {
          if (tag > maxKept) maxKept = tag;
        } else {
          this.receivedFrame[s][i] = -1;
          this.inputs[s][i] = 0;
        }
      }
      this.confirmedFrame[s] = maxKept;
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

  setLocalRom(bytes, name, crc32) {
    this.localRomBytes = bytes ? new Uint8Array(bytes) : null;
    this.localRomName = name || 'NES ROM';
    this.localRomCrc = crc32 || '';
  }

  connect({ wsUrl, controllerOnly = false, tvMode = false }) {
    this.clearTimers();
    this.closeAllPeers();
    if (this.ws) {
      this.detachSocket(this.ws);
      this.ws = null;
    }
    this.manualDisconnect = false;
    this.roomJoined = false;
    this.queuedSignals = [];
    this.lastTransportTag = '';
    this.roomCrc = '';
    this.rxRom = null;
    this.romRequestedForRoom = false;
    this.controllerOnly = Boolean(controllerOnly);
    this.tvMode = Boolean(tvMode);
    this.padPeerMask = 0;
    this.padSlotMasks.fill(0);
    this.padSlotPorts.fill(0);
    this.lastPadMask = 0;
    this.lastDispatchedPadMask = -1;
    const sep = wsUrl.includes('?') ? '&' : '?';
    this.wsUrl = wsUrl.includes('pk=') ? wsUrl : `${wsUrl}${sep}pk=${encodeURIComponent(this.playerKey)}`;
    this.onStatus('connecting');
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
    } else {
      this.closeAllPeers();
    }
    const ws = new WebSocket(this.wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    let wsOpened = false;
    let wsErrored = false;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      wsOpened = true;
      this.connected = true;
      this.reconnectAttempts = 0;
      this.needsSyncOnJoin = true;
      this.onStatus('connected');
      this.sendPing();
      this.pingTimer = setInterval(() => this.sendPing(), 1500);
      this.pingTimer.unref?.();
      this.p2pWatchdogTimer = setInterval(() => this.reconcilePeers(), 3500);
      this.p2pWatchdogTimer.unref?.();
      this.notifyTransportMaybeChanged();
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      if (!(ev.data instanceof ArrayBuffer)) return;
      this.handlePacket(new Uint8Array(ev.data));
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      wsErrored = true;
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connected = false;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.manualDisconnect || this.pageUnloading || !this.wsUrl) {
        this.onStatus('disconnected');
        return;
      }
      if (!wsOpened && wsErrored && typeof fetch === 'function') {
        const httpUrl = this.wsUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
        fetch(httpUrl)
          .then((resp) => {
            if (this.manualDisconnect) return;
            if (resp.status === 404 || resp.status === 403 || resp.status === 409) {
              this.manualDisconnect = true;
              this.onError(resp.status === 404 ? 'Room ended or expired — create a new room' : `Unable to join room (${resp.status})`);
              this.onStatus('disconnected');
              return;
            }
            this.scheduleReconnect();
          })
          .catch(() => {
            if (!this.manualDisconnect) this.scheduleReconnect();
          });
        return;
      }
      this.scheduleReconnect();
    };
  }

  scheduleReconnect() {
    if (!this.manualDisconnect && this.wsUrl && this.reconnectAttempts < 6) {
      const delayMs = Math.min(8000, 500 * (1 << this.reconnectAttempts));
      if (this.reconnectAttempts === 0) {
        this.onError('Connection hiccup — auto-reconnecting...');
      }
      this.reconnectAttempts++;
      this.onStatus('reconnecting');
      this.reconnectTimer = setTimeout(() => {
        if (!this.manualDisconnect) this.openSocket(false);
      }, delayMs);
    } else {
      this.onStatus('disconnected');
    }
  }

  disconnect() {
    this.manualDisconnect = true;
    this.wsUrl = '';
    this.roomJoined = false;
    this.queuedSignals = [];
    this.lastTransportTag = '';
    this.lastPadMask = 0;
    this.lastDispatchedPadMask = -1;
    this.clearTimers();
    this.closeAllPeers();
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) {
        try { this.ws.send(new Uint8Array([NET_MSG.LEAVE])); } catch {}
      }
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
    if (this.p2pWatchdogTimer) {
      clearInterval(this.p2pWatchdogTimer);
      this.p2pWatchdogTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.romWsFallbackTimer) {
      clearTimeout(this.romWsFallbackTimer);
      this.romWsFallbackTimer = null;
    }
    if (this.romWsRetryTimer) {
      clearInterval(this.romWsRetryTimer);
      this.romWsRetryTimer = null;
    }
    if (this.padKeepaliveTimer) {
      clearInterval(this.padKeepaliveTimer);
      this.padKeepaliveTimer = null;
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

    if (this.roomJoined) {
      const targetSlot = this.mySlot !== this.authoritySlot ? this.authoritySlot : -1;
      if (targetSlot >= 0) {
        const peer = this.peers.get(targetSlot);
        const chan = peer?.dc?.readyState === 'open'
          ? peer.dc
          : (peer?.syncDc?.readyState === 'open' ? peer.syncDc : null);
        if (chan) {
          this.inspectPeerStats(targetSlot, peer);
          try {
            chan.send(this.pingPkt);
            return;
          } catch {}
        }
      } else {
        for (const [slot, state] of this.peers) {
          const chan = state.dc?.readyState === 'open'
            ? state.dc
            : (state.syncDc?.readyState === 'open' ? state.syncDc : null);
          if (chan) {
            this.inspectPeerStats(slot, state);
            try {
              chan.send(this.pingPkt);
              return;
            } catch {}
          }
        }
      }
    }

    this.sendBytes(this.pingPkt);
  }

  sendFourScore(enabled) {
    if (this.mySlot !== this.authoritySlot) return;
    this.sendBytes(new Uint8Array([NET_MSG.FOUR_SCORE, enabled ? 1 : 0]));
  }

  getLockedPortForSlot(slot) {
    if (slot <= 0) return 0;
    const tvOnly = this.mySlot === this.authoritySlot ? this.tvMode : this.remoteTvOnly;
    return tvOnly ? ((slot - 1) & 0x03) : (slot & 0x03);
  }

  sendTvOnly(enabled) {
    this.tvMode = Boolean(enabled);
    for (let s = 1; s < 4; s++) {
      if ((this.padPeerMask & (1 << s)) !== 0) {
        this.padSlotPorts[s] = this.getLockedPortForSlot(s);
      }
    }
    if (this.mySlot === this.authoritySlot) {
      this.onPadInput({ slot: -1, port: 0, mask: 0 });
      if (this.connected) {
        this.sendBytes(new Uint8Array([NET_MSG.HOST_MODE, this.tvMode ? 1 : 0]));
      }
    }
  }

  sendReset() {
    if (this.mySlot !== this.authoritySlot) return;
    this.resetSyncState(0);
    this.sendBytes(new Uint8Array([NET_MSG.RESET]));
  }

  sendStatePacket(msgType) {
    if (this.mySlot !== this.authoritySlot || !this.nes.cartridge) return;
    const rawLen = this.nes.saveBinaryState(this.rawSyncScratch);
    this.syncBuf[0] = msgType;
    this.syncDv.setUint32(1, this.frame >>> 0, true);

    let outSlice;
    const rleLen = compressZeroRLE(this.rawSyncScratch.subarray(0, rawLen), this.syncBuf.subarray(12));
    if (7 + rleLen < rawLen) {
      this.syncBuf[5] = 0x4e; // 'N'
      this.syncBuf[6] = 0x53; // 'S'
      this.syncBuf[7] = 0x5a; // 'Z' (Zero-RLE compressed)
      this.syncDv.setUint32(8, rawLen >>> 0, true);
      outSlice = this.syncBuf.subarray(0, 12 + rleLen);
    } else {
      this.syncBuf.set(this.rawSyncScratch.subarray(0, rawLen), 5);
      outSlice = this.syncBuf.subarray(0, 5 + rawLen);
    }

    if (msgType === NET_MSG.STATE_SYNC) {
      this.sendReliableBroadcast(outSlice);
    } else {
      this.sendBytes(outSlice);
    }
  }

  sendReliableBroadcast(bytes) {
    let needWsFallback = false;
    let anyRemote = false;
    for (let s = 0; s < 4; s++) {
      if (s === this.mySlot || (this.playerMask & (1 << s)) === 0) continue;
      anyRemote = true;
      const peer = this.peers.get(s);
      if (peer?.syncDc?.readyState === 'open') {
        try {
          peer.syncDc.send(bytes);
          continue;
        } catch {}
      }
      needWsFallback = true;
    }
    if (needWsFallback || !anyRemote) {
      this.sendBytes(bytes);
    }
  }

  handlePacket(pkt, fromPeerSlot = null) {
    if (pkt.length === 0) return;
    const type = pkt[0];
    const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);

    switch (type) {
      case NET_MSG.ROOM_INFO: {
        if (pkt.length < 4) return;
        const firstJoin = !this.roomJoined;
        this.mySlot = pkt[1];
        this.playerMask = pkt[2];
        this.fourScore = (pkt[3] & 1) !== 0;
        this.remoteTvOnly = (pkt[3] & 2) !== 0;
        this.authoritySlot = pkt.length >= 5 ? pkt[4] : 0;
        this.padPeerMask &= this.playerMask;
        for (let s = 0; s < 4; s++) {
          if ((this.padPeerMask & (1 << s)) === 0) {
            this.padSlotMasks[s] = 0;
            this.padSlotPorts[s] = 0;
          } else {
            this.padSlotPorts[s] = this.getLockedPortForSlot(s);
          }
        }
        if (this.mySlot === this.authoritySlot) {
          this.onPadInput({ slot: -1, port: 0, mask: 0 });
        }
        if (pkt.length >= 13 && this.textDecoder) {
          this.roomCrc = this.textDecoder.decode(pkt.subarray(5, 13)).toLowerCase();
        }
        this.roomJoined = true;
        if (firstJoin) {
          this.resetSyncState(this.frame);
          this.lastStateSyncAt = Date.now();
        }
        this.nes.setFourScore(this.fourScore);
        if (!firstJoin) {
          this.renegotiateNonLanPeers('ws-rejoin');
        }
        void this.unlockLanIp({ silent: true });
        this.syncWebRTCPeers();
        this.flushQueuedSignals();
        this.scheduleRomFetchIfNeeded();
        if (this.controllerOnly) {
          this.needsSyncOnJoin = false;
        } else if (this.needsRoomRom()) {
          // Strict 2-phase join: acquire & boot matching ROM from peers before requesting/loading game state
          this.needsSyncOnJoin = false;
          this.onStatus('fetching_rom');
        } else if (
          this.needsSyncOnJoin &&
          this.mySlot !== this.authoritySlot &&
          (this.playerMask & (1 << this.authoritySlot)) !== 0 &&
          this.nes.cartridge &&
          (!this.roomCrc || this.nes.cartridge.crc32 === this.roomCrc)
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
          tvOnly: this.remoteTvOnly,
          authoritySlot: this.authoritySlot,
          roomCrc: this.roomCrc,
        });
        break;
      }

      case NET_MSG.PING: {
        if (fromPeerSlot === null || pkt.length !== 9) return;
        const peer = this.peers.get(fromPeerSlot);
        const chan = peer?.dc?.readyState === 'open'
          ? peer.dc
          : (peer?.syncDc?.readyState === 'open' ? peer.syncDc : null);
        if (chan) {
          this.pongPkt.set(pkt);
          this.pongPkt[0] = NET_MSG.PONG;
          try { chan.send(this.pongPkt); } catch {}
        }
        break;
      }

      case NET_MSG.PONG: {
        if (pkt.length !== 9) return;
        const sentAt = dv.getFloat64(1, true);
        this.rttMs = Math.max(1, Math.round(performance.now() - sentAt));
        this.notifyTransportMaybeChanged();
        break;
      }

      case NET_MSG.P2P_INPUT: {
        if (fromPeerSlot === null || pkt.length !== 7) return;
        const lo = dv.getUint16(1, true);
        const ref = this.confirmedFrame[fromPeerSlot] >= 0 ? this.confirmedFrame[fromPeerSlot] : this.frame;
        let frame = (ref & ~0xffff) | lo;
        if (frame - ref > 32768) frame -= 0x10000;
        else if (ref - frame > 32768) frame += 0x10000;
        if (frame < 0) return;
        for (let k = 3; k >= 1; k--) {
          if (frame >= k) this.onRemoteInput(fromPeerSlot, frame - k, pkt[3 + k]);
        }
        this.onRemoteInput(fromPeerSlot, frame, pkt[3]);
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
        if (!this.roomJoined) {
          if (this.queuedSignals.length < 32) {
            this.queuedSignals.push({ fromSlot, toSlot, payload: new Uint8Array(pkt.subarray(3)) });
          }
          return;
        }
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
        if (this.controllerOnly) return;
        if (pkt.length < 6 || !this.nes.cartridge || this.needsRoomRom()) return;
        if (this.roomCrc && this.nes.cartridge.crc32 !== this.roomCrc) return;
        // Accept sync if we're not the authority (or if server sent escrow checkpoint on solo reconnect)
        if (this.mySlot === this.authoritySlot && this.frame > 0 && (this.playerMask & ~(1 << this.mySlot)) !== 0) {
          return;
        }
        const hostFrame = dv.getUint32(1, true);
        const payload = pkt.subarray(5);
        if (payload.length >= 7 && payload[0] === 0x4e && payload[1] === 0x53 && payload[2] === 0x5a) {
          const rawLen = dv.getUint32(8, true);
          if (rawLen <= this.decompBuf.length) {
            decompressZeroRLE(payload.subarray(7), this.decompBuf, rawLen);
            this.nes.loadBinaryState(this.decompBuf.subarray(0, rawLen));
          } else {
            return;
          }
        } else {
          this.nes.loadBinaryState(payload);
        }
        this.lastStateSyncAt = Date.now();
        this.lastSyncedFrame = hostFrame;
        this.resetSyncState(hostFrame, true);
        // Fast-forward any already-buffered confirmed authority inputs so Guest snaps straight to live frame
        if (this.mySlot !== this.authoritySlot && this.confirmedFrame[this.authoritySlot] > this.frame) {
          const catchEnd = Math.min(this.confirmedFrame[this.authoritySlot], this.frame + 16);
          for (let f = this.frame; f < catchEnd; f++) {
            const idx = f & (RING_SIZE - 1);
            this.stateLen[idx] = this.nes.saveBinaryState(this.stateRing[idx]);
            this.stateFrame[idx] = f;
            this.stateHashRing[idx] = this.nes.stateHash();
            this.applyInputsForFrame(f);
            this.nes.stepFrame(false);
            this.frame++;
          }
        }
        this.onStatus('synced');
        break;
      }

      case NET_MSG.HASH: {
        if (this.controllerOnly) return;
        if (this.mySlot === this.authoritySlot || pkt.length !== 9 || !this.nes.cartridge || this.needsRoomRom()) return;
        if (this.roomCrc && this.nes.cartridge.crc32 !== this.roomCrc) return;
        const hostFrame = dv.getUint32(1, true);
        const hostHash = dv.getUint32(5, true);
        if (hostFrame <= this.lastSyncedFrame + 30) break;

        const rttFrames = Math.ceil((this.rttMs || 40) / 16.67);
        // Host checks historical frame (host.frame - 20); allow full 48f window inside 64f ring before resyncing on skew alone
        if (hostFrame > this.frame + Math.max(16, rttFrames + 8) || this.frame > hostFrame + Math.max(48, rttFrames + 28)) {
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
        if (this.mySlot === this.authoritySlot || !this.nes.cartridge) return;
        if (this.roomCrc && this.nes.cartridge.crc32 !== this.roomCrc) return;
        this.nes.reset(false);
        this.resetSyncState(0);
        this.onReset();
        break;
      }
      case NET_MSG.JOIN_REQ: {
        if (!this.textDecoder || pkt.length < 3) return;
        try {
          const req = JSON.parse(this.textDecoder.decode(pkt.subarray(1)));
          this.onJoinRequest(req);
        } catch {}
        break;
      }
      case NET_MSG.ROM_REQ: {
        if (!this.localRomBytes) return;
        if (this.roomCrc && this.localRomCrc && this.localRomCrc !== this.roomCrc) return;
        const reqSlot = fromPeerSlot !== null ? fromPeerSlot : (pkt.length >= 2 ? pkt[1] : -1);
        if (reqSlot < 0 || reqSlot >= 4 || reqSlot === this.mySlot) return;
        if (fromPeerSlot === null && this.mySlot !== this.authoritySlot) return;
        this.sendRomToPeer(reqSlot, fromPeerSlot !== null);
        break;
      }
      case NET_MSG.ROM_META: {
        const sender = fromPeerSlot !== null ? fromPeerSlot : this.authoritySlot;
        if (!this.needsRoomRom() || pkt.length < 14 || !this.textDecoder) return;
        if (this.rxRom && Date.now() - this.rxRom.lastChunkAt < 2000) return;
        const totalBytes = dv.getUint32(2, true);
        const crc32 = this.textDecoder.decode(pkt.subarray(6, 14)).toLowerCase();
        const name = this.textDecoder.decode(pkt.subarray(14)) || 'Shared ROM';
        if (totalBytes < 16 || totalBytes > MAX_P2P_ROM_BYTES) return;
        if (this.roomCrc && crc32 !== this.roomCrc) return;
        this.clearRomTimers();
        this.rxRom = {
          sender,
          totalBytes,
          received: 0,
          crc32,
          name,
          lastChunkAt: Date.now(),
          buf: new Uint8Array(totalBytes),
        };
        this.onRomProgress(0, totalBytes);
        break;
      }
      case NET_MSG.ROM_CHUNK: {
        const sender = fromPeerSlot !== null ? fromPeerSlot : this.authoritySlot;
        if (!this.rxRom || sender !== this.rxRom.sender || pkt.length < 7) return;
        const offset = dv.getUint32(2, true);
        const chunk = pkt.subarray(6);
        if (offset + chunk.length > this.rxRom.totalBytes) {
          this.rxRom = null;
          return;
        }
        this.rxRom.buf.set(chunk, offset);
        this.rxRom.received += chunk.length;
        this.rxRom.lastChunkAt = Date.now();
        this.onRomProgress(this.rxRom.received, this.rxRom.totalBytes);
        if (this.rxRom.received >= this.rxRom.totalBytes) {
          const finished = this.rxRom;
          this.rxRom = null;
          this.clearRomTimers();
          if (computeCrc32(finished.buf) !== finished.crc32) {
            this.onError('Shared ROM transfer failed CRC check');
            return;
          }
          this.onRomReceived({
            bytes: finished.buf,
            name: finished.name,
            crc32: finished.crc32,
          });
        }
        break;
      }

      case NET_MSG.PAD_INPUT: {
        if (pkt.length !== 3 || this.controllerOnly) return;
        const rawMeta = pkt[1];
        const sender = fromPeerSlot !== null ? fromPeerSlot : (rawMeta & 0x03);
        const port = this.getLockedPortForSlot(sender);
        const mask = pkt[2] & 0xff;
        this.lastHeardAt[sender] = Date.now();
        this.padPeerMask |= (1 << sender);
        this.padSlotPorts[sender] = port;
        this.padSlotMasks[sender] = mask;
        this.onPadInput({ slot: sender, port, mask });
        break;
      }
    }
  }

  sendHostDiag({ running, paused }) {
    if (this.controllerOnly || !this.roomJoined || this.mySlot !== this.authoritySlot) return;
    const pkt = new Uint8Array(12);
    const dv = new DataView(pkt.buffer);
    pkt[0] = NET_MSG.HOST_DIAG;
    dv.setUint32(1, (this.nes.ppu?.frameCount || 0) >>> 0, true);
    dv.setUint32(5, (this.nes.cartridge ? this.nes.stateHash() : 0) >>> 0, true);
    pkt[9] = (this.nes.controller1?.state || 0) & 0xff;
    pkt[10] = (this.nes.controller2?.state || 0) & 0xff;
    pkt[11] = (running ? 1 : 0) | (paused ? 2 : 0) | (this.tvMode ? 4 : 0);
    this.sendBytes(pkt);
  }

  requestResync(force = false) {
    const now = Date.now();
    if (!force && now - this.lastResyncReqAt < 400) return;
    this.lastResyncReqAt = now;
    if (force) {
      this.lastStateSyncAt = now;
    }
    const pkt = new Uint8Array([NET_MSG.RESYNC_REQ]);
    const authDc = this.peers.get(this.authoritySlot)?.syncDc;
    if (authDc?.readyState === 'open') {
      try {
        authDc.send(pkt);
        return;
      } catch {}
    }
    this.sendBytes(pkt);
  }

  allActivePeersConfirmedThrough(targetFrame) {
    if (targetFrame < 0) return true;
    for (let s = 0; s < 4; s++) {
      if (s === this.mySlot || (this.playerMask & (1 << s)) === 0) continue;
      if ((this.padPeerMask & (1 << s)) !== 0) continue;
      if (this.confirmedFrame[s] < targetFrame) return false;
    }
    return true;
  }

  getPaceMultiplier() {
    if (!this.roomJoined) return 1;
    const now = Date.now();
    // Compensate confirmedFrame for 1-way network flight time (~RTT/2) so real-time lockstep doesn't slow-mo
    const halfRttFrames = Math.round((this.rttMs || 0) / 33.33);

    if (
      this.mySlot !== this.authoritySlot &&
      (this.playerMask & (1 << this.authoritySlot)) !== 0 &&
      this.confirmedFrame[this.authoritySlot] >= 0 &&
      now - this.lastHeardAt[this.authoritySlot] < 1000
    ) {
      const estAuthFrame = this.confirmedFrame[this.authoritySlot] + halfRttFrames;
      const behind = estAuthFrame - this.frame;
      if (behind >= 2) return Math.min(1.5, 1 + behind * 0.12);
      if (behind <= -2) return 0.9;
      return 1;
    }

    if (this.mySlot === this.authoritySlot) {
      for (let s = 0; s < 4; s++) {
        if (s === this.mySlot || (this.playerMask & (1 << s)) === 0) continue;
        if ((this.padPeerMask & (1 << s)) !== 0) continue;
        if (this.confirmedFrame[s] >= 0 && now - this.lastHeardAt[s] < 1000) {
          const estPeerFrame = this.confirmedFrame[s] + halfRttFrames;
          if (this.frame - estPeerFrame > Math.max(8, halfRttFrames + 6)) {
            return 0.92;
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

    // Only check lag resync after ROM is booted and past STATE_SYNC transit settle window
    if (
      this.mySlot !== this.authoritySlot &&
      slot === this.authoritySlot &&
      !this.needsRoomRom() &&
      this.nes.cartridge &&
      now - this.lastStateSyncAt > 1500
    ) {
      const lagLimit = Math.max(24, Math.ceil((this.rttMs || 40) / 16.67) + 14);
      if (frame > this.frame + lagLimit) {
        this.requestResync(false);
      }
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
    // Allow full RTT + jitter slack inside the 64-frame rollback buffer before pausing
    const maxLead = Math.max(14, Math.ceil((this.rttMs || 0) / 16.67) + 10);
    for (let s = 0; s < 4; s++) {
      if (s === this.mySlot || (this.playerMask & (1 << s)) === 0) continue;
      if ((this.padPeerMask & (1 << s)) !== 0) continue;
      if (this.confirmedFrame[s] >= 0 && now - this.lastHeardAt[s] < 1200) {
        if (this.frame - this.confirmedFrame[s] > maxLead) {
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

  getEffectiveInputDelay() {
    if (!this.autoInputDelay) return this.inputDelay;
    const isP2p = this.getTransportLabel() === 'P2P';
    const rtt = this.rttMs || 0;
    if (isP2p && rtt <= 25) return 0;
    if (rtt > 0 && rtt <= 65) return 1;
    if (rtt > 65) return 2;
    return isP2p ? 0 : 1;
  }

  emitInputForFrame(targetFrame, mask) {
    const m0 = mask & 0xff;
    const m1 = targetFrame >= 1 ? this.inputs[this.mySlot][(targetFrame - 1) & 255] : 0;
    const m2 = targetFrame >= 2 ? this.inputs[this.mySlot][(targetFrame - 2) & 255] : 0;
    const m3 = targetFrame >= 3 ? this.inputs[this.mySlot][(targetFrame - 3) & 255] : 0;

    this.inputPkt[0] = NET_MSG.INPUT;
    this.inputPkt[1] = this.mySlot;
    this.inputDv.setUint32(2, targetFrame >>> 0, true);
    this.inputPkt[6] = m0;
    this.inputPkt[7] = m1;
    this.inputPkt[8] = m2;
    this.inputPkt[9] = m3;

    this.p2pInputPkt[0] = NET_MSG.P2P_INPUT;
    this.p2pInputDv.setUint16(1, targetFrame & 0xffff, true);
    this.p2pInputPkt[3] = m0;
    this.p2pInputPkt[4] = m1;
    this.p2pInputPkt[5] = m2;
    this.p2pInputPkt[6] = m3;
    this.sendInputPacket();
  }

  sendEagerInput(localMask) {
    if (!this.roomJoined || !this.nes.cartridge || this.needsRoomRom()) return;
    if (this.roomCrc && this.nes.cartridge.crc32 !== this.roomCrc) return;
    const clean = localMask & 0xff;
    if (clean === this.lastEagerMask) return;
    this.lastEagerMask = clean;
    const targetFrame = this.frame + this.getEffectiveInputDelay();
    this.inputs[this.mySlot][targetFrame & 255] = clean;
    this.emitInputForFrame(targetFrame, clean);
  }

  stepFrame(localMask) {
    if (!this.nes.cartridge || !this.roomJoined || this.needsRoomRom()) return;
    if (this.roomCrc && this.nes.cartridge.crc32 !== this.roomCrc) return;

    // 1. Record & send local input at (frame + effective inputDelay)
    const targetFrame = this.frame + this.getEffectiveInputDelay();
    const clean = localMask & 0xff;
    this.lastEagerMask = clean;
    this.inputs[this.mySlot][targetFrame & 255] = clean;
    this.confirmedFrame[this.mySlot] = targetFrame;
    this.emitInputForFrame(targetFrame, clean);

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

    // Inject inputs from any wireless Phone Pads targeting P2..P4 while Host plays locally + online
    if (this.padPeerMask !== 0) {
      for (let s = 0; s < 4; s++) {
        if ((this.padPeerMask & (1 << s)) !== 0) {
          const port = this.padSlotPorts[s] & 0x03;
          this.inputs[port][this.frame & 255] = this.padSlotMasks[s];
          this.confirmedFrame[port] = this.frame;
        }
      }
    }

    this.applyInputsForFrame(this.frame);
    this.nes.stepFrame(true);
    this.frame++;

    // 4. Periodic confirmed-frame state hash (0.5s) + server checkpoint escrow (5s) from current authority
    if (this.mySlot === this.authoritySlot) {
      if (this.frame >= 30 && (this.frame % 30) === 0) {
        const fHash = this.frame >= 20 ? this.frame - 20 : this.frame;
        const hIdx = fHash & (RING_SIZE - 1);
        if (this.stateFrame[hIdx] === fHash && this.allActivePeersConfirmedThrough(fHash - 1)) {
          this.hashPkt[0] = NET_MSG.HASH;
          this.hashDv.setUint32(1, fHash >>> 0, true);
          this.hashDv.setUint32(5, this.stateHashRing[hIdx] >>> 0, true);
          this.sendReliableBroadcast(this.hashPkt);
        }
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
      if (this.controllerOnly && s !== this.authoritySlot) continue;
      remoteCount++;
      const peer = this.peers.get(s);
      const open = peer?.dc?.readyState === 'open' || (this.controllerOnly && peer?.syncDc?.readyState === 'open');
      if (open) p2pOpen++;
    }
    if (remoteCount > 0 && p2pOpen === remoteCount) return 'P2P';
    if (p2pOpen > 0) return 'P2P+WS';
    return 'WS';
  }

  isLocalWifiP2P() {
    if (this.getTransportLabel() !== 'P2P') return false;
    let hasLanEvidence = false;
    let hasExplicitWan = false;
    for (let s = 0; s < 4; s++) {
      if (s === this.mySlot || (this.playerMask & (1 << s)) === 0) continue;
      if (this.controllerOnly && s !== this.authoritySlot) continue;
      const peer = this.peers.get(s);
      if (peer?.transportKind === 'lan') hasLanEvidence = true;
      else if (peer?.transportKind === 'wan') hasExplicitWan = true;
    }
    if (hasLanEvidence && !hasExplicitWan) return true;
    return this.rttMs > 0 && this.rttMs <= 20;
  }

  notifyTransportMaybeChanged() {
    const tag = !this.connected
      ? 'offline'
      : this.isLocalWifiP2P()
        ? 'WI-FI P2P'
        : this.getTransportLabel() === 'P2P'
          ? 'DIRECT P2P'
          : 'CLOUD RELAY';
    if (tag !== this.lastTransportTag) {
      const prev = this.lastTransportTag;
      this.lastTransportTag = tag;
      if (prev && prev !== 'offline' && tag !== 'offline') {
        this.onTransportChange(tag, prev);
      }
    }
  }

  sendPadMask(mask) {
    const clean = mask & 0xff;
    this.lastPadMask = clean;
    if (!this.controllerOnly || !this.roomJoined) return;
    const port = this.getLockedPortForSlot(this.mySlot);
    this.padPkt[0] = NET_MSG.PAD_INPUT;
    this.padPkt[1] = ((port & 0x03) << 2) | (this.mySlot & 0x03);
    this.padPkt[2] = clean;

    if (clean !== 0 && !this.padKeepaliveTimer) {
      this.padKeepaliveTimer = setInterval(() => {
        if (!this.controllerOnly || !this.roomJoined || this.lastPadMask === 0) {
          clearInterval(this.padKeepaliveTimer);
          this.padKeepaliveTimer = null;
          return;
        }
        this.dispatchPadPacket(this.lastPadMask);
      }, 150);
      this.padKeepaliveTimer.unref?.();
    } else if (clean === 0 && this.padKeepaliveTimer) {
      clearInterval(this.padKeepaliveTimer);
      this.padKeepaliveTimer = null;
    }

    this.dispatchPadPacket(clean);
  }

  dispatchPadPacket(cleanMask, forceWs = false) {
    const port = this.getLockedPortForSlot(this.mySlot);
    const clean = cleanMask & 0xff;
    this.padPkt[0] = NET_MSG.PAD_INPUT;
    this.padPkt[1] = ((port & 0x03) << 2) | (this.mySlot & 0x03);
    this.padPkt[2] = clean;
    const transitioned = clean !== this.lastDispatchedPadMask;
    this.lastDispatchedPadMask = clean;

    let sentP2P = false;
    const authPeer = this.peers.get(this.authoritySlot);
    if (authPeer?.syncDc?.readyState === 'open' && authPeer.syncDc.bufferedAmount < 65536) {
      try {
        authPeer.syncDc.send(this.padPkt);
        sentP2P = true;
      } catch {}
    }
    // Always mirror button transitions over WS (3 bytes) as guaranteed backup against NAT/AP-isolated WebRTC drops
    if (!sentP2P || transitioned || forceWs) {
      this.sendBytes(this.padPkt);
    }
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
          peer.dc.send(this.p2pInputPkt);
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

  flushQueuedSignals() {
    if (!this.roomJoined || this.queuedSignals.length === 0) return;
    const pending = this.queuedSignals.splice(0, this.queuedSignals.length);
    for (let i = 0; i < pending.length; i++) {
      const q = pending[i];
      if (q.toSlot === this.mySlot && q.fromSlot !== this.mySlot && q.fromSlot < 4) {
        this.handleSignal(q.fromSlot, q.payload);
      }
    }
  }

  async unlockLanIp({ silent = false } = {}) {
    if (this.lanIpUnlocked) return true;
    if (this.lanUnlockPromise) return this.lanUnlockPromise;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return false;

    const run = async () => {
      try {
        if (silent) {
          if (!navigator.permissions?.query) return false;
          const perm = await navigator.permissions.query({ name: 'microphone' });
          if (perm?.state !== 'granted') return false;
        }
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        try {
          stream?.getTracks?.().forEach((track) => {
            try { track.stop(); } catch {}
          });
        } catch {}
        this.lanIpUnlocked = true;
        if (this.connected && this.roomJoined) {
          this.renegotiateNonLanPeers('lan-ip-unlocked');
        }
        return true;
      } catch {
        return false;
      } finally {
        this.lanUnlockPromise = null;
      }
    };

    this.lanUnlockPromise = run();
    return this.lanUnlockPromise;
  }

  renegotiateNonLanPeers(reason = 'reprobe') {
    if (!this.roomJoined || this.manualDisconnect || typeof RTCPeerConnection === 'undefined') return;
    if (reason !== 'lan-ip-unlocked' && !this.lanIpUnlocked) {
      void this.unlockLanIp({ silent: true });
    }
    const now = Date.now();
    if (reason === 'network-change' && now - this.lastNetworkResetAt < 1200) return;
    this.lastNetworkResetAt = now;
    for (let s = 0; s < 4; s++) {
      const wantPeer = this.controllerOnly ? s === this.authoritySlot : s !== this.mySlot;
      if (!wantPeer || (this.playerMask & (1 << s)) === 0) continue;
      const peer = this.peers.get(s);
      const isOpen = peer && (peer.dc?.readyState === 'open' || peer.syncDc?.readyState === 'open');
      if (peer && isOpen && peer.transportKind === 'lan') continue;
      if (peer) this.closePeer(s);
      this.sendSignal(s, { resetPeer: true });
      this.createPeer(s, this.mySlot < s);
    }
    this.notifyTransportMaybeChanged();
  }

  onNetworkChanged(reason = 'network-change') {
    if (this.manualDisconnect || !this.wsUrl) return;
    if (this.connected && this.roomJoined) {
      this.renegotiateNonLanPeers(reason);
    } else if (!this.connected) {
      this.reconnectAttempts = 0;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.openSocket(false);
    }
  }

  reconcilePeers() {
    if (!this.roomJoined || this.manualDisconnect || typeof RTCPeerConnection === 'undefined') return;
    const now = Date.now();
    for (let s = 0; s < 4; s++) {
      const wantPeer = this.controllerOnly ? s === this.authoritySlot : s !== this.mySlot;
      if (!wantPeer || (this.playerMask & (1 << s)) === 0) continue;
      const peer = this.peers.get(s);
      if (!peer) {
        this.createPeer(s, this.mySlot < s);
        continue;
      }
      const open = peer.dc?.readyState === 'open' || peer.syncDc?.readyState === 'open';
      if (open) {
        this.inspectPeerStats(s, peer);
        if (peer.transportKind === 'wan' && now - (peer.lastWanProbeAt || 0) >= 10000) {
          peer.lastWanProbeAt = now;
          this.checkWanIpUpgrade(s, peer);
        }
        continue;
      }
      if (this.mySlot < s && now - peer.createdAt >= 9000) {
        this.closePeer(s);
        this.sendSignal(s, { resetPeer: true });
        this.createPeer(s, true);
      }
    }
  }

  checkWanIpUpgrade(peerSlot, state) {
    if (typeof RTCPeerConnection === 'undefined' || this.peers.get(peerSlot) !== state) return;
    let probePc;
    let done = false;
    const finish = (ip = '') => {
      if (done) return;
      done = true;
      try { probePc?.close(); } catch {}
      if (!ip || this.peers.get(peerSlot) !== state) return;
      if (!state.localSrflxIp) {
        state.localSrflxIp = ip;
      } else if (state.localSrflxIp !== ip) {
        this.renegotiateNonLanPeers('wan-ip-changed');
      }
    };
    try {
      probePc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] });
      probePc.createDataChannel('ip');
      probePc.onicecandidate = ({ candidate }) => {
        const c = candidate?.candidate;
        if (!c) {
          finish();
          return;
        }
        const parts = c.split(' ');
        if (parts[7] === 'srflx' && parts[4]) finish(parts[4]);
      };
      probePc.createOffer().then((d) => probePc.setLocalDescription(d)).catch(() => finish());
      const t = setTimeout(() => finish(), 700);
      t.unref?.();
    } catch {
      finish();
    }
  }

  async inspectPeerStats(peerSlot, state) {
    if (!state?.pc?.getStats || this.peers.get(peerSlot) !== state) return;
    try {
      const stats = await state.pc.getStats();
      if (this.peers.get(peerSlot) !== state) return;
      let pair = null;
      stats.forEach((report) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded') {
          if (report.nominated || !pair) pair = report;
        }
      });
      if (!pair) return;
      const local = stats.get(pair.localCandidateId);
      const remote = stats.get(pair.remoteCandidateId);
      const isLanCand = (c) => {
        if (!c) return false;
        if (c.candidateType === 'host') return true;
        const addr = String(c.address || c.ip || '');
        return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|169\.254\.|fe80:)/i.test(addr) || addr.endsWith('.local');
      };
      state.transportKind = (isLanCand(local) || isLanCand(remote)) ? 'lan' : 'wan';
      if (typeof pair.currentRoundTripTime === 'number' && pair.currentRoundTripTime > 0) {
        this.rttMs = Math.max(1, Math.round(pair.currentRoundTripTime * 1000));
      }
      this.notifyTransportMaybeChanged();
    } catch {}
  }

  syncWebRTCPeers() {
    if (typeof RTCPeerConnection === 'undefined' || !this.roomJoined) return;
    for (let s = 0; s < 4; s++) {
      const wantPeer = this.controllerOnly ? s === this.authoritySlot : s !== this.mySlot;
      const active = wantPeer && (this.playerMask & (1 << s)) !== 0;
      if (!active) {
        this.closePeer(s);
      } else if (!this.peers.has(s)) {
        this.createPeer(s, this.mySlot < s);
      }
    }
    this.notifyTransportMaybeChanged();
  }

  closePeer(slot) {
    const state = this.peers.get(slot);
    if (!state) return;
    this.peers.delete(slot);
    if (state.disconnectTimer) {
      clearTimeout(state.disconnectTimer);
      state.disconnectTimer = null;
    }
    if (state.retryTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    if (state.dc) {
      state.dc.onopen = null;
      state.dc.onclose = null;
      state.dc.onerror = null;
      state.dc.onmessage = null;
      try { state.dc.close(); } catch {}
    }
    if (state.syncDc) {
      state.syncDc.onopen = null;
      state.syncDc.onclose = null;
      state.syncDc.onerror = null;
      state.syncDc.onmessage = null;
      try { state.syncDc.close(); } catch {}
    }
    state.pc.onnegotiationneeded = null;
    state.pc.onicecandidate = null;
    state.pc.ondatachannel = null;
    state.pc.onconnectionstatechange = null;
    state.pc.oniceconnectionstatechange = null;
    try { state.pc.close(); } catch {}
    this.notifyTransportMaybeChanged();
  }

  closeAllPeers() {
    for (const slot of Array.from(this.peers.keys())) {
      this.closePeer(slot);
    }
  }

  async sendOfferForPeer(peerSlot, state) {
    if (this.peers.get(peerSlot) !== state || state.makingOffer) return;
    const { pc } = state;
    if (pc.signalingState !== 'stable') return;
    try {
      state.makingOffer = true;
      const offer = await pc.createOffer();
      if (this.peers.get(peerSlot) !== state || pc.signalingState !== 'stable') return;
      await pc.setLocalDescription(offer);
      if (this.peers.get(peerSlot) !== state || !pc.localDescription) return;
      this.sendSignal(peerSlot, { sdp: pc.localDescription });
    } catch {
    } finally {
      state.makingOffer = false;
    }
  }

  createPeer(peerSlot, isInitiator) {
    if (typeof RTCPeerConnection === 'undefined') return null;
    let pc;
    try {
      pc = new RTCPeerConnection({
        iceCandidatePoolSize: 4,
        iceServers: [
          { urls: 'stun:stun.cloudflare.com:3478' },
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
      syncDc: null,
      makingOffer: false,
      ignoreOffer: false,
      pendingCandidates: [],
      createdAt: Date.now(),
      transportKind: '',
      disconnectTimer: null,
      retryTimer: null,
    };
    this.peers.set(peerSlot, state);

    pc.onicecandidate = ({ candidate }) => {
      if (this.peers.get(peerSlot) !== state || !candidate) return;
      this.sendSignal(peerSlot, { candidate });
    };

    pc.onnegotiationneeded = () => {
      this.sendOfferForPeer(peerSlot, state);
    };

    pc.ondatachannel = (ev) => {
      if (this.peers.get(peerSlot) !== state) return;
      if (ev.channel?.label === 'nes-sync') {
        this.attachSyncChannel(peerSlot, state, ev.channel);
      } else {
        this.attachDataChannel(peerSlot, state, ev.channel);
      }
    };

    const schedulePeerRetry = (delayMs = 1500) => {
      if (this.peers.get(peerSlot) !== state) return;
      const shouldRetry = this.roomJoined && !this.manualDisconnect;
      this.closePeer(peerSlot);
      if (shouldRetry) {
        const timer = setTimeout(() => {
          if (!this.manualDisconnect && this.roomJoined && !this.peers.has(peerSlot)) {
            this.sendSignal(peerSlot, { resetPeer: true });
            this.syncWebRTCPeers();
          }
        }, delayMs);
        timer.unref?.();
      }
    };

    const handleStateTransition = () => {
      if (this.peers.get(peerSlot) !== state) return;
      const conn = pc.connectionState;
      const ice = pc.iceConnectionState;
      if (conn === 'connected' || ice === 'connected' || ice === 'completed') {
        if (state.disconnectTimer) {
          clearTimeout(state.disconnectTimer);
          state.disconnectTimer = null;
        }
        this.inspectPeerStats(peerSlot, state);
        return;
      }
      if (conn === 'failed' || conn === 'closed' || ice === 'failed' || ice === 'closed') {
        schedulePeerRetry(1500);
        return;
      }
      if ((conn === 'disconnected' || ice === 'disconnected') && !state.disconnectTimer) {
        state.disconnectTimer = setTimeout(() => {
          if (this.peers.get(peerSlot) !== state) return;
          const stillBad =
            pc.connectionState === 'disconnected' ||
            pc.connectionState === 'failed' ||
            pc.iceConnectionState === 'disconnected' ||
            pc.iceConnectionState === 'failed';
          if (stillBad) schedulePeerRetry(1200);
        }, 1800);
        state.disconnectTimer.unref?.();
      }
    };

    pc.onconnectionstatechange = handleStateTransition;
    pc.oniceconnectionstatechange = handleStateTransition;

    if (isInitiator) {
      try {
        const dc = pc.createDataChannel('nes-input', { ordered: false, maxRetransmits: 0 });
        this.attachDataChannel(peerSlot, state, dc);
        const syncDc = pc.createDataChannel('nes-sync', { ordered: true });
        this.attachSyncChannel(peerSlot, state, syncDc);
        setTimeout(() => {
          if (this.peers.get(peerSlot) === state && !pc.localDescription) {
            this.sendOfferForPeer(peerSlot, state);
          }
        }, 0);
      } catch {}
    }

    return state;
  }

  attachDataChannel(peerSlot, state, dc) {
    dc.binaryType = 'arraybuffer';
    state.dc = dc;
    dc.onopen = () => {
      if (this.peers.get(peerSlot) !== state) return;
      this.inspectPeerStats(peerSlot, state);
      this.sendPing();
      this.notifyTransportMaybeChanged();
    };
    dc.onmessage = (ev) => {
      if (this.peers.get(peerSlot) !== state) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handlePacket(new Uint8Array(ev.data), peerSlot);
      }
    };
    dc.onclose = () => {
      if (this.peers.get(peerSlot) === state && state.dc === dc) {
        state.dc = null;
        this.notifyTransportMaybeChanged();
      }
    };
  }

  attachSyncChannel(peerSlot, state, dc) {
    dc.binaryType = 'arraybuffer';
    state.syncDc = dc;
    dc.onopen = () => {
      if (this.peers.get(peerSlot) !== state) return;
      this.inspectPeerStats(peerSlot, state);
      this.maybeRequestP2PRom();
      if (this.controllerOnly && peerSlot === this.authoritySlot) {
        this.dispatchPadPacket(this.lastPadMask);
        this.sendPing();
      }
      this.notifyTransportMaybeChanged();
    };
    dc.onmessage = (ev) => {
      if (this.peers.get(peerSlot) !== state) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handlePacket(new Uint8Array(ev.data), peerSlot);
      }
    };
    dc.onclose = () => {
      if (this.peers.get(peerSlot) === state && state.syncDc === dc) {
        state.syncDc = null;
        if (this.needsRoomRom() && this.rxRom && this.rxRom.sender === peerSlot) {
          this.rxRom = null;
          this.romRequestedForRoom = false;
          this.sendBytes(new Uint8Array([NET_MSG.ROM_REQ, this.mySlot]));
        }
        this.notifyTransportMaybeChanged();
      }
    };
  }

  clearRomTimers() {
    if (this.romWsFallbackTimer) {
      clearTimeout(this.romWsFallbackTimer);
      this.romWsFallbackTimer = null;
    }
    if (this.romWsRetryTimer) {
      clearInterval(this.romWsRetryTimer);
      this.romWsRetryTimer = null;
    }
    if (this.padKeepaliveTimer) {
      clearInterval(this.padKeepaliveTimer);
      this.padKeepaliveTimer = null;
    }
  }

  needsRoomRom() {
    if (this.controllerOnly || !this.roomJoined || this.mySlot === this.authoritySlot || !this.roomCrc) return false;
    return !this.nes.cartridge || this.nes.cartridge.crc32 !== this.roomCrc;
  }

  scheduleRomFetchIfNeeded() {
    if (!this.needsRoomRom()) {
      this.clearRomTimers();
      return;
    }
    this.maybeRequestP2PRom();
    if (!this.romWsFallbackTimer) {
      // Give WebRTC syncDc 250ms to answer before requesting ROM over WS relay so guests never wait >0.25s
      this.romWsFallbackTimer = setTimeout(() => {
        this.romWsFallbackTimer = null;
        if (!this.needsRoomRom()) return;
        const stalled = this.rxRom && Date.now() - this.rxRom.lastChunkAt > 2000;
        if (stalled) this.rxRom = null;
        if (!this.rxRom) {
          this.sendBytes(new Uint8Array([NET_MSG.ROM_REQ, this.mySlot]));
        }
        if (!this.romWsRetryTimer) {
          this.romWsRetryTimer = setInterval(() => {
            if (!this.needsRoomRom()) {
              this.clearRomTimers();
              return;
            }
            if (this.rxRom && Date.now() - this.rxRom.lastChunkAt <= 2000) return;
            this.rxRom = null;
            this.sendBytes(new Uint8Array([NET_MSG.ROM_REQ, this.mySlot]));
          }, 2000);
          this.romWsRetryTimer.unref?.();
        }
      }, 250);
      this.romWsFallbackTimer.unref?.();
    }
  }

  maybeRequestP2PRom() {
    if (!this.needsRoomRom() || this.rxRom) return;
    if (this.romRequestedForRoom) return;
    let sent = false;
    for (const [slot, peer] of this.peers) {
      if (slot === this.mySlot || (this.playerMask & (1 << slot)) === 0) continue;
      if (peer?.syncDc?.readyState === 'open') {
        try {
          peer.syncDc.send(new Uint8Array([NET_MSG.ROM_REQ, this.mySlot]));
          sent = true;
        } catch {}
      }
    }
    if (sent) {
      this.romRequestedForRoom = true;
    }
  }

  sendRomToPeer(peerSlot, preferSyncDc = true) {
    if (!this.localRomBytes || !this.textEncoder) return;
    const state = this.peers.get(peerSlot);
    const dc = preferSyncDc && state?.syncDc?.readyState === 'open' ? state.syncDc : null;
    const useWs = !dc;
    const sendFn = useWs ? (pkt) => this.sendBytes(pkt) : (pkt) => dc.send(pkt);

    const rom = this.localRomBytes;
    const crcBytes = this.textEncoder.encode((this.localRomCrc || computeCrc32(rom)).padStart(8, '0').slice(0, 8));
    const nameBytes = this.textEncoder.encode((this.localRomName || 'Shared ROM').slice(0, 80));
    const meta = new Uint8Array(14 + nameBytes.length);
    meta[0] = NET_MSG.ROM_META;
    meta[1] = peerSlot & 0x03;
    new DataView(meta.buffer).setUint32(2, rom.length >>> 0, true);
    meta.set(crcBytes, 6);
    meta.set(nameBytes, 14);
    try { sendFn(meta); } catch { return; }

    let offset = 0;
    const pumpChunks = () => {
      if (!useWs && (this.peers.get(peerSlot) !== state || dc.readyState !== 'open')) return;
      if (useWs && (this.manualDisconnect || (this.ws && this.ws.readyState !== WebSocket.OPEN))) return;

      let sentBatch = 0;
      while (offset < rom.length) {
        if (!useWs && dc.bufferedAmount > 512 * 1024) {
          setTimeout(pumpChunks, 15);
          return;
        }
        if (useWs && (sentBatch >= 4 || (this.ws?.bufferedAmount || 0) > 128 * 1024)) {
          setTimeout(pumpChunks, 12);
          return;
        }
        const end = Math.min(rom.length, offset + ROM_CHUNK_BYTES);
        const pkt = new Uint8Array(6 + (end - offset));
        pkt[0] = NET_MSG.ROM_CHUNK;
        pkt[1] = peerSlot & 0x03;
        new DataView(pkt.buffer).setUint32(2, offset >>> 0, true);
        pkt.set(rom.subarray(offset, end), 6);
        try {
          sendFn(pkt);
        } catch {
          return;
        }
        offset = end;
        sentBatch++;
      }
    };
    pumpChunks();
  }

  async handleSignal(fromSlot, payloadBytes) {
    if (!this.textDecoder || typeof RTCPeerConnection === 'undefined') return;
    let data;
    try {
      data = JSON.parse(this.textDecoder.decode(payloadBytes));
    } catch {
      return;
    }

    if (data.resetPeer) {
      const existing = this.peers.get(fromSlot);
      // Avoid mid-handshake collision if we already initiated a fresh peer in the last 1200ms
      if (existing && this.mySlot < fromSlot && Date.now() - existing.createdAt < 1200) {
        return;
      }
      if (existing) {
        this.closePeer(fromSlot);
      }
      if (this.roomJoined && (this.playerMask & (1 << fromSlot)) !== 0) {
        this.createPeer(fromSlot, this.mySlot < fromSlot);
      }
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
    const isPolite = this.mySlot > fromSlot;
    try {
      if (data.sdp) {
        const offerCollision =
          data.sdp.type === 'offer' &&
          (state.makingOffer || pc.signalingState !== 'stable');
        state.ignoreOffer = !isPolite && offerCollision;
        if (state.ignoreOffer) return;

        await pc.setRemoteDescription(data.sdp);
        if (this.peers.get(fromSlot) !== state) return;

        while (state.pendingCandidates.length > 0) {
          const cand = state.pendingCandidates.shift();
          try { await pc.addIceCandidate(cand); } catch {}
        }

        if (data.sdp.type === 'offer') {
          const answer = await pc.createAnswer();
          if (this.peers.get(fromSlot) !== state) return;
          await pc.setLocalDescription(answer);
          if (this.peers.get(fromSlot) !== state || !pc.localDescription) return;
          this.sendSignal(fromSlot, { sdp: pc.localDescription });
        }
      } else if (data.candidate) {
        if (!pc.remoteDescription) {
          state.pendingCandidates.push(data.candidate);
          return;
        }
        try {
          await pc.addIceCandidate(data.candidate);
        } catch (err) {
          if (!state.ignoreOffer) throw err;
        }
      }
    } catch {}
  }
}
