/**
 * Tiny 6502 assembler + built-in playable "MOJ MAZE" NES homebrew ROM (Mapper 0 NROM).
 * Lets users play immediately with zero external ROMs, demonstrating CPU, PPU tiles/sprites/HUD,
 * controller input, OAM DMA, and APU sound effects.
 */

class Mini6502Assembler {
  constructor(origin = 0xc000) {
    this.origin = origin;
    this.bytes = [];
    this.labels = new Map();
    this.fixups = [];
  }

  get pc() {
    return this.origin + this.bytes.length;
  }

  label(name) {
    if (this.labels.has(name)) {
      throw new Error(`Duplicate label: ${name}`);
    }
    this.labels.set(name, this.pc);
  }

  emit(...vals) {
    for (const v of vals) {
      this.bytes.push(v & 0xff);
    }
  }

  emit16(val) {
    this.bytes.push(val & 0xff, (val >> 8) & 0xff);
  }

  emitAddrRef(labelName) {
    this.fixups.push({ pos: this.bytes.length, type: 'abs', label: labelName });
    this.bytes.push(0, 0);
  }

  emitRelRef(labelName) {
    this.fixups.push({ pos: this.bytes.length, type: 'rel', label: labelName, fromPc: this.pc + 1 });
    this.bytes.push(0);
  }

  sei() { this.emit(0x78); }
  cli() { this.emit(0x58); }
  cld() { this.emit(0xd8); }
  clc() { this.emit(0x18); }
  sec() { this.emit(0x38); }
  nop() { this.emit(0xea); }
  txs() { this.emit(0x9a); }
  tax() { this.emit(0xaa); }
  tay() { this.emit(0xa8); }
  txa() { this.emit(0x8a); }
  tya() { this.emit(0x98); }
  inx() { this.emit(0xe8); }
  iny() { this.emit(0xc8); }
  dex() { this.emit(0xca); }
  dey() { this.emit(0x88); }
  pha() { this.emit(0x48); }
  pla() { this.emit(0x68); }
  rti() { this.emit(0x40); }
  rts() { this.emit(0x60); }

  aslA() { this.emit(0x0a); }
  lsrA() { this.emit(0x4a); }
  rorZp(z) { this.emit(0x66, z); }

  ldaImm(v) { this.emit(0xa9, v); }
  ldaZp(z) { this.emit(0xa5, z); }
  ldaAbs(a) { this.emit(0xad); this.emit16(a); }
  ldaAbsX(a) { this.emit(0xbd); this.emit16(a); }
  ldaAbsXLabel(l) { this.emit(0xbd); this.emitAddrRef(l); }
  ldaIndY(z) { this.emit(0xb1, z); }

  ldxImm(v) { this.emit(0xa2, v); }
  ldxZp(z) { this.emit(0xa6, z); }
  ldyImm(v) { this.emit(0xa0, v); }
  ldyZp(z) { this.emit(0xa4, z); }

  staZp(z) { this.emit(0x85, z); }
  staAbs(a) { this.emit(0x8d); this.emit16(a); }
  staAbsX(a) { this.emit(0x9d); this.emit16(a); }
  staAbsY(a) { this.emit(0x99); this.emit16(a); }
  stxZp(z) { this.emit(0x86, z); }
  stxAbs(a) { this.emit(0x8e); this.emit16(a); }
  styZp(z) { this.emit(0x84, z); }

  incZp(z) { this.emit(0xe6, z); }
  decZp(z) { this.emit(0xc6, z); }

  adcImm(v) { this.emit(0x69, v); }
  adcZp(z) { this.emit(0x65, z); }
  sbcImm(v) { this.emit(0xe9, v); }
  sbcZp(z) { this.emit(0xe5, z); }

  andImm(v) { this.emit(0x29, v); }
  oraImm(v) { this.emit(0x09, v); }
  oraZp(z) { this.emit(0x05, z); }
  eorImm(v) { this.emit(0x49, v); }

  cmpImm(v) { this.emit(0xc9, v); }
  cpxImm(v) { this.emit(0xe0, v); }
  cpyImm(v) { this.emit(0xc0, v); }
  bitAbs(a) { this.emit(0x2c); this.emit16(a); }

  bcc(l) { this.emit(0x90); this.emitRelRef(l); }
  bcs(l) { this.emit(0xb0); this.emitRelRef(l); }
  beq(l) { this.emit(0xf0); this.emitRelRef(l); }
  bne(l) { this.emit(0xd0); this.emitRelRef(l); }
  bpl(l) { this.emit(0x10); this.emitRelRef(l); }

  jmp(l) { this.emit(0x4c); this.emitAddrRef(l); }
  jsr(l) { this.emit(0x20); this.emitAddrRef(l); }

  data(...vals) {
    this.emit(...vals);
  }

  labelAddrBytes(labelName) {
    this.fixups.push({ pos: this.bytes.length, type: 'abs', label: labelName });
    this.bytes.push(0, 0);
  }

  resolve(sizeBytes = 16384, vectors = {}) {
    for (const fix of this.fixups) {
      if (!this.labels.has(fix.label)) {
        throw new Error(`Undefined label: ${fix.label}`);
      }
      const target = this.labels.get(fix.label);
      if (fix.type === 'abs') {
        this.bytes[fix.pos] = target & 0xff;
        this.bytes[fix.pos + 1] = (target >> 8) & 0xff;
      } else {
        const diff = target - fix.fromPc;
        if (diff < -128 || diff > 127) {
          throw new Error(`Branch out of range to ${fix.label}: ${diff}`);
        }
        this.bytes[fix.pos] = diff & 0xff;
      }
    }

    const out = new Uint8Array(sizeBytes);
    if (this.bytes.length > sizeBytes - 6) {
      throw new Error(`PRG overflow: ${this.bytes.length} bytes`);
    }
    out.set(this.bytes, 0);

    const setVec = (offset, labelName) => {
      const addr = this.labels.get(labelName) || 0xc000;
      out[offset] = addr & 0xff;
      out[offset + 1] = (addr >> 8) & 0xff;
    };
    setVec(sizeBytes - 6, vectors.nmi || 'nmi');
    setVec(sizeBytes - 4, vectors.reset || 'reset');
    setVec(sizeBytes - 2, vectors.irq || 'irq');
    return out;
  }
}

