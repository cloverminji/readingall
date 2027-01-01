/**
 * Lightweight sync store and payload validator for cross-device playlist synchronization
 * without user accounts or signup (PRD v1 P0 & Section 6).
 * Shared by local server (file-backed JSON) and Netlify Functions (Netlify Blobs).
 */

import fs from 'node:fs';
import path from 'node:path';

const SYNC_CODE_REGEX = /^[A-Za-z0-9_-]{4,32}$/;
const MAX_DOCS = 10;

export class SyncStoreError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SyncStoreError';
    this.status = status;
  }
}

export function normalizeSyncCode(code) {
  if (typeof code !== 'string') return '';
  return code.trim().toUpperCase();
}

export function isValidSyncCode(code) {
  return SYNC_CODE_REGEX.test(normalizeSyncCode(code));
}

export function assertValidSyncCode(rawCode) {
  const code = normalizeSyncCode(rawCode);
  if (!isValidSyncCode(code)) {
    throw new SyncStoreError('동기화 코드는 영문/숫자/하이픈 4~32자로 입력해 주세요.', 400);
  }
  return code;
}

/**
 * Validates and sanitizes an incoming sync PUT payload against an optional existing record.
 * @param {string} rawCode
 * @param {object} payload
 * @param {object | null} existing
 * @returns {{ code: string, updated: boolean, record: object }}
 */
export function buildSyncRecord(rawCode, payload, existing = null) {
  const code = assertValidSyncCode(rawCode);

  if (!payload || typeof payload !== 'object') {
    throw new SyncStoreError('동기화 데이터가 올바르지 않습니다.', 400);
  }
  if (!Array.isArray(payload.playlist)) {
    throw new SyncStoreError('재생목록(playlist) 배열이 필요합니다.', 400);
  }
  if (payload.playlist.length > MAX_DOCS) {
    throw new SyncStoreError(`재생목록은 최대 ${MAX_DOCS}개까지 동기화할 수 있습니다.`, 400);
  }

  const sanitizedPlaylist = payload.playlist.map((doc) => {
    if (!doc || typeof doc !== 'object' || typeof doc.docId !== 'string' || typeof doc.text !== 'string') {
      throw new SyncStoreError('재생목록 문서 형식이 올바르지 않습니다.', 400);
    }
    return {
      docId: doc.docId,
      url: typeof doc.url === 'string' ? doc.url : '',
      title: typeof doc.title === 'string' ? doc.title : '구글 문서',
      text: doc.text,
      segments: Array.isArray(doc.segments) ? doc.segments.filter((s) => typeof s === 'string') : [],
      fetchedAt: typeof doc.fetchedAt === 'string' ? doc.fetchedAt : new Date().toISOString(),
      addedAt: typeof doc.addedAt === 'string' ? doc.addedAt : new Date().toISOString(),
      repeatStart: Number.isInteger(doc.repeatStart) && doc.repeatStart >= 0 ? doc.repeatStart : 0,
      repeatEnd: Number.isInteger(doc.repeatEnd) && doc.repeatEnd >= 0 ? doc.repeatEnd : 0,
      lastSegmentIndex: Number.isInteger(doc.lastSegmentIndex) && doc.lastSegmentIndex >= 0 ? doc.lastSegmentIndex : 0
    };
  });

  const incomingUpdatedAt = Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now();

  if (existing && !payload.force && existing.updatedAt > incomingUpdatedAt) {
    return {
      code,
      updated: false,
      record: existing
    };
  }

  const settings = payload.settings && typeof payload.settings === 'object' ? payload.settings : {};
  const record = {
    syncCode: code,
    updatedAt: incomingUpdatedAt,
    activeDocId: typeof payload.activeDocId === 'string' ? payload.activeDocId : null,
    settings: {
      voiceId: typeof settings.voiceId === 'string' ? settings.voiceId : 'preset-0',
      rate: [0.8, 1.0, 1.25].includes(settings.rate) ? settings.rate : 1.0,
      repeatMode: ['none', 'all', 'section'].includes(settings.repeatMode) ? settings.repeatMode : 'none'
    },
    playlist: sanitizedPlaylist
  };

  return {
    code,
    updated: true,
    record
  };
}

export class SyncStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = {};
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.data = parsed;
        }
      }
    } catch {
      this.data = {};
    }
  }

  _save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  get(rawCode) {
    const code = assertValidSyncCode(rawCode);
    return this.data[code] || null;
  }

  put(rawCode, payload) {
    const code = assertValidSyncCode(rawCode);
    const existing = this.data[code] || null;
    const result = buildSyncRecord(code, payload, existing);
    if (result.updated) {
      this.data[result.code] = result.record;
      this._save();
    }
    return {
      updated: result.updated,
      record: result.record
    };
  }
}
