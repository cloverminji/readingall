/**
 * Cross-device playlist sync client (no signup/account required).
 * Devices pair via a short Sync Code (or ?sync=CODE URL) and reconcile state by updatedAt.
 */

const SYNC_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateSyncCode() {
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    const idx = Math.floor(Math.random() * SYNC_ALPHABET.length);
    suffix += SYNC_ALPHABET[idx];
  }
  return `READ-${suffix}`;
}

export function normalizeSyncCode(code) {
  if (typeof code !== 'string') return '';
  return code.trim().toUpperCase();
}

export function isValidSyncCode(code) {
  return /^[A-Z0-9_-]{4,32}$/.test(normalizeSyncCode(code));
}

/**
 * Decides how to reconcile local workspace state with a remote server snapshot.
 * @param {object} localState
 * @param {object | null} remoteState
 * @returns {{ action: 'noop' | 'pull' | 'push', nextState?: object }}
 */
export function reconcileSyncState(localState, remoteState) {
  if (!remoteState) {
    if (localState.playlist.length > 0 || localState.updatedAt > 0) {
      return { action: 'push' };
    }
    return { action: 'noop' };
  }

  const localUpdatedAt = Number(localState.updatedAt) || 0;
  const remoteUpdatedAt = Number(remoteState.updatedAt) || 0;

  if (localState.pendingPush && localUpdatedAt >= remoteUpdatedAt) {
    return { action: 'push' };
  }

  if (remoteUpdatedAt > localUpdatedAt) {
    return {
      action: 'pull',
      nextState: {
        ...localState,
        syncCode: remoteState.syncCode || localState.syncCode,
        updatedAt: remoteUpdatedAt,
        pendingPush: false,
        lastSyncedAt: Date.now(),
        activeDocId: remoteState.activeDocId ?? (remoteState.playlist[0]?.docId || null),
        settings: {
          ...localState.settings,
          ...(remoteState.settings || {})
        },
        playlist: Array.isArray(remoteState.playlist) ? remoteState.playlist : []
      }
    };
  }

  if (localUpdatedAt > remoteUpdatedAt) {
    return { action: 'push' };
  }

  return { action: 'noop' };
}

/**
 * Pulls remote sync payload for a given sync code.
 */
export async function pullRemoteState(syncCode, fetchImpl = globalThis.fetch) {
  const code = normalizeSyncCode(syncCode);
  const res = await fetchImpl(`/api/sync/${encodeURIComponent(code)}`, {
    method: 'GET',
    cache: 'no-store'
  });
  if (res.status === 404) {
    return null;
  }
  const body = await res.json();
  if (!res.ok) {
    throw new Error(body.error || '동기화 데이터를 불러오지 못했습니다.');
  }
  return body.data;
}

/**
 * Pushes local workspace state to the server under its sync code.
 */
export async function pushRemoteState(workspace, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const code = normalizeSyncCode(workspace.syncCode);
  const res = await fetchImpl(`/api/sync/${encodeURIComponent(code)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      updatedAt: workspace.updatedAt || Date.now(),
      activeDocId: workspace.activeDocId,
      settings: workspace.settings,
      playlist: workspace.playlist,
      force: Boolean(options.force)
    })
  });
  const body = await res.json();
  if (!res.ok) {
    throw new Error(body.error || '동기화 저장에 실패했습니다.');
  }
  return body;
}
