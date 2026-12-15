# How This NES Emulator Works (Start to Finish)

The Nintendo Entertainment System (NES) has three main custom chips synchronized by one master clock, plus a cartridge with a memory mapper:

```text
Cartridge (.nes) ──▶ [ Bus / Memory Map ] ◀──▶ [ 6502 CPU (1.79 MHz) ]
                           │  ▲
              ┌────────────┘  └────────────┐
              ▼                            ▼
    [ 2C02 PPU (5.37 MHz) ]       [ 2A03 APU (1.79 MHz) ]
              │                            │
              ▼                            ▼
    256×240 HTML5 Canvas         Web Audio AudioWorklet
```

---

## 1. Cartridge & Mappers (`src/nes/cartridge.js`)
A `.nes` (iNES) file contains:
- **16-byte header**: magic `NES\x1A`, PRG-ROM size (16 KB banks), CHR-ROM size (8 KB banks), mirroring mode, battery flag, and Mapper ID.
- **PRG-ROM**: 6502 program code mapped to `$8000–$FFFF`.
- **CHR-ROM / CHR-RAM**: 8×8 pixel tile graphics mapped to PPU `$0000–$1FFF`.

Because the 6502 only has a 16-bit address bus (64 KB max), larger games use **Mappers** to swap banks dynamically:
- **Mapper 0 (NROM)**: Fixed 16 KB or 32 KB PRG + 8 KB CHR.
- **Mapper 1 (MMC1)**: Serial 5-bit shift register switching PRG/CHR banks + mirroring + battery SRAM.
- **Mapper 2 (UxROM)**: Switchable 16 KB bank at `$8000` + fixed last bank at `$C000`.
- **Mapper 3 (CNROM)**: Switchable 8 KB CHR banks for animated tiles/backgrounds.

---

## 2. The 6502 CPU (`src/nes/cpu.js`)
The Ricoh 2A03 CPU runs at ~1.789 MHz (29,780 cycles per 60 Hz frame) and uses the classic **Fetch → Decode → Execute** loop:
1. Read the opcode byte at `PC` (Program Counter).
2. Resolve the operand address using one of 13 addressing modes (Immediate, Zero Page, Absolute, Indexed Indirect, etc.).
3. Execute the instruction (`LDA`, `ADC`, `STA`, `BNE`, `JSR`, etc.) and update status flags `N V - B D I Z C`.
4. Add accurate cycle counts (including page-crossing penalties) so the PPU stays locked in sync: **every 1 CPU cycle = 3 PPU dots**.

On reset, the CPU reads the 16-bit start address from `$FFFC–$FFFD` and begins executing.

---

## 3. How PPU Rendering Works (`src/nes/ppu.js`)
The NES Picture Processing Unit (2C02) does **not** have a bitmap framebuffer in hardware! Instead, it composes each pixel on the fly across **262 scanlines × 341 dots** per frame:

### Step A: Tile Graphics (Pattern Tables `$0000–$1FFF`)
Every 8×8 tile is stored in **16 bytes** using 2 bitplanes (8 bytes low bit + 8 bytes high bit). Combining bit `p0` and `p1` gives a 2-bit color index (`0..3`) per pixel (`0` = transparent).

### Step B: Background (Nametables `$2000–$2FFF`)
- The screen is a **32 × 30 grid** of 8×8 tiles (`256 × 240` pixels).
- Each byte in the Nametable selects which tile ID to draw.
- Attribute tables (`$23C0–$23FF`) assign one of **4 background palettes** to each 16×16 block.
- **Loopy scrolling registers** (`v`, `t`, `fineX`, `w`) track fine pixel scrolling (`$2005`) and VRAM addresses (`$2006`), advancing coarse X every 8 pixels and Y at dot 256.

### Step C: Sprites (OAM — 64 Sprites)
- Up to 64 sprites live in 256-byte OAM (`y, tile, attributes, x`), updated rapidly by the game during VBlank using **OAM DMA (`$4014`)**.
- At the start of each scanline (`0–239`), the PPU finds up to **8 sprites** intersecting that scanline.
- For each dot `x = 0..255`, the PPU picks between the background pixel and sprite pixel (handling transparency, priority, and **Sprite 0 Hit** for split-screen HUDs).

### Step D: VBlank & NMI (`Scanline 241`)
After scanline 239 finishes drawing, the PPU enters **Vertical Blank (scanlines 241–260)** and fires an **NMI (Non-Maskable Interrupt)** to the CPU. This tells the game code: *"The TV beam is off-screen — safe to update sprites, palettes, and nametables for the next frame!"*

---

## 4. The 2A03 APU Audio (`src/nes/apu.js` + `src/web/audio-worklet.js`)
The APU generates 5 sound channels clocked alongside the CPU:
- **Pulse 1 & Pulse 2**: Square waves with 4 duty cycles, volume envelopes, and frequency sweeps.
- **Triangle**: 32-step staircase bass/melody channel.
- **Noise**: 15-bit LFSR pseudo-random generator for percussion/explosions.
- **DMC**: 1-bit delta-modulated sample playback from PRG-ROM.

The channels are combined using the NES's non-linear mixer equation, smoothed, and streamed into the browser's **Web Audio `AudioWorklet`** ring buffer.

---

## 5. Native Browser Saves ("Smol Vault", `src/web/storage.js`)
All saves stay locally in the user's browser via **IndexedDB** with a friendly **8 MB per-user quota**:
- **Battery SRAM (`.sav`)**: Auto-saved whenever a game writes to `$6000–$7FFF`.
- **Save States**: Serializes CPU, PPU, APU, 2 KB RAM, mapper registers, and a live PNG thumbnail into 4 slots (`F5` Quick Save / `F8` Quick Load).
- **Built-in `MOJ MAZE` ROM (`src/nes/demo-rom.js`)**: Hand-assembled in 6502 machine code right in JavaScript so you can play and inspect the hardware immediately with 0 bytes of stored ROM!
