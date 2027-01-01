/**
 * Offline TTS playback engine built on the browser Web Speech API (speechSynthesis).
 * Implements PRD v1 P0:
 * - Voice selection: 3~5 voice options (including female & male voices, offline-capable)
 * - Playback speed selection: 3 speeds (0.8x, 1.0x, 1.25x)
 * - Section repeat (A-B) and full document repeat
 * - Skips reading English link/URL addresses aloud while preserving normal text
 */

export const SPEED_OPTIONS = Object.freeze([
  { value: 0.8, label: '0.8x', description: '느리게' },
  { value: 1.0, label: '1.0x', description: '보통' },
  { value: 1.25, label: '1.25x', description: '빠르게' }
]);

const MAX_SEGMENT_CHARS = 180;

const MALE_VOICE_PATTERN =
  /(injoon|hyunsu|bongjin|gookmin|minsu|jinho|seojun|minho|male|남성|남자|ko-kr-x-koc|ko-kr-x-kod)/i;

// Matches protocol URLs, mailto links, www.* links, and bare domain links (e.g. docs.google.com/..., youtu.be/...)
const PROTOCOL_OR_WWW_URL_REGEX =
  /(?:(?:https?|ftp):\/\/|mailto:|www\.)[^\s<>()[\]{}"'가-힣]+/gi;

const BARE_DOMAIN_URL_REGEX =
  /(?<![A-Za-z0-9@._-])(?:[a-zA-Z0-9-]+\.)+(?:com|net|org|kr|co\.kr|ac\.kr|go\.kr|or\.kr|io|me|be|ly|gg|ai|app|dev|edu|gov|tv|so|gl|to|info|biz|site|page|link|xyz)(?::\d{2,5})?(?:\/[^\s<>()[\]{}"'가-힣]*)?/gi;

/**
 * Strips link/URL addresses from text before passing it to speechSynthesis
 * so English URLs are not read aloud, while preserving normal Korean/English words.
 * @param {string} text
 * @returns {string}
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

  // If only punctuation/bullets remain after removing URLs, treat as non-speakable
  if (!/[0-9A-Za-z가-힣ㄱ-ㅎㅏ-ㅣ]/.test(cleaned)) {
    return '';
  }

  return cleaned;
}

/**
 * Splits document text into natural spoken segments (sentences/clauses)
 * so section repeat (A-B) is precise and mobile/tablet speechSynthesis stays reliable.
 * Keeps URLs intact inside a single segment so long URLs are never partially spoken.
 * @param {string} text
 * @returns {string[]}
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
  // Protect URLs from being split in half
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
 * Curates 3~5 voice options (always including female & male choices) from speechSynthesis voices.
 * Prefers offline local Korean voices; if an OS exposes an online Korean male voice (e.g. Edge InJoon/Hyunsu),
 * uses it online and automatically falls back to a low-pitch offline local voice when offline.
 * If only female local voice(s) exist, builds distinct female + low-pitch male offline presets.
 *
 * @param {Array<{ name: string, lang: string, voiceURI?: string, localService?: boolean }>} rawVoices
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

  // 1) Local Korean male + female voices available natively offline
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
    // Ensure at least 4 voices (within 3~5)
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

  // 2) Local Korean female voice(s) + online Korean male voice(s) (e.g., Windows Edge InJoon / Hyunsu)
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
      offlineFallbackVoice: offlineFallbackVoice,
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
        offlineFallbackVoice: offlineFallbackVoice,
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

  // 3) Only local Korean voice(s) without native male voice (e.g., Windows Chrome with Heami only)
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

  // 4) Online-only Korean voices (no local Korean voice reported)
  if (onlineKo.length > 0) {
    const f0 = onlineKo.find((v) => !isMaleVoice(v)) || onlineKo[0];
    const m0 = onlineMale[0] || f0;
    return [
      {
        id: 'preset-0',
        label: '여성 기본',
        detail: `${shortenVoiceName(f0.name, 1)} · 표준 톤`,
        voice: f0,
        pitch: 1.0,
        lang: f0.lang || 'ko-KR',
        offlineReady: false,
        offlineFallbackVoice,
        offlineFallbackPitch: 1.0
      },
      {
        id: 'preset-1',
        label: '여성 밝은 톤',
        detail: `${shortenVoiceName(f0.name, 1)} · 밝은 톤`,
        voice: f0,
        pitch: 1.15,
        lang: f0.lang || 'ko-KR',
        offlineReady: false,
        offlineFallbackVoice,
        offlineFallbackPitch: 1.15
      },
      {
        id: 'preset-2',
        label: onlineMale.length > 0 ? `남성 · ${shortenVoiceName(m0.name, 3)}` : '남성 목소리',
        detail: onlineMale.length > 0 ? `${m0.lang || 'ko-KR'} · 남성 음성` : `${shortenVoiceName(m0.name, 1)} · 남성 저음`,
        voice: m0,
        pitch: onlineMale.length > 0 ? 1.0 : 0.62,
        lang: m0.lang || 'ko-KR',
        offlineReady: false,
        offlineFallbackVoice,
        offlineFallbackPitch: 0.62
      },
      {
        id: 'preset-3',
        label: '남성 차분한 톤',
        detail: `${shortenVoiceName(m0.name, 1)} · 남성 중저음`,
        voice: m0,
        pitch: onlineMale.length > 0 ? 0.9 : 0.74,
        lang: m0.lang || 'ko-KR',
        offlineReady: false,
        offlineFallbackVoice,
        offlineFallbackPitch: 0.74
      }
    ];
  }

  // 5) Fallback when no Korean voice is reported yet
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
 * @param {{ currentIndex: number, totalSegments: number, repeatMode: 'none' | 'all' | 'section', repeatStart: number, repeatEnd: number }} state
 * @returns {{ nextIndex: number | null, looped: boolean }}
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
 * Stateful offline TTS player controller.
 * Accepts injectable speechSynthesis, UtteranceCtor, and isOnlineFn for automated tests.
 */
export class TtsPlayer {
  constructor(options = {}) {
    this.synth = options.speechSynthesis || globalThis.speechSynthesis || null;
    this.UtteranceCtor = options.SpeechSynthesisUtterance || globalThis.SpeechSynthesisUtterance || null;
    this.isOnlineFn = options.isOnlineFn || (() => globalThis.navigator?.onLine !== false);
    this.onStateChange = options.onStateChange || (() => {});

    this.segments = [];
    this.currentIndex = 0;
    this.isPlaying = false;
    this.rate = 1.0;
    this.repeatMode = 'none'; // 'none' | 'all' | 'section'
    this.repeatStart = 0;
    this.repeatEnd = 0;
    this.voiceOptions = buildVoiceOptions([]);
    this.voiceId = this.voiceOptions[0].id;
    this._speakToken = 0;

    this.refreshVoices();
  }

  isSupported() {
    return Boolean(this.synth && this.UtteranceCtor);
  }

  refreshVoices() {
    const rawVoices = this.synth && typeof this.synth.getVoices === 'function' ? this.synth.getVoices() : [];
    this.voiceOptions = buildVoiceOptions(rawVoices);
    if (!this.voiceOptions.some((v) => v.id === this.voiceId)) {
      this.voiceId = this.voiceOptions[0].id;
    }
    this._emit();
    return this.voiceOptions;
  }

  getActiveVoiceOption() {
    return this.voiceOptions.find((v) => v.id === this.voiceId) || this.voiceOptions[0];
  }

  loadDocument(segments, opts = {}) {
    this.stop();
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
      this._speakCurrent();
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
    this._speakCurrent();
    return true;
  }

  pause() {
    this._speakToken += 1;
    this.isPlaying = false;
    if (this.synth) {
      this.synth.cancel();
    }
    this._emit();
  }

  stop() {
    this._speakToken += 1;
    this.isPlaying = false;
    if (this.synth) {
      this.synth.cancel();
    }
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

  _resolveVoiceForPlayback(voiceOpt, forceOfflineFallback = false) {
    const isOffline = forceOfflineFallback || !this.isOnlineFn();
    if (isOffline && voiceOpt.voice && voiceOpt.voice.localService === false && voiceOpt.offlineFallbackVoice) {
      return {
        voice: voiceOpt.offlineFallbackVoice,
        pitch: voiceOpt.offlineFallbackPitch ?? 1.0,
        lang: voiceOpt.offlineFallbackVoice.lang || voiceOpt.lang || 'ko-KR',
        usedFallback: true
      };
    }
    return {
      voice: voiceOpt.voice || null,
      pitch: voiceOpt.pitch ?? 1.0,
      lang: voiceOpt.lang || 'ko-KR',
      usedFallback: false
    };
  }

  _speakCurrent(forceOfflineFallback = false) {
    if (!this.isSupported() || this.segments.length === 0) return;

    // Skip segments that contain only URLs/links and no readable text
    let speakableText = '';
    const maxSkips = this.segments.length;
    for (let step = 0; step < maxSkips; step += 1) {
      speakableText = sanitizeTextForSpeech(this.segments[this.currentIndex]);
      if (speakableText) break;

      const { nextIndex } = getNextSegmentIndex({
        currentIndex: this.currentIndex,
        totalSegments: this.segments.length,
        repeatMode: this.repeatMode,
        repeatStart: this.repeatStart,
        repeatEnd: this.repeatEnd
      });
      if (nextIndex === null) {
        this.isPlaying = false;
        this._emit();
        return;
      }
      this.currentIndex = nextIndex;
    }

    if (!speakableText) {
      this.isPlaying = false;
      this._emit();
      return;
    }

    const token = ++this._speakToken;
    this.synth.cancel();

    const utterance = new this.UtteranceCtor(speakableText);
    const voiceOpt = this.getActiveVoiceOption();
    const resolved = this._resolveVoiceForPlayback(voiceOpt, forceOfflineFallback);

    utterance.lang = resolved.lang;
    if (resolved.voice) {
      utterance.voice = resolved.voice;
    }
    utterance.rate = this.rate;
    utterance.pitch = resolved.pitch;

    utterance.onend = () => {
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
        this._emit();
        return;
      }
      this.currentIndex = nextIndex;
      this._speakCurrent();
    };

    utterance.onerror = (event) => {
      if (token !== this._speakToken) return;
      if (event && (event.error === 'interrupted' || event.error === 'canceled')) {
        return;
      }
      // If an online voice fails (e.g., network drop), fall back automatically to offline voice
      if (!resolved.usedFallback && voiceOpt.offlineFallbackVoice && voiceOpt.voice?.localService === false) {
        this._speakCurrent(true);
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
