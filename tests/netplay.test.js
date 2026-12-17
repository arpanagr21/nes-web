import test from 'node:test';
import assert from 'node:assert/strict';
import { NES } from '../src/nes/nes.js';
import { Button } from '../src/nes/controller.js';
import { createBuiltInMazeRom } from '../src/nes/demo-rom.js';
import { NetplayClient, NET_MSG, compressZeroRLE, decompressZeroRLE } from '../src/nes/netplay.js';

test('NetplayClient 2P/4P rollback converges to bit-identical state after late packets', () => {
  const nesHost = new NES();
  const nesGuest = new NES();
  const rom = createBuiltInMazeRom();
  nesHost.loadROM(rom);
  nesGuest.loadROM(rom);

  const host = new NetplayClient(nesHost);
  const guest = new NetplayClient(nesGuest);
  host.mySlot = 0;
  guest.mySlot = 1;
  host.roomJoined = true;
  guest.roomJoined = true;
  host.playerMask = 0x03;
  guest.playerMask = 0x03;
  host.inputDelay = 1;
  guest.inputDelay = 1;

  const hostInbox = [];
  const guestInbox = [];
  host.sendBytes = (bytes) => guestInbox.push(new Uint8Array(bytes));
  guest.sendBytes = (bytes) => hostInbox.push(new Uint8Array(bytes));

  // Step 12 frames normally to clear boot wait
  for (let i = 0; i < 12; i++) {
    host.stepFrame(0);
    guest.stepFrame(0);
    while (guestInbox.length) guest.handlePacket(guestInbox.shift());
    while (hostInbox.length) host.handlePacket(hostInbox.shift());
  }

  // Host holds RIGHT; Guest holds DOWN — delay Guest packets by 4 frames to force rollback on Host!
  const delayedForHost = [];
  const p1Right = 1 << Button.RIGHT;
  const p2Down = 1 << Button.DOWN;

  for (let i = 0; i < 8; i++) {
    host.stepFrame(p1Right);
    guest.stepFrame(p2Down);

    // Deliver Host->Guest immediately, buffer Guest->Host for 4 frames
    while (guestInbox.length) guest.handlePacket(guestInbox.shift());
    while (hostInbox.length) delayedForHost.push(hostInbox.shift());

    if (i >= 4) {
      host.handlePacket(delayedForHost.shift());
    }
  }

  // Flush remaining delayed packets and step 2 frames so both apply rollback & settle
  while (delayedForHost.length) host.handlePacket(delayedForHost.shift());
  for (let i = 0; i < 2; i++) {
    host.stepFrame(p1Right);
    guest.stepFrame(p2Down);
    while (guestInbox.length) guest.handlePacket(guestInbox.shift());
    while (hostInbox.length) host.handlePacket(hostInbox.shift());
  }

  assert.ok(host.rollbackCount >= 1, `Expected host rollbackCount >= 1, got ${host.rollbackCount}`);
  assert.equal(nesHost.stateHash(), nesGuest.stateHash(), 'Host and Guest must match bit-for-bit after rollback');
});

test('NetplayClient detachSocket prevents stale onclose reconnect loops', () => {
  const nes = new NES();
  const client = new NetplayClient(nes);
  let oncloseFired = false;
  const fakeOldWs = {
    onopen: () => {},
    onmessage: () => {},
    onerror: () => {},
    onclose: () => { oncloseFired = true; },
    close: () => {
      if (fakeOldWs.onclose) fakeOldWs.onclose();
    },
  };
  client.ws = fakeOldWs;
  client.detachSocket(fakeOldWs);
  assert.equal(oncloseFired, false);
  assert.equal(fakeOldWs.onclose, null);
});

test('NetplayClient ignores inputs before ROOM_INFO and isolates P2 from P1', () => {
  const nes = new NES();
  nes.loadROM(createBuiltInMazeRom());
  const client = new NetplayClient(nes);
  const p2Right = 1 << Button.RIGHT;

  // Before ROOM_INFO arrives, stepFrame must NOT write to inputs[0] (P1)
  client.stepFrame(p2Right);
  assert.equal(client.inputs[0][client.inputDelay], 0);

  // Server assigns slot 1 (P2) via ROOM_INFO
  client.handlePacket(new Uint8Array([0x04, 1, 0x03, 0, 0]));
  assert.equal(client.roomJoined, true);
  assert.equal(client.mySlot, 1);

  client.stepFrame(p2Right);
  assert.equal(client.inputs[0][client.inputDelay], 0, 'P1 input slot must remain 0');
  assert.equal(client.inputs[1][client.inputDelay], p2Right, 'P2 input slot must receive P2 move');
});