function encodeTile(rows) {
  const bytes = new Uint8Array(16);
  for (let y = 0; y < 8; y++) {
    let lo = 0;
    let hi = 0;
    const row = rows[y] || '........';
    for (let x = 0; x < 8; x++) {
      const ch = row[x] || '.';
      const val = ch === '.' ? 0 : ch === '1' ? 1 : ch === '2' ? 2 : 3;
      const bit = 7 - x;
      if (val & 1) lo |= (1 << bit);
      if (val & 2) hi |= (1 << bit);
    }
    bytes[y] = lo;
    bytes[y + 8] = hi;
  }
  return bytes;
}

function buildChrRom() {
  const chr = new Uint8Array(8192);
  const putTile = (idx, rows) => {
    chr.set(encodeTile(rows), idx * 16);
  };

  // Tile 0: Empty
  putTile(0, [
    '........',
    '........',
    '........',
    '........',
    '........',
    '........',
    '........',
    '........',
  ]);

  // Tile 1: Brick Wall
  putTile(1, [
    '33333333',
    '32223221',
    '32223221',
    '33333333',
    '32132223',
    '32132223',
    '31131113',
    '33333333',
  ]);

  // Tile 2: Gem / Coin
  putTile(2, [
    '........',
    '...33...',
    '..3223..',
    '.321123.',
    '.321123.',
    '..3223..',
    '...33...',
    '........',
  ]);

  // Tile 3: Exit Portal
  putTile(3, [
    '.333333.',
    '32222223',
    '32111123',
    '32133123',
    '32133123',
    '32111123',
    '32222223',
    '.333333.',
  ]);

  // Tile 4: Player Hero Sprite
  putTile(4, [
    '..3333..',
    '.322223.',
    '32111123',
    '32131323',
    '32222223',
    '.323323.',
    '.32..23.',
    '.33..33.',
  ]);

  // Tile 5: Enemy Spark Sprite
  putTile(5, [
    '..3333..',
    '.322223.',
    '32132133',
    '32132133',
    '32222223',
    '32233223',
    '32.22.23',
    '........',
  ]);

  // Tile 6: Subtle Floor Dot
  putTile(6, [
    '........',
    '........',
    '........',
    '...1....',
    '........',
    '........',
    '........',
    '........',
  ]);

  // Digits 0-9 at tiles 0x10..0x19
  const digits = [
    ['.33333..', '33...33.', '33..333.', '33.3.33.', '333..33.', '33...33.', '.33333..', '........'],
    ['...33...', '..333...', '...33...', '...33...', '...33...', '...33...', '.333333.', '........'],
    ['.33333..', '33...33.', '.....33.', '..3333..', '.33.....', '33......', '3333333.', '........'],
    ['.33333..', '33...33.', '.....33.', '..3333..', '.....33.', '33...33.', '.33333..', '........'],
    ['....333.', '...3333.', '..33.33.', '.33..33.', '3333333.', '.....33.', '.....33.', '........'],
    ['3333333.', '33......', '333333..', '.....33.', '.....33.', '33...33.', '.33333..', '........'],
    ['.33333..', '33......', '333333..', '33...33.', '33...33.', '33...33.', '.33333..', '........'],
    ['3333333.', '.....33.', '....33..', '...33...', '..33....', '..33....', '..33....', '........'],
    ['.33333..', '33...33.', '33...33.', '.33333..', '33...33.', '33...33.', '.33333..', '........'],
    ['.33333..', '33...33.', '33...33.', '.333333.', '.....33.', '....33..', '.3333...', '........'],
  ];
  digits.forEach((d, i) => putTile(0x10 + i, d));

  // Letters at 0x20+
  const letters = {
    0x20: ['33...33.', '333.333.', '3333333.', '33.3.33.', '33...33.', '33...33.', '33...33.', '........'], // M
    0x21: ['.33333..', '33...33.', '33...33.', '33...33.', '33...33.', '33...33.', '.33333..', '........'], // O
    0x22: ['.....33.', '.....33.', '.....33.', '.....33.', '33...33.', '33...33.', '.33333..', '........'], // J
    0x23: ['.33333..', '33...33.', '33...33.', '3333333.', '33...33.', '33...33.', '33...33.', '........'], // A
    0x24: ['3333333.', '....33..', '...33...', '..33....', '.33.....', '33......', '3333333.', '........'], // Z
    0x25: ['3333333.', '33......', '33......', '333333..', '33......', '33......', '3333333.', '........'], // E
    0x26: ['33......', '33......', '33......', '33......', '33......', '33......', '3333333.', '........'], // L
    0x27: ['33...33.', '33...33.', '33...33.', '.33.33..', '..333...', '..333...', '...3....', '........'], // V
    0x28: ['........', '..33....', '..33....', '........', '..33....', '..33....', '........', '........'], // :
    0x29: ['.33333..', '33......', '33......', '33..333.', '33...33.', '33...33.', '.33333..', '........'], // G
  };
  for (const [idx, rows] of Object.entries(letters)) {
    putTile(Number(idx), rows);
  }

  return chr;
}

