import {
  buildAudioCacheKey,
  createBrowserAudioCache,
  createInitialWorkspace,
  deleteAudioForDoc,
  listCachedAudioKeys,
  loadWorkspace,
  saveWorkspace
} from './db.js';
import {
  SPEED_OPTIONS,
  TtsPlayer,
  clampRepeatRange,
  sanitizeTextForSpeech,
  segmentText
} from './player.js';
import {
  generateSyncCode,
  isValidSyncCode,
  normalizeSyncCode,
  pullRemoteState,
  pushRemoteState,
  reconcileSyncState
} from './sync.js';

const el = {
  networkBadge: document.getElementById('networkBadge'),
  offlineBanner: document.getElementById('offlineBanner'),
  toggleSyncBtn: document.getElementById('toggleSyncBtn'),
  headerSyncCode: document.getElementById('headerSyncCode'),
  syncPanel: document.getElementById('syncPanel'),
  syncCodeForm: document.getElementById('syncCodeForm'),
  syncCodeInput: document.getElementById('syncCodeInput'),
  syncNowBtn: document.getElementById('syncNowBtn'),
  syncStatusText: document.getElementById('syncStatusText'),
  syncShareUrl: document.getElementById('syncShareUrl'),
  copySyncUrlBtn: document.getElementById('copySyncUrlBtn'),
  lanHintText: document.getElementById('lanHintText'),

  addDocForm: document.getElementById('addDocForm'),
  gdocUrlInput: document.getElementById('gdocUrlInput'),
  addDocBtn: document.getElementById('addDocBtn'),
  addDocMessage: document.getElementById('addDocMessage'),
  playlistCount: document.getElementById('playlistCount'),
  playlistList: document.getElementById('playlistList'),
  playlistEmpty: document.getElementById('playlistEmpty'),

  noDocSelected: document.getElementById('noDocSelected'),
  playerContainer: document.getElementById('playerContainer'),
  activeDocTitle: document.getElementById('activeDocTitle'),
  activeDocMeta: document.getElementById('activeDocMeta'),
  segmentCounter: document.getElementById('segmentCounter'),
  prevBtn: document.getElementById('prevBtn'),
  playPauseBtn: document.getElementById('playPauseBtn'),
  stopBtn: document.getElementById('stopBtn'),
  nextBtn: document.getElementById('nextBtn'),
  playerMessage: document.getElementById('playerMessage'),
  ttsEngineBadge: document.getElementById('ttsEngineBadge'),
  voiceButtons: document.getElementById('voiceButtons'),
  speedButtons: document.getElementById('speedButtons'),
  audioCacheStatus: document.getElementById('audioCacheStatus'),
  saveVoiceAudioBtn: document.getElementById('saveVoiceAudioBtn'),
  saveAllVoicesAudioBtn: document.getElementById('saveAllVoicesAudioBtn'),
  cancelAudioSaveBtn: document.getElementById('cancelAudioSaveBtn'),
  audioProgressWrap: document.getElementById('audioProgressWrap'),
  audioProgressBar: document.getElementById('audioProgressBar'),
  repeatModeButtons: document.getElementById('repeatModeButtons'),
  sectionRepeatBar: document.getElementById('sectionRepeatBar'),
  repeatStartSelect: document.getElementById('repeatStartSelect'),
  repeatEndSelect: document.getElementById('repeatEndSelect'),
  setStartCurrentBtn: document.getElementById('setStartCurrentBtn'),
  setEndCurrentBtn: document.getElementById('setEndCurrentBtn'),
  repeatSummary: document.getElementById('repeatSummary'),
  segmentList: document.getElementById('segmentList')
};

let workspace = null;
let syncTimer = null;
let serverLanUrls = [];
let lastRenderedDocId = null;
let cachedAudioKeys = new Set();
let audioDownloadController = null;

const audioCache = createBrowserAudioCache();

const player = new TtsPlayer({
  audioCache,
  onStateChange(snapshot, error) {
    renderPlayerState(snapshot, error);
    persistPositionFromPlayer(snapshot);
  },
  onCacheUpdated() {
    refreshAudioCacheIndex();
  }
});

function getActiveDoc() {
  if (!workspace || !workspace.activeDocId) return null;
  return workspace.playlist.find((d) => d.docId === workspace.activeDocId) || null;
}

function setMessage(node, text, kind = '') {
  node.textContent = text || '';
  node.classList.remove('is-error', 'is-success');
  if (kind === 'error') node.classList.add('is-error');
  if (kind === 'success') node.classList.add('is-success');
}