test('NetplayClient 10B redundant input packet heals dropped prior frames via rollback', () => {
  const nes = new NES();
  nes.loadROM(createBuiltInMazeRom());
  const client = new NetplayClient(nes);
  client.inputDelay = 0;

  // Assign slot 0 (P1) with P2 present
  client.handlePacket(new Uint8Array([0x04, 0, 0x03, 0, 0]));

  // Advance 3 frames with P2 packet for frame 1 dropped (predicted 0)
  client.stepFrame(0); // frame 0
  client.stepFrame(0); // frame 1 (dropped from P2)
  client.stepFrame(0); // frame 2

  // Now only frame 2 arrives in a 10-byte redundant packet carrying m0(f=2)=0x10, m1(f=1)=0x20, m2(f=0)=0
  const pkt = new Uint8Array(10);
  const dv = new DataView(pkt.buffer);
  pkt[0] = 0x01;
  pkt[1] = 1; // P2
  dv.setUint32(2, 2, true);
  pkt[6] = 0x10; // m0 (frame 2)
  pkt[7] = 0x20; // m1 (frame 1 - healed!)
  pkt[8] = 0x00; // m2 (frame 0)
  pkt[9] = 0x00;
  client.handlePacket(pkt);

  assert.equal(client.inputs[1][1], 0x20, 'Dropped frame 1 must heal from m1');
  assert.equal(client.inputs[1][2], 0x10, 'Frame 2 must apply m0');
  assert.equal(client.confirmedFrame[1], 2);

  // Next step executes rollback for frame 1
  client.stepFrame(0);
  assert.ok(client.rollbackCount >= 1, 'Healing past dropped frame should trigger rollback');
});

test('NetplayClient detects RAM desync via rolling stateHashRing even when Guest is frames ahead and snaps cleanly', () => {
  const nesHost = new NES();
  const nesGuest = new NES();
  const rom = createBuiltInMazeRom();
  nesHost.loadROM(rom);
  nesGuest.loadROM(rom);

  const host = new NetplayClient(nesHost);
  const guest = new NetplayClient(nesGuest);
  host.handlePacket(new Uint8Array([0x04, 0, 0x03, 0, 0]));
  guest.handlePacket(new Uint8Array([0x04, 1, 0x03, 0, 0]));

  const hostInbox = [];
  const guestInbox = [];
  host.sendBytes = (bytes) => guestInbox.push(new Uint8Array(bytes));
  guest.sendBytes = (bytes) => hostInbox.push(new Uint8Array(bytes));

  // Advance 25 frames together, corrupt 1 RAM byte on Guest, then advance to frame 60 so Host emits HASH(40)
  for (let i = 0; i < 25; i++) {
    host.stepFrame(0);
    guest.stepFrame(0);
    while (hostInbox.length) host.handlePacket(hostInbox.shift());
    while (guestInbox.length) guest.handlePacket(guestInbox.shift());
  }

  const heldHashes = [];
  nesGuest.bus.ram[0x0044] ^= 0xff;
  for (let i = 25; i < 60; i++) {
    host.stepFrame(0);
    guest.stepFrame(0);
    while (hostInbox.length) host.handlePacket(hostInbox.shift());
    while (guestInbox.length) {
      const p = guestInbox.shift();
      if (p[0] === 0x02) heldHashes.push(p);
      else guest.handlePacket(p);
    }
  }
  for (let i = 0; i < 4; i++) {
    guest.stepFrame(0);
  }
  assert.equal(guest.frame, 64);
  assert.equal(host.frame, 60);

  // Guest receives Host HASH(40) -> must detect mismatch at frame 40 and request RESYNC_REQ
  while (heldHashes.length) guest.handlePacket(heldHashes.shift());
  while (guestInbox.length) guest.handlePacket(guestInbox.shift());
  assert.ok(hostInbox.some((p) => p[0] === 0x09), 'Guest must emit RESYNC_REQ when historical hash mismatches');

  // Host handles RESYNC_REQ and replies with STATE_SYNC -> Guest snaps to Host RAM & frame 60
  while (hostInbox.length) host.handlePacket(hostInbox.shift());
  while (guestInbox.length) guest.handlePacket(guestInbox.shift());
  assert.equal(guest.frame, host.frame);
  assert.equal(nesGuest.stateHash(), nesHost.stateHash(), 'Guest RAM must match Host bit-for-bit after auto-resync');
});