const MAZES = [
  [
    '################',
    '#..#.....G....##',
    '#..#.###.####..#',
    '#..G.#...#..G..#',
    '####.#.#.#.###.#',
    '#....#.#...#...#',
    '#.####.###.#.#.#',
    '#.#..G...#...#.#',
    '#.#.####.###.#.#',
    '#...#..G.....#E#',
    '###.#.########.#',
    '#G.............#',
    '################',
  ],
  [
    '################',
    '#..G..#.....G..#',
    '#.###.#.######.#',
    '#.#...#......#.#',
    '#.#.########.#.#',
    '#...#..G...#...#',
    '###.#.####.#.###',
    '#G..#.#..#.#..G#',
    '#.#.#.#..#.#.#.#',
    '#.#...#E.#...#.#',
    '#.#####..#####.#',
    '#.......G......#',
    '################',
  ],
  [
    '################',
    '#...#....G.....#',
    '#.#.#.########.#',
    '#.#G..#......#.#',
    '#.#####.####.#.#',
    '#.....#.#G.#...#',
    '#.###.#.#..###.#',
    '#.#G..#.#....#.#',
    '#.#.###.####.#.#',
    '#.#........#G#.#',
    '#.########.###.#',
    '#.........G...E#',
    '################',
  ],
];

function encodeMaze(lines) {
  const out = [];
  for (let r = 0; r < 13; r++) {
    const line = lines[r];
    for (let c = 0; c < 16; c++) {
      const ch = line[c];
      if (ch === '#') out.push(1);
      else if (ch === 'G') out.push(2);
      else if (ch === 'E') out.push(3);
      else out.push(0);
    }
  }
  return out;
}

