import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeGameGenie, parseCheatCode } from '../src/nes/cheats.js';
import { NES } from '../src/nes/nes.js';
import { createBuiltInMazeRom } from '../src/nes/demo-rom.js';

test('Game Genie 6-char and 8-char codes decode accurately', () => {
  // Super Mario Bros. infinite lives: $91D9 CE -> AD
  const gg6 = decodeGameGenie('sxi-opo');
  assert.equal(gg6.addr, 0x91d9);
  assert.equal(gg6.val, 0xad);
  assert.equal(gg6.cmp, null);

  // Super Mario Bros. 3 infinite lives: $9123 DE -> BD
  const gg8 = decodeGameGenie('SLXPLOVS');
  assert.equal(gg8.addr, 0x9123);
  assert.equal(gg8.val, 0xbd);
  assert.equal(gg8.cmp, 0xde);

  assert.throws(() => decodeGameGenie('BAD'));
  assert.throws(() => decodeGameGenie('ABCDEF')); // F is invalid in Game Genie alphabet
});

test('parseCheatCode supports Game Genie, RAM freeze, and raw ROM patches', () => {
  const ram = parseCheatCode('$0F5A:09', 'Inf Lives');
  assert.equal(ram.type, 'ram');
  assert.equal(ram.addr, 0x075a); // $0F5A mirrors to $075A
  assert.equal(ram.val, 0x09);

  const rom = parseCheatCode('91D9:AD:CE');
  assert.equal(rom.type, 'rom');
  assert.equal(rom.addr, 0x91d9);
  assert.equal(rom.val, 0xad);
  assert.equal(rom.cmp, 0xce);
});

test('Bus intercepts ROM cheats with compare check and NES freezes RAM', () => {
  const nes = new NES();
  const romBytes = createBuiltInMazeRom();
  nes.loadROM(romBytes);

  const addr = 0x8010;
  const origByte = nes.bus.cpuRead(addr);
  const wrongCmp = (origByte ^ 0xff) & 0xff;

  // Mismatched compare byte must NOT patch ROM
  nes.setCheats([parseCheatCode(`8010:AA:${wrongCmp.toString(16).padStart(2, '0')}`)]);
  assert.equal(nes.bus.cpuRead(addr), origByte);

  // Matching compare byte MUST patch ROM
  nes.setCheats([parseCheatCode(`8010:AA:${origByte.toString(16).padStart(2, '0')}`)]);
  assert.equal(nes.bus.cpuRead(addr), 0xaa);

  // RAM freeze applies during stepFrame and suppression disables both cleanly
  nes.bus.ram[0x0042] = 0x01;
  nes.setCheats([
    parseCheatCode(`8010:AA:${origByte.toString(16).padStart(2, '0')}`),
    parseCheatCode('0042:63', 'Hold 99'),
  ]);
  nes.stepFrame(false);
  assert.equal(nes.bus.ram[0x0042], 0x63);

  nes.setCheatsSuppressed(true);
  assert.equal(nes.bus.cpuRead(addr), origByte);

  nes.setCheatsSuppressed(false);
  assert.equal(nes.bus.cpuRead(addr), 0xaa);
});