test('NetplayClient applies out-of-order delayed frame even after later frame bridged gap', () => {
  const nes = new NES();
  nes.loadROM(createBuiltInMazeRom());
  const client = new NetplayClient(nes);
  client.handlePacket(new Uint8Array([0x04, 0, 0x03, 0, 0]));

  client.stepFrame(0); // frame 0
  client.stepFrame(0); // frame 1 (simulated predicting 0)
  client.stepFrame(0); // frame 2

  // Out-of-order 7B packet for frame 2 arrives first (bridging confirmedFrame to 2)
  client.handlePacket(new Uint8Array([0x01, 1, 2, 0, 0, 0, 0x00]));
  assert.equal(client.confirmedFrame[1], 2);

  // Delayed 7B packet for frame 1 arrives later with non-zero button -> must still record and trigger rollback!
  client.handlePacket(new Uint8Array([0x01, 1, 1, 0, 0, 0, 0x08]));
  assert.equal(client.inputs[1][1], 0x08);
  assert.equal(client.rollbackToFrame, 1);
  client.stepFrame(0);
  assert.ok(client.rollbackCount >= 1);
});

test('Zero-RLE compresses STATE_SYNC dramatically and restores bit-exact state', () => {
  const nesHost = new NES();
  const nesGuest = new NES();
  const rom = createBuiltInMazeRom();
  nesHost.loadROM(rom);
  nesGuest.loadROM(rom);

  const host = new NetplayClient(nesHost);
  const guest = new NetplayClient(nesGuest);
  host.handlePacket(new Uint8Array([0x04, 0, 0x03, 0, 0]));
  guest.handlePacket(new Uint8Array([0x04, 1, 0x03, 0, 0]));

  for (let i = 0; i < 10; i++) host.stepFrame(1 << Button.RIGHT);
  let sentSync = null;
  host.sendBytes = (bytes) => { sentSync = new Uint8Array(bytes); };
  host.sendStatePacket(NET_MSG.STATE_SYNC);

  assert.ok(sentSync && sentSync[0] === NET_MSG.STATE_SYNC);
  assert.equal(sentSync[7], 0x5a, 'STATE_SYNC should use NSZ RLE compression');
  assert.ok(sentSync.length < 4000, `Expected compressed state < 4KB, got ${sentSync.length}`);

  guest.handlePacket(sentSync);
  assert.equal(guest.frame, host.frame);
  assert.equal(nesGuest.stateHash(), nesHost.stateHash());

  // Direct round-trip check with alternating + long zero runs
  const sample = new Uint8Array(600);
  sample[0] = 1; sample[305] = 0xff; sample[599] = 7;
  const enc = new Uint8Array(1200);
  const dec = new Uint8Array(600);
  const encLen = compressZeroRLE(sample, enc);
  const decLen = decompressZeroRLE(enc.subarray(0, encLen), dec, sample.length);
  assert.equal(decLen, sample.length);
  assert.deepEqual(dec, sample);
});

test('P2P 7B micro-input decodes 16-bit wrapped frames and heals prior missed frame', () => {
  const nes = new NES();
  nes.loadROM(createBuiltInMazeRom());
  const client = new NetplayClient(nes);
  client.handlePacket(new Uint8Array([0x04, 0, 0x03, 0, 0]));
  client.resetSyncState(65535);

  // Send P2P micro-input for frame 65537 (lo = 1) carrying m0=0x40(65537), m1=0x20(65536), m2=0x10(65535)
  const p2p = new Uint8Array(7);
  const dv = new DataView(p2p.buffer);
  p2p[0] = NET_MSG.P2P_INPUT;
  dv.setUint16(1, 1, true); // 65537 & 0xffff
  p2p[3] = 0x40;
  p2p[4] = 0x20;
  p2p[5] = 0x10;
  p2p[6] = 0x00;

  client.handlePacket(p2p, 1);
  assert.equal(client.confirmedFrame[1], 65537);
  assert.equal(client.inputs[1][65535 & 255], 0x10);
  assert.equal(client.inputs[1][65536 & 255], 0x20);
  assert.equal(client.inputs[1][65537 & 255], 0x40);
});

test('RTT-compensated pace and shouldWaitForPeers avoid slow-motion stalls at 220ms WAN latency', () => {
  const nes = new NES();
  nes.loadROM(createBuiltInMazeRom());
  const guest = new NetplayClient(nes);
  guest.handlePacket(new Uint8Array([0x04, 1, 0x03, 0, 0])); // slot 1 (Guest)
  guest.rttMs = 220;
  guest.frame = 100;
  guest.confirmedFrame[0] = 93; // 7 frames in flight at 220ms RTT
  guest.lastHeardAt[0] = Date.now();

  assert.equal(guest.shouldWaitForPeers(), false, 'Normal 220ms WAN RTT must not freeze simulation');
  assert.equal(guest.getPaceMultiplier(), 1, 'In-flight RTT frames must not trigger false slow-down');
});

