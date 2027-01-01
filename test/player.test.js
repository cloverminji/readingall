import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPEED_OPTIONS,
  sanitizeTextForSpeech,
  segmentText,
  buildVoiceOptions,
  getNextSegmentIndex,
  TtsPlayer
} from '../public/js/player.js';

class MockUtterance {
  constructor(text) {
    this.text = text;
    this.lang = '';
    this.voice = null;
    this.rate = 1.0;
    this.pitch = 1.0;
    this.onend = null;
    this.onerror = null;
  }
}

function createMockSynth(voices) {
  const spoken = [];
  let cancelCount = 0;
  return {
    spoken,
    get cancelCount() {
      return cancelCount;
    },
    getVoices() {
      return voices;
    },
    cancel() {
      cancelCount += 1;
    },
    speak(utterance) {
      spoken.push(utterance);
    }
  };
}

test('sanitizeTextForSpeech omits English URLs/links while preserving Korean and normal English words', () => {
  assert.equal(
    sanitizeTextForSpeech('참고 자료는 https://docs.google.com/document/d/1AbCdEfGh/edit?usp=sharing 입니다.'),
    '참고 자료는 입니다.'
  );
  assert.equal(
    sanitizeTextForSpeech('영상 (https://www.youtube.com/watch?v=abc123XYZ) 참고하세요.'),
    '영상 참고하세요.'
  );
  assert.equal(
    sanitizeTextForSpeech('주소: www.example.com/lecture/1 및 youtu.be/abc123 확인'),
    '주소: 및 확인'
  );
  assert.equal(
    sanitizeTextForSpeech('https://docs.google.com/document/d/1AbCdEfGh/edit'),
    ''
  );
  assert.equal(
    sanitizeTextForSpeech('오늘 수업은 AI와 Python v1.0 기초를 다룹니다.'),
    '오늘 수업은 AI와 Python v1.0 기초를 다룹니다.'
  );
});

test('segmentText splits Korean lecture script cleanly and keeps long URLs intact for stripping', () => {
  const script = '안녕하세요. 오늘 수업을 시작하겠습니다!\n\n핵심 개념은 세 가지입니다. 첫째, 집중입니다.';
  const segments = segmentText(script);
  assert.deepEqual(segments, [
    '안녕하세요.',
    '오늘 수업을 시작하겠습니다!',
    '핵심 개념은 세 가지입니다.',
    '첫째, 집중입니다.'
  ]);

  const longUrl = `https://docs.google.com/document/d/${'a'.repeat(210)}/edit?usp=sharing`;
  const withLongUrl = `참고 링크 ${longUrl} 확인하세요.`;
  const segs = segmentText(withLongUrl);
  assert.equal(segs.length, 1);
  assert.equal(sanitizeTextForSpeech(segs[0]), '참고 링크 확인하세요.');
});

test('SPEED_OPTIONS provides exactly 3 speed choices', () => {
  assert.equal(SPEED_OPTIONS.length, 3);
  assert.deepEqual(
    SPEED_OPTIONS.map((s) => s.value),
    [0.8, 1.0, 1.25]
  );
});

test('buildVoiceOptions always produces 3 to 5 voice options including male voices', () => {
  // 0 OS voices
  const v0 = buildVoiceOptions([]);
  assert.ok(v0.length >= 3 && v0.length <= 5, `expected 3~5, got ${v0.length}`);
  assert.ok(v0.some((v) => v.label.includes('남성')));

  // 1 local female Korean voice only (e.g. Windows Chrome Heami)
  const v1 = buildVoiceOptions([
    { name: 'Microsoft Heami - Korean', lang: 'ko-KR', voiceURI: 'heami', localService: true }
  ]);
  assert.equal(v1.length, 4);
  assert.ok(v1.some((v) => v.label.includes('여성')));
  const malePresets = v1.filter((v) => v.label.includes('남성'));
  assert.equal(malePresets.length, 2);
  assert.ok(malePresets.every((v) => v.pitch < 0.8 && v.offlineReady));

  // Local female + Online male (e.g. Windows Edge Heami + InJoon)
  const vEdge = buildVoiceOptions([
    { name: 'Microsoft Heami - Korean', lang: 'ko-KR', voiceURI: 'heami', localService: true },
    { name: 'Microsoft InJoon Online (Natural) - Korean', lang: 'ko-KR', voiceURI: 'injoon', localService: false }
  ]);
  assert.ok(vEdge.length >= 3 && vEdge.length <= 5);
  const injoonOpt = vEdge.find((v) => v.voice.voiceURI === 'injoon');
  assert.ok(injoonOpt, 'Expected real online male voice InJoon to be included');
  assert.equal(injoonOpt.offlineFallbackVoice.voiceURI, 'heami');
  assert.ok(injoonOpt.offlineFallbackPitch < 0.7);

  // Local female + local male (e.g. Android/macOS offline male & female voices)
  const vLocalBoth = buildVoiceOptions([
    { name: 'Yuna', lang: 'ko-KR', voiceURI: 'yuna', localService: true },
    { name: 'Sora', lang: 'ko-KR', voiceURI: 'sora', localService: true },
    { name: 'Minsu', lang: 'ko-KR', voiceURI: 'minsu', localService: true },
    { name: 'InJoon', lang: 'ko-KR', voiceURI: 'injoon', localService: true }
  ]);
  assert.equal(vLocalBoth.length, 4);
  assert.ok(vLocalBoth.every((v) => v.offlineReady));
  assert.ok(vLocalBoth.some((v) => v.label.includes('남성')));
  assert.ok(vLocalBoth.some((v) => v.label.includes('여성')));
});

