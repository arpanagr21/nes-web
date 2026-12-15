/**
 * Native Browser Storage (IndexedDB) for ROMs, Battery SRAM (.sav), and Save States.
 * Enforces a friendly "Smol Storage Vault" budget (default 8 MB) so the host stays lightweight.
 */

const DB_NAME = 'moj-masti-nes-db';
const DB_VERSION = 2;
export const SMOL_VAULT_LIMIT_BYTES = 8 * 1024 * 1024; // 8 MB per user browser

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('roms')) {
        db.createObjectStore('roms', { keyPath: 'crc32' });
      }
      if (!db.objectStoreNames.contains('sram')) {
        db.createObjectStore('sram', { keyPath: 'crc32' });
      }
      if (!db.objectStoreNames.contains('states')) {
        const store = db.createObjectStore('states', { keyPath: 'id' });
        store.createIndex('byCrc', 'crc32', { unique: false });
      }
      if (!db.objectStoreNames.contains('cheats')) {
        db.createObjectStore('cheats', { keyPath: 'crc32' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class SmolStorage {
  constructor(limitBytes = SMOL_VAULT_LIMIT_BYTES) {
    this.limitBytes = limitBytes;
    this.dbPromise = openDb();
  }

  async getAllRecords(storeName) {
    const db = await this.dbPromise;
    const tx = db.transaction(storeName, 'readonly');
    return reqPromise(tx.objectStore(storeName).getAll());
  }

  async getUsageStats() {
    const [roms, srams, states] = await Promise.all([
      this.getAllRecords('roms'),
      this.getAllRecords('sram'),
      this.getAllRecords('states'),
    ]);

    const romBytes = roms.reduce((acc, r) => acc + (r.size || r.bytes?.byteLength || 0), 0);
    const sramBytes = srams.reduce((acc, s) => acc + (s.bytes?.byteLength || 0), 0);
    const stateBytes = states.reduce((acc, st) => acc + (st.sizeBytes || 0), 0);
    const totalBytes = romBytes + sramBytes + stateBytes;

    return {
      romBytes,
      sramBytes,
      stateBytes,
      totalBytes,
      limitBytes: this.limitBytes,
      percent: Math.min(100, Math.round((totalBytes / this.limitBytes) * 100)),
      romCount: roms.length,
      stateCount: states.length,
    };
  }

  async ensureSpace(incomingBytes, existingBytes = 0) {
    const stats = await this.getUsageStats();
    const projected = stats.totalBytes - existingBytes + incomingBytes;
    if (projected > this.limitBytes) {
      const freeKb = Math.max(0, Math.floor((this.limitBytes - stats.totalBytes + existingBytes) / 1024));
      throw new Error(`Smol Storage full! Need ${Math.ceil(incomingBytes / 1024)} KB, only ${freeKb} KB free.`);
    }
  }

  async saveRom({ crc32, name, bytes, mapperName }) {
    const db = await this.dbPromise;
    const existing = await this.getRom(crc32);
    const prevSize = existing ? (existing.size || 0) : 0;
    await this.ensureSpace(bytes.byteLength, prevSize);

    const tx = db.transaction('roms', 'readwrite');
    tx.objectStore('roms').put({
      crc32,
      name,
      bytes: new Uint8Array(bytes),
      size: bytes.byteLength,
      mapperName,
      addedAt: existing ? existing.addedAt : Date.now(),
      lastPlayedAt: Date.now(),
    });
    await txDone(tx);
  }

  async getRom(crc32) {
    const db = await this.dbPromise;
    const tx = db.transaction('roms', 'readonly');
    return reqPromise(tx.objectStore('roms').get(crc32));
  }

  async listRoms() {
    const roms = await this.getAllRecords('roms');
    return roms.sort((a, b) => (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0));
  }

  async deleteRom(crc32) {
    const db = await this.dbPromise;
    const tx = db.transaction('roms', 'readwrite');
    tx.objectStore('roms').delete(crc32);
    await txDone(tx);
  }

  async saveSram(crc32, bytes) {
    const db = await this.dbPromise;
    const existing = await this.loadSram(crc32);
    const prevSize = existing ? existing.byteLength : 0;
    await this.ensureSpace(bytes.byteLength, prevSize);

    const tx = db.transaction('sram', 'readwrite');
    tx.objectStore('sram').put({
      crc32,
      bytes: new Uint8Array(bytes),
      updatedAt: Date.now(),
    });
    await txDone(tx);
  }

  async loadSram(crc32) {
    const db = await this.dbPromise;
    const tx = db.transaction('sram', 'readonly');
    const rec = await reqPromise(tx.objectStore('sram').get(crc32));
    return rec ? rec.bytes : null;
  }

  async saveState(crc32, slot, stateObj, thumbnailDataUrl) {
    const json = JSON.stringify(stateObj);
    const sizeBytes = new Blob([json]).size + (thumbnailDataUrl ? thumbnailDataUrl.length : 0);
    const id = `${crc32}:${slot}`;

    const db = await this.dbPromise;
    const readTx = db.transaction('states', 'readonly');
    const existing = await reqPromise(readTx.objectStore('states').get(id));
    const prevSize = existing ? (existing.sizeBytes || 0) : 0;

    await this.ensureSpace(sizeBytes, prevSize);

    const tx = db.transaction('states', 'readwrite');
    tx.objectStore('states').put({
      id,
      crc32,
      slot,
      stateJson: json,
      thumbnail: thumbnailDataUrl || '',
      sizeBytes,
      savedAt: Date.now(),
    });
    await txDone(tx);
  }

  async loadState(crc32, slot) {
    const db = await this.dbPromise;
    const tx = db.transaction('states', 'readonly');
    const rec = await reqPromise(tx.objectStore('states').get(`${crc32}:${slot}`));
    if (!rec) return null;
    return {
      ...rec,
      state: JSON.parse(rec.stateJson),
    };
  }

  async listStatesForRom(crc32) {
    const db = await this.dbPromise;
    const tx = db.transaction('states', 'readonly');
    const index = tx.objectStore('states').index('byCrc');
    return reqPromise(index.getAll(crc32));
  }

  async deleteState(crc32, slot) {
    const db = await this.dbPromise;
    const tx = db.transaction('states', 'readwrite');
    tx.objectStore('states').delete(`${crc32}:${slot}`);
    await txDone(tx);
  }

  async saveCheats(crc32, cheats) {
    if (!crc32) return;
    const db = await this.dbPromise;
    const tx = db.transaction('cheats', 'readwrite');
    tx.objectStore('cheats').put({
      crc32,
      cheats: Array.isArray(cheats) ? cheats : [],
      updatedAt: Date.now(),
    });
    await txDone(tx);
  }

  async loadCheats(crc32) {
    if (!crc32) return [];
    const db = await this.dbPromise;
    const tx = db.transaction('cheats', 'readonly');
    const rec = await reqPromise(tx.objectStore('cheats').get(crc32));
    return rec && Array.isArray(rec.cheats) ? rec.cheats : [];
  }

  async clearAll() {
    const db = await this.dbPromise;
    const tx = db.transaction(['roms', 'sram', 'states', 'cheats'], 'readwrite');
    tx.objectStore('roms').clear();
    tx.objectStore('sram').clear();
    tx.objectStore('states').clear();
    tx.objectStore('cheats').clear();
    await txDone(tx);
  }
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
