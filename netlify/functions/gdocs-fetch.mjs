import { fetchGoogleDoc, GDocsError } from '../../lib/gdocs.js';

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store'
};

export function createGDocsHandler(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  return async (req) => {
    if (req.method !== 'POST') {
      return Response.json(
        { ok: false, error: '허용되지 않은 HTTP 메서드입니다.' },
        { status: 405, headers: NO_STORE_HEADERS }
      );
    }

    let body;
    try {
      body = await req.json();
    } catch {
      return Response.json(
        { ok: false, error: '올바른 JSON 요청이 아닙니다.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    try {
      const doc = await fetchGoogleDoc(body?.url, { fetchImpl });
      return Response.json({ ok: true, doc }, { status: 200, headers: NO_STORE_HEADERS });
    } catch (err) {
      if (err instanceof GDocsError) {
        return Response.json(
          { ok: false, code: err.code, error: err.message },
          { status: err.status, headers: NO_STORE_HEADERS }
        );
      }
      return Response.json(
        { ok: false, error: err?.message || '문서를 불러오는 중 오류가 발생했습니다.' },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }
  };
}

export default createGDocsHandler();

export const config = {
  path: '/api/gdocs/fetch'
};