function updateNetworkUi() {
  const online = navigator.onLine;
  el.networkBadge.textContent = online ? '온라인' : '오프라인';
  el.networkBadge.classList.toggle('status-online', online);
  el.networkBadge.classList.toggle('status-offline', !online);
  el.offlineBanner.hidden = online;
  el.syncNowBtn.disabled = !online;
  renderAudioCacheUi(player.getSnapshot());
}

function updateSyncUi(statusMessage = null) {
  if (!workspace) return;
  el.headerSyncCode.textContent = workspace.syncCode;
  el.syncCodeInput.value = workspace.syncCode;

  const baseOrigin = serverLanUrls[0] || window.location.origin;
  const shareUrl = `${baseOrigin}/?sync=${encodeURIComponent(workspace.syncCode)}`;
  el.syncShareUrl.value = shareUrl;

  if (serverLanUrls.length > 0) {
    el.lanHintText.textContent = `같은 Wi-Fi의 태블릿 브라우저에서 위 링크(${serverLanUrls[0]})를 열면 바로 연결됩니다.`;
  } else {
    el.lanHintText.textContent = '다른 기기 브라우저에서 위 링크를 열거나 같은 동기화 코드를 입력하세요.';
  }

  if (statusMessage !== null) {
    el.syncStatusText.textContent = statusMessage;
  } else if (workspace.pendingPush) {
    el.syncStatusText.textContent = '오프라인 변경 사항 대기 중 — 온라인 연결 시 자동 동기화됩니다.';
  } else if (workspace.lastSyncedAt) {
    const timeStr = new Date(workspace.lastSyncedAt).toLocaleTimeString('ko-KR');
    el.syncStatusText.textContent = `마지막 동기화: ${timeStr}`;
  } else {
    el.syncStatusText.textContent = '아직 동기화되지 않았습니다.';
  }
}

async function persistWorkspace({ markDirty = true, triggerSync = true } = {}) {
  if (markDirty) {
    workspace.updatedAt = Date.now();
    workspace.pendingPush = true;
  }
  await saveWorkspace(workspace);
  updateSyncUi();

  if (triggerSync && navigator.onLine) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncWithServer({ quiet: true });
    }, 350);
  }
}

function persistPositionFromPlayer(snapshot) {
  const doc = getActiveDoc();
  if (!doc) return;
  if (doc.lastSegmentIndex !== snapshot.currentIndex) {
    doc.lastSegmentIndex = snapshot.currentIndex;
    saveWorkspace(workspace);
  }
}

async function syncWithServer({ quiet = false, preferRemoteOnSwitch = false } = {}) {
  if (!workspace || !navigator.onLine) {
    if (!quiet) updateSyncUi('오프라인 상태입니다. 온라인 연결 후 동기화됩니다.');
    return;
  }

  try {
    if (!quiet) updateSyncUi('동기화 중…');
    const remote = await pullRemoteState(workspace.syncCode);

    if (preferRemoteOnSwitch && remote) {
      workspace = {
        ...workspace,
        syncCode: remote.syncCode || workspace.syncCode,
        updatedAt: remote.updatedAt,
        pendingPush: false,
        lastSyncedAt: Date.now(),
        activeDocId: remote.activeDocId ?? (remote.playlist[0]?.docId || null),
        settings: { ...workspace.settings, ...(remote.settings || {}) },
        playlist: Array.isArray(remote.playlist) ? remote.playlist : []
      };
      await saveWorkspace(workspace);
      applyWorkspaceToPlayer();
      renderAll();
      updateSyncUi('다른 기기의 재생목록을 불러왔습니다.');
      return;
    }

    const decision = reconcileSyncState(workspace, remote);

    if (decision.action === 'push') {
      const result = await pushRemoteState(workspace);
      if (result.updated === false && result.data) {
        workspace = {
          ...workspace,
          updatedAt: result.data.updatedAt,
          pendingPush: false,
          lastSyncedAt: Date.now(),
          activeDocId: result.data.activeDocId ?? workspace.activeDocId,
          settings: { ...workspace.settings, ...(result.data.settings || {}) },
          playlist: result.data.playlist
        };
        applyWorkspaceToPlayer();
        renderAll();
      } else {
        workspace.pendingPush = false;
        workspace.lastSyncedAt = Date.now();
      }
      await saveWorkspace(workspace);
      updateSyncUi();
    } else if (decision.action === 'pull') {
      workspace = decision.nextState;
      await saveWorkspace(workspace);
      applyWorkspaceToPlayer();
      renderAll();
      updateSyncUi('최신 재생목록으로 동기화했습니다.');
    } else {
      workspace.pendingPush = false;
      workspace.lastSyncedAt = Date.now();
      await saveWorkspace(workspace);
      updateSyncUi();
    }
  } catch (err) {
    if (!quiet) {
      updateSyncUi(`동기화 오류: ${err.message}`);
    }
  }
}