export function createBuiltInMazeRom() {
  const a = new Mini6502Assembler(0xc000);

  const ZP_PAD = 0x00;
  const ZP_PREV_PAD = 0x01;
  const ZP_PX = 0x02;
  const ZP_PY = 0x03;
  const ZP_EX = 0x04;
  const ZP_EY = 0x05;
  const ZP_EDIR = 0x06;
  const ZP_GEMS = 0x07;
  const ZP_LEVEL = 0x08;
  const ZP_NMI_DONE = 0x09;
  const ZP_TMP0 = 0x0a;
  const ZP_TMP1 = 0x0b;
  const ZP_TMP2 = 0x0c;
  const ZP_PTR_LO = 0x0e;
  const ZP_PTR_HI = 0x0f;
  const ZP_DIRTY = 0x10;
  const ZP_DIRTY_IDX = 0x11;
  const ZP_SCORE = 0x12;
  const ZP_ROW = 0x13;
  const ZP_COL = 0x14;
  const ZP_GRID_IDX = 0x15;
  const ZP_CUR_PAD = 0x16;
  const ZP_CUR_X = 0x17;
  const ZP_CUR_Y = 0x18;
  const ZP_LEVEL_WON = 0x19;

  // Players 2..4 + Four Score detection
  const ZP_PAD2 = 0x20;
  const ZP_PAD3 = 0x21;
  const ZP_PAD4 = 0x22;
  const ZP_SIG1 = 0x23;
  const ZP_SIG2 = 0x24;
  const ZP_PX2 = 0x25;
  const ZP_PY2 = 0x26;
  const ZP_PX3 = 0x27;
  const ZP_PY3 = 0x28;
  const ZP_PX4 = 0x29;
  const ZP_PY4 = 0x2a;
  const ZP_ACT2 = 0x2b;
  const ZP_ACT3 = 0x2c;
  const ZP_ACT4 = 0x2d;

  const GRID_RAM = 0x0300;
  const OAM_BUF = 0x0200;

  // RESET
  a.label('reset');
  a.sei();
  a.cld();
  a.ldxImm(0x40);
  a.stxAbs(0x4017);
  a.ldxImm(0xff);
  a.txs();
  a.inx();
  a.stxAbs(0x2000);
  a.stxAbs(0x2001);
  a.stxAbs(0x4010);

  a.label('vwait1');
  a.bitAbs(0x2002);
  a.bpl('vwait1');

  a.ldaImm(0x00);
  a.ldxImm(0x00);
  a.label('clrram');
  a.staAbsX(0x0000);
  a.staAbsX(0x0100);
  a.staAbsX(0x0300);
  a.staAbsX(0x0400);
  a.staAbsX(0x0500);
  a.staAbsX(0x0600);
  a.staAbsX(0x0700);
  a.ldaImm(0xfe);
  a.staAbsX(OAM_BUF);
  a.ldaImm(0x00);
  a.inx();
  a.bne('clrram');

  a.label('vwait2');
  a.bitAbs(0x2002);
  a.bpl('vwait2');

  // Enable APU Pulse 1 + Noise
  a.ldaImm(0x09);
  a.staAbs(0x4015);

  // Load 32-byte palette
  a.ldaAbs(0x2002);
  a.ldaImm(0x3f);
  a.staAbs(0x2006);
  a.ldaImm(0x00);
  a.staAbs(0x2006);
  a.ldxImm(0x00);
  a.label('pal_loop');
  a.ldaAbsXLabel('palette_data');
  a.staAbs(0x2007);
  a.inx();
  a.cpxImm(32);
  a.bne('pal_loop');

  a.ldaImm(0x00);
  a.staZp(ZP_LEVEL);
  a.staZp(ZP_SCORE);
  a.jsr('load_level');

  a.ldaImm(0x80);
  a.staAbs(0x2000);
  a.ldaImm(0x1e);
  a.staAbs(0x2001);

  // Main Loop
  a.label('main_loop');
  a.ldaImm(0x00);
  a.staZp(ZP_NMI_DONE);
  a.label('wait_nmi');
  a.ldaZp(ZP_NMI_DONE);
  a.beq('wait_nmi');

  a.jsr('read_pad');

  // Start resets current level
  a.ldaZp(ZP_PAD);
  a.andImm(0x08);
  a.beq('no_restart');
  a.ldaZp(ZP_PREV_PAD);
  a.andImm(0x08);
  a.bne('no_restart');
  a.jsr('load_level');
  a.jmp('main_loop');
  a.label('no_restart');

  // Reset win flag & step P1
  a.ldaImm(0x00);
  a.staZp(ZP_LEVEL_WON);

  a.ldaZp(ZP_PAD);
  a.staZp(ZP_CUR_PAD);
  a.ldaZp(ZP_PX);
  a.staZp(ZP_CUR_X);
  a.ldaZp(ZP_PY);
  a.staZp(ZP_CUR_Y);
  a.jsr('step_cur_player');
  a.ldaZp(ZP_CUR_X);
  a.staZp(ZP_PX);
  a.ldaZp(ZP_CUR_Y);
  a.staZp(ZP_PY);
  a.ldaZp(ZP_LEVEL_WON);
  a.beq('chk_p2');
  a.jsr('load_level');
  a.jmp('main_loop');

  // Step P2 if active
  a.label('chk_p2');
  a.ldaZp(ZP_ACT2);
  a.beq('chk_p3');
  a.ldaZp(ZP_PAD2);
  a.staZp(ZP_CUR_PAD);
  a.ldaZp(ZP_PX2);
  a.staZp(ZP_CUR_X);
  a.ldaZp(ZP_PY2);
  a.staZp(ZP_CUR_Y);
  a.jsr('step_cur_player');
  a.ldaZp(ZP_CUR_X);
  a.staZp(ZP_PX2);
  a.ldaZp(ZP_CUR_Y);
  a.staZp(ZP_PY2);
  a.ldaZp(ZP_LEVEL_WON);
  a.beq('chk_p3');
  a.jsr('load_level');
  a.jmp('main_loop');

  // Step P3 if active
  a.label('chk_p3');
  a.ldaZp(ZP_ACT3);
  a.beq('chk_p4');
  a.ldaZp(ZP_PAD3);
  a.staZp(ZP_CUR_PAD);
  a.ldaZp(ZP_PX3);
  a.staZp(ZP_CUR_X);
  a.ldaZp(ZP_PY3);
  a.staZp(ZP_CUR_Y);
  a.jsr('step_cur_player');
  a.ldaZp(ZP_CUR_X);
  a.staZp(ZP_PX3);
  a.ldaZp(ZP_CUR_Y);
  a.staZp(ZP_PY3);
  a.ldaZp(ZP_LEVEL_WON);
  a.beq('chk_p4');
  a.jsr('load_level');
  a.jmp('main_loop');

  // Step P4 if active
  a.label('chk_p4');
  a.ldaZp(ZP_ACT4);
  a.beq('after_tile');
  a.ldaZp(ZP_PAD4);
  a.staZp(ZP_CUR_PAD);
  a.ldaZp(ZP_PX4);
  a.staZp(ZP_CUR_X);
  a.ldaZp(ZP_PY4);
  a.staZp(ZP_CUR_Y);
  a.jsr('step_cur_player');
  a.ldaZp(ZP_CUR_X);
  a.staZp(ZP_PX4);
  a.ldaZp(ZP_CUR_Y);
  a.staZp(ZP_PY4);
  a.ldaZp(ZP_LEVEL_WON);
  a.beq('after_tile');
  a.jsr('load_level');
  a.jmp('main_loop');

  a.label('after_tile');
  // Enemy patrol
  a.ldaZp(ZP_EDIR);
  a.bne('enemy_left');
  a.incZp(ZP_EX);
  a.ldaZp(ZP_EX);
  a.cmpImm(224);
  a.bcc('enemy_done');
  a.ldaImm(0x01);
  a.staZp(ZP_EDIR);
  a.jmp('enemy_done');
  a.label('enemy_left');
  a.decZp(ZP_EX);
  a.ldaZp(ZP_EX);
  a.cmpImm(24);
  a.bcs('enemy_done');
  a.ldaImm(0x00);
  a.staZp(ZP_EDIR);
  a.label('enemy_done');

  // Write OAM sprites: 0=P1, 1=Enemy, 2=P2, 3=P3, 4=P4
  a.ldaZp(ZP_PY);
  a.staAbs(OAM_BUF + 0);
  a.ldaImm(0x04);
  a.staAbs(OAM_BUF + 1);
  a.ldaImm(0x00);
  a.staAbs(OAM_BUF + 2);
  a.ldaZp(ZP_PX);
  a.staAbs(OAM_BUF + 3);

  a.ldaZp(ZP_EY);
  a.staAbs(OAM_BUF + 4);
  a.ldaImm(0x05);
  a.staAbs(OAM_BUF + 5);
  a.ldaImm(0x01);
  a.staAbs(OAM_BUF + 6);
  a.ldaZp(ZP_EX);
  a.staAbs(OAM_BUF + 7);

  // P2 sprite (if active)
  a.ldaZp(ZP_ACT2);
  a.beq('hide_p2');
  a.ldaZp(ZP_PY2);
  a.staAbs(OAM_BUF + 8);
  a.ldaImm(0x04);
  a.staAbs(OAM_BUF + 9);
  a.ldaImm(0x03);
  a.staAbs(OAM_BUF + 10);
  a.ldaZp(ZP_PX2);
  a.staAbs(OAM_BUF + 11);
  a.jmp('oam_p3');
  a.label('hide_p2');
  a.ldaImm(0xfe);
  a.staAbs(OAM_BUF + 8);

  // P3 sprite
  a.label('oam_p3');
  a.ldaZp(ZP_ACT3);
  a.beq('hide_p3');
  a.ldaZp(ZP_PY3);
  a.staAbs(OAM_BUF + 12);
  a.ldaImm(0x04);
  a.staAbs(OAM_BUF + 13);
  a.ldaImm(0x02);
  a.staAbs(OAM_BUF + 14);
  a.ldaZp(ZP_PX3);
  a.staAbs(OAM_BUF + 15);
  a.jmp('oam_p4');
  a.label('hide_p3');
  a.ldaImm(0xfe);
  a.staAbs(OAM_BUF + 12);

  // P4 sprite
  a.label('oam_p4');
  a.ldaZp(ZP_ACT4);
  a.beq('hide_p4');
  a.ldaZp(ZP_PY4);
  a.staAbs(OAM_BUF + 16);
  a.ldaImm(0x04);
  a.staAbs(OAM_BUF + 17);
  a.ldaImm(0x01);
  a.staAbs(OAM_BUF + 18);
  a.ldaZp(ZP_PX4);
  a.staAbs(OAM_BUF + 19);
  a.jmp('oam_done');
  a.label('hide_p4');
  a.ldaImm(0xfe);
  a.staAbs(OAM_BUF + 16);

  a.label('oam_done');
  a.jmp('main_loop');

  // --- Subroutine: step_cur_player ---
  a.label('step_cur_player');
  a.ldxImm(0x01);
  a.ldaZp(ZP_CUR_PAD);
  a.andImm(0x01);
  a.beq('speed_ok');
  a.ldxImm(0x02);
  a.label('speed_ok');
  a.stxZp(ZP_TMP2);

  a.label('move_step');
  a.ldaZp(ZP_CUR_PAD);
  a.andImm(0x80);
  a.beq('chk_left');
  a.ldaZp(ZP_CUR_X);
  a.clc();
  a.adcImm(0x01);
  a.ldyZp(ZP_CUR_Y);
  a.jsr('can_move');
  a.beq('chk_left');
  a.incZp(ZP_CUR_X);

  a.label('chk_left');
  a.ldaZp(ZP_CUR_PAD);
  a.andImm(0x40);
  a.beq('chk_down');
  a.ldaZp(ZP_CUR_X);
  a.sec();
  a.sbcImm(0x01);
  a.ldyZp(ZP_CUR_Y);
  a.jsr('can_move');
  a.beq('chk_down');
  a.decZp(ZP_CUR_X);

  a.label('chk_down');
  a.ldaZp(ZP_CUR_PAD);
  a.andImm(0x20);
  a.beq('chk_up');
  a.ldaZp(ZP_CUR_X);
  a.ldyZp(ZP_CUR_Y);
  a.iny();
  a.jsr('can_move');
  a.beq('chk_up');
  a.incZp(ZP_CUR_Y);

  a.label('chk_up');
  a.ldaZp(ZP_CUR_PAD);
  a.andImm(0x10);
  a.beq('step_done');
  a.ldaZp(ZP_CUR_X);
  a.ldyZp(ZP_CUR_Y);
  a.dey();
  a.jsr('can_move');
  a.beq('step_done');
  a.decZp(ZP_CUR_Y);

  a.label('step_done');
  a.decZp(ZP_TMP2);
  a.bne('move_step');

  // Check cell at player center
  a.ldaZp(ZP_CUR_X);
  a.clc();
  a.adcImm(0x04);
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.staZp(ZP_TMP0);

  a.ldaZp(ZP_CUR_Y);
  a.sec();
  a.sbcImm(32);
  a.clc();
  a.adcImm(0x04);
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.aslA();
  a.aslA();
  a.aslA();
  a.aslA();
  a.oraZp(ZP_TMP0);
  a.tax();
  a.ldaAbsX(GRID_RAM);
  a.cmpImm(0x02);
  a.bne('check_exit');

  // Only queue 1 gem nametable clear per frame
  a.ldaZp(ZP_DIRTY);
  a.bne('check_enemy_hit');

  a.ldaImm(0x00);
  a.staAbsX(GRID_RAM);
  a.stxZp(ZP_DIRTY_IDX);
  a.ldaImm(0x01);
  a.staZp(ZP_DIRTY);
  a.decZp(ZP_GEMS);
  a.incZp(ZP_SCORE);
  a.ldaImm(0x98);
  a.staAbs(0x4000);
  a.ldaImm(0x00);
  a.staAbs(0x4001);
  a.ldaImm(0x52);
  a.staAbs(0x4002);
  a.ldaImm(0x18);
  a.staAbs(0x4003);
  a.jmp('check_enemy_hit');

  a.label('check_exit');
  a.cmpImm(0x03);
  a.bne('check_enemy_hit');
  a.ldaZp(ZP_GEMS);
  a.bne('check_enemy_hit');
  a.ldaImm(0x9f);
  a.staAbs(0x4000);
  a.ldaImm(0x8a);
  a.staAbs(0x4002);
  a.ldaImm(0x28);
  a.staAbs(0x4003);
  a.incZp(ZP_LEVEL);
  a.ldaZp(ZP_LEVEL);
  a.cmpImm(0x03);
  a.bcc('lvl_ok');
  a.ldaImm(0x00);
  a.staZp(ZP_LEVEL);
  a.label('lvl_ok');
  a.ldaImm(0x01);
  a.staZp(ZP_LEVEL_WON);
  a.rts();

  a.label('check_enemy_hit');
  a.ldaZp(ZP_CUR_X);
  a.sec();
  a.sbcZp(ZP_EX);
  a.bpl('dx_pos');
  a.eorImm(0xff);
  a.clc();
  a.adcImm(0x01);
  a.label('dx_pos');
  a.cmpImm(0x07);
  a.bcs('no_hit');

  a.ldaZp(ZP_CUR_Y);
  a.sec();
  a.sbcZp(ZP_EY);
  a.bpl('dy_pos');
  a.eorImm(0xff);
  a.clc();
  a.adcImm(0x01);
  a.label('dy_pos');
  a.cmpImm(0x07);
  a.bcs('no_hit');

  a.ldaImm(20);
  a.staZp(ZP_CUR_X);
  a.ldaImm(52);
  a.staZp(ZP_CUR_Y);
  a.ldaImm(0x1f);
  a.staAbs(0x400c);
  a.ldaImm(0x0a);
  a.staAbs(0x400e);
  a.ldaImm(0x18);
  a.staAbs(0x400f);
  a.label('no_hit');
  a.rts();

  // --- Subroutines ---
  a.label('can_move');
  a.staZp(ZP_TMP0);
  a.styZp(ZP_TMP1);

  a.ldaZp(ZP_TMP0);
  a.clc();
  a.adcImm(0x01);
  a.ldyZp(ZP_TMP1);
  a.iny();
  a.jsr('point_solid');
  a.beq('blocked');

  a.ldaZp(ZP_TMP0);
  a.clc();
  a.adcImm(0x06);
  a.ldyZp(ZP_TMP1);
  a.iny();
  a.jsr('point_solid');
  a.beq('blocked');

  a.ldaZp(ZP_TMP1);
  a.clc();
  a.adcImm(0x06);
  a.tay();
  a.ldaZp(ZP_TMP0);
  a.clc();
  a.adcImm(0x01);
  a.jsr('point_solid');
  a.beq('blocked');

  a.ldaZp(ZP_TMP1);
  a.clc();
  a.adcImm(0x06);
  a.tay();
  a.ldaZp(ZP_TMP0);
  a.clc();
  a.adcImm(0x06);
  a.jsr('point_solid');
  a.beq('blocked');

  a.ldaImm(0x01);
  a.rts();
  a.label('blocked');
  a.ldaImm(0x00);
  a.rts();

  a.label('point_solid');
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.pha();
  a.tya();
  a.sec();
  a.sbcImm(32);
  a.bcc('solid_oob');
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.cmpImm(13);
  a.bcs('solid_oob');
  a.aslA();
  a.aslA();
  a.aslA();
  a.aslA();
  a.staZp(ZP_PTR_LO);
  a.pla();
  a.oraZp(ZP_PTR_LO);
  a.tax();
  a.ldaAbsX(GRID_RAM);
  a.cmpImm(0x01);
  a.beq('solid_hit');
  a.ldaImm(0x01);
  a.rts();
  a.label('solid_oob');
  a.pla();
  a.label('solid_hit');
  a.ldaImm(0x00);
  a.rts();

  a.label('read_pad');
  a.ldaZp(ZP_PAD);
  a.staZp(ZP_PREV_PAD);
  a.ldaImm(0x01);
  a.staAbs(0x4016);
  a.ldaImm(0x00);
  a.staAbs(0x4016);

  // Port 1 ($4016): P1 -> P3 -> Sig1 (0x08 if Four Score)
  a.ldxImm(0x08);
  a.label('pad1_loop');
  a.ldaAbs(0x4016);
  a.lsrA();
  a.rorZp(ZP_PAD);
  a.dex();
  a.bne('pad1_loop');

  a.ldxImm(0x08);
  a.label('pad3_loop');
  a.ldaAbs(0x4016);
  a.lsrA();
  a.rorZp(ZP_PAD3);
  a.dex();
  a.bne('pad3_loop');

  a.ldxImm(0x08);
  a.label('sig1_loop');
  a.ldaAbs(0x4016);
  a.lsrA();
  a.rorZp(ZP_SIG1);
  a.dex();
  a.bne('sig1_loop');

  // Port 2 ($4017): P2 -> P4 -> Sig2 (0x04 if Four Score)
  a.ldxImm(0x08);
  a.label('pad2_loop');
  a.ldaAbs(0x4017);
  a.lsrA();
  a.rorZp(ZP_PAD2);
  a.dex();
  a.bne('pad2_loop');

  a.ldxImm(0x08);
  a.label('pad4_loop');
  a.ldaAbs(0x4017);
  a.lsrA();
  a.rorZp(ZP_PAD4);
  a.dex();
  a.bne('pad4_loop');

  a.ldxImm(0x08);
  a.label('sig2_loop');
  a.ldaAbs(0x4017);
  a.lsrA();
  a.rorZp(ZP_SIG2);
  a.dex();
  a.bne('sig2_loop');

  // Activate P2 on any input
  a.ldaZp(ZP_PAD2);
  a.beq('chk_fs');
  a.ldaImm(0x01);
  a.staZp(ZP_ACT2);

  // Only allow P3/P4 if Four Score signature 0x08 present
  a.label('chk_fs');
  a.ldaZp(ZP_SIG1);
  a.cmpImm(0x08);
  a.beq('fs_present');
  a.ldaImm(0x00);
  a.staZp(ZP_PAD3);
  a.staZp(ZP_PAD4);
  a.rts();

  a.label('fs_present');
  a.ldaZp(ZP_PAD3);
  a.beq('chk_p4_act');
  a.ldaImm(0x01);
  a.staZp(ZP_ACT3);
  a.label('chk_p4_act');
  a.ldaZp(ZP_PAD4);
  a.beq('pad_done');
  a.ldaImm(0x01);
  a.staZp(ZP_ACT4);
  a.label('pad_done');
  a.rts();

  // load_level
  a.label('load_level');
  a.ldaImm(0x00);
  a.staAbs(0x2000);
  a.staAbs(0x2001);
  a.staZp(ZP_DIRTY);

  a.ldaZp(ZP_LEVEL);
  a.aslA();
  a.tax();
  a.ldaAbsXLabel('level_ptrs');
  a.staZp(ZP_PTR_LO);
  a.inx();
  a.ldaAbsXLabel('level_ptrs');
  a.staZp(ZP_PTR_HI);

  a.ldaImm(0x00);
  a.staZp(ZP_GEMS);
  a.ldyImm(0x00);
  a.label('copy_grid');
  a.ldaIndY(ZP_PTR_LO);
  a.staAbsY(GRID_RAM);
  a.cmpImm(0x02);
  a.bne('not_gem_cnt');
  a.incZp(ZP_GEMS);
  a.label('not_gem_cnt');
  a.iny();
  a.cpyImm(208);
  a.bne('copy_grid');

  // Clear entire nametable $2000..$23BF
  a.ldaAbs(0x2002);
  a.ldaImm(0x20);
  a.staAbs(0x2006);
  a.ldaImm(0x00);
  a.staAbs(0x2006);
  a.ldyImm(0x04);
  a.ldxImm(0x00);
  a.label('clr_nt');
  a.staAbs(0x2007);
  a.inx();
  a.bne('clr_nt');
  a.dey();
  a.bne('clr_nt');

  // Draw HUD at $2042
  a.ldaImm(0x20);
  a.staAbs(0x2006);
  a.ldaImm(0x42);
  a.staAbs(0x2006);
  a.ldxImm(0x00);
  a.label('hud_loop');
  a.ldaAbsXLabel('hud_text');
  a.staAbs(0x2007);
  a.inx();
  a.cpxImm(24);
  a.bne('hud_loop');

  // Put level number (1..3) at $204F and gems at $2058
  a.ldaImm(0x20);
  a.staAbs(0x2006);
  a.ldaImm(0x4f);
  a.staAbs(0x2006);
  a.ldaZp(ZP_LEVEL);
  a.clc();
  a.adcImm(0x11);
  a.staAbs(0x2007);

  a.ldaImm(0x20);
  a.staAbs(0x2006);
  a.ldaImm(0x58);
  a.staAbs(0x2006);
  a.ldaZp(ZP_GEMS);
  a.clc();
  a.adcImm(0x10);
  a.staAbs(0x2007);

  // Render 13 maze rows (each cell -> 2x2 tiles starting at nametable row 4 = $2080)
  a.ldaImm(0x20);
  a.staAbs(0x2006);
  a.ldaImm(0x80);
  a.staAbs(0x2006);

  a.ldaImm(0x00);
  a.staZp(ZP_GRID_IDX);
  a.staZp(ZP_ROW);

  a.label('draw_row');
  // Draw top half of row's 16 cells, then bottom half
  a.ldaImm(0x00);
  a.staZp(ZP_TMP0); // half: 0=top, 1=bottom
  a.label('draw_half');
  a.ldxZp(ZP_GRID_IDX);
  a.ldaImm(0x00);
  a.staZp(ZP_COL);

  a.label('draw_col');
  a.ldaAbsX(GRID_RAM);
  a.cmpImm(0x01);
  a.beq('draw_wall');
  a.cmpImm(0x02);
  a.beq('draw_gem');
  a.cmpImm(0x03);
  a.beq('draw_exit');

  // Floor (0): top-left dot (6) on top half, else 0
  a.ldaZp(ZP_TMP0);
  a.bne('floor_blank');
  a.ldaImm(0x06);
  a.staAbs(0x2007);
  a.ldaImm(0x00);
  a.staAbs(0x2007);
  a.jmp('next_col');
  a.label('floor_blank');
  a.ldaImm(0x00);
  a.staAbs(0x2007);
  a.staAbs(0x2007);
  a.jmp('next_col');

  a.label('draw_wall');
  a.ldaImm(0x01);
  a.staAbs(0x2007);
  a.staAbs(0x2007);
  a.jmp('next_col');

  a.label('draw_gem');
  a.ldaZp(ZP_TMP0);
  a.bne('gem_bot');
  a.ldaImm(0x02);
  a.staAbs(0x2007);
  a.ldaImm(0x00);
  a.staAbs(0x2007);
  a.jmp('next_col');
  a.label('gem_bot');
  a.ldaImm(0x00);
  a.staAbs(0x2007);
  a.staAbs(0x2007);
  a.jmp('next_col');

  a.label('draw_exit');
  a.ldaImm(0x03);
  a.staAbs(0x2007);
  a.staAbs(0x2007);

  a.label('next_col');
  a.inx();
  a.incZp(ZP_COL);
  a.ldaZp(ZP_COL);
  a.cmpImm(16);
  a.bne('draw_col');

  // If top half finished, repeat same row for bottom half
  a.ldaZp(ZP_TMP0);
  a.bne('row_done');
  a.ldaImm(0x01);
  a.staZp(ZP_TMP0);
  a.jmp('draw_half');

  a.label('row_done');
  a.ldaZp(ZP_GRID_IDX);
  a.clc();
  a.adcImm(16);
  a.staZp(ZP_GRID_IDX);
  a.incZp(ZP_ROW);
  a.ldaZp(ZP_ROW);
  a.cmpImm(13);
  a.beq('draw_rows_done');
  a.jmp('draw_row');
  a.label('draw_rows_done');

  // Set players & enemy starting positions
  a.ldaImm(20);
  a.staZp(ZP_PX);
  a.ldaImm(52);
  a.staZp(ZP_PY);
  a.ldaImm(36);
  a.staZp(ZP_PX2);
  a.ldaImm(52);
  a.staZp(ZP_PY2);
  a.ldaImm(22);
  a.staZp(ZP_PX3);
  a.ldaImm(52);
  a.staZp(ZP_PY3);
  a.ldaImm(34);
  a.staZp(ZP_PX4);
  a.ldaImm(52);
  a.staZp(ZP_PY4);
  a.ldaImm(32);
  a.staZp(ZP_EX);
  a.ldaImm(212);
  a.staZp(ZP_EY);
  a.ldaImm(0x00);
  a.staZp(ZP_EDIR);

  // Reset scroll and re-enable rendering
  a.ldaImm(0x00);
  a.staAbs(0x2005);
  a.staAbs(0x2005);
  a.ldaImm(0x80);
  a.staAbs(0x2000);
  a.ldaImm(0x1e);
  a.staAbs(0x2001);
  a.rts();

  // --- NMI Handler ---
  a.label('nmi');
  a.pha();
  a.txa();
  a.pha();
  a.tya();
  a.pha();

  // OAM DMA
  a.ldaImm(0x00);
  a.staAbs(0x2003);
  a.ldaImm(0x02);
  a.staAbs(0x4014);

  // Check if a collected gem needs nametable clearing
  a.ldaZp(ZP_DIRTY);
  a.beq('nmi_scroll');
  a.ldaImm(0x00);
  a.staZp(ZP_DIRTY);

  // Compute PPU addr for dirty cell: row = idx>>4, col = idx&15, tileRow = row*2 + 4
  a.ldaZp(ZP_DIRTY_IDX);
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.aslA();
  a.clc();
  a.adcImm(0x04);
  a.staZp(ZP_TMP0); // tileRow

  // hi = 0x20 + (tileRow >> 3)
  a.lsrA();
  a.lsrA();
  a.lsrA();
  a.clc();
  a.adcImm(0x20);
  a.staZp(ZP_TMP1); // hi

  // lo = ((tileRow & 7) << 5) | ((idx & 15) << 1)
  a.ldaZp(ZP_TMP0);
  a.andImm(0x07);
  a.aslA();
  a.aslA();
  a.aslA();
  a.aslA();
  a.aslA();
  a.staZp(ZP_TMP0);
  a.ldaZp(ZP_DIRTY_IDX);
  a.andImm(0x0f);
  a.aslA();
  a.oraZp(ZP_TMP0);
  a.staZp(ZP_TMP0); // lo

  a.ldaAbs(0x2002);
  a.ldaZp(ZP_TMP1);
  a.staAbs(0x2006);
  a.ldaZp(ZP_TMP0);
  a.staAbs(0x2006);
  a.ldaImm(0x06); // restore floor dot
  a.staAbs(0x2007);

  // Update HUD gem count at $2058
  a.ldaImm(0x20);
  a.staAbs(0x2006);
  a.ldaImm(0x58);
  a.staAbs(0x2006);
  a.ldaZp(ZP_GEMS);
  a.clc();
  a.adcImm(0x10);
  a.staAbs(0x2007);

  a.label('nmi_scroll');
  a.ldaImm(0x00);
  a.staAbs(0x2005);
  a.staAbs(0x2005);
  a.ldaImm(0x01);
  a.staZp(ZP_NMI_DONE);

  a.pla();
  a.tay();
  a.pla();
  a.tax();
  a.pla();
  a.rti();

  a.label('irq');
  a.rti();

  // --- Data Tables ---
  a.label('palette_data');
  a.data(
    // BG palettes: 0=Walls/HUD, 1=Gems, 2=Exit, 3=Extra
    0x0f, 0x11, 0x16, 0x37,
    0x0f, 0x28, 0x2a, 0x30,
    0x0f, 0x1a, 0x2a, 0x3a,
    0x0f, 0x00, 0x10, 0x30,
    // Sprite palettes: 0=Player (cyan/gold), 1=Enemy (crimson/yellow), 2, 3
    0x0f, 0x21, 0x28, 0x30,
    0x0f, 0x16, 0x27, 0x30,
    0x0f, 0x14, 0x24, 0x30,
    0x0f, 0x1a, 0x2a, 0x30
  );

  // HUD text (24 bytes): "MOJ MAZE  LV:1   GEM:0  "
  a.label('hud_text');
  a.data(
    0x20, 0x21, 0x22, 0x00, // MOJ_
    0x20, 0x23, 0x24, 0x25, // MAZE
    0x00, 0x00,             // __
    0x26, 0x27, 0x28, 0x11, // LV:1
    0x00, 0x00, 0x00,       // ___
    0x29, 0x25, 0x20, 0x28, // GEM:
    0x10, 0x00, 0x00        // 0__
  );

  a.label('level_ptrs');
  a.labelAddrBytes('maze_0');
  a.labelAddrBytes('maze_1');
  a.labelAddrBytes('maze_2');

  a.label('maze_0');
  a.data(...encodeMaze(MAZES[0]));
  a.label('maze_1');
  a.data(...encodeMaze(MAZES[1]));
  a.label('maze_2');
  a.data(...encodeMaze(MAZES[2]));

  const prg = a.resolve(16384, { nmi: 'nmi', reset: 'reset', irq: 'irq' });
  const chr = buildChrRom();

  // Assemble iNES file: 16B header + 16KB PRG + 8KB CHR
  const rom = new Uint8Array(16 + prg.length + chr.length);
  rom.set([
    0x4e, 0x45, 0x53, 0x1a, // "NES\x1A"
    0x01,                   // 1x 16KB PRG-ROM
    0x01,                   // 1x 8KB CHR-ROM
    0x01,                   // Vertical mirroring, Mapper 0
    0x00,
    0, 0, 0, 0, 0, 0, 0, 0,
  ], 0);
  rom.set(prg, 16);
  rom.set(chr, 16 + prg.length);
  return rom;
}
