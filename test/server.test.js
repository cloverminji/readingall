import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../server.js';
import { segmentText } from '../public/js/player.js';
import { reconcileSyncState } from '../public/js/sync.js';

function createTempStorePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readingall-test-'));
  return { dir, filePath: path.join(dir, 'sync-store.json') };
}

test('Server API: registers 3 Google Docs, syncs playlist across 2 devices, serves PWA assets', async () => {
  const { dir, filePath } = createTempStorePath();
  const mockDocs = {
    '1LectureDocAlpha0001': {
      title: '1강 수업 대본',
      text: '안녕하세요. 1강 수업을 시작합니다. 오늘은 기초 개념을 다룹니다.'
    },
    '1LectureDocBeta00002': {
      title: '2강 수업 대본',
      text: '2강에서는 실습 예제를 연습합니다. 천천히 따라해 보세요.'
    },
    '1LectureDocGamma0003': {
      title: '3강 요약 문서',
      text: '마지막으로 전체 내용을 요약합니다. 복습이 중요합니다.'
    }
  };

  const mockFetch = async (url) => {
    for (const [docId, entry] of Object.entries(mockDocs)) {
      if (url.includes(docId)) {
        if (url.includes('export?format=txt')) {
          return {
            ok: true,
            status: 200,
            url,
            headers: new Headers({ 'content-type': 'text/plain; charset=utf-8' }),
            text: async () => entry.text
          };
        }
        return {
          ok: true,
          status: 200,
          url,
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          text: async () => `<html><head><title>${entry.title} - Google Docs</title></head></html>`
        };
      }
    }
    return {
      ok: false,
      status: 404,
      url,
      headers: new Headers({ 'content-type': 'text/plain' }),
      text: async () => 'Not Found'
    };
  };

  const server = createAppServer({ storePath: filePath, fetchImpl: mockFetch });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Register 3 Google Docs links via POST /api/gdocs/fetch
    const playlist = [];
    for (const docId of Object.keys(mockDocs)) {
      const res = await fetch(`${baseUrl}/api/gdocs/fetch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `https://docs.google.com/document/d/${docId}/edit` })
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.doc.title, mockDocs[docId].title);
      const segments = segmentText(body.doc.text);
      playlist.push({
        ...body.doc,
        segments,
        addedAt: new Date().toISOString(),
        repeatStart: 0,
        repeatEnd: segments.length - 1,
        lastSegmentIndex: 0
      });
    }
    assert.equal(playlist.length, 3);

    // 2. Reject non-Google-Docs URL (HWP/PDF/web excluded in v1)
    const badRes = await fetch(`${baseUrl}/api/gdocs/fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/document.pdf' })
    });
    assert.equal(badRes.status, 400);

    // 3. Device A pushes 3-doc playlist via PUT /api/sync/TABLET-SYNC
    const updatedAt = Date.now();
    const putRes = await fetch(`${baseUrl}/api/sync/TABLET-SYNC`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        updatedAt,
        activeDocId: playlist[0].docId,
        settings: { voiceId: 'preset-1', rate: 1.25, repeatMode: 'section' },
        playlist
      })
    });
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json();
    assert.equal(putBody.ok, true);
    assert.equal(putBody.updated, true);

    // 4. Device B (tablet) pulls synced playlist via GET /api/sync/TABLET-SYNC
    const getRes = await fetch(`${baseUrl}/api/sync/TABLET-SYNC`);
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.ok, true);
    assert.equal(getBody.data.playlist.length, 3);
    assert.deepEqual(
      getBody.data.playlist.map((d) => d.title),
      ['1강 수업 대본', '2강 수업 대본', '3강 요약 문서']
    );
    assert.equal(getBody.data.settings.rate, 1.25);

    // 5. Reconcile on Device B with empty local state pulls all 3 docs cleanly
    const deviceBLocal = {
      syncCode: 'TABLET-SYNC',
      updatedAt: 0,
      pendingPush: false,
      activeDocId: null,
      settings: { voiceId: 'preset-0', rate: 1.0, repeatMode: 'none' },
      playlist: []
    };
    const decision = reconcileSyncState(deviceBLocal, getBody.data);
    assert.equal(decision.action, 'pull');
    assert.equal(decision.nextState.playlist.length, 3);

    // 6. Verify PWA static assets & Service Worker are served properly
    const assets = ['/', '/index.html', '/styles.css', '/manifest.webmanifest', '/sw.js', '/js/app.js', '/js/player.js'];
    for (const asset of assets) {
      const assetRes = await fetch(`${baseUrl}${asset}`);
      assert.equal(assetRes.status, 200, `Expected 200 for ${asset}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Sync reconciliation & persistence: offline edits push on reconnect and survive server restart', async () => {
  const { dir, filePath } = createTempStorePath();
  const baseDoc = {
    docId: '1PersistDoc000000001',
    url: 'https://docs.google.com/document/d/1PersistDoc000000001/edit',
    title: '오프라인 테스트 문서',
    text: '첫 문장입니다. 둘째 문장입니다.',
    segments: ['첫 문장입니다.', '둘째 문장입니다.'],
    fetchedAt: new Date().toISOString(),
    addedAt: new Date().toISOString(),
    repeatStart: 0,
    repeatEnd: 1,
    lastSegmentIndex: 0
  };

  // Offline local modification newer than remote should choose 'push'
  const offlineLocal = {
    syncCode: 'OFFLINE-01',
    updatedAt: 2000,
    pendingPush: true,
    activeDocId: baseDoc.docId,
    settings: { voiceId: 'preset-2', rate: 0.8, repeatMode: 'all' },
    playlist: [baseDoc]
  };
  const olderRemote = {
    syncCode: 'OFFLINE-01',
    updatedAt: 1000,
    activeDocId: null,
    settings: { voiceId: 'preset-0', rate: 1.0, repeatMode: 'none' },
    playlist: []
  };
  assert.equal(reconcileSyncState(offlineLocal, olderRemote).action, 'push');

  // Verify persistence across server restart
  const server1 = createAppServer({ storePath: filePath });
  await new Promise((resolve) => server1.listen(0, '127.0.0.1', resolve));
  const port1 = server1.address().port;
  try {
    const putRes = await fetch(`http://127.0.0.1:${port1}/api/sync/OFFLINE-01`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(offlineLocal)
    });
    assert.equal(putRes.status, 200);
  } finally {
    await new Promise((resolve) => server1.close(resolve));
  }

  const server2 = createAppServer({ storePath: filePath });
  await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
  const port2 = server2.address().port;
  try {
    const getRes = await fetch(`http://127.0.0.1:${port2}/api/sync/OFFLINE-01`);
    assert.equal(getRes.status, 200);
    const body = await getRes.json();
    assert.equal(body.data.playlist.length, 1);
    assert.equal(body.data.playlist[0].title, '오프라인 테스트 문서');
    assert.equal(body.data.settings.rate, 0.8);
  } finally {
    await new Promise((resolve) => server2.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
