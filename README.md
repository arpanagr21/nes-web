# nes-web

A **zero-dependency NES emulator** built from scratch in JavaScript ES Modules with Web Audio synthesis, native IndexedDB saves, a 4-player playable 6502 homebrew maze game, a live CPU/PPU inspector, and an optional **hardened single-binary Go netplay server** (`~6.3 MB`).

- **Static Mode**: Works 100% in the browser with no backend and no signup (GitHub Pages / local static server).
- **Single-Binary Online Multiplayer Mode**: Compile one Go executable (`//go:embed`) that serves the embedded frontend + hardened 4-player rollback WebSocket relay.

## Features
- **Ricoh 2A03 / 6502 CPU** (`src/nes/cpu.js`): Official instruction set + common unofficial opcodes, cycle-accurate timing, `NMI`/`IRQ`/`RESET`, and OAM DMA (`$4014`).
- **2C02 PPU** (`src/nes/ppu.js`): Scanline-accurate `256×240` renderer, Loopy scrolling (`v`, `t`, `fineX`, `w`), background tiles + attributes, 64 sprites (8×8 & 8×16), Sprite 0 Hit, and headless catch-up mode for rollback.
- **2A03 APU** (`src/nes/apu.js` + `src/web/audio-worklet.js`): Pulse 1 & 2, Triangle, Noise LFSR, DMC, and non-linear mixer over Web Audio `AudioWorklet`.
- **Cartridge Mappers** (`src/nes/cartridge.js`): iNES parser supporting **Mapper 0 (NROM)**, **Mapper 1 (MMC1)**, **Mapper 2 (UxROM)**, and **Mapper 3 (CNROM)**.
- **4-Player Local & Online** (`src/nes/controller.js`, `src/nes/netplay.js`): NES **Four Score** adapter (`P1–P4`), up to 4 USB/Bluetooth controllers via Gamepad API, Android multi-touch D-pad slide & landscape handheld mode, and zero-GC 16-slot binary rollback netplay.
- **Native Browser Saves ("Smol Vault")** (`src/web/storage.js`): IndexedDB storage with an 8 MB per-browser budget for 4 screenshot-backed Save States (`F5`/`F8`), auto-saved Battery SRAM (`.sav` import/export), and optional ROM caching.
- **Built-in `MOJ MAZE` Homebrew ROM** (`src/nes/demo-rom.js`): 4-player co-op 6502 ROM assembled in JS so you can play solo, local 4P, or online immediately.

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

## Run Locally & Test
```bash
npm test      # Runs 11 JS unit/integration tests
go test ./... # Runs Go netplay & security tests
```

### Single-Binary Go Deployment (Linux Server)
```bash
# Build static Linux/amd64 binary with embedded frontend + Go netplay relay
./scripts/build-bin.sh

# On your Linux VPS, self-install as a hardened systemd service (/opt/nes-web):
sudo ./bin/nes-web --install
```
See `deploy/Caddyfile` for automatic HTTPS (`wss://`) reverse proxy setup, and `HOW_IT_WORKS.md` for a step-by-step hardware architecture walkthrough.
