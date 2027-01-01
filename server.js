import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { fetchGoogleDoc, GDocsError } from './lib/gdocs.js';
import { SyncStore, SyncStoreError } from './lib/syncStore.js';
import { getTtsStatus, synthesizeSpeech, TtsError } from './lib/tts.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_STORE_PATH = path.join(__dirname, 'data', 'sync-store.json');
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB

function loadDotEnv(envPath) {
  try {
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && !(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore .env parse errors
  }
}

loadDotEnv(path.join(__dirname, '.env'));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function getLanUrls(port) {
  const interfaces = os.networkInterfaces();
  const urls = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('요청 데이터가 너무 큽니다.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('올바른 JSON 요청이 아닙니다.'), { status: 400 }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function serveStaticFile(req, res, pathname) {
  let relativePath = pathname === '/' ? '/index.html' : pathname;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(relativePath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const normalized = path.normalize(decodedPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, normalized);

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': contentType
  };
  if (normalized === 'sw.js' || normalized === '/sw.js' || normalized === '\\sw.js') {
    headers['Cache-Control'] = 'no-cache';
    headers['Service-Worker-Allowed'] = '/';
  } else {
    headers['Cache-Control'] = 'no-cache';
  }

  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(fullPath).pipe(res);
}

/**
 * Creates the ReadingAll HTTP server.
 * Accepts optional storePath and fetchImpl for testing.
 */
export function createAppServer(options = {}) {
  const storePath = options.storePath || DEFAULT_STORE_PATH;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const env = options.env || process.env;
  const syncStore = new SyncStore(storePath);

  const server = http.createServer(async (req, res) => {
    const hostHeader = req.headers.host || 'localhost';
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${hostHeader}`);
    } catch {
      sendJson(res, 400, { error: '잘못된 요청 경로입니다.' });
      return;
    }

    const { pathname } = urlObj;

    // Health check
    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, service: 'readingall-v1' });
      return;
    }

    // Network info for tablet LAN access
    if (pathname === '/api/info' && req.method === 'GET') {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : Number(process.env.PORT || 3000);
      sendJson(res, 200, {
        port,
        lanUrls: getLanUrls(port)
      });
      return;
    }

    // TTS server status & voice list
    if (pathname === '/api/tts/status' && req.method === 'GET') {
      sendJson(res, 200, getTtsStatus(env));
      return;
    }

    // Generate TTS audio (MP3/WAV) for offline storage and Chrome playback
    if (pathname === '/api/tts' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await synthesizeSpeech(body, { env, fetchImpl });
        res.writeHead(200, {
          'Content-Type': result.mimeType,
          'Content-Length': result.audioBuffer.length,
          'X-TTS-Provider': result.provider,
          'Cache-Control': 'private, max-age=3600'
        });
        res.end(result.audioBuffer);
      } catch (err) {
        if (err instanceof TtsError) {
          sendJson(res, err.status, { ok: false, code: err.code, error: err.message });
        } else {
          sendJson(res, err.status || 500, { ok: false, error: err.message || '음성 생성 중 오류가 발생했습니다.' });
        }
      }
      return;
    }

    // Fetch public Google Docs text
    if (pathname === '/api/gdocs/fetch' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const doc = await fetchGoogleDoc(body.url, { fetchImpl });
        sendJson(res, 200, { ok: true, doc });
      } catch (err) {
        if (err instanceof GDocsError) {
          sendJson(res, err.status, { ok: false, code: err.code, error: err.message });
        } else {
          sendJson(res, err.status || 500, { ok: false, error: err.message || '문서를 불러오는 중 오류가 발생했습니다.' });
        }
      }
      return;
    }

    // Cross-device Sync API (GET / PUT /api/sync/:code)
    const syncMatch = pathname.match(/^\/api\/sync\/([^/]+)$/);
    if (syncMatch) {
      const code = decodeURIComponent(syncMatch[1]);
      try {
        if (req.method === 'GET') {
          const record = syncStore.get(code);
          if (!record) {
            sendJson(res, 404, { ok: false, exists: false, error: '저장된 동기화 데이터가 없습니다.' });
            return;
          }
          sendJson(res, 200, { ok: true, exists: true, data: record });
          return;
        }
        if (req.method === 'PUT') {
          const body = await readJsonBody(req);
          const result = syncStore.put(code, body);
          sendJson(res, 200, { ok: true, updated: result.updated, data: result.record });
          return;
        }
        sendJson(res, 405, { ok: false, error: '허용되지 않은 HTTP 메서드입니다.' });
        return;
      } catch (err) {
        if (err instanceof SyncStoreError) {
          sendJson(res, err.status, { ok: false, error: err.message });
        } else {
          sendJson(res, err.status || 500, { ok: false, error: err.message || '동기화 처리 중 오류가 발생했습니다.' });
        }
        return;
      }
    }

    // Serve static PWA files
    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStaticFile(req, res, pathname);
      return;
    }

    res.writeHead(405);
    res.end('Method Not Allowed');
  });

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const server = createAppServer();
  server.listen(port, host, () => {
    console.log(`\n[ReadingAll] 문서 읽어주기 웹서비스가 실행되었습니다.`);
    console.log(`  로컬 접속:   http://localhost:${port}`);
    for (const url of getLanUrls(port)) {
      console.log(`  태블릿 접속: ${url}`);
    }
    console.log('');
  });
}