test('TtsPlayer supports male voice online & offline fallback, skips URLs, and supports speed/repeat', () => {
  let online = true;
  const voices = [
    { name: 'Microsoft Heami - Korean', lang: 'ko-KR', voiceURI: 'heami', localService: true },
    { name: 'Microsoft InJoon Online (Natural) - Korean', lang: 'ko-KR', voiceURI: 'injoon', localService: false }
  ];
  const synth = createMockSynth(voices);
  const player = new TtsPlayer({
    speechSynthesis: synth,
    SpeechSynthesisUtterance: MockUtterance,
    isOnlineFn: () => online
  });

  player.loadDocument([
    '문장 1 https://docs.google.com/document/d/12345/edit 참고',
    'https://www.youtube.com/watch?v=onlylink',
    '문장 3 입니다.',
    '문장 4 끝입니다.'
  ]);

  // Start playback: URL stripped from segment 0
  player.play(0);
  assert.equal(player.isPlaying, true);
  assert.equal(synth.spoken.length, 1);
  assert.equal(synth.spoken[0].text, '문장 1 참고');
  assert.equal(synth.spoken[0].voice.voiceURI, 'heami');

  // Switch to male voice (InJoon) while online
  const injoonOpt = player.voiceOptions.find((v) => v.voice.voiceURI === 'injoon');
  player.setVoice(injoonOpt.id);
  assert.equal(synth.spoken.at(-1).voice.voiceURI, 'injoon');
  assert.equal(synth.spoken.at(-1).pitch, 1.0);

  // Go offline -> automatically falls back to local voice with male low pitch
  online = false;
  player.setRate(1.25);
  assert.equal(synth.spoken.at(-1).rate, 1.25);
  assert.equal(synth.spoken.at(-1).voice.voiceURI, 'heami');
  assert.equal(synth.spoken.at(-1).pitch, 0.62);

  // Finish segment 0 -> skips URL-only segment 1 and speaks segment 2 directly
  synth.spoken.at(-1).onend();
  assert.equal(player.currentIndex, 2);
  assert.equal(synth.spoken.at(-1).text, '문장 3 입니다.');

  // Section repeat (A=2, B=3)
  player.setRepeatRange(2, 3);
  player.setRepeatMode('section');
  synth.spoken.at(-1).onend();
  assert.equal(player.currentIndex, 3);
  assert.equal(synth.spoken.at(-1).text, '문장 4 끝입니다.');
  synth.spoken.at(-1).onend();
  assert.equal(player.currentIndex, 2);
  assert.equal(synth.spoken.at(-1).text, '문장 3 입니다.');

  // Full repeat ('all'): last segment loops back to 0
  player.setRepeatMode('all');
  player.play(3);
  synth.spoken.at(-1).onend();
  assert.equal(player.currentIndex, 0);
  assert.equal(synth.spoken.at(-1).text, '문장 1 참고');

  // All-URL document stops cleanly without infinite loop
  player.loadDocument(['https://example.com/a', 'www.naver.com']);
  player.setRepeatMode('all');
  player.play(0);
  assert.equal(player.isPlaying, false);
});

test('getNextSegmentIndex handles edge cases for section and full repeat', () => {
  assert.deepEqual(
    getNextSegmentIndex({ currentIndex: 2, totalSegments: 5, repeatMode: 'section', repeatStart: 2, repeatEnd: 2 }),
    { nextIndex: 2, looped: true }
  );
  assert.deepEqual(
    getNextSegmentIndex({ currentIndex: 4, totalSegments: 5, repeatMode: 'all', repeatStart: 0, repeatEnd: 4 }),
    { nextIndex: 0, looped: true }
  );
  assert.deepEqual(
    getNextSegmentIndex({ currentIndex: 4, totalSegments: 5, repeatMode: 'none', repeatStart: 0, repeatEnd: 4 }),
    { nextIndex: null, looped: false }
  );
});
