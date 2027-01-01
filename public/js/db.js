/**
 * Offline persistence layer using IndexedDB (with localStorage fallback for workspace metadata).
 * v2 schema:
 * - workspace: playlist metadata, Google Docs text & segments, sync code, playback settings
 * - audioCache: generated TTS audio blobs (MP3/WAV ArrayBuffer) keyed by voiceId + text hash
 */

const DB_NAME = 'readingall-offline-v1';
const DB_VERSION = 2;
const STORE_NAME = 'workspace';
const AUDIO_STORE = 'audioCache';
const RECORD_KEY = 'state';
const FALLBACK_KEY = 'readingall_workspace_fallback_v1';

export const DEFAULT_SETTINGS = Object.freeze({
  voiceId: 'voice-female-1',
  rate: 1.0,
  repeatMode: 'none' // 'none' | 'all' | 'section'
});

export function createInitialWorkspace(syncCode) {
  return {
    syncCode,
    updatedAt: 0,
    pendingPush: false,
    lastSyncedAt: null,
    activeDocId: null,
    settings: { ...DEFAULT_SETTINGS },
    playlist: []
  };
}

/**
 * Deterministic fast hash (dual FNV-1a) for content-addressed audio cache keys.
 */
export function hashText(text) {
  const str = String(text || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function buildAudioCacheKey(voiceId, speakableText) {
  return `${voiceId}::${hashText(speakableText)}`;
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
      if (!db.objectStoreNames.contains(AUDIO_STORE)) {
        const audioStore = db.createObjectStore(AUDIO_STORE, { keyPath: 'key' });
        audioStore.createIndex('docId', 'docId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open error'));
  });
}

export async function loadWorkspace() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(RECORD_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    try {
      const raw = globalThis.localStorage?.getItem(FALLBACK_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
}

export async function saveWorkspace(workspace) {
  try {
    globalThis.localStorage?.setItem(FALLBACK_KEY, JSON.stringify(workspace));
  } catch {
    // Ignore localStorage quota/private-mode errors if IndexedDB succeeds
  }

  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(workspace, RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Fallback already written above
  }
}

export async function getCachedAudio(key) {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(AUDIO_STORE, 'readonly');
      const req = tx.objectStore(AUDIO_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function putCachedAudio(entry) {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(AUDIO_STORE, 'readwrite');
      tx.objectStore(AUDIO_STORE).put({
        key: entry.key,
        docId: entry.docId || null,
        voiceId: entry.voiceId,
        mimeType: entry.mimeType || 'audio/mpeg',
        data: entry.data,
        bytes: entry.data?.byteLength || 0,
        createdAt: Date.now()
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function listCachedAudioKeys() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(AUDIO_STORE, 'readonly');
      const req = tx.objectStore(AUDIO_STORE).getAllKeys();
      req.onsuccess = () => resolve(new Set(req.result || []));
      req.onerror = () => reject(req.error);
    });
  } catch {
    return new Set();
  }
}

export async function deleteAudioForDoc(docId) {
  if (!docId) return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(AUDIO_STORE, 'readwrite');
      const store = tx.objectStore(AUDIO_STORE);
      const index = store.index('docId');
      const req = index.openCursor(IDBKeyRange.only(docId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore cleanup errors
  }
}

export function createBrowserAudioCache() {
  return {
    buildKey: buildAudioCacheKey,
    get: getCachedAudio,
    put: putCachedAudio,
    listKeys: listCachedAudioKeys
  };
}