function applyWorkspaceToPlayer() {
  if (!workspace) return;

  player.rate = [0.8, 1.0, 1.25].includes(workspace.settings.rate) ? workspace.settings.rate : 1.0;
  player.repeatMode = ['none', 'all', 'section'].includes(workspace.settings.repeatMode)
    ? workspace.settings.repeatMode
    : 'none';
  if (player.voiceOptions.some((v) => v.id === workspace.settings.voiceId)) {
    player.voiceId = workspace.settings.voiceId;
  }

  let doc = getActiveDoc();
  if (!doc && workspace.playlist.length > 0) {
    doc = workspace.playlist[0];
    workspace.activeDocId = doc.docId;
  }

  if (doc) {
    const segments = Array.isArray(doc.segments) && doc.segments.length > 0 ? doc.segments : segmentText(doc.text);
    doc.segments = segments;
    const range = clampRepeatRange(doc.repeatStart, doc.repeatEnd || segments.length - 1, segments.length);
    doc.repeatStart = range.start;
    doc.repeatEnd = range.end;
    player.loadDocument(segments, {
      docId: doc.docId,
      repeatStart: doc.repeatStart,
      repeatEnd: doc.repeatEnd,
      startIndex: doc.lastSegmentIndex || 0
    });
  } else {
    player.loadDocument([]);
  }
  lastRenderedDocId = null;
}

function getSpeakableSegments(doc) {
  if (!doc || !Array.isArray(doc.segments)) return [];
  return doc.segments.map((s) => sanitizeTextForSpeech(s)).filter(Boolean);
}

function countCachedForDocVoice(doc, voiceId) {
  const speakable = getSpeakableSegments(doc);
  let cached = 0;
  for (const text of speakable) {
    if (cachedAudioKeys.has(buildAudioCacheKey(voiceId, text))) {
      cached += 1;
    }
  }
  return { cached, total: speakable.length };
}

async function refreshAudioCacheIndex() {
  cachedAudioKeys = await listCachedAudioKeys();
  const hasAny = cachedAudioKeys.size > 0;
  if (hasAny && !player.hasOfflineCachedAudio) {
    player.configureServerAudio({
      configured: player.serverAudioConfigured,
      provider: player.serverAudioProvider,
      voices: player.serverVoiceOptions,
      hasCachedAudio: true
    });
  }
  renderAudioCacheUi(player.getSnapshot());
  renderVoiceAndSpeedControls(player.getSnapshot());
}

function renderAudioCacheUi(snapshot) {
  const doc = getActiveDoc();
  if (!doc) return;

  const isDownloading = Boolean(audioDownloadController);
  el.cancelAudioSaveBtn.hidden = !isDownloading;

  if (snapshot.audioModeActive) {
    const providerLabel = snapshot.serverAudioProvider
      ? `${snapshot.serverAudioProvider.toUpperCase()} 오디오`
      : '저장된 오디오';
    el.ttsEngineBadge.textContent = providerLabel;
    el.ttsEngineBadge.classList.add('is-audio');
  } else {
    el.ttsEngineBadge.textContent = '기기 기본 음성';
    el.ttsEngineBadge.classList.remove('is-audio');
  }

  const canGenerate = snapshot.serverAudioConfigured && navigator.onLine && !isDownloading;
  el.saveVoiceAudioBtn.disabled = !canGenerate;
  el.saveAllVoicesAudioBtn.disabled = !canGenerate;

  if (isDownloading) return;

  el.audioProgressWrap.hidden = true;

  if (!snapshot.serverAudioConfigured && cachedAudioKeys.size === 0) {
    el.audioCacheStatus.textContent =
      '오디오 생성 API 키가 미설정 상태입니다. Netlify 환경변수(또는 로컬 .env)에 GOOGLE_TTS_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY 중 하나를 추가하면 크롬에서도 4개 남녀 오디오 생성·오프라인 저장이 활성화됩니다.';
    return;
  }

  const currentStats = countCachedForDocVoice(doc, snapshot.voiceId);
  const fullVoiceCount = snapshot.voiceOptions.filter((v) => {
    const st = countCachedForDocVoice(doc, v.id);
    return st.total > 0 && st.cached === st.total;
  }).length;

  const voiceLabel = snapshot.voiceOptions.find((v) => v.id === snapshot.voiceId)?.label || '현재 목소리';
  el.audioCacheStatus.textContent = `${voiceLabel}: ${currentStats.cached}/${currentStats.total}문장 오프라인 저장됨 · 전체 ${snapshot.voiceOptions.length}개 목소리 중 ${fullVoiceCount}개 완료`;
}

