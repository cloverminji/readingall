import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_VOICES,
  getTtsStatus,
  pcmToWav,
  synthesizeSpeech,
  TtsError
} from '../lib/tts.js';
import { createTtsHandler } from '../netlify/functions/tts.mjs';
import { createTtsStatusHandler } from '../netlify/functions/tts-status.mjs';
import { buildAudioCacheKey } from '../public/js/db.js';
import { TtsPlayer } from '../public/js/player.js';

class MockAudio {
  constructor() {
    this.src = '';
    this.playbackRate = 1.0;
    this.preservesPitch = true;
    this.onended = null;
    this.onerror = null;
    this.paused = false;
    MockAudio.instances.push(this);
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
}
MockAudio.instances = [];

function createMemoryAudioCache() {
  const map = new Map();
  return {
    map,
    buildKey: buildAudioCacheKey,
    async get(key) {
      return map.get(key) || null;
    },
    async put(entry) {
      map.set(entry.key, entry);
      return true;
    },
    async listKeys() {
      return new Set(map.keys());
    }
  };
}

test('lib/tts: resolves providers, generates Google MP3, OpenAI MP3, and Gemini WAV', async () => {
  assert.equal(AUDIO_VOICES.length, 4);
  assert.equal(getTtsStatus({}).configured, false);
  assert.equal(getTtsStatus({ GOOGLE_TTS_API_KEY: 'g-key' }).provider, 'google');
  assert.equal(getTtsStatus({ GEMINI_API_KEY: 'gem-key' }).provider, 'gemini');
  assert.equal(getTtsStatus({ OPENAI_API_KEY: 'oa-key' }).provider, 'openai');

  // Google Cloud TTS
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x01]);
  const googleRes = await synthesizeSpeech(
    { text: '안녕하세요.', voiceId: 'voice-male-1' },
    {
      env: { GOOGLE_TTS_API_KEY: 'test-g-key' },
      fetchImpl: async (url, init) => {
        assert.ok(url.includes('texttospeech.googleapis.com'));
        const body = JSON.parse(init.body);
        assert.equal(body.voice.name, 'ko-KR-Neural2-C');
        return {
          ok: true,
          status: 200,
          json: async () => ({ audioContent: fakeMp3.toString('base64') })
        };
      }
    }
  );
  assert.equal(googleRes.provider, 'google');
  assert.equal(googleRes.mimeType, 'audio/mpeg');
  assert.deepEqual(googleRes.audioBuffer, fakeMp3);

  // OpenAI TTS
  const openaiRes = await synthesizeSpeech(
    { text: '반갑습니다.', voiceId: 'voice-male-2' },
    {
      env: { OPENAI_API_KEY: 'test-oa-key' },
      fetchImpl: async (url, init) => {
        assert.ok(url.includes('api.openai.com/v1/audio/speech'));
        const body = JSON.parse(init.body);
        assert.equal(body.voice, 'echo');
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => fakeMp3.buffer.slice(fakeMp3.byteOffset, fakeMp3.byteOffset + fakeMp3.byteLength)
        };
      }
    }
  );
  assert.equal(openaiRes.provider, 'openai');
  assert.equal(openaiRes.mimeType, 'audio/mpeg');
  assert.equal(openaiRes.audioBuffer.length, fakeMp3.length);

  // Gemini TTS PCM -> WAV
  const pcm = Buffer.alloc(100, 1);
  const geminiRes = await synthesizeSpeech(
    { text: '테스트 문장입니다.', voiceId: 'voice-male-1' },
    {
      env: { GEMINI_API_KEY: 'test-gem-key' },
      fetchImpl: async (url) => {
        assert.ok(url.includes('gemini-2.5-flash-preview-tts'));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'audio/L16;codec=pcm;rate=24000',
                        data: pcm.toString('base64')
                      }
                    }
                  ]
                }
              }
            ]
          })
        };
      }
    }
  );
  assert.equal(geminiRes.provider, 'gemini');
  assert.equal(geminiRes.mimeType, 'audio/wav');
  assert.equal(geminiRes.audioBuffer.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(geminiRes.audioBuffer.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(geminiRes.audioBuffer.length, 44 + pcm.length);

  // Validation errors
  await assert.rejects(
    () => synthesizeSpeech({ text: '안녕', voiceId: 'voice-male-1' }, { env: {} }),
    (err) => err instanceof TtsError && err.code === 'TTS_NOT_CONFIGURED' && err.status === 503
  );
  await assert.rejects(
    () => synthesizeSpeech({ text: '안녕', voiceId: 'bad-id' }, { env: { GOOGLE_TTS_API_KEY: 'k' } }),
    (err) => err instanceof TtsError && err.code === 'INVALID_VOICE' && err.status === 400
  );

  // pcmToWav header size sanity
  assert.equal(pcmToWav(Buffer.alloc(10)).length, 54);
});

