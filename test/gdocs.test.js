import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseGoogleDocsUrl,
  fetchGoogleDoc,
  GDocsError,
  extractTitleFromHtml,
  extractTextFromPublishedHtml
} from '../lib/gdocs.js';

test('parseGoogleDocsUrl parses standard, /u/0/, and published Google Docs links', () => {
  const s1 = parseGoogleDocsUrl('https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit?usp=sharing');
  assert.equal(s1.type, 'standard');
  assert.equal(s1.docId, '1AbCdEfGhIjKlMnOpQrStUvWxYz');
  assert.equal(s1.exportUrl, 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/export?format=txt');

  const s2 = parseGoogleDocsUrl('https://docs.google.com/document/u/0/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view');
  assert.equal(s2.type, 'standard');
  assert.equal(s2.docId, '1AbCdEfGhIjKlMnOpQrStUvWxYz');

  const pub = parseGoogleDocsUrl('https://docs.google.com/document/d/e/2PACX-1vQwErTyUiOp12345/pub');
  assert.equal(pub.type, 'published');
  assert.equal(pub.docId, '2PACX-1vQwErTyUiOp12345');
});

test('parseGoogleDocsUrl rejects non-Google-Docs sources (excluded in v1)', () => {
  const invalidUrls = [
    'https://example.com/article.html',
    'https://example.com/lecture.pdf',
    'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit',
    'not-a-url',
    ''
  ];
  for (const url of invalidUrls) {
    assert.throws(() => parseGoogleDocsUrl(url), GDocsError);
  }
});

test('fetchGoogleDoc fetches plain text and title from standard public doc', async () => {
  const mockFetch = async (url) => {
    if (url.includes('export?format=txt')) {
      return {
        ok: true,
        status: 200,
        url,
        headers: new Headers({ 'content-type': 'text/plain; charset=utf-8' }),
        text: async () => '\uFEFF안녕하세요. 오늘 수업 대본을 시작합니다.\r\n두 번째 문단입니다.'
      };
    }
    return {
      ok: true,
      status: 200,
      url,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      text: async () => '<html><head><title>1주차 수업 대본 - Google Docs</title></head><body></body></html>'
    };
  };

  const doc = await fetchGoogleDoc(
    'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit',
    { fetchImpl: mockFetch }
  );
  assert.equal(doc.docId, '1AbCdEfGhIjKlMnOpQrStUvWxYz');
  assert.equal(doc.title, '1주차 수업 대본');
  assert.equal(doc.text, '안녕하세요. 오늘 수업 대본을 시작합니다.\n두 번째 문단입니다.');
});

test('fetchGoogleDoc rejects private Google Docs redirecting to login', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    url: 'https://accounts.google.com/ServiceLogin?continue=...',
    headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
    text: async () => '<html><title>Sign in</title></html>'
  });

  await assert.rejects(
    () => fetchGoogleDoc('https://docs.google.com/document/d/1PrivateDocId1234567890/edit', { fetchImpl: mockFetch }),
    (err) => err instanceof GDocsError && err.code === 'PRIVATE_DOC' && err.status === 403
  );
});

test('extractTitleFromHtml and extractTextFromPublishedHtml parse published HTML', () => {
  const html = `
    <html>
      <head><title>공개 수업 대본 - Google 문서</title><style>body{color:red}</style></head>
      <body>
        <div id="contents"><p>첫 번째 문장입니다.</p><p>두 번째 &amp; 마지막 문장입니다.</p></div>
        <div id="footer">Published by Google Drive</div>
      </body>
    </html>
  `;
  assert.equal(extractTitleFromHtml(html), '공개 수업 대본');
  assert.equal(extractTextFromPublishedHtml(html), '첫 번째 문장입니다.\n두 번째 & 마지막 문장입니다.');
});
