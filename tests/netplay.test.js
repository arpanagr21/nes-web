import test from 'node:test';
import assert from 'node:assert/strict';
import { NES } from '../src/nes/nes.js';
import { Button } from '../src/nes/controller.js';
import { createBuiltInMazeRom } from '../src/nes/demo-rom.js';
import { NetplayClient } from '../src/nes/netplay.js';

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