test('Netlify TTS & TTS status functions serve audio bytes and provider status', async () => {
  const statusRes = await createTtsStatusHandler({ env: { GOOGLE_TTS_API_KEY: 'k' } })();
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.configured, true);
  assert.equal(statusBody.provider, 'google');
  assert.equal(statusBody.voices.length, 4);

  const mp3Bytes = Buffer.from('ID3-mock-mp3');
  const ttsHandler = createTtsHandler({
    env: { GOOGLE_TTS_API_KEY: 'k' },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ audioContent: mp3Bytes.toString('base64') })
    })
  });
  const req = new Request('https://readingall.netlify.app/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '수업 시작합니다.', voiceId: 'voice-male-1' })
  });
  const res = await ttsHandler(req);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/mpeg');
  assert.equal(res.headers.get('x-tts-provider'), 'google');
  const outBuf = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(outBuf, mp3Bytes);
});

test('TtsPlayer pregenerates and plays cached audio offline with voice, speed, and repeat controls', async () => {
  MockAudio.instances = [];
  const audioCache = createMemoryAudioCache();
  let online = true;
  let fetchCalls = 0;

  const player = new TtsPlayer({
    AudioCtor: MockAudio,
    audioCache,
    isOnlineFn: () => online,
    fetchAudioImpl: async (text, voiceId) => {
      fetchCalls += 1;
      const bytes = new TextEncoder().encode(`${voiceId}:${text}`);
      return { data: bytes.buffer, mimeType: 'audio/mpeg' };
    }
  });

  player.configureServerAudio({ configured: true, provider: 'google' });
  const segments = [
    '첫 번째 문장입니다.',
    'https://docs.google.com/document/d/1234567890/edit',
    '두 번째 문장입니다.'
  ];
  player.loadDocument(segments, { docId: 'doc-1' });

  // Pre-generate female & male voices while online (URL-only segment skipped!)
  const progressEvents = [];
  const res = await player.pregenerateDocumentAudio(segments, ['voice-female-1', 'voice-male-1'], {
    docId: 'doc-1',
    onProgress: (p) => progressEvents.push(p)
  });
  assert.equal(res.total, 4); // 2 speakable segments * 2 voices
  assert.equal(res.generated, 4);
  assert.equal(fetchCalls, 4);
  assert.ok(progressEvents.length >= 2);

  // Switch completely OFFLINE! Zero network calls should happen from here
  online = false;
  player.setVoice('voice-male-1');
  player.setRepeatRange(0, 2);
  player.setRepeatMode('section');
  player.play(0);

  // Wait a microtask for async cache lookup
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCalls, 4, 'Must not call network when playing cached audio offline');
  assert.equal(player.playbackEngine, 'audio-cache');
  assert.equal(MockAudio.instances.length, 1);
  assert.equal(MockAudio.instances[0].playbackRate, 1.0);

  // Change speed mid-sentence offline -> updates playbackRate live without creating a new Audio instance
  player.setRate(1.25);
  assert.equal(MockAudio.instances[0].playbackRate, 1.25);
  assert.equal(MockAudio.instances.length, 1);

  // Switch voice offline from male to female -> plays female cached audio
  player.setVoice('voice-female-1');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(MockAudio.instances.length, 2);
  assert.equal(MockAudio.instances[1].playbackRate, 1.25);

  // Finish segment 0 -> skips URL-only segment 1 -> plays segment 2
  MockAudio.instances[1].onended();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(player.currentIndex, 2);
  assert.equal(MockAudio.instances.length, 3);

  // Finish segment 2 -> section repeat loops back to segment 0!
  MockAudio.instances[2].onended();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(player.currentIndex, 0);
  assert.equal(fetchCalls, 4);
});
