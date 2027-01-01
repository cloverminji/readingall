import { getStore } from '@netlify/blobs';
import {
  assertValidSyncCode,
  buildSyncRecord,
  SyncStoreError
} from '../../lib/syncStore.js';

const STORE_NAME = 'readingall-sync';
const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store'
};

function defaultStoreFactory() {
  return getStore({ name: STORE_NAME, consistency: 'strong' });
}

function extractSyncCode(req, context) {
  if (context?.params?.code) {
    return decodeURIComponent(context.params.code);
  }
  const url = new URL(req.url);
  const match = url.pathname.match(/^\/api\/sync\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : '';
}

export function createSyncHandler(options = {}) {
  const getBlobStore = options.getStoreImpl || defaultStoreFactory;

  return async (req, context = {}) => {
    const rawCode = extractSyncCode(req, context);

    try {
      const code = assertValidSyncCode(rawCode);
      const store = getBlobStore();

      if (req.method === 'GET') {
        const record = await store.get(code, { type: 'json' });
        if (!record) {
          return Response.json(
            { ok: false, exists: false, error: '저장된 동기화 데이터가 없습니다.' },
            { status: 404, headers: NO_STORE_HEADERS }
          );
        }
        return Response.json(
          { ok: true, exists: true, data: record },
          { status: 200, headers: NO_STORE_HEADERS }
        );
      }

      if (req.method === 'PUT') {
        let body;
        try {
          body = await req.json();
        } catch {
          return Response.json(
            { ok: false, error: '올바른 JSON 요청이 아닙니다.' },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }

        const existing = await store.get(code, { type: 'json' });
        const result = buildSyncRecord(code, body, existing);

        if (result.updated) {
          await store.setJSON(result.code, result.record);
        }

        return Response.json(
          { ok: true, updated: result.updated, data: result.record },
          { status: 200, headers: NO_STORE_HEADERS }
        );
      }

      return Response.json(
        { ok: false, error: '허용되지 않은 HTTP 메서드입니다.' },
        { status: 405, headers: NO_STORE_HEADERS }
      );
    } catch (err) {
      if (err instanceof SyncStoreError) {
        return Response.json(
          { ok: false, error: err.message },
          { status: err.status, headers: NO_STORE_HEADERS }
        );
      }
      return Response.json(
        { ok: false, error: err?.message || '동기화 처리 중 오류가 발생했습니다.' },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }
  };
}

export default createSyncHandler();

export const config = {
  path: '/api/sync/:code'
};
