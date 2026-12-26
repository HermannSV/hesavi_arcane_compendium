// SHA-256 content-addressed IndexedDB blob cache (portraits & Phase 4 battlemaps)

const DB_NAME = 'hesavi_blobs_v1';
const DB_VERSION = 1;
const STORE_NAME = 'blobs';

let _dbPromise = null;
const _memoryStore = new Map();

function openBlobDb() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'hash' });
        }
      };
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
  return _dbPromise;
}

export async function sha256Bytes(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function putBlob(bytes, mime = 'application/octet-stream') {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const hash = await sha256Bytes(data);
  const record = { hash, mime: String(mime || 'application/octet-stream'), data, size: data.byteLength, savedAt: Date.now() };
  const db = await openBlobDb();
  if (!db) {
    _memoryStore.set(hash, record);
    return hash;
  }
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const req = tx.objectStore(STORE_NAME).put(record);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error || new Error('Blob cache write failed'));
  });
  return hash;
}

export async function getBlob(hash) {
  const clean = String(hash || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) return null;
  const db = await openBlobDb();
  if (!db) {
    return _memoryStore.get(clean) || null;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(clean);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
}

export async function hasBlob(hash) {
  const clean = String(hash || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) return false;
  const db = await openBlobDb();
  if (!db) return _memoryStore.has(clean);
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).count(clean);
      req.onsuccess = () => resolve((req.result || 0) > 0);
      req.onerror = () => resolve(false);
    } catch (_) {
      resolve(false);
    }
  });
}

export async function deleteBlob(hash) {
  const clean = String(hash || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) return false;
  const db = await openBlobDb();
  if (!db) {
    return _memoryStore.delete(clean);
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const req = tx.objectStore(STORE_NAME).delete(clean);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
    } catch (_) {
      resolve(false);
    }
  });
}

export async function listBlobMeta() {
  const normalize = (recs) => {
    const items = [];
    let totalBytes = 0;
    for (const r of recs) {
      if (!r || !r.hash) continue;
      const size = Number(r.size || (r.data && r.data.byteLength) || 0);
      totalBytes += size;
      items.push({
        hash: String(r.hash),
        mime: String(r.mime || 'application/octet-stream'),
        size,
        savedAt: Number(r.savedAt || 0)
      });
    }
    items.sort((a, b) => b.savedAt - a.savedAt);
    return { items, totalBytes };
  };

  const db = await openBlobDb();
  if (!db) return normalize(_memoryStore.values());

  return new Promise((resolve) => {
    try {
      const items = [];
      let totalBytes = 0;
      // shortcut: cursor still reads each record from disk one at a time; add a meta-only store if users cache hundreds of MB.
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) {
          items.sort((a, b) => b.savedAt - a.savedAt);
          resolve({ items, totalBytes });
          return;
        }
        const r = cursor.value;
        if (r && r.hash) {
          const size = Number(r.size || (r.data && r.data.byteLength) || 0);
          totalBytes += size;
          items.push({
            hash: String(r.hash),
            mime: String(r.mime || 'application/octet-stream'),
            size,
            savedAt: Number(r.savedAt || 0)
          });
        }
        cursor.continue();
      };
      req.onerror = () => resolve({ items: [], totalBytes: 0 });
    } catch (_) {
      resolve({ items: [], totalBytes: 0 });
    }
  });
}