async function startAudioDownload(voiceIds) {
  const doc = getActiveDoc();
  if (!doc || audioDownloadController) return;

  audioDownloadController = new AbortController();
  el.audioProgressWrap.hidden = false;
  el.audioProgressBar.style.width = '0%';
  el.cancelAudioSaveBtn.hidden = false;
  el.saveVoiceAudioBtn.disabled = true;
  el.saveAllVoicesAudioBtn.disabled = true;
  el.audioCacheStatus.textContent = '오프라인 오디오를 생성하는 중…';

  try {
    const result = await player.pregenerateDocumentAudio(doc.segments, voiceIds, {
      docId: doc.docId,
      signal: audioDownloadController.signal,
      onProgress({ completed, total }) {
        const pct = total > 0 ? Math.round((completed / total) * 100) : 100;
        el.audioProgressBar.style.width = `${pct}%`;
        el.audioCacheStatus.textContent = `오프라인 오디오 생성·저장 중… (${completed} / ${total}문장, ${pct}%)`;
      }
    });
    audioDownloadController = null;
    await refreshAudioCacheIndex();
    setMessage(
      el.playerMessage,
      `오프라인 오디오 저장 완료 (신규 생성 ${result.generated}개, 기존 캐시 ${result.skipped}개)`,
      'success'
    );
  } catch (err) {
    audioDownloadController = null;
    await refreshAudioCacheIndex();
    if (err?.name === 'AbortError') {
      setMessage(el.playerMessage, '오프라인 오디오 저장을 취소했습니다. 저장된 문장은 그대로 유지됩니다.');
    } else {
      setMessage(el.playerMessage, `오디오 저장 오류: ${err.message}`, 'error');
    }
  }
}

function renderPlaylist() {
  const docs = workspace.playlist;
  el.playlistCount.textContent = `${docs.length}개 오프라인 저장`;
  el.playlistEmpty.hidden = docs.length > 0;
  el.playlistList.innerHTML = '';

  for (const doc of docs) {
    const li = document.createElement('li');
    li.className = 'playlist-item' + (doc.docId === workspace.activeDocId ? ' is-active' : '');
    li.tabIndex = 0;
    li.setAttribute('role', 'button');
    li.setAttribute('aria-pressed', String(doc.docId === workspace.activeDocId));

    const titleEl = document.createElement('p');
    titleEl.className = 'playlist-item-title';
    titleEl.textContent = doc.title;

    const metaEl = document.createElement('div');
    metaEl.className = 'playlist-item-meta';
    const segCount = doc.segments?.length || 0;
    const fetchedLabel = doc.fetchedAt ? new Date(doc.fetchedAt).toLocaleDateString('ko-KR') : '';
    metaEl.innerHTML = `<span>${segCount}문장 · 오프라인 저장됨</span><span>${fetchedLabel}</span>`;

    const actionsEl = document.createElement('div');
    actionsEl.className = 'playlist-item-actions';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'btn btn-secondary btn-small';
    refreshBtn.textContent = '다시 불러오기';
    refreshBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      refreshDocument(doc.url);
    });

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn btn-danger-ghost';
    deleteBtn.textContent = '삭제';
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeDocument(doc.docId);
    });

    actionsEl.append(refreshBtn, deleteBtn);
    li.append(titleEl, metaEl, actionsEl);

    const selectHandler = () => selectDocument(doc.docId);
    li.addEventListener('click', selectHandler);
    li.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectHandler();
      }
    });

    el.playlistList.appendChild(li);
  }
}

