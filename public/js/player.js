/**
 * Offline TTS playback engine supporting:
 * 1) Server-generated audio (MP3/WAV) stored locally in IndexedDB and played via HTMLAudioElement
 *    -> Identical high-quality female & male voices in Chrome, Edge, and tablets, working 100% offline once cached!
 * 2) Graceful fallback to browser Web Speech API (speechSynthesis) when server TTS is not configured
 *    or an uncached voice is played while offline.
 *
 * Implements PRD v1 P0:
 * - Voice selection: 3~5 voice options (including female & male voices)
 * - Playback speed selection: 3 speeds (0.8x, 1.0x, 1.25x)
 * - Section repeat (A-B) and full document repeat
 * - Skips reading English link/URL addresses aloud while preserving normal text
 */

import { buildAudioCacheKey } from './db.js';

export const SPEED_OPTIONS = Object.freeze([
  { value: 0.8, label: '0.8x', description: '느리게' },
  { value: 1.0, label: '1.0x', description: '보통' },
  { value: 1.25, label: '1.25x', description: '빠르게' }
]);

export const SERVER_AUDIO_VOICES = Object.freeze([
  { id: 'voice-female-1', label: '여성 기본', gender: 'female', detail: '오디오 생성·저장', offlineReady: true, isServerAudio: true },
  { id: 'voice-female-2', label: '여성 밝은 톤', gender: 'female', detail: '오디오 생성·저장', offlineReady: true, isServerAudio: true },
  { id: 'voice-male-1', label: '남성 기본', gender: 'male', detail: '오디오 생성·저장', offlineReady: true, isServerAudio: true },
  { id: 'voice-male-2', label: '남성 차분한 톤', gender: 'male', detail: '오디오 생성·저장', offlineReady: true, isServerAudio: true }
]);

const MAX_SEGMENT_CHARS = 180;

const MALE_VOICE_PATTERN =
  /(injoon|hyunsu|bongjin|gookmin|minsu|jinho|seojun|minho|male|남성|남자|ko-kr-x-koc|ko-kr-x-kod)/i;