test('STATE_SYNC routes directly over reliable P2P syncDc when open', () => {
  const nes = new NES();
  nes.loadROM(createBuiltInMazeRom());
  const host = new NetplayClient(nes);
  host.handlePacket(new Uint8Array([0x04, 0, 0x03, 0, 0]));

  let wsCalled = 0;
  let syncDcPayload = null;
  host.sendBytes = () => { wsCalled++; };
  host.peers.set(1, {
    syncDc: { readyState: 'open', send: (b) => { syncDcPayload = new Uint8Array(b); } },
  });

  host.sendStatePacket(NET_MSG.STATE_SYNC);
  assert.equal(wsCalled, 0, 'STATE_SYNC must bypass WS when syncDc is open');
  assert.ok(syncDcPayload && syncDcPayload[0] === NET_MSG.STATE_SYNC);
});

test('Host streams custom ROM chunks directly over P2P syncDc and Guest verifies CRC32', () => {
  const rom = createBuiltInMazeRom(); // ~40KB multi-chunk (> 16KB chunk size)
  const nesHost = new NES();
  const cartHost = nesHost.loadROM(rom);

  const host = new NetplayClient(nesHost);
  host.setLocalRom(rom, 'Custom Mario Hack', cartHost.crc32);

  let receivedRom = null;
  const nesGuest = new NES();
  const guest = new NetplayClient(nesGuest, {
    onRomReceived: (info) => { receivedRom = info; },
  });

  // Wire mock P2P syncDc channels directly between Host (slot 0) and Guest (slot 1)
  host.peers.set(1, {
    syncDc: { readyState: 'open', bufferedAmount: 0, send: (pkt) => guest.handlePacket(new Uint8Array(pkt), 0) },
  });
  guest.peers.set(0, {
    syncDc: { readyState: 'open', bufferedAmount: 0, send: (pkt) => host.handlePacket(new Uint8Array(pkt), 1) },
  });

  const enc = new TextEncoder();
  const crcBytes = enc.encode(cartHost.crc32);
  const hostInfo = new Uint8Array([0x04, 0, 0x03, 0, 0, ...crcBytes]);
  const guestInfo = new Uint8Array([0x04, 1, 0x03, 0, 0, ...crcBytes]);

  host.handlePacket(hostInfo);
  guest.handlePacket(guestInfo); // triggers maybeRequestP2PRom() -> Host streams chunks -> Guest verifies & triggers onRomReceived

  assert.ok(receivedRom, 'Guest should receive full ROM via P2P');
  assert.equal(receivedRom.name, 'Custom Mario Hack');
  assert.equal(receivedRom.crc32, cartHost.crc32);
  assert.equal(receivedRom.bytes.length, rom.length);
  assert.deepEqual(receivedRom.bytes, rom);
});

test('Host streams custom ROM over WebSocket fallback when P2P syncDc is unavailable', () => {
  const rom = createBuiltInMazeRom();
  const nesHost = new NES();
  const cartHost = nesHost.loadROM(rom);
  const host = new NetplayClient(nesHost);
  host.setLocalRom(rom, 'Fallback ROM', cartHost.crc32);

  let receivedRom = null;
  const nesGuest = new NES();
  const guest = new NetplayClient(nesGuest, {
    onRomReceived: (info) => { receivedRom = info; },
  });

  // No WebRTC peers -> simulate WebSocket relay path directly
  host.sendBytes = (pkt) => guest.handlePacket(new Uint8Array(pkt), null);
  guest.sendBytes = (pkt) => host.handlePacket(new Uint8Array(pkt), null);

  const crcBytes = new TextEncoder().encode(cartHost.crc32);
  host.handlePacket(new Uint8Array([0x04, 0, 0x03, 0, 0, ...crcBytes]));
  guest.handlePacket(new Uint8Array([0x04, 1, 0x03, 0, 0, ...crcBytes]));

  // Guest triggers WS ROM_REQ (same packet the 1.2s fallback timer emits)
  guest.sendBytes(new Uint8Array([NET_MSG.ROM_REQ, guest.mySlot]));

  assert.ok(receivedRom, 'Guest must receive full ROM via WS fallback when P2P fails');
  assert.equal(receivedRom.crc32, cartHost.crc32);
  assert.deepEqual(receivedRom.bytes, rom);
});