function renderVoiceAndSpeedControls(snapshot) {
  const doc = getActiveDoc();

  el.voiceButtons.innerHTML = '';
  for (const voiceOpt of snapshot.voiceOptions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'option-btn';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(voiceOpt.id === snapshot.voiceId));

    let subLabel = voiceOpt.detail || '';
    if (voiceOpt.isServerAudio && doc) {
      const st = countCachedForDocVoice(doc, voiceOpt.id);
      if (st.total > 0 && st.cached === st.total) {
        subLabel = '오프라인 저장 완료';
      } else if (st.cached > 0) {
        subLabel = `${st.cached}/${st.total} 저장됨`;
      } else {
        subLabel = snapshot.serverAudioConfigured ? '재생 시 자동 저장' : '미저장';
      }
    }

    btn.innerHTML = `<span>${escapeHtml(voiceOpt.label)}</span><small>${escapeHtml(subLabel)}</small>`;
    btn.addEventListener('click', () => {
      player.setVoice(voiceOpt.id);
      workspace.settings.voiceId = voiceOpt.id;
      persistWorkspace({ markDirty: true, triggerSync: true });
    });
    el.voiceButtons.appendChild(btn);
  }

  el.speedButtons.innerHTML = '';
  for (const spd of SPEED_OPTIONS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'option-btn';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(spd.value === snapshot.rate));
    btn.innerHTML = `<span>${spd.label}</span><small>${spd.description}</small>`;
    btn.addEventListener('click', () => {
      player.setRate(spd.value);
      workspace.settings.rate = spd.value;
      persistWorkspace({ markDirty: true, triggerSync: true });
    });
    el.speedButtons.appendChild(btn);
  }
}

function renderRepeatControls(snapshot) {
  const buttons = el.repeatModeButtons.querySelectorAll('[data-repeat-mode]');
  buttons.forEach((btn) => {
    const mode = btn.getAttribute('data-repeat-mode');
    btn.setAttribute('aria-checked', String(mode === snapshot.repeatMode));
  });

  el.sectionRepeatBar.hidden = snapshot.totalSegments === 0;
  el.repeatStartSelect.value = String(snapshot.repeatStart);
  el.repeatEndSelect.value = String(snapshot.repeatEnd);

  if (snapshot.repeatMode === 'section') {
    el.repeatSummary.textContent = `구간 반복 활성: ${snapshot.repeatStart + 1}번 ~ ${snapshot.repeatEnd + 1}번 문장을 반복합니다.`;
  } else if (snapshot.repeatMode === 'all') {
    el.repeatSummary.textContent = `전체 반복 활성: 1번 ~ ${snapshot.totalSegments}번 문장 전체를 반복합니다.`;
  } else {
    el.repeatSummary.textContent = `구간 설정(A–B): ${snapshot.repeatStart + 1}번 ~ ${snapshot.repeatEnd + 1}번 (구간 반복 선택 시 적용)`;
  }
}

