/**
 * Google Docs URL validation, text extraction, and normalization.
 * Scope (PRD v1 P0): Public Google Docs URLs only.
 * Excluded: Non-Google-Docs formats (HWP, PDF, web articles) and private doc OAuth.
 */

const GOOGLE_DOCS_HOST = 'docs.google.com';
const STANDARD_DOC_REGEX = /^\/document\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]{10,})(?:\/|$)/;
const PUBLISHED_DOC_REGEX = /^\/document\/(?:u\/\d+\/)?d\/e\/(2PACX-[a-zA-Z0-9_-]+)(?:\/|$)/;

export class GDocsError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = 'GDocsError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Validates that a URL is a supported Google Docs document URL and extracts its identifier.
 * @param {string} rawUrl
 * @returns {{ type: 'standard' | 'published', docId: string, canonicalUrl: string, exportUrl: string, pageUrl: string }}
 */
export function parseGoogleDocsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new GDocsError('구글 Docs 링크를 입력해 주세요.', 'EMPTY_URL', 400);
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new GDocsError('올바른 URL 형식이 아닙니다. 구글 Docs 링크를 입력해 주세요.', 'INVALID_URL', 400);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new GDocsError('구글 Docs 웹 링크(https://docs.google.com/document/...)만 지원합니다.', 'UNSUPPORTED_PROTOCOL', 400);
  }

  if (parsed.hostname.toLowerCase() !== GOOGLE_DOCS_HOST) {
    throw new GDocsError(
      'v1에서는 구글 Docs 링크(docs.google.com/document/...)만 지원합니다. 한글·PDF·일반 웹 링크는 지원하지 않습니다.',
      'UNSUPPORTED_SOURCE',
      400
    );
  }

  const publishedMatch = parsed.pathname.match(PUBLISHED_DOC_REGEX);
  if (publishedMatch) {
    const pubId = publishedMatch[1];
    const canonicalUrl = `https://docs.google.com/document/d/e/${pubId}/pub`;
    return {
      type: 'published',
      docId: pubId,
      canonicalUrl,
      exportUrl: canonicalUrl,
      pageUrl: canonicalUrl
    };
  }

  const standardMatch = parsed.pathname.match(STANDARD_DOC_REGEX);
  if (standardMatch) {
    const docId = standardMatch[1];
    return {
      type: 'standard',
      docId,
      canonicalUrl: `https://docs.google.com/document/d/${docId}/edit`,
      exportUrl: `https://docs.google.com/document/d/${docId}/export?format=txt`,
      pageUrl: `https://docs.google.com/document/d/${docId}/preview`
    };
  }

  throw new GDocsError(
    '구글 Docs 문서 링크 형식이 올바르지 않습니다. (예: https://docs.google.com/document/d/문서ID/edit)',
    'INVALID_GDOCS_PATH',
    400
  );
}

/**
 * Decodes common HTML entities to plain text.
 * @param {string} str
 */
