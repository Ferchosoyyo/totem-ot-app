/**
 * TOTEM // OT — Local-First IndexedDB Storage Layer
 * Keeps TOTEM and OT completely separated, supports large image references offline,
 * and compresses mobile camera images to save Google Drive space.
 */

const DB_NAME = 'totem_ot_system_v1';
const DB_VERSION = 1;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('spaces')) {
        db.createObjectStore('spaces', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('media')) {
        db.createObjectStore('media', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function createEmptySpace(id) {
  return {
    id,
    orders: [],
    quotes: [],
    finances: [],
    stock: [],
    nextOrderNum: 1,
    nextQuoteNum: 1,
    updatedAt: new Date().toISOString()
  };
}

export async function getSpaceData(spaceId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('spaces', 'readonly');
    const req = tx.objectStore('spaces').get(spaceId);
    req.onsuccess = () => {
      const rec = req.result || createEmptySpace(spaceId);
      if (!Array.isArray(rec.orders)) rec.orders = [];
      if (!Array.isArray(rec.quotes)) rec.quotes = [];
      if (!Array.isArray(rec.finances)) rec.finances = [];
      if (!Array.isArray(rec.stock)) rec.stock = [];
      resolve(rec);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function saveSpaceData(spaceId, data) {
  const db = await openDB();
  const record = {
    ...data,
    id: spaceId,
    updatedAt: new Date().toISOString()
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction('spaces', 'readwrite');
    tx.objectStore('spaces').put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveLocalMedia(id, dataUrl) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('media', 'readwrite');
    tx.objectStore('media').put({ id, dataUrl, savedAt: Date.now() });
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getLocalMedia(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('media', 'readonly');
    const req = tx.objectStore('media').get(id);
    req.onsuccess = () => resolve(req.result ? req.result.dataUrl : null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteLocalMedia(ids = []) {
  if (!ids.length) return;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('media', 'readwrite');
    const store = tx.objectStore('media');
    for (const id of ids) {
      store.delete(id);
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getSetting(key, fallback = null) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('settings', 'readonly');
    const req = tx.objectStore('settings').get(key);
    req.onsuccess = () => resolve(req.result ? req.result.value : fallback);
    req.onerror = () => reject(req.error);
  });
}

export async function setSetting(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('settings', 'readwrite');
    tx.objectStore('settings').put({ key, value });
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getAllSettings() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('settings', 'readonly');
    const req = tx.objectStore('settings').getAll();
    req.onsuccess = () => {
      const map = {};
      for (const item of req.result || []) {
        map[item.key] = item.value;
      }
      resolve(map);
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * Compresses an image File to JPEG/WebP (max 1400px) so phone photos upload fast
 * and do not bloat Google Drive storage.
 */
export function compressImage(file, maxDim = 1400, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo leer la imagen.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Formato de imagen no soportado.'));
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const mimeType = 'image/jpeg';
        const dataUrl = canvas.toDataURL(mimeType, quality);
        resolve({
          dataUrl,
          mimeType,
          width,
          height,
          filename: (file.name || 'referencia').replace(/\.[^.]+$/, '') + '.jpg'
        });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

export function generateId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}
