import test from 'node:test';
import assert from 'node:assert/strict';
import { createGDocsHandler } from '../netlify/functions/gdocs-fetch.mjs';
import { createSyncHandler } from '../netlify/functions/sync.mjs';
import healthHandler from '../netlify/functions/health.mjs';
import infoHandler from '../netlify/functions/info.mjs';

function createMemoryBlobStore() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : null;
    },
    async setJSON(key, value) {
      map.set(key, structuredClone(value));
    }
  };
}

test('Netlify gdocs-fetch function fetches public Google Docs and rejects non-Google-Docs URLs', async () => {
  const mockFetch = async (url) => {
    if (url.includes('export?format=txt')) {
      return {
        ok: true,
        status: 200,
        url,
        headers: new Headers({ 'content-type': 'text/plain; charset=utf-8' }),
        text: async () => '안녕하세요. Netlify 테스트 문서입니다.'
      };
    }
    return {
      ok: true,
      status: 200,
      url,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      text: async () => '<html><head><title>테스트 대본 - Google Docs</title></head></html>'
    };
  };

  const handler = createGDocsHandler({ fetchImpl: mockFetch });

  const okReq = new Request('https://readingall.netlify.app/api/gdocs/fetch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://docs.google.com/document/d/1NetlifyTestDoc0001/edit' })
  });
  const okRes = await handler(okReq);
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.doc.title, '테스트 대본');

  const badReq = new Request('https://readingall.netlify.app/api/gdocs/fetch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/file.pdf' })
  });
  const badRes = await handler(badReq);
  assert.equal(badRes.status, 400);
});

test('Netlify sync function stores and retrieves playlist across devices via Blobs store', async () => {
  const memoryStore = createMemoryBlobStore();
  const handler = createSyncHandler({ getStoreImpl: () => memoryStore });

  // Initially 404
  const emptyRes = await handler(
    new Request('https://readingall.netlify.app/api/sync/NETLIFY-01', { method: 'GET' }),
    { params: { code: 'NETLIFY-01' } }
  );
  assert.equal(emptyRes.status, 404);

  // Device A PUT
  const putRes = await handler(
    new Request('https://readingall.netlify.app/api/sync/NETLIFY-01', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        updatedAt: 5000,
        activeDocId: '1NetlifyDoc001',
        settings: { voiceId: 'preset-2', rate: 1.25, repeatMode: 'section' },
        playlist: [
          {
            docId: '1NetlifyDoc001',
            url: 'https://docs.google.com/document/d/1NetlifyDoc001/edit',
            title: '1강 수업 대본',
            text: '첫 문장입니다. 둘째 문장입니다.',
            segments: ['첫 문장입니다.', '둘째 문장입니다.'],
            repeatStart: 0,
            repeatEnd: 1,
            lastSegmentIndex: 0
          }
        ]
      })
    }),
    { params: { code: 'NETLIFY-01' } }
  );
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json();
  assert.equal(putBody.ok, true);
  assert.equal(putBody.updated, true);

  // Device B GET
  const getRes = await handler(
    new Request('https://readingall.netlify.app/api/sync/NETLIFY-01', { method: 'GET' }),
    { params: { code: 'NETLIFY-01' } }
  );
  assert.equal(getRes.status, 200);
  const getBody = await getRes.json();
  assert.equal(getBody.data.playlist.length, 1);
  assert.equal(getBody.data.playlist[0].title, '1강 수업 대본');
  assert.equal(getBody.data.settings.voiceId, 'preset-2');
});

test('Netlify health and info functions return expected metadata', async () => {
  const hRes = await healthHandler();
  assert.equal(hRes.status, 200);
  const hBody = await hRes.json();
  assert.equal(hBody.ok, true);
  assert.equal(hBody.runtime, 'netlify');

  const iRes = await infoHandler();
  assert.equal(iRes.status, 200);
  const iBody = await iRes.json();
  assert.deepEqual(iBody.lanUrls, []);
});
