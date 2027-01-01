import { synthesizeSpeech, TtsError } from '../../lib/tts.js';

export function createTtsHandler(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  return async (req) => {
    if (req.method !== 'POST') {
      return Response.json(
        { ok: false, error: '허용되지 않은 HTTP 메서드입니다.' },
        { status: 405, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    let body;
    try {
      body = await req.json();
    } catch {
      return Response.json(
        { ok: false, error: '올바른 JSON 요청이 아닙니다.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    try {
      const result = await synthesizeSpeech(body, { env, fetchImpl });
      return new Response(result.audioBuffer, {
        status: 200,
        headers: {
          'Content-Type': result.mimeType,
          'X-TTS-Provider': result.provider,
          'Cache-Control': 'private, max-age=3600'
        }
      });
    } catch (err) {
      if (err instanceof TtsError) {
        return Response.json(
          { ok: false, code: err.code, error: err.message },
          { status: err.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: false, error: err?.message || '음성 생성 중 오류가 발생했습니다.' },
        { status: 500, headers: { 'Cache-Control': 'no-store' } }
      );
    }
  };
}

export default createTtsHandler();

export const config = {
  path: '/api/tts'
};
