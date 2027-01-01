/**
 * Offline persistence layer using IndexedDB (with localStorage fallback).
 * Stores the full playlist (including Google Docs text & segments),
 * sync code, and playback settings locally for offline playback.
 */

const DB_NAME = 'readingall-offline-v1';
const DB_VERSION = 1;
const STORE_NAME = 'workspace';
const RECORD_KEY = 'state';
const FALLBACK_KEY = 'readingall_workspace_fallback_v1';

export const DEFAULT_SETTINGS = Object.freeze({
  voiceId: 'preset-0',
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
