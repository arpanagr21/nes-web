/**
 * NES Cheat Engine: Game Genie (6 & 8 char) + RAM Freeze / Raw Patch decoder.
 */

const GG_ALPHABET = 'APZLGITYEOXUKSVN';
const GG_LOOKUP = Object.create(null);
for (let i = 0; i < GG_ALPHABET.length; i++) {
  GG_LOOKUP[GG_ALPHABET[i]] = i;
}

/**
 * Decodes a 6- or 8-character NES Game Genie code.
 * Returns { type: 'rom', addr, val, cmp, code } or throws Error on invalid input.
 */
export function decodeGameGenie(raw) {
  const clean = String(raw || '').toUpperCase().replace(/[\s-]+/g, '');
  if (clean.length !== 6 && clean.length !== 8) {
    throw new Error('Game Genie code must be 6 or 8 letters');
  }

  const n = new Uint8Array(clean.length);
  for (let i = 0; i < clean.length; i++) {
    const d = GG_LOOKUP[clean[i]];
    if (d === undefined) {
      throw new Error(`Invalid Game Genie letter "${clean[i]}"`);
    }
    n[i] = d;
  }

  const addr =
    0x8000 |
    ((n[3] & 7) << 12) |
    ((n[5] & 7) << 8) |
    ((n[4] & 8) << 8) |
    ((n[2] & 7) << 4) |
    ((n[1] & 8) << 4) |
    (n[4] & 7) |
    (n[3] & 8);

  if (clean.length === 6) {
    const val = ((n[1] & 7) << 4) | ((n[0] & 8) << 4) | (n[0] & 7) | (n[5] & 8);
    return { type: 'rom', addr, val, cmp: null, code: clean };
  }

  const val = ((n[1] & 7) << 4) | ((n[0] & 8) << 4) | (n[0] & 7) | (n[7] & 8);
  const cmp = ((n[7] & 7) << 4) | ((n[6] & 8) << 4) | (n[6] & 7) | (n[5] & 8);
  return { type: 'rom', addr, val, cmp, code: clean };
}

/**
 * Parses either a Game Genie code or a hex ADDR:VAL[:CMP] cheat.
 * Examples:
 *  - "SXIOPO"     -> ROM patch (6-char Game Genie)
 *  - "SLXPLOVS"   -> ROM compare patch (8-char Game Genie)
 *  - "075A:09"    -> RAM freeze ($0000-$1FFF mirrored to $0000-$07FF)
 *  - "91D9:AD:CE" -> Raw ROM patch at $91D9
 */
export function parseCheatCode(raw, label = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('Enter a Game Genie code or ADDR:VAL');
  }

  const hexMatch = trimmed
    .toUpperCase()
    .match(/^(?:0X|\$)?([0-9A-F]{1,4})\s*[:=]\s*(?:0X|\$)?([0-9A-F]{1,2})(?:\s*[:=]\s*(?:0X|\$)?([0-9A-F]{1,2}))?$/);

  if (hexMatch) {
    const addr = parseInt(hexMatch[1], 16) & 0xffff;
    const val = parseInt(hexMatch[2], 16) & 0xff;
    const cmp = hexMatch[3] !== undefined ? parseInt(hexMatch[3], 16) & 0xff : null;

    if (addr < 0x2000 && cmp === null) {
      const ramAddr = addr & 0x07ff;
      const code = `${ramAddr.toString(16).toUpperCase().padStart(4, '0')}:${val.toString(16).toUpperCase().padStart(2, '0')}`;
      return {
        id: code,
        type: 'ram',
        addr: ramAddr,
        val,
        cmp: null,
        code,
        label: label.trim() || `RAM $${code}`,
        enabled: true,
      };
    }

    if (addr >= 0x8000) {
      const aHex = addr.toString(16).toUpperCase().padStart(4, '0');
      const vHex = val.toString(16).toUpperCase().padStart(2, '0');
      const cHex = cmp !== null ? `:${cmp.toString(16).toUpperCase().padStart(2, '0')}` : '';
      const code = `${aHex}:${vHex}${cHex}`;
      return {
        id: code,
        type: 'rom',
        addr,
        val,
        cmp,
        code,
        label: label.trim() || `ROM $${code}`,
        enabled: true,
      };
    }

    throw new Error('Address must be RAM ($0000-$1FFF) or ROM ($8000-$FFFF)');
  }

  const gg = decodeGameGenie(trimmed);
  return {
    id: gg.code,
    ...gg,
    label: label.trim() || `GG ${gg.code}`,
    enabled: true,
  };
}