test('NES binary snapshots preserve openBus, controller latches, and APU filter state across delayed rollback', () => {
  const rom = createBuiltInMazeRom();
  const nesHost = new NES();
  const nesGuest = new NES();
  nesHost.loadROM(rom);
  nesGuest.loadROM(rom);

  const host = new NetplayClient(nesHost);
  const guest = new NetplayClient(nesGuest);
  host.mySlot = 0;
  guest.mySlot = 1;
  host.roomJoined = true;
  guest.roomJoined = true;
  host.playerMask = 0x03;
  guest.playerMask = 0x03;

  // Seed non-zero openBus & controller state before snapshot
  nesHost.bus.openBus = 0xa5;
  nesGuest.bus.openBus = 0xa5;

  const qH2G = [];
  const qG2H = [];
  let resyncReqCount = 0;
  let tick = 0;
  host.sendBytes = (pkt) => qH2G.push({ at: tick + 12, buf: new Uint8Array(pkt) });
  guest.sendBytes = (pkt) => {
    if (pkt[0] === NET_MSG.RESYNC_REQ) resyncReqCount++;
    qG2H.push({ at: tick + 12, buf: new Uint8Array(pkt) });
  };

  for (; tick < 90; tick++) {
    while (qH2G.length && qH2G[0].at <= tick) guest.handlePacket(qH2G.shift().buf);
    while (qG2H.length && qG2H[0].at <= tick) host.handlePacket(qG2H.shift().buf);
    const p1 = (tick >= 20 && tick < 45) ? (1 << Button.RIGHT) : 0;
    const p2 = (tick >= 30 && tick < 55) ? (1 << Button.DOWN) : 0;
    host.stepFrame(p1);
    guest.stepFrame(p2);
  }
  for (let i = 0; i < 20; i++) {
    while (qH2G.length) guest.handlePacket(qH2G.shift().buf);
    while (qG2H.length) host.handlePacket(qG2H.shift().buf);
    host.stepFrame(0);
    guest.stepFrame(0);
  }

  assert.equal(resyncReqCount, 0, 'Delayed matching HASH packets must not trigger spurious RESYNC_REQ');
  assert.equal(nesHost.stateHash(), nesGuest.stateHash(), 'Rollback with 12f delay must converge bit-identically');
  assert.equal(nesHost.apu.prevIn, nesGuest.apu.prevIn, 'APU DC-filter state must stay identical across headless rollback');
  assert.equal(nesHost.bus.openBus, nesGuest.bus.openBus, 'Bus openBus must stay identical after rollback');
});

test('Guest requests ROM from peers first and only syncs game state after booting matching ROM', () => {
  const rom = createBuiltInMazeRom();
  const nesHost = new NES();
  const cartHost = nesHost.loadROM(rom);
  const host = new NetplayClient(nesHost);
  host.setLocalRom(rom, 'Host Game', cartHost.crc32);

  const statuses = [];
  const guestSent = [];
  const nesGuest = new NES();
  const guest = new NetplayClient(nesGuest, {
    onStatus: (s) => statuses.push(s),
    onRomReceived: ({ bytes, name, crc32 }) => {
      nesGuest.loadROM(bytes);
      guest.setLocalRom(bytes, name, crc32);
      guest.requestResync(true);
    },
  });

  host.sendBytes = (pkt) => guest.handlePacket(new Uint8Array(pkt), null);
  guest.sendBytes = (pkt) => {
    const copy = new Uint8Array(pkt);
    guestSent.push(copy[0]);
    host.handlePacket(copy, null);
  };
  guest.sendSignal = () => {};

  const crcBytes = new TextEncoder().encode(cartHost.crc32);
  host.handlePacket(new Uint8Array([NET_MSG.ROOM_INFO, 0, 0x03, 0, 0, ...crcBytes]));
  host.stepFrame(1 << Button.RIGHT);
  host.stepFrame(1 << Button.RIGHT);

  guest.needsSyncOnJoin = true;
  guest.handlePacket(new Uint8Array([NET_MSG.ROOM_INFO, 1, 0x03, 0, 0, ...crcBytes]));

  // Guest has NOT booted ROM yet: no RESYNC_REQ sent yet, and premature STATE_SYNC is ignored
  assert.ok(statuses.includes('fetching_rom'));
  assert.equal(guestSent.includes(NET_MSG.RESYNC_REQ), false);
  host.sendStatePacket(NET_MSG.STATE_SYNC);
  assert.equal(guest.frame, 0);

  // Guest requests ROM from peers -> receives ROM -> boots -> requests & loads state
  guest.sendBytes(new Uint8Array([NET_MSG.ROM_REQ, guest.mySlot]));
  assert.equal(nesGuest.cartridge?.crc32, cartHost.crc32);
  assert.ok(guestSent.includes(NET_MSG.RESYNC_REQ));
  assert.ok(statuses.includes('synced'));
  assert.equal(guest.frame, host.frame);
  assert.equal(nesGuest.stateHash(), nesHost.stateHash());
});