const PROTOCOL_OR_WWW_URL_REGEX =
  /(?:(?:https?|ftp):\/\/|mailto:|www\.)[^\s<>()[\]{}"'가-힣]+/gi;

const BARE_DOMAIN_URL_REGEX =
  /(?<![A-Za-z0-9@._-])(?:[a-zA-Z0-9-]+\.)+(?:com|net|org|kr|co\.kr|ac\.kr|go\.kr|or\.kr|io|me|be|ly|gg|ai|app|dev|edu|gov|tv|so|gl|to|info|biz|site|page|link|xyz)(?::\d{2,5})?(?:\/[^\s<>()[\]{}"'가-힣]*)?/gi;

/**
 * Strips link/URL addresses from text before TTS generation/speech
 * so English URLs are not read aloud, while preserving normal Korean/English words.
 */
export function sanitizeTextForSpeech(text) {
  if (typeof text !== 'string') return '';

  const cleaned = text
    .replace(PROTOCOL_OR_WWW_URL_REGEX, ' ')
    .replace(BARE_DOMAIN_URL_REGEX, ' ')
    .replace(/\(\s*\)/g, ' ')
    .replace(/\[\s*\]/g, ' ')
    .replace(/<\s*>/g, ' ')
    .replace(/\{\s*\}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!/[0-9A-Za-z가-힣ㄱ-ㅎㅏ-ㅣ]/.test(cleaned)) {
    return '';
  }

  return cleaned;
}

/**
 * Splits document text into natural spoken segments (sentences/clauses).
 * Keeps URLs intact inside a single segment so long URLs are never partially spoken.
 */
export function segmentText(text) {
  if (typeof text !== 'string' || !text.trim()) return [];

  const paragraphs = text
    .replace(/\r\n?/g, '\n')
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const segments = [];
  for (const para of paragraphs) {
    const sentences = para.split(/(?<=[.!?。？！])\s+/).filter(Boolean);
    for (const sentence of sentences) {
      const trimmed = sentence.trim();
      const spokenLen = sanitizeTextForSpeech(trimmed).length;
      if (trimmed.length <= MAX_SEGMENT_CHARS || spokenLen <= MAX_SEGMENT_CHARS) {
        segments.push(trimmed);
      } else {
        const chunks = splitLongSentence(trimmed, MAX_SEGMENT_CHARS);
        for (const chunk of chunks) {
          if (chunk.trim()) segments.push(chunk.trim());
        }
      }
    }
  }
  return segments;
}

function splitLongSentence(sentence, maxLen) {
  const urlTokens = [];
  const masked = sentence.replace(PROTOCOL_OR_WWW_URL_REGEX, (m) => {
    const idx = urlTokens.length;
    urlTokens.push(m);
    return `__URL_TOKEN_${idx}__`;
  });

  const result = [];
  let remaining = masked.trim();
  while (remaining.length > maxLen) {
    let splitIdx = -1;
    const windowStr = remaining.slice(0, maxLen);
    const punctMatch = windowStr.match(/^.*[,;·:、，]\s*/);
    if (punctMatch && punctMatch[0].length >= Math.floor(maxLen * 0.4)) {
      splitIdx = punctMatch[0].length;
    } else {
      const lastSpace = windowStr.lastIndexOf(' ');
      splitIdx = lastSpace >= Math.floor(maxLen * 0.4) ? lastSpace + 1 : maxLen;
    }
    result.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  if (remaining) result.push(remaining);

  return result.map((chunk) =>
    chunk.replace(/__URL_TOKEN_(\d+)__/g, (_, i) => urlTokens[Number(i)] || '')
  );
}

function isMaleVoice(voice) {
  if (!voice) return false;
  return MALE_VOICE_PATTERN.test(`${voice.name || ''} ${voice.voiceURI || ''}`);
}

/**
 * Curates 3~5 browser Web Speech voice options (fallback when server TTS audio is unavailable).
 */
export function buildVoiceOptions(rawVoices = []) {
  const voices = Array.isArray(rawVoices) ? rawVoices.filter(Boolean) : [];
  const koVoices = dedupeVoices(
    voices.filter((v) => typeof v.lang === 'string' && v.lang.toLowerCase().startsWith('ko'))
  );

  const localVoices = voices.filter((v) => v.localService !== false);
  const localKo = koVoices.filter((v) => v.localService !== false);
  const onlineKo = koVoices.filter((v) => v.localService === false);

  const localMale = localKo.filter(isMaleVoice);
  const localFemale = localKo.filter((v) => !isMaleVoice(v));
  const onlineMale = onlineKo.filter(isMaleVoice);

  const offlineFallbackVoice = localKo[0] || localVoices[0] || voices[0] || null;
  const options = [];

  if (localMale.length > 0 && localFemale.length > 0) {
    for (const v of localFemale.slice(0, 2)) {
      options.push({
        id: `preset-${options.length}`,
        label: `여성 · ${shortenVoiceName(v.name, options.length + 1)}`,
        detail: `${v.lang || 'ko-KR'} (오프라인)`,
        voice: v,
        pitch: 1.0,
        lang: v.lang || 'ko-KR',
        offlineReady: true,
        offlineFallbackVoice: v,
        offlineFallbackPitch: 1.0
      });
    }
    for (const v of localMale.slice(0, 2)) {
      options.push({
        id: `preset-${options.length}`,
        label: `남성 · ${shortenVoiceName(v.name, options.length + 1)}`,
        detail: `${v.lang || 'ko-KR'} (오프라인)`,
        voice: v,
        pitch: 1.0,
        lang: v.lang || 'ko-KR',
        offlineReady: true,
        offlineFallbackVoice: v,
        offlineFallbackPitch: 1.0
      });
    }
    if (options.length < 4) {
      const baseMale = localMale[0];
      options.push({
        id: `preset-${options.length}`,
        label: '남성 차분한 톤',
        detail: `${shortenVoiceName(baseMale.name, 1)} · 저음 톤`,
        voice: baseMale,
        pitch: 0.9,
        lang: baseMale.lang || 'ko-KR',
        offlineReady: true,
        offlineFallbackVoice: baseMale,
        offlineFallbackPitch: 0.9
      });
    }
    if (options.length < 4) {
      const baseFemale = localFemale[0];
      options.push({
        id: `preset-${options.length}`,
        label: '여성 밝은 톤',
        detail: `${shortenVoiceName(baseFemale.name, 1)} · 밝은 톤`,
        voice: baseFemale,
        pitch: 1.12,
        lang: baseFemale.lang || 'ko-KR',
        offlineReady: true,
        offlineFallbackVoice: baseFemale,
        offlineFallbackPitch: 1.12
      });
    }
    return options.slice(0, 5);
  }

  if (localKo.length > 0 && onlineMale.length > 0) {
    const f0 = localFemale[0] || localKo[0];
    const f1 = localFemale[1] || f0;
    const m0 = onlineMale[0];
    const m1 = onlineMale[1] || null;

    options.push({
      id: 'preset-0',
      label: '여성 기본',
      detail: `${shortenVoiceName(f0.name, 1)} · 오프라인`,
      voice: f0,
      pitch: 1.0,
      lang: f0.lang || 'ko-KR',
      offlineReady: true,
      offlineFallbackVoice: f0,
      offlineFallbackPitch: 1.0
    });
    options.push({
      id: 'preset-1',
      label: '여성 밝은 톤',
      detail: `${shortenVoiceName(f1.name, 2)} · 오프라인`,
      voice: f1,
      pitch: f1 === f0 ? 1.15 : 1.0,
      lang: f1.lang || 'ko-KR',
      offlineReady: true,
      offlineFallbackVoice: f1,
      offlineFallbackPitch: f1 === f0 ? 1.15 : 1.0
    });
    options.push({
      id: 'preset-2',
      label: `남성 · ${shortenVoiceName(m0.name, 3)}`,
      detail: '온라인 · 오프라인 자동 대체',
      voice: m0,
      pitch: 1.0,
      lang: m0.lang || 'ko-KR',
      offlineReady: true,
      offlineFallbackVoice,
      offlineFallbackPitch: 0.62
    });
    if (m1) {
      options.push({
        id: 'preset-3',
        label: `남성 · ${shortenVoiceName(m1.name, 4)}`,
        detail: '온라인 · 오프라인 자동 대체',
        voice: m1,
        pitch: 1.0,
        lang: m1.lang || 'ko-KR',
        offlineReady: true,
        offlineFallbackVoice,
        offlineFallbackPitch: 0.72
      });
    }
    options.push({
      id: `preset-${options.length}`,
      label: '남성 저음 (오프라인)',
      detail: `${shortenVoiceName(f0.name, 1)} · 남성 저음 톤`,
      voice: f0,
      pitch: 0.62,
      lang: f0.lang || 'ko-KR',
      offlineReady: true,
      offlineFallbackVoice: f0,
      offlineFallbackPitch: 0.62
    });
    return options.slice(0, 5);
  }

  if (localKo.length > 0) {
    const v0 = localKo[0];
    const v1 = localKo[1] || v0;
    const baseName0 = shortenVoiceName(v0.name, 1);
    const baseName1 = shortenVoiceName(v1.name, 2);
    return [
      {
        id: 'preset-0',
        label: '여성 기본',
        detail: `${baseName0} · 표준 톤`,
        voice: v0,
        pitch: 1.0,
        lang: v0.lang || 'ko-KR',
        offlineReady: true,
        offlineFallbackVoice: v0,
        offlineFallbackPitch: 1.0
      },
      {
        id: 'preset-1',
        label: '여성 밝은 톤',
        detail: `${baseName1} · 밝은 톤`,
        voice: v1,
        pitch: v1 === v0 ? 1.15 : 1.0,
        lang: v1.lang || 'ko-KR',
        offlineReady: true,
        offlineFallbackVoice: v1,
        offlineFallbackPitch: v1 === v0 ? 1.15 : 1.0
      },
      {
        id: 'preset-2',
        label: '남성 목소리',
        detail: `${baseName0} · 남성 저음`,
        voice: v0,
        pitch: 0.62,
        lang: v0.lang || 'ko-KR',
        offlineReady: true,
        offlineFallbackVoice: v0,
        offlineFallbackPitch: 0.62
      },
      {
        id: 'preset-3',
        label: '남성 차분한 톤',
        detail: `${baseName1} · 남성 중저음`,
        voice: v1,
        pitch: 0.74,
        lang: v1.lang || 'ko-KR',
        offlineReady: true,
        offlineFallbackVoice: v1,
        offlineFallbackPitch: 0.74
      }
    ];
  }

  const fallbackPresets = [
    { id: 'preset-0', label: '여성 기본', pitch: 1.0, tone: '표준 톤' },
    { id: 'preset-1', label: '여성 밝은 톤', pitch: 1.15, tone: '밝은 톤' },
    { id: 'preset-2', label: '남성 목소리', pitch: 0.62, tone: '남성 저음' },
    { id: 'preset-3', label: '남성 차분한 톤', pitch: 0.74, tone: '남성 중저음' }
  ];
  return fallbackPresets.map((p) => ({
    id: p.id,
    label: p.label,
    detail: offlineFallbackVoice
      ? `${shortenVoiceName(offlineFallbackVoice.name, 1)} · ${p.tone}`
      : `기기 기본 음성 · ${p.tone}`,
    voice: offlineFallbackVoice,
    pitch: p.pitch,
    lang: 'ko-KR',
    offlineReady: true,
    offlineFallbackVoice,
    offlineFallbackPitch: p.pitch
  }));
}

function dedupeVoices(voices) {
  const seen = new Set();
  const out = [];
  for (const v of voices) {
    const key = v.voiceURI || `${v.name}|${v.lang}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(v);
    }
  }
  return out;
}

function shortenVoiceName(name, fallbackIdx) {
  if (!name || typeof name !== 'string') return `목소리 ${fallbackIdx}`;
  return (
    name
      .replace(/^Microsoft\s+/i, '')
      .replace(/^Google\s+/i, '')
      .replace(/\s+Online\s*\(Natural\)/i, '')
      .replace(/\s+-\s+Korean.*$/i, '')
      .replace(/\s*\(Korea.*\)$/i, '')
      .trim() || `목소리 ${fallbackIdx}`
  );
}

/**
 * Normalizes and clamps A-B section repeat bounds for a document of `totalSegments`.
 */
export function clampRepeatRange(start, end, totalSegments) {
  if (!totalSegments || totalSegments <= 0) {
    return { start: 0, end: 0 };
  }
  const maxIdx = totalSegments - 1;
  const s = Math.max(0, Math.min(maxIdx, Number.isInteger(start) ? start : 0));
  const e = Math.max(0, Math.min(maxIdx, Number.isInteger(end) ? end : maxIdx));
  return s <= e ? { start: s, end: e } : { start: e, end: s };
}

/**
 * Pure state transition for advancing after a segment finishes speaking.
 */
export function getNextSegmentIndex(state) {
  const { currentIndex, totalSegments, repeatMode } = state;
  if (!totalSegments || totalSegments <= 0) {
    return { nextIndex: null, looped: false };
  }

  if (repeatMode === 'section') {
    const { start, end } = clampRepeatRange(state.repeatStart, state.repeatEnd, totalSegments);
    if (currentIndex < start || currentIndex >= end) {
      return { nextIndex: start, looped: currentIndex >= end };
    }
    return { nextIndex: currentIndex + 1, looped: false };
  }

  if (currentIndex + 1 < totalSegments) {
    return { nextIndex: currentIndex + 1, looped: false };
  }

  if (repeatMode === 'all') {
    return { nextIndex: 0, looped: true };
  }

  return { nextIndex: null, looped: false };
}

/**
 * Default browser fetcher for POST /api/tts.
 */
async function defaultFetchAudio(text, voiceId, signal) {
  const res = await globalThis.fetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voiceId }),
    signal
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `오디오 생성 실패 (HTTP ${res.status})`);
  }
  const mimeType = res.headers.get('content-type') || 'audio/mpeg';
  const data = await res.arrayBuffer();
  return { data, mimeType };
}

/**
 * Hybrid Audio-Cache + Web Speech offline TTS player.
 * Prioritizes generated MP3/WAV audio cached in IndexedDB for consistent Chrome/tablet male & female voices,
 * and falls back gracefully to Web Speech API if server TTS is not configured or uncached offline.
 */
export class TtsPlayer {
  constructor(options = {}) {
    this.synth = options.speechSynthesis || globalThis.speechSynthesis || null;
    this.UtteranceCtor = options.SpeechSynthesisUtterance || globalThis.SpeechSynthesisUtterance || null;
    this.AudioCtor = options.AudioCtor || globalThis.Audio || null;
    this.createObjectURL = options.createObjectURL || globalThis.URL?.createObjectURL?.bind(globalThis.URL) || null;
    this.revokeObjectURL = options.revokeObjectURL || globalThis.URL?.revokeObjectURL?.bind(globalThis.URL) || null;
    this.audioCache = options.audioCache || null;
    this.fetchAudioImpl = options.fetchAudioImpl || defaultFetchAudio;
    this.isOnlineFn = options.isOnlineFn || (() => globalThis.navigator?.onLine !== false);
    this.onStateChange = options.onStateChange || (() => {});
    this.onCacheUpdated = options.onCacheUpdated || (() => {});

    this.docId = null;
    this.segments = [];
    this.currentIndex = 0;
    this.isPlaying = false;
    this.isLoadingAudio = false;
    this.playbackEngine = 'speech'; // 'audio-cache' | 'audio-live' | 'speech'
    this.notice = null;
    this.rate = 1.0;
    this.repeatMode = 'none';
    this.repeatStart = 0;
    this.repeatEnd = 0;

    this.serverAudioConfigured = false;
    this.serverAudioProvider = null;
    this.hasOfflineCachedAudio = false;
    this.serverVoiceOptions = SERVER_AUDIO_VOICES.map((v) => ({ ...v }));
    this.speechVoiceOptions = buildVoiceOptions([]);
    this.voiceOptions = this.speechVoiceOptions;
    this.voiceId = this.voiceOptions[0].id;

    this._speakToken = 0;
    this._audioEl = null;
    this._audioObjectUrl = null;
    this._inFlightPrefetch = new Set();

    this.refreshVoices();
  }

  isSupported() {
    return Boolean((this.AudioCtor && (this.serverAudioConfigured || this.hasOfflineCachedAudio)) || (this.synth && this.UtteranceCtor));
  }

  isAudioModeActive() {
    return Boolean(this.AudioCtor && (this.serverAudioConfigured || this.hasOfflineCachedAudio));
  }

  /**
   * Configures server-generated audio mode from /api/tts/status and/or existing offline IndexedDB cache.
   */
  configureServerAudio({ configured = false, provider = null, voices = null, hasCachedAudio = false } = {}) {
    this.serverAudioConfigured = Boolean(configured);
    this.serverAudioProvider = provider || null;
    this.hasOfflineCachedAudio = Boolean(hasCachedAudio);

    if (Array.isArray(voices) && voices.length >= 3) {
      this.serverVoiceOptions = voices.slice(0, 5).map((v) => ({
        ...v,
        offlineReady: true,
        isServerAudio: true
      }));
    }

    this._syncVoiceOptions();
    this._emit();
  }

  refreshVoices() {
    const rawVoices = this.synth && typeof this.synth.getVoices === 'function' ? this.synth.getVoices() : [];
    this.speechVoiceOptions = buildVoiceOptions(rawVoices);
    this._syncVoiceOptions();
    this._emit();
    return this.voiceOptions;
  }

  _syncVoiceOptions() {
    if (this.isAudioModeActive()) {
      this.voiceOptions = this.serverVoiceOptions;
    } else {
      this.voiceOptions = this.speechVoiceOptions;
    }
    if (!this.voiceOptions.some((v) => v.id === this.voiceId)) {
      this.voiceId = this.voiceOptions[0].id;
    }
  }

  getActiveVoiceOption() {
    return this.voiceOptions.find((v) => v.id === this.voiceId) || this.voiceOptions[0];
  }

  loadDocument(segments, opts = {}) {
    this.stop();
    this.docId = opts.docId || null;
    this.segments = Array.isArray(segments) ? segments : [];
    const maxIdx = Math.max(0, this.segments.length - 1);
    const range = clampRepeatRange(
      opts.repeatStart ?? 0,
      opts.repeatEnd ?? maxIdx,
      this.segments.length
    );
    this.repeatStart = range.start;
    this.repeatEnd = range.end;
    this.currentIndex = Math.max(0, Math.min(maxIdx, opts.startIndex ?? 0));
    this._emit();
  }

  setVoice(voiceId) {
    if (!this.voiceOptions.some((v) => v.id === voiceId)) return;
    this.voiceId = voiceId;
    if (this.isPlaying) {
      this._speakCurrent();
    } else {
      this._emit();
    }
  }

  setRate(rate) {
    if (!SPEED_OPTIONS.some((s) => s.value === rate)) return;
    this.rate = rate;
    if (this.isPlaying) {
      // For HTMLAudioElement, change speed smoothly mid-sentence without restarting!
      if (this._audioEl) {
        this._audioEl.playbackRate = rate;
        this._emit();
      } else {
        this._speakCurrent();
      }
    } else {
      this._emit();
    }
  }

  setRepeatMode(mode) {
    if (!['none', 'all', 'section'].includes(mode)) return;
    this.repeatMode = mode;
    if (this.isPlaying && mode === 'section') {
      const { start, end } = clampRepeatRange(this.repeatStart, this.repeatEnd, this.segments.length);
      if (this.currentIndex < start || this.currentIndex > end) {
        this.currentIndex = start;
        this._speakCurrent();
        return;
      }
    }
    this._emit();
  }

  setRepeatRange(start, end) {
    const range = clampRepeatRange(start, end, this.segments.length);
    this.repeatStart = range.start;
    this.repeatEnd = range.end;
    if (this.isPlaying && this.repeatMode === 'section') {
      if (this.currentIndex < this.repeatStart || this.currentIndex > this.repeatEnd) {
        this.currentIndex = this.repeatStart;
        this._speakCurrent();
        return;
      }
    }
    this._emit();
  }

  play(fromIndex = null) {
    if (!this.isSupported() || this.segments.length === 0) return false;

    if (typeof fromIndex === 'number' && Number.isInteger(fromIndex)) {
      this.currentIndex = Math.max(0, Math.min(this.segments.length - 1, fromIndex));
    } else if (this.repeatMode === 'section') {
      const { start, end } = clampRepeatRange(this.repeatStart, this.repeatEnd, this.segments.length);
      if (this.currentIndex < start || this.currentIndex > end) {
        this.currentIndex = start;
      }
    }

    this.isPlaying = true;
    this.notice = null;
    this._speakCurrent();
    return true;
  }

  pause() {
    this._speakToken += 1;
    this.isPlaying = false;
    this.isLoadingAudio = false;
    this._stopActivePlayback();
    this._emit();
  }

  stop() {
    this._speakToken += 1;
    this.isPlaying = false;
    this.isLoadingAudio = false;
    this._stopActivePlayback();
    if (this.repeatMode === 'section') {
      this.currentIndex = this.repeatStart;
    } else {
      this.currentIndex = 0;
    }
    this._emit();
  }

  prev() {
    if (this.segments.length === 0) return;
    const minIdx = this.repeatMode === 'section' ? this.repeatStart : 0;
    this.currentIndex = Math.max(minIdx, this.currentIndex - 1);
    if (this.isPlaying) {
      this._speakCurrent();
    } else {
      this._emit();
    }
  }

  next() {
    if (this.segments.length === 0) return;
    const maxIdx = this.repeatMode === 'section' ? this.repeatEnd : this.segments.length - 1;
    this.currentIndex = Math.min(maxIdx, this.currentIndex + 1);
    if (this.isPlaying) {
      this._speakCurrent();
    } else {
      this._emit();
    }
  }

  _stopActivePlayback() {
    if (this._audioEl) {
      try {
        this._audioEl.onended = null;
        this._audioEl.onerror = null;
        this._audioEl.pause();
        this._audioEl.src = '';
      } catch {
        // Ignore cleanup errors
      }
      this._audioEl = null;
    }
    if (this._audioObjectUrl && this.revokeObjectURL) {
      try {
        this.revokeObjectURL(this._audioObjectUrl);
      } catch {
        // Ignore revoke errors
      }
      this._audioObjectUrl = null;
    }
    if (this.synth) {
      this.synth.cancel();
    }
  }

  _advanceNextSpeakableIndex() {
    let speakableText = '';
    const maxSkips = this.segments.length;
    for (let step = 0; step < maxSkips; step += 1) {
      speakableText = sanitizeTextForSpeech(this.segments[this.currentIndex]);
      if (speakableText) return speakableText;

      const { nextIndex } = getNextSegmentIndex({
        currentIndex: this.currentIndex,
        totalSegments: this.segments.length,
        repeatMode: this.repeatMode,
        repeatStart: this.repeatStart,
        repeatEnd: this.repeatEnd
      });
      if (nextIndex === null) {
        return '';
      }
      this.currentIndex = nextIndex;
    }
    return '';
  }

  _onSegmentFinished(token) {
    if (token !== this._speakToken || !this.isPlaying) return;
    const { nextIndex } = getNextSegmentIndex({
      currentIndex: this.currentIndex,
      totalSegments: this.segments.length,
      repeatMode: this.repeatMode,
      repeatStart: this.repeatStart,
      repeatEnd: this.repeatEnd
    });
    if (nextIndex === null) {
      this.isPlaying = false;
      this.isLoadingAudio = false;
      this._stopActivePlayback();
      this._emit();
      return;
    }
    this.currentIndex = nextIndex;
    this._speakCurrent();
  }

  async _speakCurrent() {
    if (!this.isSupported() || this.segments.length === 0) return;

    const speakableText = this._advanceNextSpeakableIndex();
    if (!speakableText) {
      this.isPlaying = false;
      this.isLoadingAudio = false;
      this._stopActivePlayback();
      this._emit();
      return;
    }

    const token = ++this._speakToken;
    this._stopActivePlayback();

    const voiceOpt = this.getActiveVoiceOption();

    // Path A: Audio-cache / Server-generated MP3/WAV mode
    if (this.AudioCtor && voiceOpt?.isServerAudio) {
      const cacheKey = this.audioCache
        ? this.audioCache.buildKey(voiceOpt.id, speakableText)
        : buildAudioCacheKey(voiceOpt.id, speakableText);

      // 1. Try IndexedDB offline cache first (works 100% offline!)
      let cached = null;
      if (this.audioCache) {
        cached = await this.audioCache.get(cacheKey);
        if (token !== this._speakToken || !this.isPlaying) return;
      }

      if (cached && cached.data) {
        this.isLoadingAudio = false;
        this.playbackEngine = 'audio-cache';
        this.notice = null;
        this._playAudioBuffer(cached.data, cached.mimeType || 'audio/mpeg', token);
        this._prefetchUpcoming(voiceOpt.id);
        return;
      }

      // 2. If online and server TTS configured, generate MP3/WAV and save to IndexedDB!
      if (this.serverAudioConfigured && this.isOnlineFn()) {
        this.isLoadingAudio = true;
        this.notice = null;
        this._emit();
        try {
          const { data, mimeType } = await this.fetchAudioImpl(speakableText, voiceOpt.id);
          if (token !== this._speakToken || !this.isPlaying) return;

          if (this.audioCache) {
            await this.audioCache.put({
              key: cacheKey,
              docId: this.docId,
              voiceId: voiceOpt.id,
              mimeType,
              data
            });
            this.hasOfflineCachedAudio = true;
            this.onCacheUpdated();
          }

          this.isLoadingAudio = false;
          this.playbackEngine = 'audio-live';
          this._playAudioBuffer(data, mimeType, token);
          this._prefetchUpcoming(voiceOpt.id);
          return;
        } catch (err) {
          if (token !== this._speakToken || !this.isPlaying) return;
          this.isLoadingAudio = false;
          // Fall through to Web Speech API fallback if available
          if (this.synth && this.UtteranceCtor) {
            this.notice = `오디오 생성 실패(${err.message})로 기기 기본 음성으로 대체 재생합니다.`;
            this._speakWithWebSpeech(speakableText, token, voiceOpt.gender === 'male');
            return;
          }
          this.isPlaying = false;
          this._emit(err.message || 'audio-fetch-error');
          return;
        }
      }

      // 3. Offline without cached audio for this voice -> graceful fallback to Web Speech API
      if (this.synth && this.UtteranceCtor) {
        this.isLoadingAudio = false;
        this.notice = '이 목소리의 오프라인 오디오가 아직 저장되지 않아 기기 기본 음성으로 재생합니다.';
        this._speakWithWebSpeech(speakableText, token, voiceOpt.gender === 'male');
        return;
      }

      this.isPlaying = false;
      this.isLoadingAudio = false;
      this._emit('오프라인 재생용 오디오가 저장되어 있지 않습니다. 온라인에서 오프라인 음성을 먼저 저장해 주세요.');
      return;
    }

    // Path B: Web Speech API mode
    this._speakWithWebSpeech(speakableText, token, false);
  }

  _playAudioBuffer(arrayBuffer, mimeType, token) {
    const audio = new this.AudioCtor();
    this._audioEl = audio;

    if (typeof Blob !== 'undefined' && this.createObjectURL) {
      const blob = new Blob([arrayBuffer], { type: mimeType || 'audio/mpeg' });
      const objUrl = this.createObjectURL(blob);
      this._audioObjectUrl = objUrl;
      audio.src = objUrl;
    } else {
      audio.src = 'memory://audio';
    }

    audio.preservesPitch = true;
    audio.playbackRate = this.rate;

    audio.onended = () => {
      this._onSegmentFinished(token);
    };

    audio.onerror = () => {
      if (token !== this._speakToken) return;
      this.isPlaying = false;
      this._stopActivePlayback();
      this._emit('오디오 파일 재생 중 오류가 발생했습니다.');
    };

    this._emit();
    const playPromise = audio.play?.();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err) => {
        if (token !== this._speakToken) return;
        this.isPlaying = false;
        this._stopActivePlayback();
        this._emit(err?.message || '오디오 자동 재생이 차단되었습니다. 재생 버튼을 다시 눌러 주세요.');
      });
    }
  }

  async _prefetchUpcoming(voiceId) {
    if (!this.serverAudioConfigured || !this.isOnlineFn() || !this.audioCache) return;

    let idx = this.currentIndex;
    for (let lookahead = 0; lookahead < 2; lookahead += 1) {
      const { nextIndex } = getNextSegmentIndex({
        currentIndex: idx,
        totalSegments: this.segments.length,
        repeatMode: this.repeatMode,
        repeatStart: this.repeatStart,
        repeatEnd: this.repeatEnd
      });
      if (nextIndex === null) break;
      idx = nextIndex;

      const text = sanitizeTextForSpeech(this.segments[idx]);
      if (!text) continue;

      const key = this.audioCache.buildKey(voiceId, text);
      if (this._inFlightPrefetch.has(key)) continue;

      const existing = await this.audioCache.get(key);
      if (existing) continue;

      this._inFlightPrefetch.add(key);
      this.fetchAudioImpl(text, voiceId)
        .then(async ({ data, mimeType }) => {
          await this.audioCache.put({
            key,
            docId: this.docId,
            voiceId,
            mimeType,
            data
          });
          this.hasOfflineCachedAudio = true;
          this.onCacheUpdated();
        })
        .catch(() => {
          // Prefetch is best-effort
        })
        .finally(() => {
          this._inFlightPrefetch.delete(key);
        });
    }
  }

  /**
   * Pre-generates and stores MP3/WAV audio in IndexedDB for offline playback across selected voice(s).
   */
  async pregenerateDocumentAudio(segments, voiceIds, { docId = null, onProgress = null, signal = null } = {}) {
    if (!this.serverAudioConfigured) {
      throw new Error('오디오 생성 API 키가 서버에 설정되지 않았습니다.');
    }
    if (!this.isOnlineFn()) {
      throw new Error('오프라인 상태에서는 오디오를 생성할 수 없습니다. 온라인에서 저장해 주세요.');
    }
    if (!this.audioCache) {
      throw new Error('오프라인 저장소(IndexedDB)를 사용할 수 없습니다.');
    }

    const tasks = [];
    const seenKeys = new Set();
    for (const voiceId of voiceIds) {
      for (const seg of segments) {
        const text = sanitizeTextForSpeech(seg);
        if (!text) continue;
        const key = this.audioCache.buildKey(voiceId, text);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        tasks.push({ key, voiceId, text });
      }
    }

    const total = tasks.length;
    let completed = 0;
    let skipped = 0;
    let generated = 0;

    onProgress?.({ completed, total, skipped, generated });

    for (const task of tasks) {
      if (signal?.aborted) {
        throw Object.assign(new Error('오프라인 음성 저장이 취소되었습니다.'), { name: 'AbortError' });
      }

      const existing = await this.audioCache.get(task.key);
      if (existing) {
        skipped += 1;
        completed += 1;
        onProgress?.({ completed, total, skipped, generated });
        continue;
      }

      const { data, mimeType } = await this.fetchAudioImpl(task.text, task.voiceId, signal);
      await this.audioCache.put({
        key: task.key,
        docId,
        voiceId: task.voiceId,
        mimeType,
        data
      });
      this.hasOfflineCachedAudio = true;
      generated += 1;
      completed += 1;
      onProgress?.({ completed, total, skipped, generated });
    }

    this.onCacheUpdated();
    return { completed, total, skipped, generated };
  }

  _resolveSpeechFallbackVoice(preferMale = false) {
    const active = this.getActiveVoiceOption();
    if (!active?.isServerAudio) {
      const isOffline = !this.isOnlineFn();
      if (isOffline && active.voice && active.voice.localService === false && active.offlineFallbackVoice) {
        return {
          voice: active.offlineFallbackVoice,
          pitch: active.offlineFallbackPitch ?? 1.0,
          lang: active.offlineFallbackVoice.lang || active.lang || 'ko-KR',
          usedFallback: true
        };
      }
      return {
        voice: active.voice || null,
        pitch: active.pitch ?? 1.0,
        lang: active.lang || 'ko-KR',
        usedFallback: false
      };
    }

    const fallbackOpt = preferMale
      ? this.speechVoiceOptions.find((v) => v.label.includes('남성')) || this.speechVoiceOptions[0]
      : this.speechVoiceOptions[0];
    const isOffline = !this.isOnlineFn();
    if (isOffline && fallbackOpt.voice?.localService === false && fallbackOpt.offlineFallbackVoice) {
      return {
        voice: fallbackOpt.offlineFallbackVoice,
        pitch: fallbackOpt.offlineFallbackPitch ?? (preferMale ? 0.62 : 1.0),
        lang: fallbackOpt.offlineFallbackVoice.lang || 'ko-KR',
        usedFallback: true
      };
    }
    return {
      voice: fallbackOpt.voice || null,
      pitch: fallbackOpt.pitch ?? (preferMale ? 0.62 : 1.0),
      lang: fallbackOpt.lang || 'ko-KR',
      usedFallback: false
    };
  }

  _speakWithWebSpeech(speakableText, token, preferMale = false, forceOfflineFallback = false) {
    if (!this.synth || !this.UtteranceCtor) {
      this.isPlaying = false;
      this._emit('음성 합성을 지원하지 않는 브라우저입니다.');
      return;
    }

    this.playbackEngine = 'speech';
    this.synth.cancel();

    const utterance = new this.UtteranceCtor(speakableText);
    const resolved = forceOfflineFallback
      ? {
          voice: this.speechVoiceOptions[0]?.offlineFallbackVoice || this.speechVoiceOptions[0]?.voice || null,
          pitch: preferMale ? 0.62 : 1.0,
          lang: 'ko-KR',
          usedFallback: true
        }
      : this._resolveSpeechFallbackVoice(preferMale);

    utterance.lang = resolved.lang;
    if (resolved.voice) {
      utterance.voice = resolved.voice;
    }
    utterance.rate = this.rate;
    utterance.pitch = resolved.pitch;

    utterance.onend = () => {
      this._onSegmentFinished(token);
    };

    utterance.onerror = (event) => {
      if (token !== this._speakToken) return;
      if (event && (event.error === 'interrupted' || event.error === 'canceled')) {
        return;
      }
      if (!resolved.usedFallback) {
        this._speakWithWebSpeech(speakableText, token, preferMale, true);
        return;
      }
      this.isPlaying = false;
      this._emit(event?.error || 'tts-error');
    };

    this._emit();
    this.synth.speak(utterance);
  }

  getSnapshot() {
    return {
      supported: this.isSupported(),
      isPlaying: this.isPlaying,
      isLoadingAudio: this.isLoadingAudio,
      playbackEngine: this.playbackEngine,
      serverAudioConfigured: this.serverAudioConfigured,
      serverAudioProvider: this.serverAudioProvider,
      audioModeActive: this.isAudioModeActive(),
      notice: this.notice,
      currentIndex: this.currentIndex,
      totalSegments: this.segments.length,
      voiceId: this.voiceId,
      voiceOptions: this.voiceOptions,
      rate: this.rate,
      repeatMode: this.repeatMode,
      repeatStart: this.repeatStart,
      repeatEnd: this.repeatEnd
    };
  }

  _emit(error = null) {
    this.onStateChange(this.getSnapshot(), error);
  }
}
