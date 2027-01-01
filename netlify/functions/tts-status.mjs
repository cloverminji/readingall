import { getTtsStatus } from '../../lib/tts.js';

export function createTtsStatusHandler(options = {}) {
  const env = options.env || process.env;
  return async () => {
    return Response.json(getTtsStatus(env), {
      status: 200,
      headers: { 'Cache-Control': 'no-store' }
    });
  };
}

export default createTtsStatusHandler();

export const config = {
  path: '/api/tts/status'
};
