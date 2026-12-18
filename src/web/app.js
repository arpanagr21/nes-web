import { NES, BINARY_STATE_MAX_BYTES } from '../nes/nes.js';
import { computeCrc32 } from '../nes/cartridge.js';
import { Button } from '../nes/controller.js';
import { NES_PALETTE } from '../nes/ppu.js';
import { createBuiltInMazeRom } from '../nes/demo-rom.js';
import { NetplayClient } from '../nes/netplay.js';
import { parseCheatCode } from '../nes/cheats.js';
import { SmolStorage, formatBytes } from './storage.js';
import {
  NES_ACTIONS,
  HOTKEY_ACTIONS,
  createDefaultKeyConfig,
  loadKeyConfig,
  saveKeyConfig,
  assignKeyBinding,
  clearKeyBinding,
  buildKeyLookup,
  formatKeyCode,
} from './keymap.js';
import {
  createDefaultGamepadConfig,
  loadGamepadConfig,
  saveGamepadConfig,
  applyGamepadPreset,
  assignGamepadBinding,
  clearGamepadBinding,
  formatGamepadToken,
  evaluateGamepads,
  resolvePadPorts,
  setGamepadAutoMode,
  captureGamepadBaseline,
  detectNextPressedGamepadToken,
  describeActiveGamepadInputs,
  getConnectedGamepads,
  rumbleGamepad,
} from './gamepad.js';

const SAVE_SLOTS = [1, 2, 3, 4];

const $ = (id) => document.getElementById(id);

class AudioEngine {
  constructor() {
    this.ctx = null;
    this.gainNode = null;
    this.workletNode = null;
    this.muted = false;
    this.volume = 0.7;
    this.initialized = false;
  }

  async init(nes) {
    if (this.initialized) {
      if (this.ctx && this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {});
      }
      return;
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    try {
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
    } catch {
      this.ctx = new AudioCtx();
    }
    nes.apu.setSampleRate(this.ctx.sampleRate);

    this.gainNode = this.ctx.createGain();
    this.gainNode.gain.value = this.muted ? 0 : this.volume;
    this.gainNode.connect(this.ctx.destination);

    try {
      await this.ctx.audioWorklet.addModule('./src/web/audio-worklet.js');
      this.workletNode = new AudioWorkletNode(this.ctx, 'nes-audio-processor', {
        outputChannelCount: [2],
      });
      this.workletNode.connect(this.gainNode);
    } catch {
      // Fallback: silent / no worklet support
      this.workletNode = null;
    }

    this.initialized = true;
  }

  pushSamples(samples) {
    if (!this.workletNode || !samples || samples.length === 0) return;
    this.workletNode.port.postMessage({ type: 'samples', data: samples }, [samples.buffer]);
  }

  clear() {
    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'clear' });
    }
  }

  setMuted(muted) {
    this.muted = muted;
    if (this.gainNode) {
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
    }
  }

  setVolume(vol01) {
    this.volume = Math.max(0, Math.min(1, vol01));
    if (this.gainNode && !this.muted) {
      this.gainNode.gain.value = this.volume;
    }
  }
}

class EmulatorApp {
  constructor() {
    this.nes = new NES();
    this.storage = new SmolStorage();
    this.audio = new AudioEngine();

    this.canvas = $('nes-screen');
    this.ctx = this.canvas.getContext('2d');
    this.imageData = this.ctx.createImageData(256, 240);

    this.chrCtx0 = $('chr-table-0').getContext('2d');
    this.chrCtx1 = $('chr-table-1').getContext('2d');
    this.chrImg0 = this.chrCtx0.createImageData(128, 128);
    this.chrImg1 = this.chrCtx1.createImageData(128, 128);

    this.running = false;
    this.paused = false;
    this.turbo = false;
    this.runAhead = false;
    this.runAheadBuf = new Uint8Array(BINARY_STATE_MAX_BYTES);
    this.currentRomName = '';
    this.currentCrc = '';
    this.inspectorOpen = false;
    this.rafId = null;
    this.lastFrameTime = 0;
    this.accumulatorMs = 0;
    this.frameCounterForSram = 0;
    this.toastTimer = null;

    // Input bitmasks (combining Keyboard + Virtual Touch Pad + Physical Gamepads 1..4)
    this.keyboardMask = [0, 0, 0, 0];
    this.virtualMask = 0;
    this.gamepadMask = [0, 0, 0, 0];
    this.localInputMask = 0;
    this.keyConfig = loadKeyConfig();
    this.keyLookup = buildKeyLookup(this.keyConfig);
    this.keyMapperScope = 0;
    this.listeningKeyBind = null;
    this.gamepadConfig = loadGamepadConfig();
    this.gamepadMapperScope = 0;
    this.listeningGamepadBind = null;
    this.gamepadBaseline = null;
    this.gamepadSignature = '';
    this.lastPadLiveMasks = new Map();
    this.gamepadHotkeysHeld = { SAVE: false, LOAD: false, PAUSE: false, TURBO: false };
    this.gamepadRafId = null;
    this.turboKeyHeld = false;
    this.turboBeforeHold = false;

    this.netplay = new NetplayClient(this.nes, {
      onStatus: (status) => this.handleNetStatus(status),
      onRoomInfo: (info) => this.handleRoomInfo(info),
      onTransportChange: (nextTag) => {
        if (nextTag === 'WI-FI P2P') this.showToast('Switched to direct Local Wi-Fi P2P');
        else if (nextTag === 'DIRECT P2P') this.showToast('Switched to direct Internet P2P');
        else if (nextTag === 'CLOUD RELAY') this.showToast('Switched to Cloud Relay fallback');
      },
      onError: (msg) => this.showToast(msg),
      onReset: () => {
        this.audio.clear();
        this.showToast('Host reset console');
      },
      onJoinRequest: (req) => this.handleIncomingJoinRequest(req),
      onRomReceived: (rom) => this.handleP2PRomReceived(rom),
      onRomProgress: (rx, total) => {
        const pct = total > 0 ? Math.min(100, Math.round((rx / total) * 100)) : 0;
        $('net-state').textContent = `SYNCING ROM ${pct}%`;
      },
      onPadInput: ({ mask }) => {
        if (this.netplay.tvMode) this.applyCombinedTvMasks();
        this.renderNetPlayers(this.netplay.playerMask, this.netplay.mySlot, this.netplay.tvMode);
        if (mask !== 0) {
          const now = Date.now();
          if (!this.lastDiagAt || now - this.lastDiagAt >= 500) {
            this.lastDiagAt = now;
            this.netplay.sendHostDiag({ running: this.running, paused: this.paused });
          }
        }
      },
    });
    this.phonePadMode = false;
    this.phonePadPort = 0;
    this.tvModeHost = false;
    this.padPingTimer = null;
    this.lastNetStatus = 'disconnected';
    this.hapticsEnabled = (() => {
      try { return localStorage.getItem('nes-web-haptics') !== '0'; } catch { return true; }
    })();
    this.currentRoomCode = '';
    this.currentRoomToken = '';
    this.currentHostToken = '';
    this.pendingInvite = null;
    this.pendingJoinRequests = [];
    this.outboundRequest = null;
    this.nearbyRooms = [];
    this.lastNearbyScope = 'wan';
    this.lastNearbyHint = '';
    this.nearbyTimer = null;
    this.cachedStunIps = null;
    this.stunProbePromise = null;
    this.cheats = [];
    this.ramPrevSnapshot = null;
    this.ramCandidates = null;

    this.bindUI();
    this.initPlayerName();
    this.restoreSessionOrInvite();
    this.autoShowTouchPad();
    this.refreshStorageUI();
    this.renderSaveSlots([]);
    this.renderCheats();
    this.renderRamScan();
    this.renderIncomingJoinRequests();
    this.renderNearbyRooms('wan');
    this.renderKeyMapper();
    this.renderGamepadUI();
    this.startGamepadPolling();
  }

