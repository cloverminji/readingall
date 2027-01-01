/**
 * Server-side TTS audio generation supporting official REST APIs with zero extra dependencies:
 * - Google Cloud Text-to-Speech (GOOGLE_TTS_API_KEY) — recommended (1M neural chars/mo free, fast MP3)
 * - Gemini TTS via Google AI Studio (GEMINI_API_KEY) — free tier WAV
 * - OpenAI TTS (OPENAI_API_KEY) — MP3
 *
 * Exposes 4 consistent Korean voices (2 female, 2 male) across Chrome, Edge, and tablets.
 */

export const AUDIO_VOICES = Object.freeze([
  {
    id: 'voice-female-1',
    label: '여성 기본',
    gender: 'female',
    detail: '표준 여성 · 오디오 저장',
    google: { languageCode: 'ko-KR', name: 'ko-KR-Neural2-A' },
    openai: 'nova',
    gemini: 'Kore'
  },
  {
    id: 'voice-female-2',
    label: '여성 밝은 톤',
    gender: 'female',
    detail: '밝은 여성 · 오디오 저장',
    google: { languageCode: 'ko-KR', name: 'ko-KR-Neural2-B' },
    openai: 'shimmer',
    gemini: 'Aoede'
  },
  {
    id: 'voice-male-1',
    label: '남성 기본',
    gender: 'male',
    detail: '표준 남성 · 오디오 저장',
    google: { languageCode: 'ko-KR', name: 'ko-KR-Neural2-C' },
    openai: 'onyx',
    gemini: 'Charon'
  },
  {
    id: 'voice-male-2',
    label: '남성 차분한 톤',
    gender: 'male',
    detail: '차분한 남성 · 오디오 저장',
    google: { languageCode: 'ko-KR', name: 'ko-KR-Wavenet-D' },
    openai: 'echo',
    gemini: 'Puck'
  }
]);

const MAX_TTS_TEXT_LENGTH = 1000;

export class TtsError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = 'TtsError';
    this.code = code;
    this.status = status;
  }
}

export function getPublicVoiceList() {
  return AUDIO_VOICES.map(({ id, label, gender, detail }) => ({ id, label, gender, detail }));
}

export function findAudioVoice(voiceId) {
  return AUDIO_VOICES.find((v) => v.id === voiceId) || null;
}

/**
 * Resolves the active TTS provider and API key from environment variables.
 * Priority: explicit TTS_PROVIDER, then GOOGLE_TTS_API_KEY -> GEMINI_API_KEY -> OPENAI_API_KEY.
 */
export function resolveTtsProvider(env = process.env) {
  const preferred = (env.TTS_PROVIDER || '').trim().toLowerCase();
  const googleKey = (env.GOOGLE_TTS_API_KEY || '').trim();
  const geminiKey = (env.GEMINI_API_KEY || '').trim();
  const openaiKey = (env.OPENAI_API_KEY || '').trim();

  if (preferred === 'google' && googleKey) return { provider: 'google', apiKey: googleKey };
  if (preferred === 'gemini' && geminiKey) return { provider: 'gemini', apiKey: geminiKey };
  if (preferred === 'openai' && openaiKey) return { provider: 'openai', apiKey: openaiKey };

  if (googleKey) return { provider: 'google', apiKey: googleKey };
  if (geminiKey) return { provider: 'gemini', apiKey: geminiKey };
  if (openaiKey) return { provider: 'openai', apiKey: openaiKey };

  return { provider: null, apiKey: null };
}

export function getTtsStatus(env = process.env) {
  const { provider } = resolveTtsProvider(env);
  return {
    configured: Boolean(provider),
    provider,
    voices: getPublicVoiceList()
  };
}

/**
 * Wraps raw 16-bit signed little-endian mono PCM audio in a 44-byte RIFF WAV header.
 */
export function pcmToWav(pcmBuffer, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new TtsError('음성 생성 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.', 'TTS_TIMEOUT', 504);
    }
    throw new TtsError('음성 생성 서버에 연결할 수 없습니다.', 'TTS_NETWORK', 502);
  } finally {
    clearTimeout(timer);
  }
}

async function synthesizeGoogle(text, voice, apiKey, fetchImpl, timeoutMs) {
  const endpoint = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(apiKey)}`;
  const res = await fetchWithTimeout(
    fetchImpl,
    endpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { text },
        voice: voice.google,
        audioConfig: { audioEncoding: 'MP3' }
      })
    },
    timeoutMs
  );

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Google TTS 오류 (HTTP ${res.status})`;
    throw new TtsError(msg, 'TTS_UPSTREAM', res.status === 401 || res.status === 403 ? 502 : 502);
  }
  if (!data?.audioContent) {
    throw new TtsError('Google TTS에서 오디오 데이터를 받지 못했습니다.', 'TTS_EMPTY', 502);
  }

  return {
    audioBuffer: Buffer.from(data.audioContent, 'base64'),
    mimeType: 'audio/mpeg',
    provider: 'google'
  };
}