test('Eager keypress input dispatch, AUTO delay tiers, and 1-frame Run-Ahead keep canonical state exact', () => {
  const rom = createBuiltInMazeRom();
  const nesHost = new NES();
  nesHost.loadROM(rom);
  const host = new NetplayClient(nesHost);
  host.autoInputDelay = true;

  // Test AUTO input delay across P2P LAN vs WAN RTT tiers
  host.peers.set(1, { dc: { readyState: 'open' } });
  host.playerMask = 0x03;
  host.mySlot = 0;
  host.roomJoined = true;
  host.rttMs = 3;
  assert.equal(host.getEffectiveInputDelay(), 0);
  host.rttMs = 45;
  assert.equal(host.getEffectiveInputDelay(), 1);
  host.rttMs = 150;
  assert.equal(host.getEffectiveInputDelay(), 2);

  // Eager input sends packet immediately before stepFrame ticks
  const sent = [];
  host.peers.delete(1);
  host.sendBytes = (pkt) => sent.push(new Uint8Array(pkt));
  host.rttMs = 3;
  host.sendEagerInput(1 << Button.A);
  host.sendEagerInput(1 << Button.A); // duplicate mask ignored
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], NET_MSG.INPUT);
  assert.equal(sent[0][6], 1 << Button.A);

  // 1-frame Run-Ahead renders ahead without mutating canonical NES hash or queuing extra audio
  nesHost.stepFrame(true);
  nesHost.consumeAudioSamples();
  const canonicalHash = nesHost.stateHash();
  const snapBuf = new Uint8Array(24576);
  const len = nesHost.saveBinaryState(snapBuf);
  nesHost.stepFrame(true, false);
  assert.equal(nesHost.consumeAudioSamples().length, 0);
  nesHost.loadBinaryState(snapBuf.subarray(0, len));
  assert.equal(nesHost.stateHash(), canonicalHash);
});

test('Phone-as-Controller (controllerOnly) skips ROM download and drives TV Host ports cleanly', () => {
  const rom = createBuiltInMazeRom();
  const nesHost = new NES();
  const cartHost = nesHost.loadROM(rom);
  const tvHost = new NetplayClient(nesHost);
  tvHost.tvMode = true;

  const phone1Nes = new NES(); // empty emulator on Phone 1
  const phone2Nes = new NES(); // empty emulator on Phone 2
  const phone1 = new NetplayClient(phone1Nes);
  const phone2 = new NetplayClient(phone2Nes);
  phone1.controllerOnly = true;
  phone2.controllerOnly = true;

  const hostOut = [];
  tvHost.sendBytes = (pkt) => hostOut.push(new Uint8Array(pkt));
  phone1.sendBytes = (pkt) => {
    const p = new Uint8Array(pkt);
    if (p[0] === NET_MSG.PAD_INPUT) p[1] = (p[1] & 0x0c) | 1;
    tvHost.handlePacket(p, null);
  };
  phone2.sendBytes = (pkt) => {
    const p = new Uint8Array(pkt);
    if (p[0] === NET_MSG.PAD_INPUT) p[1] = (p[1] & 0x0c) | 2;
    tvHost.handlePacket(p, null);
  };

  const crcBytes = new TextEncoder().encode(cartHost.crc32);
  tvHost.handlePacket(new Uint8Array([NET_MSG.ROOM_INFO, 0, 0x07, 2, 0, ...crcBytes]));
  phone1.handlePacket(new Uint8Array([NET_MSG.ROOM_INFO, 1, 0x07, 2, 0, ...crcBytes]));
  phone2.handlePacket(new Uint8Array([NET_MSG.ROOM_INFO, 2, 0x07, 2, 0, ...crcBytes]));

  assert.equal(phone1.needsRoomRom(), false);
  assert.equal(phone2.needsRoomRom(), false);
  assert.equal(phone1.getLockedPortForSlot(1), 0);
  assert.equal(phone2.getLockedPortForSlot(2), 1);

  phone1.sendPadMask(1 << Button.RIGHT);
  phone2.sendPadMask(1 << Button.A);

  assert.equal(tvHost.padPeerMask, 0x06);
  assert.equal(tvHost.padSlotMasks[1], 1 << Button.RIGHT);
  assert.equal(tvHost.padSlotPorts[1], 0);
  assert.equal(tvHost.padSlotMasks[2], 1 << Button.A);
  assert.equal(tvHost.padSlotPorts[2], 1);

  // Spoof attempt on direct P2P channel: Phone 2 claims port 0 (P1), host rejects spoof and locks slot 2 -> port 1 (P2)
  tvHost.handlePacket(new Uint8Array([NET_MSG.PAD_INPUT, (0 << 2) | 2, 1 << Button.START]), 2);
  assert.equal(tvHost.padSlotPorts[2], 1);
  assert.equal(tvHost.padSlotMasks[2], 1 << Button.START);

  // Release clears keepalive cleanly
  phone1.sendPadMask(0);
  phone2.sendPadMask(0);

  // Reliable ordered syncDc preferred over unordered dc for pad inputs
  const syncSent = [];
  const udpSent = [];
  phone1.peers.set(0, {
    dc: { readyState: 'open', bufferedAmount: 0, send: (p) => udpSent.push(new Uint8Array(p)) },
    syncDc: { readyState: 'open', bufferedAmount: 0, send: (p) => syncSent.push(new Uint8Array(p)) },
  });
  phone1.sendPadMask(1 << Button.START);
  phone1.sendPadMask(0);
  assert.equal(syncSent.length, 2);
  assert.equal(udpSent.length, 0);

  tvHost.peers.set(1, { dc: { readyState: 'open' } });
  tvHost.peers.set(2, { dc: { readyState: 'open' } });
  tvHost.rttMs = 3;
  assert.equal(tvHost.isLocalWifiP2P(), true);

  // When Host plays as P1 (tvMode=false), remote pad slot 1 is locked to P2 (even if spoofing port 0)
  const normalHostNes = new NES();
  const c2 = normalHostNes.loadROM(rom);
  const normalHost = new NetplayClient(normalHostNes);
  normalHost.mySlot = 0;
  normalHost.roomJoined = true;
  normalHost.playerMask = 0x03;
  normalHost.handlePacket(new Uint8Array([NET_MSG.PAD_INPUT, (0 << 2) | 1, 1 << Button.DOWN]), null);
  normalHost.stepFrame(1 << Button.RIGHT);
  assert.equal(normalHostNes.controller1.state, 1 << Button.RIGHT);
  assert.equal(normalHostNes.controller2.state, 1 << Button.DOWN);
  assert.equal(c2.crc32, cartHost.crc32);
});

