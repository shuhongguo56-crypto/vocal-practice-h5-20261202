/** Authenticated client for a personal practice link. No IndexedDB writes. */
const SESSION_KEY = 'vocal-practice-owner-key';
const KEY_RE = /^[A-Za-z0-9_-]{32,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRACK_IDS = new Set(['closed', 'register', 'pharyngeal', 'weak-mix', 'bor', 'ballad', 'rnb', 'groove']);
const AUDIO_TYPES = new Set(['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/ogg', 'audio/aac']);
const MAX_AUDIO_BYTES = 95 * 1024 * 1024;
const RETENTION_MS = 72 * 60 * 60 * 1000;

export class PracticeSyncError extends Error {
  constructor(code, message, { status = 0, retryable = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PracticeSyncError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

function invalidResponse() {
  return new PracticeSyncError('API_VERSION', '云端返回的作业信息格式不兼容，请刷新网页后重试。');
}

function text(value, maximum, allowEmpty = false) {
  return typeof value === 'string' && value.length <= maximum && (allowEmpty || value.trim().length > 0) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}

function timestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
}

function normalMime(value) {
  const mime = String(value || '').split(';')[0].trim().toLowerCase();
  return mime === 'audio/x-wav' ? 'audio/wav' : mime;
}

function abortError() {
  return new DOMException('操作已取消。', 'AbortError');
}

function checkSignal(signal) {
  if (signal?.aborted) throw abortError();
}

function validateId(id) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new PracticeSyncError('INVALID_RECORDING_ID', '这条录音的编号不支持云端同步，请重新录制。');
  return id;
}

function validateTrackId(id) {
  if (!TRACK_IDS.has(id)) throw new PracticeSyncError('INVALID_TRACK_ID', '没有找到这首练习曲。');
  return id;
}

function validateMetadata(source, requireExpiry = false) {
  if (!source || !UUID_RE.test(source.id) || !TRACK_IDS.has(source.templateId) || !text(source.exerciseName, 80) || !text(source.category ?? '', 40, true) || !text(source.fileName, 180) || /[<>:"/\\|?*]/.test(source.fileName) || /[. ]$/.test(source.fileName) || !timestamp(source.createdAt) || !Number.isFinite(source.duration) || source.duration < 0 || source.duration > 902 || !AUDIO_TYPES.has(normalMime(source.mimeType)) || !Number.isSafeInteger(source.size) || source.size < 16 || source.size > MAX_AUDIO_BYTES || (requireExpiry && (!timestamp(source.expiresAt) || source.expiresAt !== source.createdAt + RETENTION_MS))) throw invalidResponse();
  return {
    id: source.id, templateId: source.templateId,
    exerciseName: source.exerciseName, category: source.category ?? '',
    fileName: source.fileName, createdAt: source.createdAt,
    duration: source.duration, mimeType: normalMime(source.mimeType), size: source.size,
    ...(requireExpiry ? { expiresAt: source.expiresAt } : {}),
  };
}

function sameOriginPath(value, origin, expectedPath) {
  if (typeof value !== 'string') throw invalidResponse();
  let url;
  try { url = new URL(value, origin); } catch { throw invalidResponse(); }
  if (url.origin !== origin || url.pathname !== expectedPath || url.search || url.hash || url.username || url.password) throw invalidResponse();
  return url.pathname;
}

function readSession(storage) {
  try {
    const key = storage?.getItem(SESSION_KEY);
    if (key && KEY_RE.test(key)) return key;
    if (key) storage.removeItem(SESSION_KEY);
  } catch { /* The explicit link works when session storage is disabled. */ }
  return null;
}

function defaultSessionStorage() {
  try { return globalThis.sessionStorage; } catch { return undefined; }
}

/**
 * No key: returns null (including local preview). Explicit #key is kept in the
 * address for bookmarking/copying; only a tab-scoped fallback is remembered.
 * Optional dependencies exist solely to exercise this boundary without a browser.
 */
export function cloudPractice(options = {}) {
  const location = options.location ?? globalThis.location;
  if (!location) return null;
  let pageURL;
  try { pageURL = new URL(location.href); } catch { return null; }
  // Teacher pages must never pick up the owner's session credential.
  if (/^\/teacher(?:\/|$)/.test(pageURL.pathname)) return null;
  const session = Object.hasOwn(options, 'sessionStorage') ? options.sessionStorage : defaultSessionStorage();
  const parameters = new URLSearchParams(pageURL.hash.slice(1));
  let token;
  if (parameters.has('key')) {
    const supplied = parameters.getAll('key');
    if (supplied.length !== 1 || !KEY_RE.test(supplied[0])) throw new PracticeSyncError('INVALID_KEY', '个人练声链接中的密钥不完整，请使用完整的个人链接打开。');
    token = supplied[0];
    try { session?.setItem(SESSION_KEY, token); } catch { /* Keep using the fragment. */ }
  } else {
    token = readSession(session);
  }
  if (!token) return null;
  if (!/^https?:$/.test(pageURL.protocol)) throw new PracticeSyncError('UNSUPPORTED_ORIGIN', '请使用个人练声网页链接打开，不能直接从本地 HTML 文件连接云端。');
  const fetcher = options.fetch ?? globalThis.fetch?.bind(globalThis);
  if (typeof fetcher !== 'function') throw new PracticeSyncError('UNSUPPORTED_BROWSER', '当前浏览器不支持云端同步，请使用新版 Safari、Chrome 或 Edge。');
  return createClient({ token, origin: pageURL.origin, fetcher, urlAPI: options.URL ?? globalThis.URL });
}

function createClient({ token, origin, fetcher, urlAPI }) {
  let trackCache = null;
  let trackGeneration = 0;
  let mediaSessionUntil = 0;
  const knownDeleted = new Set();

  async function request(path, { method = 'GET', body, mimeType, signal, timeout = 30_000, responseType = 'json', cookies = false } = {}) {
    checkSignal(signal);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
    try {
      const headers = { Authorization: `Bearer ${token}`, Accept: responseType === 'blob' ? 'audio/*' : 'application/json' };
      if (mimeType) headers['Content-Type'] = mimeType;
      const response = await fetcher(`${origin}${path}`, {
        method, headers, body, signal: controller.signal,
        cache: 'no-store', credentials: cookies ? 'same-origin' : 'omit', redirect: 'error',
        mode: 'same-origin', referrerPolicy: 'no-referrer',
      });
      if (!response.ok) {
        const status = response.status;
        let message;
        try {
          const payload = await response.json();
          if (text(payload?.error, 240)) message = payload.error;
        } catch { /* A proxy may return an HTML error. */ }
        const code = ({ 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 410: 'DELETED_OR_EXPIRED', 413: 'TOO_LARGE', 415: 'UNSUPPORTED_AUDIO', 429: 'RATE_LIMITED', 503: 'NOT_CONFIGURED' })[status] || 'SERVER_ERROR';
        const fallback = ({ 401: '个人练声链接无效，请使用完整的个人链接打开。', 404: '云端没有找到这条录音或当前接口。', 409: '这条录音的云端信息与本机不同，请刷新后重试。', 410: '这条录音已被删除或超过三天保留期。', 413: '这条录音过大，无法同步。', 503: '云端存储尚未连接，请稍后重试。' })[status] || '云端暂时无法处理，请稍后重试。';
        throw new PracticeSyncError(code, message || fallback, { status, retryable: status === 408 || status === 429 || status >= 500 });
      }
      if (responseType === 'blob') {
        const blob = await response.blob();
        checkSignal(signal);
        if (!blob.size || !AUDIO_TYPES.has(normalMime(blob.type))) throw invalidResponse();
        return blob;
      }
      let payload;
      try { payload = await response.json(); } catch { throw invalidResponse(); }
      checkSignal(signal);
      return payload;
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (error instanceof PracticeSyncError) throw error;
      if (timedOut) throw new PracticeSyncError('TIMEOUT', '连接云端超时，请检查网络后重试。', { retryable: true, cause: error });
      if (error?.name === 'AbortError') throw error;
      throw new PracticeSyncError('NETWORK', '暂时无法连接云端，本机录音仍保留在当前浏览器中。请检查网络后重试。', { retryable: true, cause: error });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function readCatalog({ signal } = {}) {
    const payload = await request('/api/practice/catalog', { signal });
    if (!Array.isArray(payload) || payload.length !== TRACK_IDS.size) throw invalidResponse();
    const seen = new Set();
    return payload.map(source => {
      if (!source || !TRACK_IDS.has(source.id) || seen.has(source.id) || !text(source.name, 80) || !text(source.audioName, 180) || !Number.isFinite(source.duration) || source.duration <= 0 || source.duration > 3600) throw invalidResponse();
      seen.add(source.id);
      return { id: source.id, name: source.name, audioName: source.audioName, duration: source.duration };
    });
  }

  async function listRecordings({ signal } = {}) {
    const payload = await request('/api/practice/recordings', { signal });
    if (!payload || !Array.isArray(payload.recordings) || !Array.isArray(payload.deleted) || !timestamp(payload.serverTime)) throw invalidResponse();
    const seen = new Set();
    const recordings = payload.recordings.map(source => {
      const recording = validateMetadata(source, true);
      if (seen.has(recording.id)) throw invalidResponse();
      seen.add(recording.id);
      const audioUrl = sameOriginPath(source.audioUrl, origin, `/api/practice/recordings/${recording.id}/audio`);
      return { ...recording, audioUrl };
    });
    const deleted = payload.deleted.map(source => {
      if (!source || !UUID_RE.test(source.id) || seen.has(source.id) || !timestamp(source.deletedAt) || !timestamp(source.expiresAt)) throw invalidResponse();
      seen.add(source.id);
      return { id: source.id, deletedAt: source.deletedAt, expiresAt: source.expiresAt };
    });
    for (const deletion of deleted) knownDeleted.add(deletion.id);
    return { recordings, deleted, serverTime: payload.serverTime };
  }

  async function readTrack(id, { signal } = {}) {
    validateTrackId(id);
    checkSignal(signal);
    const generation = ++trackGeneration;
    if (trackCache?.id === id) return { blob: trackCache.blob, url: trackCache.url, mimeType: trackCache.blob.type };
    const blob = await request(`/api/practice/track/${id}`, { signal, responseType: 'blob', timeout: 120_000 });
    checkSignal(signal);
    if (generation !== trackGeneration) throw abortError();
    const url = urlAPI.createObjectURL(blob);
    if (trackCache) urlAPI.revokeObjectURL(trackCache.url);
    trackCache = { id, blob, url };
    return { blob, url, mimeType: blob.type };
  }

  async function streamTrack(id,{signal}={}) {
    validateTrackId(id);
    if (!origin.startsWith('https:')) return readTrack(id,{signal});
    if (mediaSessionUntil < Date.now()+60_000) {
      try {
        const result = await request('/api/practice/playback',{method:'POST',signal,cookies:true});
        if (result?.ready !== true || !Number.isSafeInteger(result.expiresAt)) throw invalidResponse();
        mediaSessionUntil = result.expiresAt;
      } catch (error) {
        if (error.status === 404 || error.status === 501) return readTrack(id,{signal});
        throw error;
      }
    }
    checkSignal(signal);
    return {url:`${origin}/api/practice/track/${id}`,streaming:true};
  }

  async function readRecording(id, { signal } = {}) {
    validateId(id);
    return request(`/api/practice/recordings/${id}/audio`, { signal, responseType: 'blob', timeout: 120_000 });
  }

  async function uploadRecording(recording, { signal } = {}) {
    validateId(recording?.id);
    if (knownDeleted.has(recording.id)) throw new PracticeSyncError('DELETED_OR_EXPIRED', '这条录音已被删除，不能重新同步。', { status: 410 });
    if (!(recording.blob instanceof Blob)) throw new PracticeSyncError('MISSING_AUDIO', '这条录音没有本机音频内容，无法上传。');
    let metadata;
    try { metadata = validateMetadata({ ...recording, size: recording.blob.size, mimeType: recording.mimeType || recording.blob.type }); }
    catch { throw new PracticeSyncError('INVALID_RECORDING', '这条录音的名称、时间或音频格式不支持云端同步。'); }
    if (metadata.createdAt <= Date.now() - RETENTION_MS) throw new PracticeSyncError('DELETED_OR_EXPIRED', '这条录音已超过三天保留期，不能重新同步。', { status: 410 });
    const reservation = await request('/api/practice/recordings', { method: 'POST', body: JSON.stringify(metadata), mimeType: 'application/json', signal });
    if (!reservation || reservation.id !== metadata.id || typeof reservation.ready !== 'boolean') throw invalidResponse();
    if (reservation.ready) return { id: metadata.id, ready: true };
    const uploadUrl = sameOriginPath(reservation.uploadUrl, origin, `/api/practice/recordings/${metadata.id}/audio`);
    const result = await request(uploadUrl, { method: 'PUT', body: recording.blob, mimeType: metadata.mimeType, signal, timeout: 120_000 });
    if (!result || result.id !== metadata.id || result.ready !== true) throw invalidResponse();
    return { id: metadata.id, ready: true };
  }

  async function deleteRecording(id, { signal } = {}) {
    validateId(id);
    const payload = await request(`/api/practice/recordings/${id}`, { method: 'DELETE', signal });
    if (!payload || payload.id !== id || payload.deleted !== true) throw invalidResponse();
    knownDeleted.add(id);
    return { deleted: true, id };
  }

  function dispose() {
    trackGeneration += 1;
    if (trackCache) urlAPI.revokeObjectURL(trackCache.url);
    trackCache = null;
  }

  return Object.freeze({ token, readCatalog, listRecordings, readTrack, streamTrack, readRecording, uploadRecording, deleteRecording, dispose });
}