async function synthesizeOpenAI(text, voice, apiKey, fetchImpl, timeoutMs) {
  const res = await fetchWithTimeout(
    fetchImpl,
    'https://api.openai.com/v1/audio/speech',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'tts-1',
        voice: voice.openai,
        input: text,
        response_format: 'mp3'
      })
    },
    timeoutMs
  );

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg = errBody?.error?.message || `OpenAI TTS 오류 (HTTP ${res.status})`;
    throw new TtsError(msg, 'TTS_UPSTREAM', 502);
  }

  const arrayBuf = await res.arrayBuffer();
  const audioBuffer = Buffer.from(arrayBuf);
  if (audioBuffer.length === 0) {
    throw new TtsError('OpenAI TTS에서 오디오 데이터를 받지 못했습니다.', 'TTS_EMPTY', 502);
  }

  return {
    audioBuffer,
    mimeType: 'audio/mpeg',
    provider: 'openai'
  };
}

async function synthesizeGemini(text, voice, apiKey, fetchImpl, timeoutMs) {
  const model = 'gemini-2.5-flash-preview-tts';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetchWithTimeout(
    fetchImpl,
    endpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [{ text: `다음 한국어 문장을 자연스럽고 또렷하게 그대로 읽어주세요:\n${text}` }]
          }
        ],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: voice.gemini
              }
            }
          }
        }
      })
    },
    timeoutMs
  );

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Gemini TTS 오류 (HTTP ${res.status})`;
    throw new TtsError(msg, 'TTS_UPSTREAM', 502);
  }

  const inlineData = data?.candidates?.[0]?.content?.parts?.find((p) => p?.inlineData?.data)?.inlineData;
  if (!inlineData?.data) {
    throw new TtsError('Gemini TTS에서 오디오 데이터를 받지 못했습니다.', 'TTS_EMPTY', 502);
  }

  const rawBuf = Buffer.from(inlineData.data, 'base64');
  const rawMime = (inlineData.mimeType || '').toLowerCase();
  if (rawMime.includes('pcm') || rawMime.includes('l16')) {
    const rateMatch = rawMime.match(/rate=(\d+)/);
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    return {
      audioBuffer: pcmToWav(rawBuf, sampleRate),
      mimeType: 'audio/wav',
      provider: 'gemini'
    };
  }

  return {
    audioBuffer: rawBuf,
    mimeType: inlineData.mimeType || 'audio/wav',
    provider: 'gemini'
  };
}

/**
 * Generates Korean speech audio (MP3 or WAV) for a single text segment and voiceId.
 */
export async function synthesizeSpeech(input, options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 25000;

  const text = typeof input?.text === 'string' ? input.text.trim() : '';
  if (!text) {
    throw new TtsError('음성으로 변환할 텍스트가 비어 있습니다.', 'EMPTY_TEXT', 400);
  }
  if (text.length > MAX_TTS_TEXT_LENGTH) {
    throw new TtsError(`한 번에 변환할 수 있는 문장 길이(${MAX_TTS_TEXT_LENGTH}자)를 초과했습니다.`, 'TEXT_TOO_LONG', 400);
  }

  const voice = findAudioVoice(input?.voiceId || AUDIO_VOICES[0].id);
  if (!voice) {
    throw new TtsError('지원하지 않는 목소리 ID입니다.', 'INVALID_VOICE', 400);
  }

  const { provider, apiKey } = resolveTtsProvider(env);
  if (!provider || !apiKey) {
    throw new TtsError(
      '오디오 생성 API 키가 설정되지 않았습니다. GOOGLE_TTS_API_KEY, GEMINI_API_KEY 또는 OPENAI_API_KEY 환경변수를 설정해 주세요.',
      'TTS_NOT_CONFIGURED',
      503
    );
  }

  if (provider === 'google') {
    return synthesizeGoogle(text, voice, apiKey, fetchImpl, timeoutMs);
  }
  if (provider === 'gemini') {
    return synthesizeGemini(text, voice, apiKey, fetchImpl, timeoutMs);
  }
  return synthesizeOpenAI(text, voice, apiKey, fetchImpl, timeoutMs);
}