  autoShowTouchPad() {
    const isTouch = window.matchMedia?.('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
    if (isTouch) {
      $('virtual-pad').classList.remove('hidden');
    }
  }

  setMaskBit(mask, btn, pressed) {
    return pressed ? (mask | (1 << btn)) : (mask & ~(1 << btn));
  }

  applyCombinedTvMasks() {
    const tvOnlyActive = this.netplay.isActive() && this.netplay.tvMode;
    const masks = tvOnlyActive
      ? [0, 0, 0, 0]
      : [
          this.keyboardMask[0] | this.virtualMask | this.gamepadMask[0],
          this.keyboardMask[1] | this.gamepadMask[1],
          this.keyboardMask[2] | this.gamepadMask[2],
          this.keyboardMask[3] | this.gamepadMask[3],
        ];
    if (this.netplay.padPeerMask !== 0) {
      for (let s = 0; s < 4; s++) {
        if ((this.netplay.padPeerMask & (1 << s)) !== 0) {
          const port = this.netplay.padSlotPorts[s] & 0x03;
          masks[port] |= this.netplay.padSlotMasks[s];
        }
      }
    }
    this.nes.setControllerMask(1, masks[0]);
    this.nes.setControllerMask(2, masks[1]);
    this.nes.setControllerMask(3, masks[2]);
    this.nes.setControllerMask(4, masks[3]);
  }

  syncInputs() {
    const p1 = this.keyboardMask[0] | this.virtualMask | this.gamepadMask[0];
    this.localInputMask = p1;
    if (this.netplay.controllerOnly) {
      this.netplay.sendPadMask(p1);
      this.updatePhonePadHudStatus();
      return;
    }
    if (this.netplay.isActive() && !this.netplay.tvMode) {
      this.netplay.sendEagerInput(p1);
      return;
    }
    this.applyCombinedTvMasks();
  }

  showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  bindUI() {
    // Tabs
    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        tab.classList.add('active');
        $(`tab-${tab.dataset.tab}`).classList.add('active');
        if (tab.dataset.tab === 'online') {
          this.startNearbyAutoScan();
        } else {
          this.stopNearbyAutoScan();
        }
      });
    });

    $('net-player-name').addEventListener('input', (e) => {
      try { localStorage.setItem('nes-web-player-name', e.target.value); } catch {}
    });
    $('btn-scan-nearby').addEventListener('click', () => this.scanNearbyRooms());

    // Boot / File upload
    $('btn-play-demo').addEventListener('click', () => this.launchDemoRom());
    $('rom-file-input').addEventListener('change', (e) => this.handleRomUpload(e.target.files[0], $('chk-save-rom').checked));
    $('library-file-input').addEventListener('change', (e) => this.handleRomUpload(e.target.files[0], true));

    // Drag and drop on TV bezel
    const dropZone = $('drop-zone');
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('drag-over');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('drag-over');
      const file = e.dataTransfer?.files?.[0];
      if (file) this.handleRomUpload(file, $('chk-save-rom').checked);
    });

    // Transport controls
    $('btn-pause').addEventListener('click', () => this.togglePause());
    $('btn-reset').addEventListener('click', () => this.resetConsole());
    $('btn-turbo').addEventListener('click', () => {
      this.turbo = !this.turbo;
      $('btn-turbo').textContent = this.turbo ? '2X' : '1X';
      $('btn-turbo').classList.toggle('btn-gold', this.turbo);
      $('hud-fps').textContent = this.turbo ? '120 HZ' : '60 HZ';
      this.showToast(this.turbo ? '2X TURBO ON' : '1X NORMAL SPEED');
    });

    $('btn-qsave').addEventListener('click', () => this.saveToSlot(1));
    $('btn-qload').addEventListener('click', () => this.loadFromSlot(1));

    $('btn-mute').addEventListener('click', () => {
      const next = !this.audio.muted;
      this.audio.setMuted(next);
      $('btn-mute').textContent = next ? 'MUTED' : 'SFX ON';
    });

    $('volume-slider').addEventListener('input', (e) => {
      this.audio.setVolume(Number(e.target.value) / 100);
    });

    $('btn-pad-toggle').addEventListener('click', () => {
      $('virtual-pad').classList.toggle('hidden');
    });

    $('btn-fullscreen').addEventListener('click', () => {
      const target = $('screen-wrap');
      if (!document.fullscreenElement) {
        target.requestFullscreen?.();
      } else {
        document.exitFullscreen?.();
      }
    });

    // Four Score & Online Netplay UI
    $('chk-fourscore').addEventListener('change', (e) => {
      const enabled = e.target.checked;
      this.nes.setFourScore(enabled);
      $('chk-net-fourscore').checked = enabled;
      if (this.netplay.connected && this.netplay.mySlot === this.netplay.authoritySlot) {
        this.netplay.sendFourScore(enabled);
      }
      this.showToast(enabled ? '4P Four Score Enabled' : '2P Standard Mode');
    });

    $('chk-net-fourscore').addEventListener('change', (e) => {
      const enabled = e.target.checked;
      $('chk-fourscore').checked = enabled;
      this.nes.setFourScore(enabled);
      if (this.netplay.connected && this.netplay.mySlot === this.netplay.authoritySlot) {
        this.netplay.sendFourScore(enabled);
      }
    });

    $('sel-input-delay').addEventListener('change', () => this.applyInputDelaySelection());

    $('btn-host-tv')?.addEventListener('click', () => this.hostRoom({ tvMode: true }));
    $('btn-host-room').addEventListener('click', () => this.hostRoom({ tvMode: false }));
    $('chk-net-tvonly')?.addEventListener('change', (e) => {
      const tvMode = e.target.checked;
      this.tvModeHost = tvMode;
      if (this.netplay.connected && this.netplay.mySlot === this.netplay.authoritySlot) {
        this.netplay.sendTvOnly(tvMode);
        try {
          const raw = sessionStorage.getItem('nes-web-room-session');
          if (raw) {
            const parsed = JSON.parse(raw);
            parsed.tvMode = tvMode;
            sessionStorage.setItem('nes-web-room-session', JSON.stringify(parsed));
          }
        } catch {}
      }
      this.showToast(tvMode ? 'TV Screen Host: No Host player — Pads take P1, P2...' : 'Player Host Mode: You=P1, Pads=P2+');
    });
    $('btn-join-room').addEventListener('click', () => this.joinFromInput({ asPad: false }));
    $('btn-join-pad')?.addEventListener('click', () => this.joinFromInput({ asPad: true }));
    $('btn-leave-room').addEventListener('click', () => this.leaveRoom());
    $('btn-copy-invite').addEventListener('click', () => this.copyInviteLink());
    $('btn-copy-pad-link')?.addEventListener('click', () => this.copyPadInviteLink());
    $('btn-pad-vib')?.addEventListener('click', () => this.togglePhonePadHaptics());
    this.updatePhonePadVibButton();
    $('btn-pad-full')?.addEventListener('click', () => this.togglePhonePadFullscreen());
    $('btn-exit-phone-pad')?.addEventListener('click', () => this.exitPhonePadMode());
    $('btn-unlock-lan')?.addEventListener('click', () => this.unlockLanP2P());
    $('btn-net-unlock-lan')?.addEventListener('click', () => this.unlockLanP2P());

    // Video & low-latency display options
    $('chk-crt').addEventListener('change', (e) => {
      $('crt-scanlines').classList.toggle('off', !e.target.checked);
    });
    $('chk-smooth').addEventListener('change', (e) => {
      this.canvas.classList.toggle('smooth', e.target.checked);
    });
    $('chk-runahead')?.addEventListener('change', (e) => {
      this.runAhead = e.target.checked;
      this.showToast(this.runAhead ? '1-Frame Run-Ahead ON (-16ms display lag)' : 'Run-Ahead OFF');
    });

    // SRAM export / import
    $('btn-export-sram').addEventListener('click', () => this.exportSram());
    $('sram-import-input').addEventListener('change', (e) => this.importSram(e.target.files[0]));

    // Clear Smol Vault
    $('btn-clear-vault').addEventListener('click', async () => {
      if (!confirm('Clear all saved ROMs, Save States, and Battery SRAM from your browser?')) return;
      await this.storage.clearAll();
      this.cheats = [];
      this.nes.setCheats([]);
      this.renderCheats();
      await this.refreshStorageUI();
      if (this.currentCrc) this.renderSaveSlots([]);
      this.showToast('Smol Vault cleared');
    });

    // Cheats & Live RAM Finder
    $('btn-add-cheat').addEventListener('click', () => this.addCheatFromInputs());
    for (const id of ['cheat-code-input', 'cheat-label-input']) {
      $(id).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.addCheatFromInputs();
        }
      });
    }
    $('btn-ram-snap').addEventListener('click', () => this.snapRam());
    $('btn-ram-changed').addEventListener('click', () => this.filterRam('changed'));
    $('btn-ram-same').addEventListener('click', () => this.filterRam('same'));
    $('btn-ram-dec').addEventListener('click', () => this.filterRam('dec'));
    $('btn-ram-inc').addEventListener('click', () => this.filterRam('inc'));
    $('btn-ram-exact').addEventListener('click', () => this.filterRam('exact'));
    $('ram-exact-val').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.filterRam('exact');
      }
    });
    $('btn-ram-reset').addEventListener('click', () => this.resetRamScan());

    // Inspector
    $('btn-inspector').addEventListener('click', () => {
      this.inspectorOpen = !this.inspectorOpen;
      $('inspector-panel').classList.toggle('hidden', !this.inspectorOpen);
      if (this.inspectorOpen) this.updateInspector();
    });

    $('btn-close-inspector')?.addEventListener('click', () => {
      this.inspectorOpen = false;
      $('inspector-panel').classList.add('hidden');
    });

    $('btn-step-inst').addEventListener('click', () => {
      if (!this.running) return;
      this.paused = true;
      $('btn-pause').textContent = 'RESUME';
      this.nes.stepInstruction();
      this.drawFrame();
      this.updateInspector();
      this.updateStatusDot();
    });

    $('btn-step-frame').addEventListener('click', () => {
      if (!this.running) return;
      this.paused = true;
      $('btn-pause').textContent = 'RESUME';
      this.nes.stepFrame();
      this.drawFrame();
      this.updateInspector();
      this.updateStatusDot();
    });

    // Key Mapper UI
    document.querySelectorAll('.keymap-scope-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.keyMapperScope = btn.dataset.scope === 'hotkey' ? 'hotkey' : Number(btn.dataset.scope);
        this.listeningKeyBind = null;
        document.querySelectorAll('.keymap-scope-btn').forEach((b) => {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.classList.toggle('btn-gold', active);
          b.classList.toggle('btn-secondary', !active);
        });
        this.renderKeyMapper();
      });
    });

    $('btn-reset-keymap')?.addEventListener('click', () => {
      this.listeningKeyBind = null;
      this.keyConfig = createDefaultKeyConfig();
      saveKeyConfig(this.keyConfig);
      this.keyLookup = buildKeyLookup(this.keyConfig);
      this.keyboardMask.fill(0);
      this.syncInputs();
      this.renderKeyMapper();
      this.showToast('Default key bindings restored');
    });

    // Gamepad (USB / Bluetooth) Config & Mapper UI
    const presetSel = $('sel-gamepad-preset');
    if (presetSel) {
      presetSel.value = this.gamepadConfig.preset || 'thumb_roll';
      presetSel.addEventListener('change', (e) => {
        applyGamepadPreset(this.gamepadConfig, e.target.value);
        saveGamepadConfig(this.gamepadConfig);
        this.renderGamepadMapper();
        this.showToast(`Gamepad preset: ${e.target.options[e.target.selectedIndex]?.textContent || e.target.value}`);
      });
    }

    const dzRange = $('rng-gamepad-deadzone');
    const dzVal = $('gamepad-deadzone-val');
    if (dzRange && dzVal) {
      const pct = Math.round((this.gamepadConfig.deadzone ?? 0.35) * 100);
      dzRange.value = String(pct);
      dzVal.textContent = `${pct}%`;
      dzRange.addEventListener('input', (e) => {
        const nextPct = Number(e.target.value) || 35;
        dzVal.textContent = `${nextPct}%`;
        this.gamepadConfig.deadzone = Math.min(0.8, Math.max(0.1, nextPct / 100));
        saveGamepadConfig(this.gamepadConfig);
      });
    }

    const stickChk = $('chk-gamepad-stick');
    if (stickChk) {
      stickChk.checked = this.gamepadConfig.useLeftStick !== false;
      stickChk.addEventListener('change', (e) => {
        this.gamepadConfig.useLeftStick = Boolean(e.target.checked);
        saveGamepadConfig(this.gamepadConfig);
      });
    }

    document.querySelectorAll('.gamepad-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => this.applyGamepadRoleMode(btn.dataset.gpMode));
    });
    $('btn-gamepad-role')?.addEventListener('click', () => {
      const next = this.gamepadConfig.autoMode === 'p2' ? 'p1' : 'p2';
      this.applyGamepadRoleMode(next);
    });

    document.querySelectorAll('.gamepad-scope-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.gamepadMapperScope = btn.dataset.gpScope === 'hotkey' ? 'hotkey' : Number(btn.dataset.gpScope);
        this.listeningGamepadBind = null;
        this.gamepadBaseline = null;
        document.querySelectorAll('.gamepad-scope-btn').forEach((b) => {
          const active = b === btn;
          b.classList.toggle('active', active);
          b.classList.toggle('btn-gold', active);
          b.classList.toggle('btn-secondary', !active);
        });
        this.renderGamepadMapper();
      });
    });

    $('btn-reset-gamepad')?.addEventListener('click', () => {
      this.listeningGamepadBind = null;
      this.gamepadBaseline = null;
      this.gamepadConfig = createDefaultGamepadConfig('thumb_roll');
      saveGamepadConfig(this.gamepadConfig);
      this.gamepadMask.fill(0);
      this.syncInputs();
      this.renderGamepadUI();
      this.showToast('Default gamepad settings restored');
    });

    // Keyboard input & live key rebinding
    const refreshNearbyOnNetChange = () => {
      this.cachedStunIps = null;
      this.stunProbePromise = null;
      if (!this.netplay.connected) this.scanNearbyRooms();
    };
    window.addEventListener('online', refreshNearbyOnNetChange);
    if (typeof navigator !== 'undefined' && navigator.connection?.addEventListener) {
      navigator.connection.addEventListener('change', refreshNearbyOnNetChange);
    }
    window.addEventListener('keydown', (e) => {
      if (this.listeningGamepadBind && e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.listeningGamepadBind = null;
        this.gamepadBaseline = null;
        this.renderGamepadMapper();
        return;
      }
      if (this.listeningKeyBind) {
        e.preventDefault();
        e.stopPropagation();
        if (e.code === 'Escape') {
          this.listeningKeyBind = null;
          this.renderKeyMapper();
          return;
        }
        if (e.repeat) return;
        const { scope, action, slotIndex } = this.listeningKeyBind;
        assignKeyBinding(this.keyConfig, scope, action, slotIndex, e.code);
        saveKeyConfig(this.keyConfig);
        this.keyLookup = buildKeyLookup(this.keyConfig);
        this.listeningKeyBind = null;
        this.keyboardMask.fill(0);
        this.syncInputs();
        this.renderKeyMapper();
        this.showToast(`Mapped ${action} -> ${formatKeyCode(e.code)}`);
        return;
      }

      if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;

      const hotkey = this.keyLookup.hotkeys.get(e.code);
      if (hotkey) {
        e.preventDefault();
        if (hotkey === 'SAVE' && !e.repeat && this.running) {
          this.saveToSlot(1);
          return;
        }
        if (hotkey === 'LOAD' && !e.repeat && this.running) {
          this.loadFromSlot(1);
          return;
        }
        if (hotkey === 'PAUSE' && !e.repeat && this.running) {
          this.togglePause();
          return;
        }
        if (hotkey === 'TURBO' && !this.turboKeyHeld) {
          this.turboKeyHeld = true;
          this.turboBeforeHold = this.turbo;
          this.turbo = true;
          $('btn-turbo').textContent = '2X';
          $('btn-turbo').classList.add('btn-gold');
          $('hud-fps').textContent = '120 HZ';
          return;
        }
      }

      const binding = this.keyLookup.controls.get(e.code);
      if (binding) {
        e.preventDefault();
        this.keyboardMask[binding.player] = this.setMaskBit(
          this.keyboardMask[binding.player],
          binding.button,
          true,
        );
        this.syncInputs();
      }
    });

    window.addEventListener('keyup', (e) => {
      const hotkey = this.keyLookup.hotkeys.get(e.code);
      if (hotkey === 'TURBO' && this.turboKeyHeld) {
        this.turboKeyHeld = false;
        this.turbo = this.turboBeforeHold;
        $('btn-turbo').textContent = this.turbo ? '2X' : '1X';
        $('btn-turbo').classList.toggle('btn-gold', this.turbo);
        $('hud-fps').textContent = this.turbo ? '120 HZ' : '60 HZ';
      }

      const binding = this.keyLookup.controls.get(e.code);
      if (binding) {
        e.preventDefault();
        this.keyboardMask[binding.player] = this.setMaskBit(
          this.keyboardMask[binding.player],
          binding.button,
          false,
        );
        this.syncInputs();
      }
    });

    window.addEventListener('blur', () => {
      this.keyboardMask.fill(0);
      if (this.turboKeyHeld) {
        this.turboKeyHeld = false;
        this.turbo = this.turboBeforeHold;
        $('btn-turbo').textContent = this.turbo ? '2X' : '1X';
        $('btn-turbo').classList.toggle('btn-gold', this.turbo);
        $('hud-fps').textContent = this.turbo ? '120 HZ' : '60 HZ';
      }
      this.syncInputs();
    });

    // Virtual Gamepad: Multi-touch D-Pad thumb-slide + A/B/Select/Start + mouse support
    const dpadEl = document.querySelector('#virtual-pad .dpad');
    const dpadButtons = {
      UP: dpadEl.querySelector('[data-btn="UP"]'),
      DOWN: dpadEl.querySelector('[data-btn="DOWN"]'),
      LEFT: dpadEl.querySelector('[data-btn="LEFT"]'),
      RIGHT: dpadEl.querySelector('[data-btn="RIGHT"]'),
    };
    const dirBits = (1 << Button.UP) | (1 << Button.DOWN) | (1 << Button.LEFT) | (1 << Button.RIGHT);

    const pulseHaptic = (pattern = 8) => {
      if (!this.hapticsEnabled) return;
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try { navigator.vibrate(pattern); } catch {}
      }
    };

    // 360-degree Circular Thumbstick for Mobile Phone Pad Mode
    const joyPadEl = $('joy-pad');
    const joyRingEl = joyPadEl?.querySelector('.joy-ring');
    const joyThumbEl = $('joy-thumb');
    const joyDirs = joyRingEl
      ? {
          UP: joyRingEl.querySelector('[data-dir="UP"]'),
          DOWN: joyRingEl.querySelector('[data-dir="DOWN"]'),
          LEFT: joyRingEl.querySelector('[data-dir="LEFT"]'),
          RIGHT: joyRingEl.querySelector('[data-dir="RIGHT"]'),
        }
      : {};
    let activeJoyTouchId = null;

    const applyJoyCoords = (clientX, clientY) => {
      if (!joyRingEl || !joyThumbEl) return;
      const rect = joyRingEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = clientX - cx;
      const dy = clientY - cy;
      const dist = Math.hypot(dx, dy);
      const radius = rect.width * 0.5;
      const maxTravel = rect.width * 0.28;
      const scale = dist > maxTravel && dist > 0 ? maxTravel / dist : 1;
      joyThumbEl.style.transform = `translate3d(${(dx * scale).toFixed(1)}px, ${(dy * scale).toFixed(1)}px, 0)`;

      const deadzone = radius * 0.20;
      let up = false;
      let down = false;
      let left = false;
      let right = false;
      if (dist >= deadzone) {
        const deg = Math.atan2(dy, dx) * (180 / Math.PI);
        right = deg >= -67.5 && deg <= 67.5;
        down = deg >= 22.5 && deg <= 157.5;
        left = deg >= 112.5 || deg <= -112.5;
        up = deg >= -157.5 && deg <= -22.5;
      }

      const prevDir = this.virtualMask & dirBits;
      let nextDir = 0;
      if (up) nextDir |= (1 << Button.UP);
      if (down) nextDir |= (1 << Button.DOWN);
      if (left) nextDir |= (1 << Button.LEFT);
      if (right) nextDir |= (1 << Button.RIGHT);

      joyRingEl.classList.toggle('active', nextDir !== 0);
      joyDirs.UP?.classList.toggle('active', up);
      joyDirs.DOWN?.classList.toggle('active', down);
      joyDirs.LEFT?.classList.toggle('active', left);
      joyDirs.RIGHT?.classList.toggle('active', right);

      if (nextDir === prevDir) return;
      if (nextDir !== 0) pulseHaptic(7);
      this.virtualMask = (this.virtualMask & ~dirBits) | nextDir;
      this.syncInputs();
    };

    const clearJoy = () => {
      activeJoyTouchId = null;
      if (joyRingEl) joyRingEl.classList.remove('active');
      if (joyThumbEl) joyThumbEl.style.transform = 'translate3d(0px, 0px, 0px)';
      Object.values(joyDirs).forEach((el) => el?.classList.remove('active'));
      if ((this.virtualMask & dirBits) === 0) return;
      this.virtualMask &= ~dirBits;
      this.syncInputs();
    };

    if (joyPadEl && joyRingEl) {
      joyPadEl.addEventListener('touchstart', (e) => {
        e.preventDefault();
        if (activeJoyTouchId === null) {
          const rect = joyRingEl.getBoundingClientRect();
          const t = Array.from(e.changedTouches).find(
            (pt) =>
              pt.clientX >= rect.left - 48 &&
              pt.clientX <= rect.right + 48 &&
              pt.clientY >= rect.top - 48 &&
              pt.clientY <= rect.bottom + 48
          ) || e.changedTouches[0];
          if (t) {
            activeJoyTouchId = t.identifier;
            applyJoyCoords(t.clientX, t.clientY);
          }
        }
      }, { passive: false });

      joyPadEl.addEventListener('touchmove', (e) => {
        e.preventDefault();
        if (activeJoyTouchId === null) return;
        const t = Array.from(e.touches).find((pt) => pt.identifier === activeJoyTouchId);
        if (t) applyJoyCoords(t.clientX, t.clientY);
      }, { passive: false });

      const endJoyTouch = (e) => {
        e.preventDefault();
        if (activeJoyTouchId === null) return;
        const stillDown = Array.from(e.touches).some((pt) => pt.identifier === activeJoyTouchId);
        if (!stillDown) clearJoy();
      };
      joyPadEl.addEventListener('touchend', endJoyTouch, { passive: false });
      joyPadEl.addEventListener('touchcancel', endJoyTouch, { passive: false });

      let joyMouseDown = false;
      joyPadEl.addEventListener('mousedown', (e) => {
        joyMouseDown = true;
        applyJoyCoords(e.clientX, e.clientY);
      });
      window.addEventListener('mousemove', (e) => {
        if (joyMouseDown) applyJoyCoords(e.clientX, e.clientY);
      });
      window.addEventListener('mouseup', () => {
        if (joyMouseDown) {
          joyMouseDown = false;
          clearJoy();
        }
      });
    }

    const applyDpadCoords = (clientX, clientY) => {
      const rect = dpadEl.getBoundingClientRect();
      const nx = (clientX - rect.left) / rect.width;
      const ny = (clientY - rect.top) / rect.height;
      const up = ny < 0.37;
      const down = ny > 0.63;
      const left = nx < 0.37;
      const right = nx > 0.63;

      const prevDir = this.virtualMask & dirBits;
      let nextDir = 0;
      if (up) nextDir |= (1 << Button.UP);
      if (down) nextDir |= (1 << Button.DOWN);
      if (left) nextDir |= (1 << Button.LEFT);
      if (right) nextDir |= (1 << Button.RIGHT);
      if (nextDir === prevDir) return;
      if ((nextDir & ~prevDir) !== 0) pulseHaptic();

      this.virtualMask = (this.virtualMask & ~dirBits) | nextDir;
      dpadButtons.UP.classList.toggle('active', up);
      dpadButtons.DOWN.classList.toggle('active', down);
      dpadButtons.LEFT.classList.toggle('active', left);
      dpadButtons.RIGHT.classList.toggle('active', right);
      this.syncInputs();
    };

    const clearDpad = () => {
      if ((this.virtualMask & dirBits) === 0) return;
      this.virtualMask &= ~dirBits;
      Object.values(dpadButtons).forEach((el) => el.classList.remove('active'));
      this.syncInputs();
    };

    const handleDpadTouch = (e) => {
      e.preventDefault();
      const rect = dpadEl.getBoundingClientRect();
      const touch = Array.from(e.touches).find(
        (t) =>
          t.clientX >= rect.left - 34 &&
          t.clientX <= rect.right + 34 &&
          t.clientY >= rect.top - 34 &&
          t.clientY <= rect.bottom + 34
      );
      if (!touch) {
        clearDpad();
      } else {
        applyDpadCoords(touch.clientX, touch.clientY);
      }
    };

    dpadEl.addEventListener('touchstart', handleDpadTouch, { passive: false });
    dpadEl.addEventListener('touchmove', handleDpadTouch, { passive: false });
    dpadEl.addEventListener('touchend', handleDpadTouch, { passive: false });
    dpadEl.addEventListener('touchcancel', clearDpad, { passive: false });

    // Mouse fallback for D-Pad on desktop
    let dpadMouseDown = false;
    dpadEl.addEventListener('mousedown', (e) => {
      dpadMouseDown = true;
      applyDpadCoords(e.clientX, e.clientY);
    });
    window.addEventListener('mousemove', (e) => {
      if (dpadMouseDown) applyDpadCoords(e.clientX, e.clientY);
    });
    window.addEventListener('mouseup', () => {
      if (dpadMouseDown) {
        dpadMouseDown = false;
        clearDpad();
      }
    });

    // Strictly prevent browser elastic pull/scroll/contextmenu anywhere on the virtual gamepad faceplate
    const vpadEl = $('virtual-pad');
    vpadEl.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
    vpadEl.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
    vpadEl.addEventListener('contextmenu', (e) => e.preventDefault());

    // Multi-touch FIRE (B) / JUMP (A) with diagonal thumb-roll bridge
    const abZone = document.querySelector('#virtual-pad .ab-btns');
    const bBtnEl = abZone.querySelector('[data-btn="B"]');
    const aBtnEl = abZone.querySelector('[data-btn="A"]');
    const abBits = (1 << Button.A) | (1 << Button.B);

    const handleAbTouch = (e) => {
      e.preventDefault();
      const bRect = bBtnEl.getBoundingClientRect();
      const aRect = aBtnEl.getBoundingClientRect();
      const bx = bRect.left + bRect.width / 2;
      const by = bRect.top + bRect.height / 2;
      const ax = aRect.left + aRect.width / 2;
      const ay = aRect.top + aRect.height / 2;
      const bRad = bRect.width * 0.5 + 20;
      const aRad = aRect.width * 0.5 + 20;
      const vx = ax - bx;
      const vy = ay - by;
      const segLenSq = vx * vx + vy * vy || 1;
      const bridgeHalfWidth = Math.min(bRect.width, aRect.width) * 0.42;

      let hitB = false;
      let hitA = false;
      for (const t of e.touches) {
        const dB = Math.hypot(t.clientX - bx, t.clientY - by);
        const dA = Math.hypot(t.clientX - ax, t.clientY - ay);
        if (dB <= bRad) hitB = true;
        if (dA <= aRad) hitA = true;
        // Diagonal corridor between FIRE and JUMP engages both simultaneously when rolling thumb
        const proj = ((t.clientX - bx) * vx + (t.clientY - by) * vy) / segLenSq;
        if (proj >= 0.22 && proj <= 0.78) {
          const px = bx + proj * vx;
          const py = by + proj * vy;
          if (Math.hypot(t.clientX - px, t.clientY - py) <= bridgeHalfWidth) {
            hitB = true;
            hitA = true;
          }
        }
      }
      const prevAb = this.virtualMask & abBits;
      const nextAb = (hitA ? (1 << Button.A) : 0) | (hitB ? (1 << Button.B) : 0);
      if (nextAb === prevAb) return;
      const added = nextAb & ~prevAb;
      if (added & (1 << Button.A)) pulseHaptic([12, 14, 8]);
      else if (added & (1 << Button.B)) pulseHaptic(14);
      this.virtualMask = (this.virtualMask & ~abBits) | nextAb;
      bBtnEl.classList.toggle('active', hitB);
      aBtnEl.classList.toggle('active', hitA);
      this.syncInputs();
    };

    abZone.addEventListener('touchstart', handleAbTouch, { passive: false });
    abZone.addEventListener('touchmove', handleAbTouch, { passive: false });
    abZone.addEventListener('touchend', handleAbTouch, { passive: false });
    abZone.addEventListener('touchcancel', (e) => {
      e.preventDefault();
      if ((this.virtualMask & abBits) === 0) return;
      this.virtualMask &= ~abBits;
      bBtnEl.classList.remove('active');
      aBtnEl.classList.remove('active');
      this.syncInputs();
    }, { passive: false });

    // Select & Start (multi-touch + mouse), plus mouse fallback for B & A on desktop
    document.querySelectorAll('#virtual-pad .pill-btn').forEach((el) => {
      const btn = Button[el.dataset.btn];
      const press = (e) => {
        e.preventDefault();
        if ((this.virtualMask & (1 << btn)) === 0) pulseHaptic();
        el.classList.add('active');
        this.virtualMask = this.setMaskBit(this.virtualMask, btn, true);
        this.syncInputs();
      };
      const release = (e) => {
        e.preventDefault();
        el.classList.remove('active');
        this.virtualMask = this.setMaskBit(this.virtualMask, btn, false);
        this.syncInputs();
      };
      el.addEventListener('touchstart', press, { passive: false });
      el.addEventListener('touchend', release, { passive: false });
      el.addEventListener('touchcancel', release, { passive: false });
      el.addEventListener('mousedown', press);
      el.addEventListener('mouseup', release);
      el.addEventListener('mouseleave', release);
    });
    [bBtnEl, aBtnEl].forEach((el) => {
      const btn = Button[el.dataset.btn];
      const press = (e) => {
        e.preventDefault();
        el.classList.add('active');
        this.virtualMask = this.setMaskBit(this.virtualMask, btn, true);
        this.syncInputs();
      };
      const release = (e) => {
        e.preventDefault();
        el.classList.remove('active');
        this.virtualMask = this.setMaskBit(this.virtualMask, btn, false);
        this.syncInputs();
      };
      el.addEventListener('mousedown', press);
      el.addEventListener('mouseup', release);
      el.addEventListener('mouseleave', release);
    });

    // Gamepad API notifications (supports P1..P4 local & USB/Bluetooth hot-plug)
    const onPadChange = (ev) => {
      this.renderGamepadPanel();
      if (ev?.type === 'gamepadconnected' && ev.gamepad) {
        this.showToast(`Gamepad connected: ${ev.gamepad.id.slice(0, 28)}`);
      }
    };
    window.addEventListener('gamepadconnected', onPadChange);
    window.addEventListener('gamepaddisconnected', onPadChange);
  }

  startGamepadPolling() {
    if (this.gamepadRafId) cancelAnimationFrame(this.gamepadRafId);
    const loop = () => {
      this.pollGamepad();
      this.gamepadRafId = requestAnimationFrame(loop);
    };
    this.gamepadRafId = requestAnimationFrame(loop);
  }

  setTurboHold(active) {
    if (active && !this.turboKeyHeld) {
      this.turboKeyHeld = true;
      this.turboBeforeHold = this.turbo;
      this.turbo = true;
    } else if (!active && this.turboKeyHeld) {
      this.turboKeyHeld = false;
      this.turbo = this.turboBeforeHold;
    }
    $('btn-turbo').textContent = this.turbo ? '2X' : '1X';
    $('btn-turbo').classList.toggle('btn-gold', this.turbo);
    $('hud-fps').textContent = this.turbo ? '120 HZ' : '60 HZ';
  }

  pollGamepad() {
    const pads = getConnectedGamepads();
    const sig = pads.map((p) => `${p.index}:${p.id}`).join('|');
    if (sig !== this.gamepadSignature) {
      this.gamepadSignature = sig;
      this.renderGamepadPanel(pads);
    }
    $('phone-pad-bt-badge')?.classList.toggle('hidden', pads.length === 0);
    $('btn-gamepad-role')?.classList.toggle('hidden', pads.length === 0 || this.netplay.controllerOnly);

    if (pads.length === 0) {
      let cleared = false;
      for (let i = 0; i < 4; i++) {
        if (this.gamepadMask[i] !== 0) {
          this.gamepadMask[i] = 0;
          cleared = true;
        }
      }
      if (this.gamepadHotkeysHeld.TURBO) {
        this.gamepadHotkeysHeld.TURBO = false;
        this.setTurboHold(false);
      }
      this.gamepadHotkeysHeld.SAVE = false;
      this.gamepadHotkeysHeld.LOAD = false;
      this.gamepadHotkeysHeld.PAUSE = false;
      if (cleared) this.syncInputs();
      return;
    }

    if (this.listeningGamepadBind) {
      const hit = detectNextPressedGamepadToken(pads, this.gamepadBaseline);
      if (hit) {
        const { scope, action, slotIndex } = this.listeningGamepadBind;
        assignGamepadBinding(this.gamepadConfig, scope, action, slotIndex, hit.token);
        saveGamepadConfig(this.gamepadConfig);
        this.listeningGamepadBind = null;
        this.gamepadBaseline = null;
        this.renderGamepadMapper();
        this.showToast(`Mapped ${action} -> ${formatGamepadToken(hit.token)}`);
      }
      return;
    }

    const res = evaluateGamepads(pads, this.gamepadConfig, {
      autoStartPort: this.netplay.controllerOnly ? 0 : undefined,
    });
    let changed = false;
    for (let i = 0; i < 4; i++) {
      if (res.masks[i] !== this.gamepadMask[i]) {
        this.gamepadMask[i] = res.masks[i];
        changed = true;
      }
    }
    if (changed) this.syncInputs();

    if (res.hotkeys.SAVE && !this.gamepadHotkeysHeld.SAVE && this.running) {
      this.saveToSlot(1);
    }
    if (res.hotkeys.LOAD && !this.gamepadHotkeysHeld.LOAD && this.running) {
      this.loadFromSlot(1);
    }
    if (res.hotkeys.PAUSE && !this.gamepadHotkeysHeld.PAUSE && this.running) {
      this.togglePause();
    }
    if (res.hotkeys.TURBO !== this.gamepadHotkeysHeld.TURBO) {
      this.setTurboHold(res.hotkeys.TURBO);
    }
    this.gamepadHotkeysHeld.SAVE = res.hotkeys.SAVE;
    this.gamepadHotkeysHeld.LOAD = res.hotkeys.LOAD;
    this.gamepadHotkeysHeld.PAUSE = res.hotkeys.PAUSE;
    this.gamepadHotkeysHeld.TURBO = res.hotkeys.TURBO;

    if ($('tab-controls')?.classList.contains('active')) {
      this.updateGamepadLiveLeds(res.perPadMasks, pads);
    }
  }

  getRelayHttpBase() {
    return window.location.origin;
  }

  getRelayWsUrl(pathAndQuery) {
    const wsBase = window.location.origin.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    return `${wsBase}${pathAndQuery}`;
  }

  async restoreSessionOrInvite() {
    const params = new URLSearchParams(window.location.search);
    const roomParam = params.get('room');
    const tokenParam = params.get('t');
    const padParam = params.get('pad') === '1';

    let savedSession = null;
    try {
      const raw = sessionStorage.getItem('nes-web-room-session');
      if (raw) savedSession = JSON.parse(raw);
    } catch {}

    // If user refreshed while hosting or playing in a room, reclaim their exact slot seamlessly
    if (savedSession?.code && savedSession?.token && (!roomParam || roomParam.toUpperCase() === savedSession.code)) {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      document.querySelector('.tab[data-tab="online"]')?.classList.add('active');
      $('tab-online')?.classList.add('active');

      this.currentRoomCode = savedSession.code;
      this.currentRoomToken = savedSession.token;
      this.currentHostToken = savedSession.hostToken || '';
      const asPad = Boolean(savedSession.controllerOnly || padParam);
      const tvMode = Boolean(savedSession.tvMode);
      if (!asPad && savedSession.crc && this.currentCrc !== savedSession.crc) {
        let restoredRom = false;
        try {
          const stored = await this.storage.getRom(savedSession.crc);
          if (stored?.bytes) {
            await this.startRom(stored.bytes, stored.name, { saveToVault: false });
            restoredRom = true;
          }
        } catch {}
        if (!restoredRom) {
          const demo = createBuiltInMazeRom();
          if (computeCrc32(demo) === savedSession.crc) {
            await this.launchDemoRom();
          } else {
            this.showToast('Session reconnected — drop your .nes file to resume video');
          }
        }
      }
      this.updateShareLink();
      this.connectToRoom(this.currentRoomCode, this.currentRoomToken, this.currentHostToken, asPad ? 'pending' : (this.currentCrc || 'pending'), {
        controllerOnly: asPad,
        tvMode,
      });
      this.showToast(asPad ? `Reconnecting remote pad to ${this.currentRoomCode}...` : `Rejoining room ${this.currentRoomCode}...`);
      return;
    }

    if (roomParam && tokenParam) {
      $('net-invite-input').value = `${roomParam.toUpperCase()}:${tokenParam}`;
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      document.querySelector('.tab[data-tab="online"]')?.classList.add('active');
      $('tab-online')?.classList.add('active');
      this.currentRoomCode = roomParam.toUpperCase();
      this.currentRoomToken = tokenParam;
      this.currentHostToken = '';
      this.connectToRoom(this.currentRoomCode, tokenParam, '', padParam ? 'pending' : (this.currentCrc || 'pending'), {
        controllerOnly: padParam,
      });
      this.showToast(
        padParam
          ? `Connecting phone controller to ${roomParam.toUpperCase()}...`
          : `Joining ${roomParam.toUpperCase()} — requesting ROM from peers...`,
      );
    }
  }

  async hostRoom({ tvMode = Boolean($('chk-net-tvonly')?.checked) } = {}) {
    if ($('chk-net-tvonly')) {
      $('chk-net-tvonly').checked = Boolean(tvMode);
    }
    this.pendingInvite = null;
    if (!this.running || !this.currentCrc) {
      await this.launchDemoRom();
    } else if (this.paused) {
      this.paused = false;
      $('btn-pause').textContent = 'PAUSE';
      this.updateStatusDot();
    }
    try {
      const fourScore = $('chk-net-fourscore').checked;
      const customCode = $('net-custom-code').value.trim();
      const discoverable = $('chk-net-discoverable').checked;
      const altIps = discoverable ? await this.probeStunIps(600) : [];
      const resp = await fetch(`${this.getRelayHttpBase()}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          crc32: this.currentCrc,
          code: customCode,
          fourScore,
          tvOnly: Boolean(tvMode),
          discoverable,
          hostName: this.getPlayerName(),
          gameName: tvMode ? `${this.currentRomName} [TV]` : this.currentRomName,
          altIps,
        }),
      });
      if (!resp.ok) {
        const text = await resp.text();
        let errMsg = text;
        try {
          const parsed = JSON.parse(text);
          errMsg = parsed?.error?.message || text;
        } catch {}
        throw new Error(errMsg || `HTTP ${resp.status}`);
      }
      const data = await resp.json();
      this.currentRoomCode = data.code;
      this.currentRoomToken = data.token;
      this.currentHostToken = data.hostToken || '';
      this.tvModeHost = tvMode;
      this.updateShareLink();
      this.connectToRoom(data.code, data.token, this.currentHostToken, '', { tvMode });
      this.showToast(
        tvMode
          ? `TV Screen Room ${data.code} ready! Connect phones via Nearby or PAD LINK`
          : `Room ${data.code} ready! Share invite link`,
      );
    } catch (err) {
      this.showToast(`Room error: ${err.message}`);
    }
  }

  async joinFromInput({ asPad = false } = {}) {
    const raw = $('net-invite-input').value.trim();
    if (!raw) {
      this.showToast('Paste an invite link or ROOM:TOKEN first');
      return;
    }

    let room = '';
    let token = '';
    let urlPad = false;
    try {
      if (raw.includes('http') || raw.includes('?')) {
        const u = new URL(raw, window.location.origin);
        room = (u.searchParams.get('room') || '').toUpperCase();
        token = u.searchParams.get('t') || '';
        urlPad = u.searchParams.get('pad') === '1';
      } else if (raw.includes(':')) {
        const [r, t] = raw.split(':');
        room = (r || '').trim().toUpperCase();
        token = (t || '').trim();
      } else if (/^[A-Z0-9_-]{3,12}$/i.test(raw)) {
        await this.sendJoinRequest({ code: raw.toUpperCase(), hostName: raw.toUpperCase() }, { asPad });
        return;
      }
    } catch {
      // fall through
    }
    if (!room || !token) {
      this.showToast('Enter Room Code (e.g. N928) or full invite URL');
      return;
    }
    const controllerOnly = Boolean(asPad || urlPad);
    this.pendingInvite = null;
    this.currentRoomCode = room;
    this.currentRoomToken = token;
    this.currentHostToken = '';
    this.updateShareLink();
    this.connectToRoom(room, token, '', controllerOnly ? 'pending' : (this.currentCrc || 'pending'), { controllerOnly });
  }

  applyInputDelaySelection() {
    const val = $('sel-input-delay')?.value ?? 'auto';
    if (val === 'auto') {
      this.netplay.autoInputDelay = true;
      this.netplay.inputDelay = 0;
    } else {
      this.netplay.autoInputDelay = false;
      this.netplay.inputDelay = Number(val) || 0;
    }
  }

  connectToRoom(room, token, hostToken = '', crcOverride = '', { controllerOnly = false, tvMode = false } = {}) {
    const crc = controllerOnly ? 'pending' : (crcOverride || this.currentCrc || 'pending');
    let q = `/ws?room=${encodeURIComponent(room)}&t=${encodeURIComponent(token)}&crc=${encodeURIComponent(crc)}`;
    if (hostToken) {
      q += `&ht=${encodeURIComponent(hostToken)}`;
    }
    this.applyInputDelaySelection();
    this.tvModeHost = Boolean(tvMode);
    if (controllerOnly) {
      this.enterPhonePadMode(room);
    } else {
      this.setPhonePadUi(false);
    }
    try {
      sessionStorage.setItem('nes-web-room-session', JSON.stringify({
        code: room,
        token,
        hostToken: hostToken || '',
        crc: crc !== 'pending' ? crc : '',
        controllerOnly: Boolean(controllerOnly),
        tvMode: Boolean(tvMode),
      }));
    } catch {}
    this.netplay.connect({ wsUrl: this.getRelayWsUrl(q), controllerOnly, tvMode });
    $('net-state').textContent = controllerOnly
      ? 'CONNECTING REMOTE PAD...'
      : crc === 'pending'
        ? 'CONNECTING (P2P ROM)...'
        : 'CONNECTING...';
  }

  leaveRoom() {
    try { sessionStorage.removeItem('nes-web-room-session'); } catch {}
    this.tvModeHost = false;
    this.setPhonePadUi(false);
    this.netplay.disconnect();
    this.currentRoomCode = '';
    this.currentRoomToken = '';
    this.currentHostToken = '';
    this.pendingJoinRequests = [];
    this.renderIncomingJoinRequests();
    this.syncInputs();
  }

  setPhonePadUi(enabled) {
    this.phonePadMode = enabled;
    document.body.classList.toggle('phone-pad-mode', enabled);
    $('phone-pad-hud')?.classList.toggle('hidden', !enabled);
    if (enabled) {
      $('virtual-pad')?.classList.remove('hidden');
    } else if (this.padPingTimer) {
      clearInterval(this.padPingTimer);
      this.padPingTimer = null;
    }
  }

  updatePhonePadBadge() {
    const badge = $('phone-pad-player');
    if (!badge) return;
    const pNum = (this.phonePadPort & 0x03) + 1;
    badge.textContent = `PLAYER ${pNum}`;
    badge.classList.toggle('is-p2', pNum === 2);
    badge.classList.toggle('is-p3', pNum >= 3);
    document.body.dataset.padPlayer = String(pNum);
  }

  updatePhonePadVibButton() {
    const btn = $('btn-pad-vib');
    if (!btn) return;
    btn.textContent = this.hapticsEnabled ? 'VIB ON' : 'VIB OFF';
    btn.classList.toggle('btn-gold', this.hapticsEnabled);
    btn.classList.toggle('btn-secondary', !this.hapticsEnabled);
  }

  togglePhonePadHaptics() {
    this.hapticsEnabled = !this.hapticsEnabled;
    try { localStorage.setItem('nes-web-haptics', this.hapticsEnabled ? '1' : '0'); } catch {}
    this.updatePhonePadVibButton();
    if (this.hapticsEnabled && typeof navigator !== 'undefined' && navigator.vibrate) {
      try { navigator.vibrate(15); } catch {}
    }
    this.showToast(this.hapticsEnabled ? 'Vibration haptics ON' : 'Vibration haptics OFF');
  }

  enterPhonePadMode(roomCode) {
    this.setPhonePadUi(true);
    $('phone-pad-status').textContent = `ROOM ${roomCode} • CONNECTING...`;
    if ($('phone-pad-player')) $('phone-pad-player').textContent = 'ASSIGNING...';
    if (this.padPingTimer) clearInterval(this.padPingTimer);
    this.padPingTimer = setInterval(() => this.updatePhonePadHudStatus(), 400);
  }

  updateLanUnlockUi() {
    const show = Boolean(
      this.netplay.connected &&
      this.netplay.roomJoined &&
      !this.netplay.isLocalWifiP2P() &&
      !this.netplay.lanIpUnlocked
    );
    $('btn-unlock-lan')?.classList.toggle('hidden', !show || !this.phonePadMode);
    $('net-lan-row')?.classList.toggle('hidden', !show || this.phonePadMode);
  }

  async unlockLanP2P() {
    const ok = await this.netplay.unlockLanIp({ silent: false });
    this.updateLanUnlockUi();
    this.updatePhonePadHudStatus();
    if (ok) {
      this.showToast('Local Wi-Fi P2P unlocked — switching to 1ms LAN!');
    } else {
      this.showToast('Allow the brief mic check once (never recorded) so Chrome shares Wi-Fi LAN IPs.');
    }
  }

  updatePhonePadHudStatus() {
    this.updateLanUnlockUi();
    const el = $('phone-pad-status');
    if (!el || !this.phonePadMode) return;
    if (!this.netplay.connected) {
      el.textContent = this.lastNetStatus === 'reconnecting'
        ? 'RECONNECTING...'
        : this.lastNetStatus === 'disconnected'
          ? 'ROOM ENDED • TAP ✕'
          : 'CONNECTING...';
      return;
    }
    const modeTag = this.netplay.isLocalWifiP2P()
      ? 'LOCAL WI-FI P2P'
      : this.netplay.getTransportLabel() === 'P2P'
        ? 'DIRECT P2P'
        : 'CLOUD RELAY';
    const pingPart = this.netplay.rttMs > 0 ? ` • ${this.netplay.rttMs} MS` : '';
    const maskTag = this.virtualMask ? ` • TX:${this.virtualMask.toString(16).toUpperCase()}` : '';
    el.textContent = `${modeTag}${pingPart}${maskTag}`;
  }

  async togglePhonePadFullscreen() {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen?.();
        await screen.orientation?.lock?.('landscape').catch(() => {});
      } else {
        await document.exitFullscreen?.();
      }
    } catch {}
  }

  exitPhonePadMode() {
    this.virtualMask = 0;
    this.leaveRoom();
    this.showToast('Disconnected remote pad');
  }

  initPlayerName() {
    const el = $('net-player-name');
    if (!el) return;
    let saved = '';
    try { saved = localStorage.getItem('nes-web-player-name') || ''; } catch {}
    if (!saved) {
      const ua = navigator.userAgent || '';
      if (/Android/i.test(ua)) saved = 'Android';
      else if (/iPhone|iPad/i.test(ua)) saved = 'iPhone';
      else if (/Macintosh/i.test(ua)) saved = 'Mac';
      else saved = 'Player';
    }
    el.value = saved;
  }

  getPlayerName() {
    return ($('net-player-name')?.value || '').trim() || 'Player';
  }

  startNearbyAutoScan() {
    this.scanNearbyRooms();
    this.stopNearbyAutoScan();
    this.nearbyTimer = setInterval(() => {
      if (!this.netplay.connected) this.scanNearbyRooms();
    }, 2500);
  }

  stopNearbyAutoScan() {
    if (this.nearbyTimer) {
      clearInterval(this.nearbyTimer);
      this.nearbyTimer = null;
    }
  }

  probeStunIps(timeoutMs = 700, forceRefresh = false) {
    if (!forceRefresh && this.cachedStunIps && Date.now() - (this.cachedStunAt || 0) < 15000) {
      return Promise.resolve(this.cachedStunIps);
    }
    if (forceRefresh) {
      this.cachedStunIps = null;
      this.stunProbePromise = null;
    }
    if (this.stunProbePromise) return this.stunProbePromise;
    if (typeof RTCPeerConnection === 'undefined') return Promise.resolve([]);

    this.stunProbePromise = new Promise((resolve) => {
      const ips = new Set();
      let done = false;
      let pc;
      const finish = () => {
        if (done) return;
        done = true;
        try { pc?.close(); } catch {}
        this.cachedStunIps = Array.from(ips).slice(0, 4);
        this.cachedStunAt = Date.now();
        this.stunProbePromise = null;
        resolve(this.cachedStunIps);
      };
      try {
        pc = new RTCPeerConnection({
          iceServers: [
            { urls: 'stun:74.125.250.129:19302' },
            { urls: 'stun:stun.cloudflare.com:3478' },
          ],
        });
        pc.createDataChannel('probe');
        pc.onicecandidate = (ev) => {
          const c = ev.candidate?.candidate;
          if (!c) {
            finish();
            return;
          }
          const parts = c.split(' ');
          const ip = parts[4];
          const typ = parts[7];
          if (ip && !ip.endsWith('.local') && typ === 'srflx') {
            ips.add(ip);
          }
        };
        pc.createOffer().then((d) => pc.setLocalDescription(d)).catch(finish);
      } catch {
        finish();
      }
      setTimeout(finish, timeoutMs);
    });
    return this.stunProbePromise;
  }

  async scanNearbyRooms() {
    try {
      const altIps = await this.probeStunIps(600);
      const qs = altIps.length > 0 ? `?alt=${encodeURIComponent(altIps.join(','))}` : '';
      const resp = await fetch(`${this.getRelayHttpBase()}/api/rooms/nearby${qs}`);
      if (!resp.ok) return;
      const data = await resp.json();
      this.nearbyRooms = Array.isArray(data.rooms) ? data.rooms : [];
      this.lastNearbyScope = data.networkScope || 'wan';
      this.lastNearbyHint = data.callerHint || '';
      this.renderNearbyRooms(this.lastNearbyScope, this.lastNearbyHint);
    } catch {}
  }

  renderNearbyRooms(scope = this.lastNearbyScope, hint = this.lastNearbyHint) {
    const scopeEl = $('nearby-scope-text');
    const listEl = $('nearby-rooms-list');
    if (!listEl) return;

    if (scopeEl) {
      scopeEl.textContent = scope === 'lan'
        ? 'LOCAL LAN — ZERO-INTERNET WI-FI READY'
        : `NET: ${hint || 'WAN'} • OR ENTER ROOM CODE ABOVE TO REQUEST`;
    }

    const visible = this.nearbyRooms.filter((r) => r.code !== this.currentRoomCode);
    listEl.innerHTML = '';
    if (visible.length === 0) {
      listEl.innerHTML = '<p class="muted">NO ACTIVE ROOMS FOUND ON YOUR NETWORK YET.</p>';
      return;
    }

    for (const r of visible) {
      const item = document.createElement('div');
      item.className = 'nearby-room-item';

      const info = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'nearby-room-title';
      title.textContent = `${r.code} • ${r.gameName}`;

      const meta = document.createElement('div');
      meta.className = 'nearby-room-meta';
      const crcMatch = this.currentCrc && this.currentCrc === r.crc32;
      const romTag = crcMatch ? 'ROM MATCH' : `ROM #${r.crc32}`;
      meta.textContent = `HOST: ${r.hostName} • ${r.players}/${r.maxPlayers} • ${romTag}`;
      info.append(title, meta);

      const acts = document.createElement('div');
      acts.className = 'nearby-actions';
      const btn = document.createElement('button');
      btn.className = 'btn btn-xs btn-gold';
      const isWaiting = this.outboundRequest && this.outboundRequest.room === r.code;
      btn.textContent = isWaiting ? 'WAITING...' : 'PLAY';
      btn.title = 'Join with game screen & stream ROM';
      btn.disabled = Boolean(isWaiting || this.netplay.connected || r.players >= r.maxPlayers);
      btn.addEventListener('click', () => this.sendJoinRequest(r, { asPad: false }));

      const padBtn = document.createElement('button');
      padBtn.className = 'btn btn-xs btn-secondary';
      padBtn.textContent = isWaiting ? '...' : 'PAD';
      padBtn.title = 'Use this phone as a wireless controller for the Host screen';
      padBtn.disabled = Boolean(isWaiting || this.netplay.connected || r.players >= r.maxPlayers);
      padBtn.addEventListener('click', () => this.sendJoinRequest(r, { asPad: true }));
      acts.append(btn, padBtn);

      item.append(info, acts);
      listEl.appendChild(item);
    }
  }

  async sendJoinRequest(room, { asPad = false } = {}) {
    if (this.outboundRequest) {
      this.outboundRequest.stopped = true;
      clearTimeout(this.outboundRequest.pollTimer);
    }
    try {
      const resp = await fetch(`${this.getRelayHttpBase()}/api/rooms/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room: room.code,
          playerName: asPad ? `${this.getPlayerName()} (Pad)` : this.getPlayerName(),
          crc32: asPad ? '' : (this.currentCrc || ''),
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data?.error?.message || `HTTP ${resp.status}`);
      }
      const req = {
        room: room.code,
        id: data.id,
        secret: data.secret,
        asPad: Boolean(asPad),
        stopped: false,
        pollTimer: null,
      };
      this.outboundRequest = req;
      req.pollTimer = setTimeout(() => this.pollOutboundJoinRequest(req), 450);
      this.renderNearbyRooms();
      this.showToast(`Sent ${asPad ? 'Phone Pad ' : ''}join request to ${room.hostName} (${room.code})`);
    } catch (err) {
      this.showToast(`Request failed: ${err.message}`);
    }
  }

  async pollOutboundJoinRequest(req = this.outboundRequest) {
    if (!req || req.stopped || this.outboundRequest !== req) return;
    try {
      const q = `room=${encodeURIComponent(req.room)}&id=${encodeURIComponent(req.id)}&s=${encodeURIComponent(req.secret)}`;
      const resp = await fetch(`${this.getRelayHttpBase()}/api/rooms/request/status?${q}`);
      if (req.stopped || this.outboundRequest !== req) return;
      if (!resp.ok) {
        req.stopped = true;
        this.outboundRequest = null;
        this.renderNearbyRooms();
        return;
      }
      const data = await resp.json();
      if (req.stopped || this.outboundRequest !== req) return;
      if (data.status === 'pending') {
        req.pollTimer = setTimeout(() => this.pollOutboundJoinRequest(req), 700);
        return;
      }

      req.stopped = true;
      clearTimeout(req.pollTimer);
      this.outboundRequest = null;
      this.renderNearbyRooms();

      if (data.status === 'denied') {
        this.showToast('Host declined your join request');
        return;
      }
      if (data.status === 'expired') {
        this.showToast('Join request timed out');
        return;
      }
      if (data.status === 'approved' && data.token) {
        if (!req.asPad && this.currentCrc !== data.crc32) {
          const stored = await this.storage.getRom(data.crc32);
          if (stored?.bytes) {
            await this.startRom(stored.bytes, stored.name, { saveToVault: false });
          }
        }
        this.pendingInvite = null;
        this.currentRoomCode = data.code;
        this.currentRoomToken = data.token;
        this.currentHostToken = '';
        this.updateShareLink();
        const crcArg = req.asPad ? 'pending' : (this.currentCrc === data.crc32 ? this.currentCrc : 'pending');
        this.connectToRoom(data.code, data.token, '', crcArg, { controllerOnly: Boolean(req.asPad) });
        this.showToast(
          req.asPad
            ? `Phone Pad connected to ${data.code}!`
            : crcArg === 'pending'
              ? `Accepted into ${data.code}! Requesting ROM from Host...`
              : `Accepted into ${data.code}!`,
        );
      }
    } catch {
      if (!req.stopped && this.outboundRequest === req) {
        req.pollTimer = setTimeout(() => this.pollOutboundJoinRequest(req), 900);
      }
    }
  }

  handleIncomingJoinRequest(req) {
    if (!req || !req.id || this.netplay.mySlot !== this.netplay.authoritySlot) return;
    if (this.pendingJoinRequests.some((r) => r.id === req.id)) return;
    const item = { ...req, expiresAt: Date.now() + 30000 };
    this.pendingJoinRequests.push(item);
    this.renderIncomingJoinRequests();
    this.showToast(`${req.playerName} wants to join ${this.currentRoomCode}!`);
  }

  async respondJoinRequest(reqId, accept) {
    try {
      const resp = await fetch(`${this.getRelayHttpBase()}/api/rooms/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room: this.currentRoomCode,
          id: reqId,
          hostToken: this.currentHostToken,
          accept,
        }),
      });
      this.pendingJoinRequests = this.pendingJoinRequests.filter((r) => r.id !== reqId);
      this.renderIncomingJoinRequests();
      if (resp.ok) {
        this.showToast(accept ? 'Player accepted!' : 'Request denied');
      }
    } catch (err) {
      this.showToast(err.message);
    }
  }

  renderIncomingJoinRequests() {
    const now = Date.now();
    this.pendingJoinRequests = this.pendingJoinRequests.filter((r) => r.expiresAt > now);
    const box = $('net-requests-box');
    const list = $('net-requests-list');
    const badge = $('online-req-badge');
    if (!box || !list) return;

    const count = this.pendingJoinRequests.length;
    if (badge) {
      badge.textContent = String(count);
      badge.classList.toggle('hidden', count === 0);
    }
    box.classList.toggle('hidden', count === 0);
    list.innerHTML = '';

    for (const r of this.pendingJoinRequests) {
      const row = document.createElement('div');
      row.className = 'net-req-item';

      const info = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'nearby-room-title';
      title.textContent = `${r.playerName} wants to join`;
      const meta = document.createElement('div');
      meta.className = 'nearby-room-meta';
      meta.textContent = !r.crc32
        ? 'No ROM loaded yet'
        : r.crc32 === this.currentCrc
          ? 'ROM MATCH'
          : `DIFF ROM #${r.crc32}`;
      info.append(title, meta);

      const acts = document.createElement('div');
      acts.className = 'nearby-actions';

      const acceptBtn = document.createElement('button');
      acceptBtn.className = 'btn btn-xs btn-gold';
      acceptBtn.textContent = 'ACCEPT';
      acceptBtn.addEventListener('click', () => this.respondJoinRequest(r.id, true));

      const denyBtn = document.createElement('button');
      denyBtn.className = 'btn btn-xs btn-danger';
      denyBtn.textContent = 'DENY';
      denyBtn.addEventListener('click', () => this.respondJoinRequest(r.id, false));

      acts.append(acceptBtn, denyBtn);
      row.append(info, acts);
      list.appendChild(row);
    }
  }

  getInviteUrl() {
    if (!this.currentRoomCode || !this.currentRoomToken) return '';
    return `${window.location.origin}/?room=${encodeURIComponent(this.currentRoomCode)}&t=${encodeURIComponent(this.currentRoomToken)}`;
  }

  updateShareLink() {
    const url = this.getInviteUrl();
    $('net-share-link').value = url;
  }

  copyInviteLink() {
    const url = this.getInviteUrl();
    if (!url) return;
    navigator.clipboard?.writeText(url);
    $('net-share-link').select();
    this.showToast(`Copied invite for ${this.currentRoomCode}!`);
  }

  copyPadInviteLink() {
    const url = this.getInviteUrl();
    if (!url) return;
    const padUrl = `${url}&pad=1`;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(padUrl).catch(() => {});
    }
    const input = $('net-share-link');
    const prev = input.value;
    input.value = padUrl;
    input.select();
    try { document.execCommand('copy'); } catch {}
    input.value = prev;
    this.showToast(`Copied Phone Controller link for ${this.currentRoomCode}!`);
  }

  handleNetStatus(status) {
    this.lastNetStatus = status;
    const active =
      status === 'connecting' ||
      status === 'connected' ||
      status === 'fetching_rom' ||
      status === 'synced' ||
      status === 'reconnecting';
    this.nes.setCheatsSuppressed(active);
    $('cheat-netplay-warn')?.classList.toggle('hidden', !active);
    $('net-host-row')?.classList.toggle('hidden', active);
    $('btn-host-room').parentElement?.classList.toggle('hidden', active);
    $('net-share-row').classList.toggle('hidden', !active);
    $('net-state').textContent = this.netplay.controllerOnly
      ? (status === 'connecting' ? 'CONNECTING PAD...' : 'REMOTE PAD ACTIVE')
      : this.netplay.tvMode && status === 'connected'
        ? 'TV SCREEN READY'
        : status === 'fetching_rom'
          ? 'REQUESTING ROM...'
          : status.toUpperCase();
    this.updatePhonePadHudStatus();

    if (!active) {
      if (status === 'disconnected' && this.netplay.manualDisconnect) {
        try { sessionStorage.removeItem('nes-web-room-session'); } catch {}
        if (this.phonePadMode) {
          this.setPhonePadUi(false);
        }
      }
      $('net-slot').textContent = '-';
      $('net-ping').textContent = '-';
      this.renderNetPlayers(0, -1);
      for (let p = 1; p <= 4; p++) this.nes.setControllerMask(p, 0);
    } else {
      this.updateShareLink();
      if (status === 'synced') {
        this.audio.clear();
        this.accumulatorMs = 0;
        this.showToast('Auto-synced room state!');
      }
    }
  }

  async handleP2PRomReceived({ bytes, name }) {
    try {
      await this.startRom(bytes, name, { saveToVault: false });
      this.netplay.requestResync(true);
      this.showToast(`Loaded "${name}" via P2P from Host!`);
    } catch (err) {
      this.showToast(`P2P ROM error: ${err.message}`);
    }
  }

  handleRoomInfo({ mySlot, playerMask, fourScore, tvOnly, authoritySlot, roomCrc }) {
    const isAuth = mySlot === authoritySlot;
    if (isAuth && this.netplay.tvMode && !tvOnly) {
      this.netplay.sendTvOnly(true);
    }
    const activeTvOnly = isAuth ? this.netplay.tvMode : Boolean(tvOnly);
    if (this.netplay.controllerOnly) {
      this.phonePadPort = this.netplay.getLockedPortForSlot(mySlot);
      this.updatePhonePadBadge();
      this.syncInputs();
      $('net-state').textContent = `LOCKED PAD • P${this.phonePadPort + 1}`;
      $('net-slot').textContent = `PLAYER ${this.phonePadPort + 1}`;
      this.updatePhonePadHudStatus();
      this.renderNetPlayers(playerMask, mySlot, activeTvOnly);
    this.updateLanUnlockUi();
      return;
    }
    const waitingRom = !isAuth && roomCrc && this.currentCrc !== roomCrc;
    $('net-state').textContent = this.netplay.tvMode
      ? `TV SCREEN • ${this.currentRoomCode}`
      : waitingRom
        ? 'FETCHING ROM P2P...'
        : `ROOM ${this.currentRoomCode}`;
    $('net-slot').textContent = isAuth && this.netplay.tvMode ? 'TV SCREEN (NO HOST PLAYER)' : `P${mySlot + 1}${isAuth ? ' (HOST)' : ''}`;
    $('chk-net-fourscore').checked = fourScore;
    $('chk-fourscore').checked = fourScore;
    $('chk-net-fourscore').disabled = !isAuth;
    if ($('chk-net-tvonly')) {
      $('chk-net-tvonly').checked = activeTvOnly;
      $('chk-net-tvonly').disabled = !isAuth;
    }
    this.renderNetPlayers(playerMask, mySlot, activeTvOnly);
    this.updateLanUnlockUi();
    if (waitingRom) {
      this.storage.getRom(roomCrc).then(async (stored) => {
        if (stored?.bytes && this.currentCrc !== roomCrc) {
          this.netplay.clearRomTimers();
          this.netplay.rxRom = null;
          await this.startRom(stored.bytes, stored.name, { saveToVault: false });
          this.netplay.requestResync(true);
        }
      }).catch(() => {});
    }
  }

  renderNetPlayers(mask, mySlot, tvOnly = false) {
    const els = $('net-players').querySelectorAll('.p-badge');
    els.forEach((el, i) => {
      const slotIdx = tvOnly ? (i + 1) : i;
      const joined = slotIdx < 4 && (mask & (1 << slotIdx)) !== 0;
      const isYou = mySlot >= 0 && slotIdx === mySlot && !(tvOnly && mySlot === this.netplay.authoritySlot);
      const hasInput =
        joined &&
        (this.netplay.padPeerMask & (1 << slotIdx)) !== 0 &&
        this.netplay.padSlotMasks[slotIdx] !== 0;
      el.classList.toggle('joined', joined);
      el.classList.toggle('you', isYou);
      el.classList.toggle('active-input', hasInput);
      el.textContent = isYou ? `P${i + 1}*` : `P${i + 1}`;
    });
  }

  async launchDemoRom() {
    const romBytes = createBuiltInMazeRom();
    await this.startRom(romBytes, 'MOJ MAZE (Homebrew)', { saveToVault: false });
    this.showToast('MOJ MAZE loaded! Arrows/WASD to move, A/Z to dash');
  }

  async handleRomUpload(file, saveToVault) {
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const name = file.name.replace(/\.nes$/i, '');
      await this.startRom(bytes, name, { saveToVault });
      this.showToast(`Loaded ${name}`);
    } catch (err) {
      alert(`Could not load ROM: ${err.message}`);
    }
  }

  async startRom(romBytes, name, { saveToVault = false } = {}) {
    // Load cartridge synchronously first so P2P/WS streamed ROMs boot immediately even before a user click unlocks WebAudio
    const cart = this.nes.loadROM(romBytes);
    this.currentRomName = name;
    this.currentCrc = cart.crc32;
    this.netplay.setLocalRom(romBytes, name, cart.crc32);
    void this.audio.init(this.nes).then(() => this.audio.clear()).catch(() => {});

    // Load battery SRAM if present in IndexedDB
    const savedSram = await this.storage.loadSram(cart.crc32);
    if (savedSram) {
      cart.loadSram(savedSram);
      $('sram-status').textContent = `Loaded saved SRAM (${formatBytes(savedSram.byteLength)})`;
    } else {
      $('sram-status').textContent = cart.hasBattery
        ? 'Battery SRAM active — auto-saves automatically.'
        : 'No battery flag on ROM (you can still use Save States!).';
    }

    if (saveToVault) {
      try {
        await this.storage.saveRom({
          crc32: cart.crc32,
          name,
          bytes: romBytes,
          mapperName: cart.mapperName,
        });
      } catch (err) {
        this.showToast(err.message);
      }
    }

    $('boot-overlay').classList.add('hidden');
    $('rom-title').textContent = name;
    $('rom-meta').textContent = `${cart.mapperName} • #${cart.crc32}`;
    for (const id of ['btn-pause', 'btn-reset', 'btn-turbo', 'btn-qsave', 'btn-qload', 'btn-export-sram', 'btn-step-inst', 'btn-step-frame']) {
      $(id).disabled = false;
    }

    if (this.pendingInvite && !this.netplay.isActive()) {
      const inv = this.pendingInvite;
      this.pendingInvite = null;
      this.currentRoomCode = inv.room;
      this.currentRoomToken = inv.token;
      this.connectToRoom(inv.room, inv.token);
    }

    this.running = true;
    this.paused = false;
    $('btn-pause').textContent = 'PAUSE';
    this.updateStatusDot();

    await this.refreshStorageUI();
    await this.refreshStatesList();
    await this.loadCheatsForCurrentRom();
    this.resetRamScan();
    this.startLoop();
  }

  updateStatusDot() {
    const dot = $('status-dot');
    dot.classList.remove('idle', 'running', 'paused');
    if (!this.running) dot.classList.add('idle');
    else if (this.paused) dot.classList.add('paused');
    else dot.classList.add('running');
  }

  togglePause() {
    if (!this.running) return;
    this.paused = !this.paused;
    $('btn-pause').textContent = this.paused ? 'RESUME' : 'PAUSE';
    if (this.paused) this.audio.clear();
    this.updateStatusDot();
  }

  resetConsole() {
    if (!this.running) return;
    if (this.netplay.connected && this.netplay.mySlot !== this.netplay.authoritySlot) {
      this.showToast('Only active Host can reset online room');
      return;
    }
    this.audio.clear();
    this.nes.reset(false);
    if (this.netplay.connected && this.netplay.mySlot === this.netplay.authoritySlot) {
      this.netplay.sendReset();
    }
    this.paused = false;
    $('btn-pause').textContent = 'PAUSE';
    this.updateStatusDot();
    this.showToast('Console Reset');
  }

  startLoop() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    if (this.loopWatchdogId) clearInterval(this.loopWatchdogId);
    this.lastFrameTime = performance.now();
    this.lastRafAt = this.lastFrameTime;
    this.accumulatorMs = 0;

    const STEP_MS = 1000 / 60.0988;

    const runStep = (now) => {
      if (!this.running || this.paused) return;

      const dt = Math.min(50, Math.max(0, now - this.lastFrameTime));
      this.lastFrameTime = now;
      const speedMult = (this.netplay.isActive() && !this.netplay.tvMode && !this.netplay.controllerOnly)
        ? this.netplay.getPaceMultiplier()
        : (this.turbo ? 2 : 1);
      this.accumulatorMs += dt * speedMult;

      let stepped = false;
      let loops = 0;
      while (this.accumulatorMs >= STEP_MS && loops < 4) {
        if (this.netplay.isActive() && !this.netplay.tvMode && !this.netplay.controllerOnly) {
          this.netplay.stepFrame(this.localInputMask);
        } else if (!this.netplay.controllerOnly) {
          this.applyCombinedTvMasks();
          this.nes.stepFrame(true);
        }
        const samples = this.nes.consumeAudioSamples();
        this.audio.pushSamples(samples);
        this.accumulatorMs -= STEP_MS;
        stepped = true;
        loops++;
      }

      if (stepped) {
        if (this.runAhead && !this.turbo && this.nes.cartridge && !this.netplay.needsRoomRom() && !this.netplay.controllerOnly) {
          const snapLen = this.nes.saveBinaryState(this.runAheadBuf);
          this.nes.stepFrame(true, false);
          this.drawFrame();
          this.nes.loadBinaryState(this.runAheadBuf.subarray(0, snapLen));
        } else {
          this.drawFrame();
        }
        if (this.netplay.connected) {
          const effDelay = this.netplay.getEffectiveInputDelay();
          const trRaw = this.netplay.getTransportLabel();
          const trLabel = this.netplay.isLocalWifiP2P()
            ? 'WI-FI P2P'
            : trRaw === 'P2P'
              ? 'DIRECT P2P'
              : trRaw === 'P2P+WS'
                ? 'MIXED P2P'
                : 'CLOUD RELAY';
          const p1m = this.nes.controller1.state;
          const p2m = this.nes.controller2.state;
          const rxTag = (p1m || p2m) ? ` • P1:${p1m.toString(16).toUpperCase()} P2:${p2m.toString(16).toUpperCase()}` : '';
          $('net-ping').textContent = this.netplay.tvMode
            ? `${this.netplay.rttMs} MS • ${trLabel} • TV PADS${rxTag}`
            : `${this.netplay.rttMs} MS • ${trLabel} • D${effDelay} • ${this.netplay.rollbackCount} RB${rxTag}`;
          this.updateLanUnlockUi();
        }
        if (this.inspectorOpen) this.updateInspector();
        this.frameCounterForSram++;
        if (this.frameCounterForSram >= 120) {
          this.frameCounterForSram = 0;
          this.flushSramIfDirty();
        }
      }
    };

    const tick = (now) => {
      this.rafId = requestAnimationFrame(tick);
      this.lastRafAt = now;
      runStep(now);
    };

    // Fallback when browser throttles/pauses rAF on an occluded or unfocused TV/Netplay tab
    this.loopWatchdogId = setInterval(() => {
      if (!this.running || this.paused || !this.netplay.isActive() || this.netplay.controllerOnly) return;
      const now = performance.now();
      if (now - this.lastRafAt > 40) {
        runStep(now);
      }
    }, 16);

    this.rafId = requestAnimationFrame(tick);
  }

  drawFrame() {
    this.imageData.data.set(this.nes.ppu.frameBuffer);
    this.ctx.putImageData(this.imageData, 0, 0);
  }

  async flushSramIfDirty() {
    const cart = this.nes.cartridge;
    if (!cart || !cart.sramDirty) return;
    cart.sramDirty = false;
    try {
      await this.storage.saveSram(cart.crc32, cart.exportSram());
      $('sram-status').textContent = `Auto-saved SRAM at ${new Date().toLocaleTimeString()}`;
      await this.refreshStorageUI();
    } catch (err) {
      this.showToast(err.message);
    }
  }

  captureThumbnail() {
    const thumb = document.createElement('canvas');
    thumb.width = 128;
    thumb.height = 120;
    const tctx = thumb.getContext('2d');
    tctx.imageSmoothingEnabled = false;
    tctx.drawImage(this.canvas, 0, 0, 128, 120);
    return thumb.toDataURL('image/png');
  }

  async saveToSlot(slot) {
    if (!this.running || !this.currentCrc) return;
    try {
      const state = this.nes.saveState();
      const thumb = this.captureThumbnail();
      await this.storage.saveState(this.currentCrc, slot, state, thumb);
      await this.refreshStatesList();
      await this.refreshStorageUI();
      this.showToast(`Saved State to Slot ${slot}`);
    } catch (err) {
      this.showToast(err.message);
    }
  }

  async loadFromSlot(slot) {
    if (!this.running || !this.currentCrc) return;
    try {
      const rec = await this.storage.loadState(this.currentCrc, slot);
      if (!rec) {
        this.showToast(`Slot ${slot} is empty`);
        return;
      }
      this.audio.clear();
      this.nes.loadState(rec.state);
      this.drawFrame();
      if (this.inspectorOpen) this.updateInspector();
      this.showToast(`Loaded Slot ${slot}`);
    } catch (err) {
      this.showToast(`Load failed: ${err.message}`);
    }
  }

  async deleteSlot(slot) {
    if (!this.currentCrc) return;
    await this.storage.deleteState(this.currentCrc, slot);
    await this.refreshStatesList();
    await this.refreshStorageUI();
    this.showToast(`Cleared Slot ${slot}`);
  }

  async refreshStatesList() {
    if (!this.currentCrc) {
      this.renderSaveSlots([]);
      return;
    }
    const list = await this.storage.listStatesForRom(this.currentCrc);
    this.renderSaveSlots(list);
  }

  renderSaveSlots(savedList) {
    const bySlot = new Map(savedList.map((s) => [s.slot, s]));
    const container = $('slots-grid');
    container.innerHTML = '';

    for (const slot of SAVE_SLOTS) {
      const rec = bySlot.get(slot);
      const card = document.createElement('div');
      card.className = 'slot-card';

      const thumbDiv = document.createElement('div');
      thumbDiv.className = 'slot-thumb';
      if (rec && rec.thumbnail) {
        const img = document.createElement('img');
        img.src = rec.thumbnail;
        thumbDiv.appendChild(img);
      } else {
        thumbDiv.textContent = 'Empty';
      }

      const info = document.createElement('div');
      info.className = 'slot-info';

      const title = document.createElement('h4');
      title.textContent = slot === 1 ? `Slot ${slot} (Quick)` : `Slot ${slot}`;

      const meta = document.createElement('div');
      meta.className = 'slot-meta';
      meta.textContent = rec
        ? `${new Date(rec.savedAt).toLocaleTimeString()} • ${formatBytes(rec.sizeBytes)}`
        : 'No save stored';

      const actions = document.createElement('div');
      actions.className = 'slot-actions';

      const btnSave = document.createElement('button');
      btnSave.className = 'btn btn-sm btn-primary';
      btnSave.textContent = 'Save';
      btnSave.disabled = !this.running;
      btnSave.addEventListener('click', () => this.saveToSlot(slot));

      const btnLoad = document.createElement('button');
      btnLoad.className = 'btn btn-sm btn-secondary';
      btnLoad.textContent = 'Load';
      btnLoad.disabled = !this.running || !rec;
      btnLoad.addEventListener('click', () => this.loadFromSlot(slot));

      const btnDel = document.createElement('button');
      btnDel.className = 'btn btn-sm btn-ghost';
      btnDel.textContent = 'Del';
      btnDel.disabled = !rec;
      btnDel.addEventListener('click', () => this.deleteSlot(slot));

      actions.append(btnSave, btnLoad, btnDel);
      info.append(title, meta, actions);
      card.append(thumbDiv, info);
      container.appendChild(card);
    }
  }

  async refreshStorageUI() {
    const [stats, roms] = await Promise.all([
      this.storage.getUsageStats(),
      this.storage.listRoms(),
    ]);

    $('storage-text').textContent = `${formatBytes(stats.totalBytes)} / ${formatBytes(stats.limitBytes)}`;
    $('storage-fill').style.width = `${stats.percent}%`;

    $('vault-breakdown').textContent =
      `Used ${formatBytes(stats.totalBytes)} (${stats.percent}%): ` +
      `ROMs ${formatBytes(stats.romBytes)} • States ${formatBytes(stats.stateBytes)} • SRAM ${formatBytes(stats.sramBytes)}`;

    const romList = $('rom-list');
    romList.innerHTML = '';

    if (roms.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'No ROMs saved in Smol Vault yet. Upload a .nes file above or play the built-in MOJ MAZE!';
      romList.appendChild(empty);
      return;
    }

    for (const rom of roms) {
      const row = document.createElement('div');
      row.className = 'rom-item';

      const left = document.createElement('div');
      const name = document.createElement('div');
      name.className = 'rom-item-name';
      name.textContent = rom.name;
      const meta = document.createElement('div');
      meta.className = 'rom-item-meta';
      meta.textContent = `${rom.mapperName} • ${formatBytes(rom.size)} • #${rom.crc32}`;
      left.append(name, meta);

      const right = document.createElement('div');
      right.className = 'rom-item-actions';

      const playBtn = document.createElement('button');
      playBtn.className = 'btn btn-sm btn-primary';
      playBtn.textContent = 'Play';
      playBtn.addEventListener('click', () => this.startRom(rom.bytes, rom.name, { saveToVault: false }));

      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn-sm btn-danger';
      delBtn.textContent = 'Del';
      delBtn.addEventListener('click', async () => {
        await this.storage.deleteRom(rom.crc32);
        await this.refreshStorageUI();
        this.showToast(`Removed ${rom.name} from vault`);
      });

      right.append(playBtn, delBtn);
      row.append(left, right);
      romList.appendChild(row);
    }
  }

  exportSram() {
    if (!this.nes.cartridge) return;
    const data = this.nes.cartridge.exportSram();
    const blob = new Blob([data], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${this.currentRomName || 'game'}.sav`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async importSram(file) {
    if (!file || !this.nes.cartridge) return;
    const buf = new Uint8Array(await file.arrayBuffer());
    this.nes.cartridge.loadSram(buf);
    await this.storage.saveSram(this.nes.cartridge.crc32, this.nes.cartridge.exportSram());
    await this.refreshStorageUI();
    this.showToast('Imported .sav into cartridge SRAM');
  }

  updateInspector() {
    const cpu = this.nes.cpu;
    const ppu = this.nes.ppu;
    const hex2 = (n) => `$${(n & 0xff).toString(16).toUpperCase().padStart(2, '0')}`;
    const hex4 = (n) => `$${(n & 0xffff).toString(16).toUpperCase().padStart(4, '0')}`;

    $('reg-pc').textContent = hex4(cpu.pc);
    $('reg-a').textContent = hex2(cpu.a);
    $('reg-x').textContent = hex2(cpu.x);
    $('reg-y').textContent = hex2(cpu.y);
    $('reg-sp').textContent = hex2(cpu.sp);
    $('reg-cyc').textContent = cpu.cycles.toLocaleString();

    const flags = [
      ['N', 0x80],
      ['V', 0x40],
      ['-', 0x20],
      ['B', 0x10],
      ['D', 0x08],
      ['I', 0x04],
      ['Z', 0x02],
      ['C', 0x01],
    ];
    const flagsEl = $('cpu-flags');
    flagsEl.innerHTML = '';
    for (const [label, mask] of flags) {
      const chip = document.createElement('span');
      chip.className = `flag-chip ${(cpu.p & mask) ? 'on' : ''}`;
      chip.textContent = label;
      flagsEl.appendChild(chip);
    }

    $('ppu-sl').textContent = ppu.scanline;
    $('ppu-dot').textContent = ppu.cycle;
    $('ppu-frm').textContent = ppu.frameCount;

    if (this.nes.cartridge) {
      this.chrImg0.data.set(ppu.renderPatternTable(0, 0));
      this.chrCtx0.putImageData(this.chrImg0, 0, 0);
      this.chrImg1.data.set(ppu.renderPatternTable(1, 4));
      this.chrCtx1.putImageData(this.chrImg1, 0, 0);
    }

    const palEl = $('palette-swatches');
    palEl.innerHTML = '';
    for (let i = 0; i < 32; i++) {
      const rgb = NES_PALETTE[ppu.paletteRam[i] & 0x3f];
      const sw = document.createElement('div');
      sw.className = 'swatch';
      sw.style.background = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
      sw.title = `$${(0x3f00 + i).toString(16).toUpperCase()}: $${(ppu.paletteRam[i] & 0x3f).toString(16).toUpperCase().padStart(2, '0')}`;
      palEl.appendChild(sw);
    }
  }

  async loadCheatsForCurrentRom() {
    this.cheats = this.currentCrc ? await this.storage.loadCheats(this.currentCrc) : [];
    this.nes.setCheats(this.cheats);
    this.nes.setCheatsSuppressed(this.netplay.connected);
    this.renderCheats();
  }

  async persistAndApplyCheats() {
    this.nes.setCheats(this.cheats);
    if (this.currentCrc) {
      await this.storage.saveCheats(this.currentCrc, this.cheats);
    }
    this.renderCheats();
  }

  async addCheatFromInputs() {
    if (!this.currentCrc) {
      this.showToast('Load a ROM before adding cheats');
      return;
    }
    const codeEl = $('cheat-code-input');
    const labelEl = $('cheat-label-input');
    try {
      const parsed = parseCheatCode(codeEl.value, labelEl.value);
      await this.addParsedCheat(parsed);
      codeEl.value = '';
      labelEl.value = '';
    } catch (err) {
      this.showToast(err.message);
    }
  }

  async addParsedCheat(parsed) {
    const existingIdx = this.cheats.findIndex((c) => c.code === parsed.code);
    if (existingIdx >= 0) {
      this.cheats[existingIdx] = { ...this.cheats[existingIdx], ...parsed, enabled: true };
    } else {
      this.cheats.push(parsed);
    }
    await this.persistAndApplyCheats();
    this.showToast(`Cheat ON: ${parsed.label}`);
  }

  async toggleCheat(id) {
    const item = this.cheats.find((c) => c.id === id);
    if (!item) return;
    item.enabled = !item.enabled;
    await this.persistAndApplyCheats();
  }

  async deleteCheat(id) {
    this.cheats = this.cheats.filter((c) => c.id !== id);
    await this.persistAndApplyCheats();
  }

  renderCheats() {
    const listEl = $('cheat-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    if (!this.currentCrc) {
      listEl.innerHTML = '<p class="muted">LOAD ANY ROM TO ADD OR TOGGLE CHEATS.</p>';
      return;
    }
    if (this.cheats.length === 0) {
      listEl.innerHTML = '<p class="muted">NO CHEATS YET. ENTER A GAME GENIE CODE OR USE RAM FINDER BELOW.</p>';
      return;
    }

    for (const c of this.cheats) {
      const row = document.createElement('div');
      row.className = 'cheat-item';

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = c.enabled !== false;
      chk.addEventListener('change', () => this.toggleCheat(c.id));

      const info = document.createElement('div');
      info.className = 'cheat-item-info';

      const title = document.createElement('div');
      title.className = 'cheat-item-title';
      const badge = document.createElement('span');
      badge.className = 'cheat-badge';
      badge.textContent = c.type === 'ram' ? 'RAM' : 'GG';
      const lbl = document.createElement('span');
      lbl.textContent = c.label;
      title.append(badge, lbl);

      const codeLine = document.createElement('div');
      codeLine.className = 'cheat-item-code';
      const addrHex = c.addr.toString(16).toUpperCase().padStart(4, '0');
      const valHex = c.val.toString(16).toUpperCase().padStart(2, '0');
      const cmpHex = c.cmp !== null && c.cmp !== undefined ? ` (IF $${c.cmp.toString(16).toUpperCase().padStart(2, '0')})` : '';
      codeLine.textContent = `${c.code} • $${addrHex} = $${valHex}${cmpHex}`;

      info.append(title, codeLine);

      const del = document.createElement('button');
      del.className = 'btn btn-xs btn-danger';
      del.textContent = 'X';
      del.title = 'Delete cheat';
      del.addEventListener('click', () => this.deleteCheat(c.id));

      row.append(chk, info, del);
      listEl.appendChild(row);
    }
  }

  resetRamScan() {
    this.ramPrevSnapshot = null;
    this.ramCandidates = null;
    this.renderRamScan();
  }

  snapRam() {
    if (!this.running || !this.nes.cartridge) {
      this.showToast('Start a game first to scan RAM');
      return;
    }
    this.ramPrevSnapshot = new Uint8Array(this.nes.bus.ram);
    this.ramCandidates = Array.from({ length: 2048 }, (_, i) => i);
    this.renderRamScan();
    this.showToast('RAM snapshot taken (2048 bytes)');
  }

  filterRam(mode) {
    if (!this.running || !this.nes.cartridge) {
      this.showToast('Start a game first to scan RAM');
      return;
    }

    const ram = this.nes.bus.ram;
    if (this.ramCandidates === null) {
      if (mode !== 'exact') {
        this.snapRam();
        return;
      }
      this.ramCandidates = Array.from({ length: 2048 }, (_, i) => i);
    }

    let exactTarget = 0;
    if (mode === 'exact') {
      const raw = $('ram-exact-val').value.trim();
      if (!raw) {
        this.showToast('Enter a value (e.g. 3 or $09)');
        return;
      }
      const parsed = raw.startsWith('$')
        ? parseInt(raw.slice(1), 16)
        : raw.toLowerCase().startsWith('0x')
          ? parseInt(raw.slice(2), 16)
          : parseInt(raw, 10);
      if (Number.isNaN(parsed) || parsed < 0 || parsed > 255) {
        this.showToast('Value must be 0..255 or $00..$FF');
        return;
      }
      exactTarget = parsed & 0xff;
    }

    const prev = this.ramPrevSnapshot || ram;
    const next = [];
    for (let i = 0; i < this.ramCandidates.length; i++) {
      const addr = this.ramCandidates[i];
      const cur = ram[addr];
      const old = prev[addr];
      if (mode === 'changed' && cur !== old) next.push(addr);
      else if (mode === 'same' && cur === old) next.push(addr);
      else if (mode === 'dec' && cur < old) next.push(addr);
      else if (mode === 'inc' && cur > old) next.push(addr);
      else if (mode === 'exact' && cur === exactTarget) next.push(addr);
    }

    this.ramCandidates = next;
    this.ramPrevSnapshot = new Uint8Array(ram);
    this.renderRamScan();
  }

  renderRamScan() {
    const countEl = $('ram-scan-count');
    const resultsEl = $('ram-scan-results');
    if (!countEl || !resultsEl) return;

    resultsEl.innerHTML = '';
    if (this.ramCandidates === null) {
      countEl.textContent = 'IDLE';
      resultsEl.innerHTML = '<p class="muted">CLICK SNAP, LOSE A LIFE/COIN, THEN CLICK &lt; OR != TO FIND ITS ADDRESS.</p>';
      return;
    }

    const total = this.ramCandidates.length;
    countEl.textContent = `${total} HIT${total === 1 ? '' : 'S'}`;
    if (total === 0) {
      resultsEl.innerHTML = '<p class="muted">NO MATCHES. CLICK CLR + SNAP TO START OVER.</p>';
      return;
    }

    const limit = Math.min(total, 40);
    for (let i = 0; i < limit; i++) {
      const addr = this.ramCandidates[i];
      const val = this.nes.bus.ram[addr];
      const addrHex = addr.toString(16).toUpperCase().padStart(4, '0');
      const valHex = val.toString(16).toUpperCase().padStart(2, '0');

      const hit = document.createElement('div');
      hit.className = 'ram-hit';

      const text = document.createElement('span');
      text.textContent = `$${addrHex} = ${val} ($${valHex})`;

      const acts = document.createElement('div');
      acts.className = 'ram-hit-actions';

      const holdBtn = document.createElement('button');
      holdBtn.className = 'btn btn-xs btn-gold';
      holdBtn.textContent = 'HOLD';
      holdBtn.title = `Freeze $${addrHex} at ${val}`;
      holdBtn.addEventListener('click', async () => {
        try {
          await this.addParsedCheat(parseCheatCode(`${addrHex}:${valHex}`, `Freeze $${addrHex}`));
        } catch (err) {
          this.showToast(err.message);
        }
      });

      const editBtn = document.createElement('button');
      editBtn.className = 'btn btn-xs btn-secondary';
      editBtn.textContent = 'EDIT';
      editBtn.title = `Prepare custom value for $${addrHex}`;
      editBtn.addEventListener('click', () => {
        const codeInput = $('cheat-code-input');
        codeInput.value = `${addrHex}:${valHex}`;
        codeInput.focus();
      });

      acts.append(holdBtn, editBtn);
      hit.append(text, acts);
      resultsEl.appendChild(hit);
    }

    if (total > limit) {
      const more = document.createElement('p');
      more.className = 'muted';
      more.textContent = `SHOWING ${limit} OF ${total} — FILTER MORE TO NARROW DOWN.`;
      resultsEl.appendChild(more);
    }
  }

  renderKeyMapper() {
    const listEl = $('keymap-list');
    const hintEl = $('keymap-hint');
    if (!listEl) return;

    const scope = this.keyMapperScope;
    const isHotkey = scope === 'hotkey';
    const actions = isHotkey ? HOTKEY_ACTIONS : NES_ACTIONS;
    const mapObj = isHotkey ? this.keyConfig.hotkeys : this.keyConfig.players[scope];

    if (hintEl) {
      if (this.listeningKeyBind) {
        hintEl.textContent = 'PRESS ANY KEY TO BIND (ESC TO CANCEL)...';
      } else if (scope === 1) {
        hintEl.textContent = 'LOCAL PLAYER 2 KEYS — CLICK A SLOT TO BIND, RIGHT-CLICK TO CLEAR.';
      } else {
        hintEl.textContent = 'CLICK A SLOT THEN PRESS ANY KEY (RIGHT-CLICK TO CLEAR).';
      }
    }

    listEl.innerHTML = '';
    const slotCount = isHotkey ? 2 : 3;
    for (const item of actions) {
      const pair = mapObj[item.key] || [];
      const row = document.createElement('div');
      row.className = 'keymap-row';

      const label = document.createElement('span');
      label.textContent = item.label;

      const slots = document.createElement('div');
      slots.className = 'keymap-slots';

      for (let slotIndex = 0; slotIndex < slotCount; slotIndex++) {
        const code = pair[slotIndex];
        const isListening =
          this.listeningKeyBind &&
          this.listeningKeyBind.scope === scope &&
          this.listeningKeyBind.action === item.key &&
          this.listeningKeyBind.slotIndex === slotIndex;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'keybind-btn';
        if (!code && !isListening) btn.classList.add('empty');
        if (isListening) btn.classList.add('listening');
        btn.textContent = isListening ? 'PRESS...' : formatKeyCode(code);
        btn.title = code
          ? `${item.label} (${code}) — click to rebind, right-click to clear`
          : `${item.label} — click to bind key`;

        btn.addEventListener('click', () => {
          this.listeningGamepadBind = null;
          this.gamepadBaseline = null;
          this.listeningKeyBind = isListening ? null : { scope, action: item.key, slotIndex };
          this.renderKeyMapper();
          this.renderGamepadMapper();
        });

        btn.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          clearKeyBinding(this.keyConfig, scope, item.key, slotIndex);
          saveKeyConfig(this.keyConfig);
          this.keyLookup = buildKeyLookup(this.keyConfig);
          this.listeningKeyBind = null;
          this.keyboardMask.fill(0);
          this.syncInputs();
          this.renderKeyMapper();
          this.showToast(`Cleared ${item.label} slot ${slotIndex + 1}`);
        });

        slots.appendChild(btn);
      }

        row.append(label, slots);
      listEl.appendChild(row);
    }
  }

  renderGamepadUI() {
    const presetSel = $('sel-gamepad-preset');
    if (presetSel) presetSel.value = this.gamepadConfig.preset || 'thumb_roll';
    const dzRange = $('rng-gamepad-deadzone');
    const dzVal = $('gamepad-deadzone-val');
    const pct = Math.round((this.gamepadConfig.deadzone ?? 0.35) * 100);
    if (dzRange) dzRange.value = String(pct);
    if (dzVal) dzVal.textContent = `${pct}%`;
    const stickChk = $('chk-gamepad-stick');
    if (stickChk) stickChk.checked = this.gamepadConfig.useLeftStick !== false;

    this.updateGamepadRoleUi();
    this.renderGamepadPanel();
    this.renderGamepadMapper();
  }

  updateGamepadRoleUi() {
    const mode = this.gamepadConfig.autoMode === 'p2' ? 'p2' : 'p1';
    document.querySelectorAll('.gamepad-mode-btn').forEach((b) => {
      const active = b.dataset.gpMode === mode;
      b.classList.toggle('active', active);
      b.classList.toggle('btn-gold', active);
      b.classList.toggle('btn-secondary', !active);
    });
    const pill = $('btn-gamepad-role');
    if (pill) {
      pill.textContent = mode === 'p2' ? 'PC:P1 PAD:P2' : 'PAD: P1';
      pill.classList.toggle('btn-gold', mode === 'p2');
      pill.classList.toggle('btn-control', mode !== 'p2');
    }
  }

  applyGamepadRoleMode(mode) {
    setGamepadAutoMode(this.gamepadConfig, mode);
    saveGamepadConfig(this.gamepadConfig);
    this.gamepadMask.fill(0);
    this.syncInputs();
    this.updateGamepadRoleUi();
    this.renderGamepadPanel();
    this.showToast(
      this.gamepadConfig.autoMode === 'p2'
        ? '2-Player mode: PC Keyboard = P1, Controller = P2'
        : '1-Player mode: Controller = P1 (Solo)',
    );
  }

  renderGamepadPanel(pads = getConnectedGamepads()) {
    const countEl = $('gamepad-count');
    const statusEl = $('gamepad-status');
    const listEl = $('gamepad-list');
    if (!countEl || !statusEl || !listEl) return;

    countEl.textContent = pads.length === 1 ? '1 PAD' : `${pads.length} PADS`;
    countEl.classList.toggle('active', pads.length > 0);
    statusEl.classList.toggle('hidden', pads.length > 0);

    this.lastPadLiveMasks.clear();
    listEl.innerHTML = '';
    if (pads.length === 0) return;

    const autoStart = this.netplay.controllerOnly ? 0 : (this.gamepadConfig.autoMode === 'p2' ? 1 : 0);
    const assignments = resolvePadPorts(pads, this.gamepadConfig.portAssignments, autoStart);
    const liveBtns = [
      { label: '▲', bit: Button.UP },
      { label: '▼', bit: Button.DOWN },
      { label: '◀', bit: Button.LEFT },
      { label: '▶', bit: Button.RIGHT },
      { label: 'SEL', bit: Button.SELECT },
      { label: 'ST', bit: Button.START },
      { label: 'B', bit: Button.B },
      { label: 'A', bit: Button.A },
    ];

    for (const pad of pads) {
      const card = document.createElement('div');
      card.className = 'gamepad-card';

      const head = document.createElement('div');
      head.className = 'gamepad-card-head';

      const title = document.createElement('div');
      title.className = 'gamepad-card-title';
      const pill = document.createElement('span');
      pill.className = 'gamepad-pill';
      pill.textContent = pad.mapping === 'standard' ? `#${pad.index} STD` : `#${pad.index} RAW`;
      const name = document.createElement('span');
      name.className = 'gamepad-name';
      name.textContent = pad.id || `Controller #${pad.index}`;
      name.title = pad.id || '';
      title.append(pill, name);

      const controls = document.createElement('div');
      controls.className = 'gamepad-card-controls';

      const sel = document.createElement('select');
      sel.className = 'gamepad-port-select';
      sel.title = 'Assign this physical/BT gamepad to NES port';
      const currentRaw = this.gamepadConfig.portAssignments?.[String(pad.index)];
      const autoPort = assignments.get(pad.index);
      const options = [
        { value: 'auto', label: `AUTO (${autoPort >= 0 ? `P${autoPort + 1}` : 'OFF'})` },
        { value: '0', label: 'P1' },
        { value: '1', label: 'P2' },
        { value: '2', label: 'P3' },
        { value: '3', label: 'P4' },
        { value: '-1', label: 'OFF' },
      ];
      for (const opt of options) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        sel.appendChild(o);
      }
      sel.value = typeof currentRaw === 'number' ? String(currentRaw) : 'auto';
      sel.addEventListener('change', (e) => {
        const v = e.target.value;
        if (v === 'auto') {
          delete this.gamepadConfig.portAssignments[String(pad.index)];
        } else {
          this.gamepadConfig.portAssignments[String(pad.index)] = Number(v);
        }
        saveGamepadConfig(this.gamepadConfig);
        this.renderGamepadPanel();
      });
      controls.appendChild(sel);

      if (pad.vibrationActuator?.playEffect) {
        const rumbleBtn = document.createElement('button');
        rumbleBtn.type = 'button';
        rumbleBtn.className = 'btn btn-xs btn-secondary';
        rumbleBtn.textContent = 'BUZZ';
        rumbleBtn.title = 'Test controller vibration';
        rumbleBtn.addEventListener('click', () => rumbleGamepad(pad));
        controls.appendChild(rumbleBtn);
      }

      head.append(title, controls);

      const liveBar = document.createElement('div');
      liveBar.className = 'gamepad-live-bar';
      liveBar.dataset.padIndex = String(pad.index);
      for (const b of liveBtns) {
        const led = document.createElement('span');
        led.className = 'gp-led';
        led.dataset.bit = String(b.bit);
        led.textContent = b.label;
        liveBar.appendChild(led);
      }

      const rawLive = document.createElement('div');
      rawLive.className = 'gamepad-raw-live';
      rawLive.dataset.padIndex = String(pad.index);
      rawLive.textContent = 'RAW: IDLE';

      card.append(head, liveBar, rawLive);
      listEl.appendChild(card);
    }
  }

  updateGamepadLiveLeds(perPadMasks, pads = []) {
    const padByIdx = new Map();
    for (const p of pads) {
      if (p) padByIdx.set(p.index, p);
    }
    for (const [padIndex, mask] of perPadMasks) {
      const p = padByIdx.get(padIndex);
      const rawText = p
        ? `RAW: ${describeActiveGamepadInputs(p, this.gamepadConfig.deadzone ?? 0.35) || 'IDLE'}`
        : 'RAW: IDLE';
      const rawEl = document.querySelector(`.gamepad-raw-live[data-pad-index="${padIndex}"]`);
      if (rawEl && rawEl.textContent !== rawText) {
        rawEl.textContent = rawText;
      }
      if (this.lastPadLiveMasks.get(padIndex) === mask) continue;
      this.lastPadLiveMasks.set(padIndex, mask);
      const bar = document.querySelector(`.gamepad-live-bar[data-pad-index="${padIndex}"]`);
      if (!bar) continue;
      bar.querySelectorAll('.gp-led').forEach((led) => {
        const bit = Number(led.dataset.bit);
        led.classList.toggle('on', (mask & (1 << bit)) !== 0);
      });
    }
  }

  renderGamepadMapper() {
    const listEl = $('gamepad-bind-list');
    const hintEl = $('gamepad-bind-hint');
    if (!listEl) return;

    const scope = this.gamepadMapperScope;
    const isHotkey = scope === 'hotkey';
    const actions = isHotkey ? HOTKEY_ACTIONS : NES_ACTIONS;
    const mapObj = isHotkey
      ? this.gamepadConfig.hotkeys
      : (this.gamepadConfig.players[scope] || this.gamepadConfig.players[0]);

    if (hintEl) {
      if (this.listeningGamepadBind) {
        hintEl.textContent = 'PRESS ANY PAD BUTTON, TRIGGER OR STICK (ESC TO CANCEL)...';
      } else if (scope === 1) {
        hintEl.textContent = 'P2 USB/BT GAMEPAD BINDINGS — CLICK TO BIND, RIGHT-CLICK TO CLEAR.';
      } else if (isHotkey) {
        hintEl.textContent = 'MAP SHOULDER/L1/R1 OR TRIGGERS TO QUICK SAVE, LOAD, PAUSE & TURBO.';
      } else {
        hintEl.textContent = 'CLICK A SLOT THEN PRESS ANY PAD BUTTON OR STICK (RIGHT-CLICK TO CLEAR).';
      }
    }

    listEl.innerHTML = '';
    const slotCount = isHotkey ? 2 : 3;
    for (const item of actions) {
      const pair = mapObj[item.key] || [];
      const row = document.createElement('div');
      row.className = 'keymap-row';

      const label = document.createElement('span');
      label.textContent = item.label;

      const slots = document.createElement('div');
      slots.className = 'keymap-slots';

      for (let slotIndex = 0; slotIndex < slotCount; slotIndex++) {
        const token = pair[slotIndex];
        const isListening =
          this.listeningGamepadBind &&
          this.listeningGamepadBind.scope === scope &&
          this.listeningGamepadBind.action === item.key &&
          this.listeningGamepadBind.slotIndex === slotIndex;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'keybind-btn';
        if (!token && !isListening) btn.classList.add('empty');
        if (isListening) btn.classList.add('listening');
        btn.textContent = isListening ? 'PRESS...' : formatGamepadToken(token);
        btn.title = token
          ? `${item.label} (${token}) — click to rebind, right-click to clear`
          : `${item.label} — click to bind controller button/axis`;

        btn.addEventListener('click', () => {
          if (isListening) {
            this.listeningGamepadBind = null;
            this.gamepadBaseline = null;
          } else {
            this.listeningKeyBind = null;
            this.listeningGamepadBind = { scope, action: item.key, slotIndex };
            this.gamepadBaseline = captureGamepadBaseline(getConnectedGamepads());
            this.renderKeyMapper();
          }
          this.renderGamepadMapper();
        });

        btn.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          clearGamepadBinding(this.gamepadConfig, scope, item.key, slotIndex);
          saveGamepadConfig(this.gamepadConfig);
          this.listeningGamepadBind = null;
          this.gamepadBaseline = null;
          this.gamepadMask.fill(0);
          this.syncInputs();
          this.renderGamepadMapper();
          this.showToast(`Cleared ${item.label} pad slot ${slotIndex + 1}`);
        });

        slots.appendChild(btn);
      }

      row.append(label, slots);
      listEl.appendChild(row);
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.nesApp = new EmulatorApp();
});
