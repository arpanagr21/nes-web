# MOJ MASTI NES

A **100% frontend, zero-dependency NES emulator** built from scratch in pure JavaScript ES Modules — with Web Audio synthesis, native IndexedDB saves, a built-in playable 6502 homebrew maze game, and a live CPU/PPU hardware inspector.

No backend, no signup, no build step. Works on any static host (including GitHub Pages).

## Features
- **Ricoh 2A03 / 6502 CPU** (`src/nes/cpu.js`): Full official instruction set + common unofficial opcodes, cycle-accurate timing, page-crossing penalties, `NMI`/`IRQ`/`RESET`, and OAM DMA (`$4014`).
- **2C02 PPU** (`src/nes/ppu.js`): Scanline-accurate `256×240` renderer, Loopy scrolling (`v`, `t`, `fineX`, `w`), background tiles + attribute palettes, 64 sprites (8×8 & 8×16), Sprite 0 Hit, and nametable mirroring.
- **2A03 APU** (`src/nes/apu.js` + `src/web/audio-worklet.js`): Pulse 1 & 2 (duty, envelope, sweep), Triangle, Noise LFSR, DMC, and non-linear NES mixer streamed over Web Audio `AudioWorklet`.
- **Cartridge Mappers** (`src/nes/cartridge.js`): iNES parser supporting **Mapper 0 (NROM)**, **Mapper 1 (MMC1)**, **Mapper 2 (UxROM)**, and **Mapper 3 (CNROM)**.
- **Native Browser Saves ("Smol Vault")** (`src/web/storage.js`): IndexedDB storage with an 8 MB per-browser budget for 4 screenshot-backed Save State slots (`F5`/`F8`), auto-saved Battery SRAM (`.sav` import/export), and optional ROM caching.
- **Built-in `MOJ MAZE` Homebrew ROM** (`src/nes/demo-rom.js`): Assembled on the fly from real 6502 instructions so you can play immediately without uploading external ROMs.
- **Under the Hood Inspector**: Toggle live CPU registers (`PC`, `A`, `X`, `Y`, `SP`, flags), beam scanline/dot counters, CHR Pattern Table viewers, and PPU palette swatches.

## Controls
| NES Input | Keyboard |
| --- | --- |
| D-Pad | `Arrow Keys` or `WASD` |
| A (Dash) | `Z` or `J` |
| B | `X` or `K` |
| Start | `Enter` |
| Select | `Shift` |
| Quick Save / Load | `F5` / `F8` |
| Pause / Resume | `Space` |

USB/Bluetooth controllers via the browser Gamepad API and an on-screen touch/click gamepad are also supported.

## Run Locally & Test
```bash
npm test   # Runs 9 Node unit/integration tests
npm start  # Serves static files at http://127.0.0.1:8080
```

See [HOW_IT_WORKS.md](./HOW_IT_WORKS.md) for a step-by-step architecture walkthrough of the CPU, PPU rendering pipeline, and APU mixer.