test('NetplayClient queues early signals before ROOM_INFO, detects LAN via syncDc/candidate type, and auto-renegotiates non-LAN peers', async () => {
  const rom = createBuiltInMazeRom();
  const nes = new NES();
  const cart = nes.loadROM(rom);
  const pad = new NetplayClient(nes);
  pad.controllerOnly = true;

  // Early WebRTC signal arriving BEFORE ROOM_INFO must be queued and delivered once ROOM_INFO sets mySlot
  const handledSignals = [];
  pad.handleSignal = (fromSlot, payload) => handledSignals.push({ fromSlot, text: new TextDecoder().decode(payload) });
  const earlySignal = new TextEncoder().encode('{"resetPeer":true}');
  pad.handlePacket(new Uint8Array([NET_MSG.SIGNAL, 0, 1, ...earlySignal]));
  assert.equal(pad.queuedSignals.length, 1);

  const crcBytes = new TextEncoder().encode(cart.crc32);
  pad.handlePacket(new Uint8Array([NET_MSG.ROOM_INFO, 1, 0x03, 2, 0, ...crcBytes]));
  assert.equal(handledSignals.length, 1);
  assert.equal(handledSignals[0].fromSlot, 0);

  // controllerOnly recognizes syncDc P2P + explicit LAN candidate evidence even if RTT fluctuates > 20ms
  const syncEchoes = [];
  pad.peers.set(0, {
    dc: null,
    syncDc: { readyState: 'open', send: (p) => syncEchoes.push(new Uint8Array(p)) },
    transportKind: 'lan',
  });
  pad.rttMs = 24;
  assert.equal(pad.getTransportLabel(), 'P2P');
  assert.equal(pad.isLocalWifiP2P(), true);

  // PING sent over syncDc gets PONG back over syncDc when dc is not open
  const host = new NetplayClient(nes);
  host.mySlot = 0;
  host.roomJoined = true;
  host.playerMask = 0x03;
  const pongs = [];
  host.peers.set(1, { dc: null, syncDc: { readyState: 'open', send: (p) => pongs.push(new Uint8Array(p)) } });
  const ping = new Uint8Array(9);
  ping[0] = NET_MSG.PING;
  new DataView(ping.buffer).setFloat64(1, 123.5, true);
  host.handlePacket(ping, 1);
  assert.equal(pongs.length, 1);
  assert.equal(pongs[0][0], NET_MSG.PONG);

  // onNetworkChanged keeps LAN peers untouched while renegotiating non-LAN peers
  const resetTargets = [];
  const origRTCPeer = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = class MockRTC {
    createDataChannel() { return { readyState: 'open', close() {} }; }
    close() {}
  };
  try {
    host.sendSignal = (to, payload) => resetTargets.push({ to, payload });
    host.wsUrl = 'ws://test/ws';
    host.connected = true;
    host.playerMask = 0x07; // slots 1 and 2 active
    host.peers.set(1, {
      pc: { close() {} },
      dc: { readyState: 'open', close() {} },
      syncDc: { readyState: 'open', close() {} },
      transportKind: 'lan',
      createdAt: Date.now(),
    });
    host.peers.set(2, {
      pc: { close() {} },
      dc: { readyState: 'open', close() {} },
      syncDc: { readyState: 'open', close() {} },
      transportKind: 'wan',
      createdAt: Date.now() - 6000,
    });
    host.onNetworkChanged('network-change');
    assert.equal(resetTargets.length, 1);
    assert.equal(resetTargets[0].to, 2);
    assert.equal(resetTargets[0].payload.resetPeer, true);
  } finally {
    host.closeAllPeers();
    if (origRTCPeer === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = origRTCPeer;
  }
});

test('netplay reconcilePeers avoids reset glare and unlockLanIp safely triggers LAN renegotiation', async () => {
  const nes = new NES();
  nes.loadROM(createBuiltInMazeRom());
  nes.reset();

  const origRTCPeer = globalThis.RTCPeerConnection;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.RTCPeerConnection = class MockRTC {
    constructor() { this.connectionState = 'new'; }
    createDataChannel() { return { readyState: 'connecting', close() {} }; }
    createOffer() { return Promise.resolve({ type: 'offer', sdp: 'v=0' }); }
    setLocalDescription() { return Promise.resolve(); }
    close() { this.connectionState = 'closed'; }
  };

  const client = new NetplayClient(nes);
  try {
    const signals = [];
    client.sendSignal = (to, payload) => signals.push({ to, payload });
    client.connected = true;
    client.roomJoined = true;

    // Responder (mySlot=1 > target=0) does NOT reset a stalled peer in reconcilePeers()
    client.mySlot = 1;
    client.playerMask = 0x03;
    client.peers.set(0, {
      pc: { close() {} },
      dc: { readyState: 'connecting', close() {} },
      syncDc: { readyState: 'connecting', close() {} },
      createdAt: Date.now() - 12000,
    });
    client.reconcilePeers();
    assert.equal(signals.length, 0);

    // Initiator (mySlot=0 < target=1) waits >= 9000ms before resetting, ignoring fresh resetPeer glare
    client.peers.clear();
    client.mySlot = 0;
    const freshCreatedAt = Date.now() - 200;
    const freshPeer = {
      pc: { close() {} },
      dc: { readyState: 'connecting', close() {} },
      syncDc: { readyState: 'connecting', close() {} },
      createdAt: freshCreatedAt,
    };
    client.peers.set(1, freshPeer);
    await client.handleSignal(1, new TextEncoder().encode(JSON.stringify({ resetPeer: true })));
    assert.equal(client.peers.get(1), freshPeer);

    client.reconcilePeers();
    assert.equal(signals.length, 0);

    freshPeer.createdAt = Date.now() - 9500;
    client.reconcilePeers();
    assert.equal(signals.some((s) => s.to === 1 && s.payload.resetPeer), true);

    // unlockLanIp({ silent: true }) never calls getUserMedia when permission is 'prompt'
    let gumCalls = 0;
    let stoppedTracks = 0;
    let permState = 'prompt';
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        permissions: { query: async () => ({ state: permState }) },
        mediaDevices: {
          getUserMedia: async () => {
            gumCalls++;
            return { getTracks: () => [{ stop: () => { stoppedTracks++; } }] };
          },
        },
      },
    });
    assert.equal(await client.unlockLanIp({ silent: true }), false);
    assert.equal(gumCalls, 0);

    // Once 'granted', unlockLanIp({ silent: true }) acquires & immediately stops tracks and renegotiates WAN peers
    permState = 'granted';
    client.peers.set(1, {
      pc: { close() {} },
      dc: { readyState: 'open', close() {} },
      syncDc: { readyState: 'open', close() {} },
      transportKind: 'wan',
      createdAt: Date.now() - 5000,
    });
    const beforeUnlockSignals = signals.length;
    assert.equal(await client.unlockLanIp({ silent: true }), true);
    assert.equal(gumCalls, 1);
    assert.equal(stoppedTracks, 1);
    assert.equal(client.lanIpUnlocked, true);
    assert.equal(signals.slice(beforeUnlockSignals).some((s) => s.to === 1 && s.payload.resetPeer), true);
  } finally {
    client.closeAllPeers();
    if (origRTCPeer === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = origRTCPeer;
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    else delete globalThis.navigator;
  }
});