function renderScriptList(doc, snapshot) {
  const needsRebuild = lastRenderedDocId !== doc.docId || el.segmentList.children.length !== doc.segments.length;

  if (needsRebuild) {
    lastRenderedDocId = doc.docId;
    el.segmentList.innerHTML = '';
    el.repeatStartSelect.innerHTML = '';
    el.repeatEndSelect.innerHTML = '';

    doc.segments.forEach((text, idx) => {
      const optStart = document.createElement('option');
      optStart.value = String(idx);
      optStart.textContent = `${idx + 1}번 문장`;
      el.repeatStartSelect.appendChild(optStart);

      const optEnd = document.createElement('option');
      optEnd.value = String(idx);
      optEnd.textContent = `${idx + 1}번 문장`;
      el.repeatEndSelect.appendChild(optEnd);

      const li = document.createElement('li');
      li.className = 'segment-row';
      li.dataset.index = String(idx);

      const numSpan = document.createElement('span');
      numSpan.className = 'segment-num';
      numSpan.textContent = `${idx + 1}`;

      const textSpan = document.createElement('span');
      textSpan.className = 'segment-text';
      textSpan.textContent = text;

      const abGroup = document.createElement('div');
      abGroup.className = 'segment-ab';

      const btnA = document.createElement('button');
      btnA.type = 'button';
      btnA.className = 'ab-chip';
      btnA.dataset.ab = 'start';
      btnA.title = '구간 시작(A)으로 설정';
      btnA.textContent = 'A';
      btnA.addEventListener('click', (e) => {
        e.stopPropagation();
        updateSectionRange(idx, Math.max(idx, player.repeatEnd), true);
      });

      const btnB = document.createElement('button');
      btnB.type = 'button';
      btnB.className = 'ab-chip';
      btnB.dataset.ab = 'end';
      btnB.title = '구간 끝(B)으로 설정';
      btnB.textContent = 'B';
      btnB.addEventListener('click', (e) => {
        e.stopPropagation();
        updateSectionRange(Math.min(player.repeatStart, idx), idx, true);
      });

      abGroup.append(btnA, btnB);
      li.append(numSpan, textSpan, abGroup);

      li.addEventListener('click', () => {
        player.play(idx);
      });

      el.segmentList.appendChild(li);
    });
  }

  const rows = el.segmentList.querySelectorAll('.segment-row');
  rows.forEach((row) => {
    const idx = Number(row.dataset.index);
    const isCurrent = idx === snapshot.currentIndex;
    const inRange =
      snapshot.repeatMode === 'section' && idx >= snapshot.repeatStart && idx <= snapshot.repeatEnd;
    row.classList.toggle('is-current', isCurrent);
    row.classList.toggle('in-repeat-range', inRange);

    const btnA = row.querySelector('[data-ab="start"]');
    const btnB = row.querySelector('[data-ab="end"]');
    if (btnA) btnA.classList.toggle('is-selected', idx === snapshot.repeatStart);
    if (btnB) btnB.classList.toggle('is-selected', idx === snapshot.repeatEnd);

    if (isCurrent && snapshot.isPlaying) {
      row.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  });
}

function renderPlayerState(snapshot, error = null) {
  const doc = getActiveDoc();
  if (!doc) {
    el.noDocSelected.hidden = false;
    el.playerContainer.hidden = true;
    return;
  }

  el.noDocSelected.hidden = true;
  el.playerContainer.hidden = false;

  el.activeDocTitle.textContent = doc.title;
  el.activeDocMeta.textContent = `오프라인 저장 완료 · 총 ${doc.segments.length}문장`;
  el.segmentCounter.textContent =
    snapshot.totalSegments > 0 ? `${snapshot.currentIndex + 1} / ${snapshot.totalSegments}` : '0 / 0';

  if (snapshot.isLoadingAudio) {
    el.playPauseBtn.textContent = '음성 생성 중…';
  } else {
    el.playPauseBtn.textContent = snapshot.isPlaying ? '일시정지' : '재생';
  }
  el.playPauseBtn.disabled = !snapshot.supported || snapshot.totalSegments === 0;
  el.prevBtn.disabled = snapshot.totalSegments === 0;
  el.nextBtn.disabled = snapshot.totalSegments === 0;
  el.stopBtn.disabled = snapshot.totalSegments === 0;

  if (!snapshot.supported) {
    setMessage(el.playerMessage, '현재 브라우저에서는 음성 재생을 지원하지 않습니다.', 'error');
  } else if (error) {
    setMessage(el.playerMessage, `음성 재생 오류: ${error}`, 'error');
  } else if (snapshot.notice) {
    setMessage(el.playerMessage, snapshot.notice);
  } else if (!audioDownloadController) {
    setMessage(el.playerMessage, '');
  }

  renderScriptList(doc, snapshot);
  renderVoiceAndSpeedControls(snapshot);
  renderRepeatControls(snapshot);
  renderAudioCacheUi(snapshot);
}

function renderAll() {
  if (!workspace) return;
  renderPlaylist();
  renderPlayerState(player.getSnapshot());
  updateSyncUi();
}

function selectDocument(docId) {
  if (!workspace || workspace.activeDocId === docId) return;
  workspace.activeDocId = docId;
  applyWorkspaceToPlayer();
  renderAll();
  persistWorkspace({ markDirty: true, triggerSync: true });
}

function updateSectionRange(start, end, activateSectionMode = false) {
  const doc = getActiveDoc();
  if (!doc) return;
  const range = clampRepeatRange(start, end, doc.segments.length);
  doc.repeatStart = range.start;
  doc.repeatEnd = range.end;
  player.setRepeatRange(range.start, range.end);
  if (activateSectionMode && player.repeatMode !== 'section') {
    player.setRepeatMode('section');
    workspace.settings.repeatMode = 'section';
  }
  persistWorkspace({ markDirty: true, triggerSync: true });
}

async function fetchAndSaveDoc(url) {
  if (!navigator.onLine) {
    setMessage(el.addDocMessage, '오프라인 상태에서는 새 구글 Docs를 불러올 수 없습니다. 온라인에서 등록해 주세요.', 'error');
    return;
  }

  el.addDocBtn.disabled = true;
  setMessage(el.addDocMessage, '구글 Docs 문서를 불러오는 중…');

  try {
    const res = await fetch('/api/gdocs/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    });
    const body = await res.json();
    if (!res.ok || !body.ok) {
      throw new Error(body.error || '구글 Docs 문서를 불러오지 못했습니다.');
    }

    const fetched = body.doc;
    const segments = segmentText(fetched.text);
    if (segments.length === 0) {
      throw new Error('문서에 읽을 수 있는 문장이 없습니다.');
    }

    const existingIdx = workspace.playlist.findIndex((d) => d.docId === fetched.docId);
    const nowIso = new Date().toISOString();

    if (existingIdx >= 0) {
      const prev = workspace.playlist[existingIdx];
      const range = clampRepeatRange(prev.repeatStart, prev.repeatEnd, segments.length);
      workspace.playlist[existingIdx] = {
        ...prev,
        url: fetched.url,
        title: fetched.title,
        text: fetched.text,
        segments,
        fetchedAt: fetched.fetchedAt || nowIso,
        repeatStart: range.start,
        repeatEnd: range.end,
        lastSegmentIndex: Math.min(prev.lastSegmentIndex || 0, segments.length - 1)
      };
      setMessage(el.addDocMessage, `"${fetched.title}" 문서를 최신 내용으로 업데이트했습니다.`, 'success');
    } else {
      workspace.playlist.push({
        docId: fetched.docId,
        url: fetched.url,
        title: fetched.title,
        text: fetched.text,
        segments,
        fetchedAt: fetched.fetchedAt || nowIso,
        addedAt: nowIso,
        repeatStart: 0,
        repeatEnd: segments.length - 1,
        lastSegmentIndex: 0
      });
      setMessage(el.addDocMessage, `"${fetched.title}" 문서를 오프라인 재생목록에 저장했습니다.`, 'success');
    }

    workspace.activeDocId = fetched.docId;
    el.gdocUrlInput.value = '';
    applyWorkspaceToPlayer();
    renderAll();
    await persistWorkspace({ markDirty: true, triggerSync: true });
  } catch (err) {
    setMessage(el.addDocMessage, err.message || '문서 등록 중 오류가 발생했습니다.', 'error');
  } finally {
    el.addDocBtn.disabled = false;
  }
}

async function refreshDocument(url) {
  await fetchAndSaveDoc(url);
}

async function removeDocument(docId) {
  workspace.playlist = workspace.playlist.filter((d) => d.docId !== docId);
  if (workspace.activeDocId === docId) {
    workspace.activeDocId = workspace.playlist[0]?.docId || null;
  }
  await deleteAudioForDoc(docId);
  await refreshAudioCacheIndex();
  applyWorkspaceToPlayer();
  renderAll();
  await persistWorkspace({ markDirty: true, triggerSync: true });
}

function bindEvents() {
  window.addEventListener('online', () => {
    updateNetworkUi();
    fetchTtsStatus();
    syncWithServer({ quiet: true });
  });
  window.addEventListener('offline', () => {
    updateNetworkUi();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && navigator.onLine) {
      syncWithServer({ quiet: true });
    }
  });

  if (globalThis.speechSynthesis) {
    globalThis.speechSynthesis.addEventListener?.('voiceschanged', () => {
      player.refreshVoices();
      renderVoiceAndSpeedControls(player.getSnapshot());
    });
  }

  el.toggleSyncBtn.addEventListener('click', () => {
    const nextHidden = !el.syncPanel.hidden;
    el.syncPanel.hidden = nextHidden;
    el.toggleSyncBtn.setAttribute('aria-expanded', String(!nextHidden));
  });

  el.syncCodeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const nextCode = normalizeSyncCode(el.syncCodeInput.value);
    if (!isValidSyncCode(nextCode)) {
      updateSyncUi('동기화 코드는 영문/숫자/하이픈 4~32자로 입력해 주세요.');
      return;
    }
    const changed = nextCode !== workspace.syncCode;
    workspace.syncCode = nextCode;
    await saveWorkspace(workspace);
    updateUrlSyncParam(nextCode);
    updateSyncUi();
    await syncWithServer({ quiet: false, preferRemoteOnSwitch: changed });
  });

  el.syncNowBtn.addEventListener('click', () => {
    syncWithServer({ quiet: false });
  });

  el.copySyncUrlBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(el.syncShareUrl.value);
      updateSyncUi('태블릿 연결 링크를 복사했습니다.');
    } catch {
      el.syncShareUrl.select();
      updateSyncUi('링크를 선택했습니다. 복사(Ctrl+C)하여 태블릿에서 열어 주세요.');
    }
  });

  el.addDocForm.addEventListener('submit', (e) => {
    e.preventDefault();
    fetchAndSaveDoc(el.gdocUrlInput.value.trim());
  });

  el.playPauseBtn.addEventListener('click', () => {
    if (player.isPlaying) {
      player.pause();
    } else {
      player.play();
    }
  });

  el.stopBtn.addEventListener('click', () => player.stop());
  el.prevBtn.addEventListener('click', () => player.prev());
  el.nextBtn.addEventListener('click', () => player.next());

  el.saveVoiceAudioBtn.addEventListener('click', () => {
    startAudioDownload([player.voiceId]);
  });

  el.saveAllVoicesAudioBtn.addEventListener('click', () => {
    const allIds = player.voiceOptions.map((v) => v.id);
    startAudioDownload(allIds);
  });

  el.cancelAudioSaveBtn.addEventListener('click', () => {
    audioDownloadController?.abort();
  });

  el.repeatModeButtons.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-repeat-mode]');
    if (!btn) return;
    const mode = btn.getAttribute('data-repeat-mode');
    player.setRepeatMode(mode);
    workspace.settings.repeatMode = mode;
    persistWorkspace({ markDirty: true, triggerSync: true });
  });

  el.repeatStartSelect.addEventListener('change', () => {
    updateSectionRange(Number(el.repeatStartSelect.value), Number(el.repeatEndSelect.value));
  });

  el.repeatEndSelect.addEventListener('change', () => {
    updateSectionRange(Number(el.repeatStartSelect.value), Number(el.repeatEndSelect.value));
  });

  el.setStartCurrentBtn.addEventListener('click', () => {
    updateSectionRange(player.currentIndex, Math.max(player.currentIndex, player.repeatEnd), true);
  });

  el.setEndCurrentBtn.addEventListener('click', () => {
    updateSectionRange(Math.min(player.repeatStart, player.currentIndex), player.currentIndex, true);
  });
}