export function decodeHtmlEntities(str) {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

/**
 * Extracts clean title from a Google Docs HTML title tag.
 * @param {string} html
 * @returns {string | null}
 */
export function extractTitleFromHtml(html) {
  if (typeof html !== 'string') return null;
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return null;
  const raw = decodeHtmlEntities(match[1]).replace(/\s+/g, ' ').trim();
  const cleaned = raw.replace(/\s*[-–—]\s*Google\s*(Docs|문서)\s*$/i, '').trim();
  if (!cleaned || /^Google\s*(Docs|문서|Sign-?in|로그인)$/i.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Extracts plain text from a published Google Docs (/pub) HTML document.
 * @param {string} html
 * @returns {string}
 */
export function extractTextFromPublishedHtml(html) {
  if (typeof html !== 'string') return '';
  let body = html;
  const contentsMatch = html.match(/<div[^>]*id=["']contents["'][^>]*>([\s\S]*?)<\/div>\s*<div[^>]*id=["']footer["']/i);
  if (contentsMatch) {
    body = contentsMatch[1];
  } else {
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) body = bodyMatch[1];
  }

  const stripped = body
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  return normalizeDocText(decodeHtmlEntities(stripped));
}

/**
 * Normalizes exported document text for reading and TTS.
 * @param {string} text
 * @returns {string}
 */
export function normalizeDocText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Checks whether a response URL or HTML body indicates a Google sign-in/private-doc gate.
 */
function isPrivateOrLoginResponse(response, contentType) {
  const finalUrl = (response.url || '').toLowerCase();
  if (finalUrl.includes('accounts.google.com') || finalUrl.includes('servicelogin')) {
    return true;
  }
  if (response.status === 401 || response.status === 403) {
    return true;
  }
  if (contentType && contentType.includes('text/html')) {
    return true;
  }
  return false;
}

/**
 * Fetches a public Google Docs document's title and plain text.
 * Accepts an injectable fetchImpl for deterministic unit/integration tests.
 * @param {string} rawUrl
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function fetchGoogleDoc(rawUrl, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15000;
  const info = parseGoogleDocsUrl(rawUrl);

  const fetchWithTimeout = async (targetUrl) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(targetUrl, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          'User-Agent': 'ReadingAll-v1/1.0 (Google Docs Reader)',
          'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.8'
        }
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new GDocsError('구글 Docs 응답 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.', 'TIMEOUT', 504);
      }
      throw new GDocsError('구글 Docs에 연결할 수 없습니다. 인터넷 연결을 확인해 주세요.', 'NETWORK_ERROR', 502);
    } finally {
      clearTimeout(timer);
    }
  };

  if (info.type === 'published') {
    const res = await fetchWithTimeout(info.exportUrl);
    if (res.status === 401 || res.status === 403 || (res.url || '').includes('accounts.google.com')) {
      throw new GDocsError(
        '비공개 문서이거나 접근 권한이 없습니다. v1에서는 공개 공유된 구글 Docs 링크만 지원합니다.',
        'PRIVATE_DOC',
        403
      );
    }
    if (res.status === 404) {
      throw new GDocsError('구글 Docs 문서를 찾을 수 없습니다. 링크를 다시 확인해 주세요.', 'NOT_FOUND', 404);
    }
    if (!res.ok) {
      throw new GDocsError(`구글 Docs를 불러오지 못했습니다. (HTTP ${res.status})`, 'UPSTREAM_ERROR', 502);
    }
    const html = await res.text();
    const text = extractTextFromPublishedHtml(html);
    if (!text) {
      throw new GDocsError('문서에서 읽을 수 있는 텍스트를 찾지 못했습니다.', 'EMPTY_DOC', 422);
    }
    const title = extractTitleFromHtml(html) || deriveFallbackTitle(text);
    return {
      docId: info.docId,
      url: info.canonicalUrl,
      title,
      text,
      fetchedAt: new Date().toISOString()
    };
  }

  // Standard Google Docs URL: export as plain text
  const textRes = await fetchWithTimeout(info.exportUrl);
  const contentType = (textRes.headers?.get?.('content-type') || '').toLowerCase();

  if (textRes.status === 404) {
    throw new GDocsError('구글 Docs 문서를 찾을 수 없습니다. 링크가 올바른지 확인해 주세요.', 'NOT_FOUND', 404);
  }
  if (isPrivateOrLoginResponse(textRes, contentType)) {
    throw new GDocsError(
      '비공개 문서이거나 로그인 권한이 필요합니다. 구글 Docs 공유 설정을 "링크가 있는 모든 사용자(뷰어)"로 변경해 주세요.',
      'PRIVATE_DOC',
      403
    );
  }
  if (!textRes.ok) {
    throw new GDocsError(`구글 Docs를 불러오지 못했습니다. (HTTP ${textRes.status})`, 'UPSTREAM_ERROR', 502);
  }

  const rawText = await textRes.text();
  const text = normalizeDocText(rawText);
  if (!text) {
    throw new GDocsError('문서 내용이 비어 있습니다.', 'EMPTY_DOC', 422);
  }

  // Best-effort title fetch from preview page; never fail doc import if title fetch fails
  let title = null;
  try {
    const pageRes = await fetchWithTimeout(info.pageUrl);
    if (pageRes.ok) {
      const html = await pageRes.text();
      title = extractTitleFromHtml(html);
    }
  } catch {
    // Fallback to first line below
  }

  return {
    docId: info.docId,
    url: info.canonicalUrl,
    title: title || deriveFallbackTitle(text),
    text,
    fetchedAt: new Date().toISOString()
  };
}

function deriveFallbackTitle(text) {
  const firstLine = text.split('\n').map((l) => l.trim()).find(Boolean) || '구글 문서';
  return firstLine.length > 40 ? `${firstLine.slice(0, 40)}…` : firstLine;
}
