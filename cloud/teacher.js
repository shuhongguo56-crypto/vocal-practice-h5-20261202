// This page only reads the submitted assignment; it never accesses the practice library.
const token = /^\/teacher\/([a-f0-9]{64})\/?$/.exec(location.pathname)?.[1];
const pageState = document.getElementById('page-state');
const loadingIndicator = document.getElementById('loading-indicator');
const stateTitle = document.getElementById('state-title');
const stateMessage = document.getElementById('state-message');
const retryButton = document.getElementById('retry-button');
const assignment = document.getElementById('assignment');
const recordingList = document.getElementById('recording-list');
const dateElement = document.getElementById('assignment-date');
const summaryElement = document.getElementById('assignment-summary');
const expiryElement = document.getElementById('expiry-message');
const timeFormatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });
const expiryFormatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
let entries = [];
let expiryTimer;
let pendingRequest;
let requestGeneration = 0;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function durationText(duration) {
  const seconds = Math.max(0, Math.round(duration));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function validTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
}

function validateManifest(payload) {
  if (!payload || typeof payload !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(payload.date) || !validTimestamp(payload.publishedAt) || !validTimestamp(payload.expiresAt) || !Array.isArray(payload.recordings) || payload.recordings.length < 1 || payload.recordings.length > 24) throw new Error('INVALID_MANIFEST');
  const date = new Date(`${payload.date}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== payload.date) throw new Error('INVALID_MANIFEST');
  const seen = new Set();
  const recordings = payload.recordings.map(recording => {
    if (!recording || !/^[a-zA-Z0-9_-]{1,80}$/.test(recording.id) || seen.has(recording.id) || typeof recording.exerciseName !== 'string' || !recording.exerciseName.trim() || recording.exerciseName.length > 80 || !validTimestamp(recording.createdAt) || !validTimestamp(recording.expiresAt) || !Number.isFinite(recording.duration) || recording.duration < 0 || recording.duration > 902 || typeof recording.audioUrl !== 'string') throw new Error('INVALID_MANIFEST');
    const url = new URL(recording.audioUrl, location.origin);
    const expectedPath = `/api/shares/${token}/audio/${recording.id}`;
    if (url.origin !== location.origin || url.pathname !== expectedPath || url.search || url.hash || url.username || url.password) throw new Error('INVALID_MANIFEST');
    seen.add(recording.id);
    return { id: recording.id, exerciseName: recording.exerciseName, createdAt: recording.createdAt, expiresAt: recording.expiresAt, duration: recording.duration, audioUrl: url.href };
  });
  return { date: payload.date, publishedAt: payload.publishedAt, expiresAt: payload.expiresAt, recordings };
}

function stopPlayers() {
  for (const entry of entries) {
    entry.disposed = true;
    entry.audio.pause();
    entry.audio.removeAttribute('src');
    entry.audio.load();
    releaseTemporaryAudio(entry);
  }
  entries = [];
  clearTimeout(expiryTimer);
}

function releaseTemporaryAudio(entry) {
  entry.download?.abort();
  entry.download = undefined;
  if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
  entry.objectUrl = undefined;
}

function showState(title, message, { loading = false, retry = false } = {}) {
  assignment.hidden = true;
  pageState.hidden = false;
  pageState.setAttribute('aria-busy', String(loading));
  stateTitle.textContent = title;
  stateMessage.textContent = message;
  loadingIndicator.hidden = !loading;
  retryButton.hidden = !retry;
  retryButton.disabled = loading;
}

function expireRecordings() {
  clearTimeout(expiryTimer);
  const now = Date.now();
  const activeEntries = [];
  for (const entry of entries) {
    if (entry.recording.expiresAt > now) { activeEntries.push(entry); continue; }
    if (entry.expired) continue;
    entry.expired = true;
    entry.audio.pause();
    entry.audio.removeAttribute('src');
    entry.audio.load();
    releaseTemporaryAudio(entry);
    entry.audio.hidden = true;
    entry.article.classList.remove('is-playing');
    entry.status.textContent = '';
    entry.error.textContent = '这条录音已超过三天保留期。';
    entry.error.className = 'expired-entry';
    entry.error.hidden = false;
    entry.retry.hidden = true;
  }
  if (!activeEntries.length && entries.length) {
    stopPlayers();
    recordingList.replaceChildren();
    showState('这份作业已过期', '录音只保留三天，请联系学生发送新的作业。', { retry: true });
    return;
  }
  if (activeEntries.length) {
    const nextExpiry = Math.min(...activeEntries.map(entry => entry.recording.expiresAt));
    expiryTimer = setTimeout(expireRecordings, Math.min(2_147_000_000, Math.max(1000, nextExpiry - now + 50)));
  }
}

function renderRecording(recording, index) {
  const article = element('li', 'recording-entry');
  const heading = element('div', 'entry-heading');
  const number = element('span', 'entry-number', String(index + 1).padStart(2, '0'));
  number.setAttribute('aria-hidden', 'true');
  const details = element('div', 'entry-details');
  const title = element('h2', '', recording.exerciseName);
  title.id = `recording-title-${index}`;
  const metadata = element('p', 'entry-meta', `录制于 ${timeFormatter.format(recording.createdAt)} · 时长 ${durationText(recording.duration)}`);
  const status = element('span', 'entry-status');
  status.setAttribute('aria-live', 'polite');
  details.append(title, metadata);
  heading.append(number, details, status);
  const audio = document.createElement('audio');
  audio.controls = true;
  audio.preload = 'none';
  audio.src = recording.audioUrl;
  audio.setAttribute('aria-labelledby', title.id);
  audio.setAttribute('playsinline', '');
  audio.setAttribute('webkit-playsinline', '');
  audio.setAttribute('controlslist', 'nodownload noremoteplayback');
  audio.disableRemotePlayback = true;
  const error = element('p', 'audio-error');
  error.setAttribute('role', 'status');
  error.hidden = true;
  const retry = element('button', 'audio-retry', '重新加载这条录音');
  retry.type = 'button';
  retry.setAttribute('aria-label', `重新加载${recording.exerciseName}的录音`);
  retry.hidden = true;
  const entry = { recording, article, audio, status, error, retry, expired: false, disposed: false };

  audio.addEventListener('play', () => {
    if (entry.expired) { audio.pause(); return; }
    for (const other of entries) if (other !== entry) other.audio.pause();
    article.classList.add('is-playing');
    status.textContent = '正在播放';
    error.hidden = true;
    retry.hidden = true;
  });
  audio.addEventListener('pause', () => {
    article.classList.remove('is-playing');
    if (!entry.expired && !audio.ended && audio.currentTime > 0 && !audio.error) status.textContent = '已暂停';
  });
  audio.addEventListener('ended', () => {
    article.classList.remove('is-playing');
    status.textContent = '已听完';
  });
  audio.addEventListener('error', () => {
    if (entry.expired || !audio.getAttribute('src')) return;
    article.classList.remove('is-playing');
    status.textContent = '';
    error.textContent = '暂时无法播放。请检查网络后重新加载；若作业已过期，请联系学生重新发送。';
    error.hidden = false;
    retry.hidden = false;
  });
  retry.addEventListener('click', async () => {
    expireRecordings();
    if (entry.expired || entry.disposed || entry.download) return;
    audio.pause();
    releaseTemporaryAudio(entry);
    const controller = new AbortController();
    entry.download = controller;
    const timeout = setTimeout(()=>controller.abort(),120_000);
    retry.disabled = true;
    error.textContent = '正在加载录音…';
    error.hidden = false;
    try {
      const response = await fetch(recording.audioUrl,{signal:controller.signal,cache:'no-store',credentials:'omit',mode:'same-origin',redirect:'error'});
      if (!response.ok) throw new Error('AUDIO_DOWNLOAD_FAILED');
      const blob = await response.blob();
      expireRecordings();
      if (entry.expired || entry.disposed || entry.download !== controller) return;
      if (!blob.size || blob.size > 95*1024*1024 || !blob.type.startsWith('audio/')) throw new Error('AUDIO_DOWNLOAD_FAILED');
      entry.objectUrl = URL.createObjectURL(blob);
      audio.src = entry.objectUrl;
      audio.load();
      error.textContent = '录音已加载，请再点播放。';
      retry.hidden = true;
    } catch {
      if (!entry.expired && !entry.disposed && entry.download === controller) {
        error.textContent = '暂时无法加载录音，请检查网络后再试。';
        retry.hidden = false;
      }
    } finally {
      clearTimeout(timeout);
      if (entry.download === controller) entry.download = undefined;
      retry.disabled = false;
    }
  });
  article.append(heading, audio, error, retry);
  entries.push(entry);
  return article;
}

function renderManifest(payload) {
  const manifest = validateManifest(payload);
  const [year, month, day] = manifest.date.split('-');
  dateElement.dateTime = manifest.date;
  dateElement.textContent = `${year} 年 ${Number(month)} 月 ${Number(day)} 日`;
  const totalSeconds = manifest.recordings.reduce((sum, recording) => sum + recording.duration, 0);
  summaryElement.textContent = `共 ${manifest.recordings.length} 条录音 · 总时长 ${durationText(totalSeconds)}`;
  document.title = `${manifest.date} · 练声作业`;
  expiryElement.textContent = `录音保留三天，本次作业最晚可听至 ${expiryFormatter.format(manifest.expiresAt)}（北京时间）。`;
  recordingList.replaceChildren(...manifest.recordings.map(renderRecording));
  pageState.hidden = true;
  pageState.setAttribute('aria-busy', 'false');
  assignment.hidden = false;
  expireRecordings();
}

async function loadAssignment() {
  if (!token) {
    showState('这个作业链接不完整', '请使用学生发送的完整作业链接重新打开。');
    return;
  }
  const generation = ++requestGeneration;
  pendingRequest?.abort();
  const controller = new AbortController();
  pendingRequest = controller;
  const timeout = setTimeout(() => controller.abort(), 20_000);
  stopPlayers();
  recordingList.replaceChildren();
  showState('正在打开练声作业', '稍等片刻，正在读取已提交的录音。', { loading: true });
  try {
    const response = await fetch(`/api/shares/${token}`, { method: 'GET', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal, headers: { Accept: 'application/json' } });
    if (generation !== requestGeneration) return;
    if (response.status === 404) {
      showState('暂时找不到这份作业', '作业可能已被撤回，或链接不完整。请联系学生确认后再打开。', { retry: true });
      return;
    }
    if (response.status === 410) {
      showState('这份作业已过期', '录音只保留三天，请联系学生发送新的作业。', { retry: true });
      return;
    }
    if (!response.ok) throw new Error('SERVICE_UNAVAILABLE');
    const payload = await response.json();
    if (generation !== requestGeneration) return;
    renderManifest(payload);
  } catch (error) {
    if (generation !== requestGeneration) return;
    stopPlayers();
    recordingList.replaceChildren();
    const message = error.message === 'INVALID_MANIFEST'
      ? '作业信息暂时无法读取，请重新加载；若仍无法打开，请联系学生重新发送。'
      : '请检查网络后重新加载。若仍无法打开，请稍后再试。';
    showState('暂时无法打开作业', message, { retry: true });
  } finally {
    clearTimeout(timeout);
    if (generation === requestGeneration) pendingRequest = undefined;
  }
}

retryButton.addEventListener('click', loadAssignment);
document.addEventListener('visibilitychange', () => { if (!document.hidden) expireRecordings(); });
window.addEventListener('pagehide', event => {
  pendingRequest?.abort();
  clearTimeout(expiryTimer);
  if (!event.persisted) stopPlayers();
  else for (const entry of entries) entry.audio.pause();
});
window.addEventListener('pageshow', event => { if (event.persisted) expireRecordings(); });
loadAssignment();