function updateUrlSyncParam(code) {
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('sync', code);
    window.history.replaceState({}, '', url.toString());
  } catch {
    // Ignore history API errors
  }
}

async function fetchServerInfo() {
  if (!navigator.onLine) return;
  try {
    const res = await fetch('/api/info', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.lanUrls)) {
        serverLanUrls = data.lanUrls;
        updateSyncUi();
      }
    }
  } catch {
    // Ignore when offline
  }
}

async function fetchTtsStatus() {
  const hasCached = cachedAudioKeys.size > 0;
  if (!navigator.onLine) {
    if (hasCached) {
      player.configureServerAudio({ configured: false, hasCachedAudio: true });
    }
    return;
  }

  try {
    const res = await fetch('/api/tts/status', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      player.configureServerAudio({
        configured: Boolean(data.configured),
        provider: data.provider || null,
        voices: data.voices || null,
        hasCachedAudio: hasCached
      });
      if (workspace && player.voiceOptions.some((v) => v.id === workspace.settings.voiceId)) {
        player.voiceId = workspace.settings.voiceId;
      }
      renderAll();
    }
  } catch {
    if (hasCached) {
      player.configureServerAudio({ configured: false, hasCachedAudio: true });
    }
  }
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch {
    // Service worker registration may fail on non-HTTPS remote origins
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function init() {
  updateNetworkUi();
  bindEvents();
  registerServiceWorker();

  cachedAudioKeys = await listCachedAudioKeys();

  const saved = await loadWorkspace();
  const urlParams = new URLSearchParams(window.location.search);
  const urlSyncCode = normalizeSyncCode(urlParams.get('sync') || '');

  let preferRemoteOnSwitch = false;
  if (saved) {
    workspace = saved;
    if (isValidSyncCode(urlSyncCode) && urlSyncCode !== workspace.syncCode) {
      workspace.syncCode = urlSyncCode;
      preferRemoteOnSwitch = true;
      await saveWorkspace(workspace);
    }
  } else {
    const initialCode = isValidSyncCode(urlSyncCode) ? urlSyncCode : generateSyncCode();
    workspace = createInitialWorkspace(initialCode);
    if (isValidSyncCode(urlSyncCode)) {
      preferRemoteOnSwitch = true;
    }
    await saveWorkspace(workspace);
  }

  if (cachedAudioKeys.size > 0) {
    player.configureServerAudio({ configured: false, hasCachedAudio: true });
  }
  player.refreshVoices();
  applyWorkspaceToPlayer();
  renderAll();

  await Promise.all([fetchServerInfo(), fetchTtsStatus()]);
  if (navigator.onLine) {
    await syncWithServer({ quiet: !preferRemoteOnSwitch, preferRemoteOnSwitch });
  }
}

init();
