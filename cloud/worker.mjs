/** Private R2-backed recording shares. No template or reference-audio endpoints. */
export const RETENTION_MS = 72 * 60 * 60 * 1000;
export const MAX_AUDIO_BYTES = 95 * 1024 * 1024;
const PREFIX = 'vocal-shares/';
const MAX_ITEMS = 24;
const DRAFT_MS = 60 * 60 * 1000;
const ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const ALLOWED_TYPES = new Set(['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/ogg', 'audio/aac']);
const MIME_ALIASES = { 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav', 'audio/x-m4a': 'audio/mp4', 'audio/mp3': 'audio/mpeg' };
const enc = new TextEncoder();

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function headers(extra = {}) {
  return { 'Cache-Control': 'no-store, max-age=0', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow, noarchive', ...extra };
}
function json(value, status = 200, extra = {}) {
  return new Response(JSON.stringify(value), { status, headers: headers({ 'Content-Type': 'application/json; charset=utf-8', ...extra }) });
}
function fail(status, message) { throw new HttpError(status, message); }
function manifestKey(token) { return `${PREFIX}${token}/manifest.json`; }
function audioKey(token, id) { return `${PREFIX}${token}/audio/${id}`; }
function normalMime(type) {
  const basic = String(type || '').toLowerCase().split(';')[0].trim();
  return MIME_ALIASES[basic] || basic;
}
function chinaDay(ms) { return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 10); }
function boundedString(value, name, maximum, required = true) {
  if (typeof value !== 'string' || value.length > maximum || (required && !value.trim()) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) fail(400, `${name}无效。`);
  return value.trim();
}

async function isOwner(request, env) {
  const hasHash = typeof env.OWNER_TOKEN_HASH === 'string' && /^[a-f0-9]{64}$/.test(env.OWNER_TOKEN_HASH);
  if (!hasHash && (typeof env.OWNER_TOKEN !== 'string' || env.OWNER_TOKEN.length < 32)) fail(503, '分享服务尚未配置上传口令。');
  const match = /^Bearer (.{1,1024})$/.exec(request.headers.get('Authorization') || '');
  if (!match) return false;
  const actual = await crypto.subtle.digest('SHA-256',enc.encode(match[1]));
  const expected = hasHash ? Uint8Array.from(env.OWNER_TOKEN_HASH.match(/../g),value=>Number.parseInt(value,16)) : new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(env.OWNER_TOKEN)));
  const a = new Uint8Array(actual), b = expected;
  let different = 0;
  for (let i = 0; i < a.length; i++) different |= a[i] ^ b[i];
  return different === 0;
}
async function requireOwner(request, env) { if (!await isOwner(request, env)) fail(401, '上传口令不正确。'); }
function allowedOrigin(request, env) {
  const supplied = request.headers.get('Origin');
  if (!supplied) return null;
  const allowed = new Set([new URL(request.url).origin, 'http://localhost:4173', 'http://127.0.0.1:4173']);
  for (const entry of String(env.ALLOWED_UPLOAD_ORIGINS || '').split(',')) {
    const origin = entry.trim();
    try { if (new URL(origin).origin === origin && /^https?:/.test(origin)) allowed.add(origin); } catch { /* Ignore malformed configuration. */ }
  }
  return allowed.has(supplied) ? supplied : null;
}
function requireUploadOrigin(request, env) {
  const origin = request.headers.get('Origin');
  if (origin && !allowedOrigin(request, env)) fail(403, '这个网页地址未获准提交作业。');
}

async function readJSON(request) {
  if (normalMime(request.headers.get('Content-Type')) !== 'application/json') fail(415, '请提交 JSON 作业信息。');
  if (!request.body) fail(400, '缺少作业信息。');
  const reader = request.body.getReader();
  let length = 0; const parts = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 32 * 1024) { await reader.cancel(); fail(413, '作业信息过大。'); }
      parts.push(value);
    }
    const bytes = new Uint8Array(length); let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    fail(400, '作业信息不是有效 JSON。');
  }
}

export function validateSelection(payload, now = Date.now()) {
  if (!payload || !Array.isArray(payload.recordings) || payload.recordings.length < 1 || payload.recordings.length > MAX_ITEMS) fail(400, '请明确选择 1 至 24 条今天的作业。');
  const seen = new Set();
  return payload.recordings.map((source) => {
    if (!source || !ID_RE.test(source.id) || seen.has(source.id)) fail(400, '录音编号无效或重复。');
    seen.add(source.id);
    if (!Number.isSafeInteger(source.createdAt) || source.createdAt > now || source.createdAt <= now - RETENTION_MS || chinaDay(source.createdAt) !== chinaDay(now)) fail(400, '只能提交今天录制且尚未过期的作业。');
    if (!Number.isFinite(source.duration) || source.duration < 0 || source.duration > 15 * 60 + 2) fail(400, '录音时长无效。');
    if (!Number.isSafeInteger(source.size) || source.size < 16 || source.size > MAX_AUDIO_BYTES) fail(413, '每条音频需介于 16 字节和 95 MB 之间。');
    const mimeType = normalMime(source.mimeType);
    if (!ALLOWED_TYPES.has(mimeType)) fail(415, '暂不支持这种录音格式。');
    const fileName = boundedString(source.fileName, '文件名', 180);
    if (/[<>:"/\\|?*\u007f]/.test(fileName) || /[. ]$/.test(fileName)) fail(400, '录音文件名无效。');
    return {
      id: source.id,
      exerciseName: boundedString(source.exerciseName, '练习名称', 80),
      category: boundedString(source.category ?? '', '分类', 40, false),
      fileName, createdAt: source.createdAt, expiresAt: source.createdAt + RETENTION_MS,
      duration: source.duration, mimeType, size: source.size,
    };
  });
}

async function readManifest(bucket, token, now, includeDraft = false) {
  const object = await bucket.get(manifestKey(token));
  if (!object) fail(404, '这份作业不存在或已被撤回。');
  const manifest = await object.json();
  if (manifest.expiresAt <= now || (manifest.status === 'draft' && manifest.draftExpiresAt <= now)) fail(410, '这份作业已过期。');
  if (!includeDraft && manifest.status !== 'published') fail(404, '作业尚未提交完成。');
  return { manifest, object };
}

function manifestOptions(manifest, onlyIf) {
  return { httpMetadata: { contentType: 'application/json' }, customMetadata: { expiresAt: String(manifest.status === 'draft' ? Math.min(manifest.draftExpiresAt, manifest.expiresAt) : manifest.expiresAt) }, ...(onlyIf ? { onlyIf } : {}) };
}

async function createShare(request, env, now) {
  const recordings = validateSelection(await readJSON(request), now);
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const manifest = { version: 1, status: 'draft', date: chinaDay(now), createdAt: now, draftExpiresAt: now + DRAFT_MS, expiresAt: Math.max(...recordings.map((r) => r.expiresAt)), recordings };
  const result = await env.BUCKET.put(manifestKey(token), JSON.stringify(manifest), manifestOptions(manifest, { etagDoesNotMatch: '*' }));
  if (!result) fail(503, '暂时无法创建作业，请重试。');
  return json({ token, teacherUrl: `/teacher/${token}`, expiresAt: manifest.expiresAt, uploads: recordings.map((r) => ({ id: r.id, url: `/api/shares/${token}/audio/${r.id}`, method: 'PUT' })) }, 201);
}

export function matchesAudio(bytes, type) {
  const ascii = (offset, text) => bytes.length >= offset + text.length && [...text].every((char, i) => bytes[offset + i] === char.charCodeAt(0));
  if (type === 'audio/wav') return ascii(0, 'RIFF') && ascii(8, 'WAVE');
  if (type === 'audio/mpeg') return ascii(0, 'ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
  if (type === 'audio/mp4') return ascii(4, 'ftyp');
  if (type === 'audio/webm') return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  if (type === 'audio/ogg') return ascii(0, 'OggS');
  if (type === 'audio/aac') return bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0;
  return false;
}

async function uploadAudio(request, env, token, id, now) {
  const { manifest } = await readManifest(env.BUCKET, token, now, true);
  if (manifest.status !== 'draft') fail(409, '已提交的作业不能替换音频，请重新创建分享。');
  const recording = manifest.recordings.find((r) => r.id === id);
  if (!recording) fail(404, '这条录音没有被选入本次作业。');
  if (recording.expiresAt <= now) fail(410, '这条录音已过期。');
  if (normalMime(request.headers.get('Content-Type')) !== recording.mimeType) fail(415, '上传格式与选定录音不一致。');
  const lengthHeader = request.headers.get('Content-Length');
  if (lengthHeader !== null && (!/^\d+$/.test(lengthHeader) || Number(lengthHeader) !== recording.size)) fail(400, '上传长度与选定录音不一致。');
  if (!request.body) fail(400, '音频内容为空。');
  const key = audioKey(token, id);
  if (await env.BUCKET.head(key)) return json({ id, uploaded: true });
  const reader = request.body.getReader();
  const initial = []; let initialLength = 0;
  while (initialLength < 16) {
    const part = await reader.read();
    if (part.done) { await reader.cancel(); fail(400, '音频内容不完整。'); }
    initial.push(part.value); initialLength += part.value.byteLength;
    if (initialLength > recording.size) { await reader.cancel(); fail(400, '音频超过声明的大小。'); }
  }
  const prefix = new Uint8Array(Math.min(initialLength, 32)); let copied = 0;
  for (const part of initial) { const take = Math.min(prefix.length - copied, part.byteLength); if (take > 0) prefix.set(part.subarray(0, take), copied); copied += take; }
  if (!matchesAudio(prefix, recording.mimeType)) { await reader.cancel(); fail(415, '音频文件内容与格式不符。'); }
  // Workers R2 requires a known-length stream. FixedLengthStream enforces it too.
  // TransformStream is a Node-only fallback for the in-memory R2 integration tests.
  const stream = typeof FixedLengthStream === 'function' ? new FixedLengthStream(recording.size) : new TransformStream();
  const writer = stream.writable.getWriter();
  const pumping = (async () => {
    let received = 0;
    try {
      const write = async (value) => { received += value.byteLength; if (received > recording.size) fail(400, '音频超过声明的大小。'); await writer.write(value); };
      for (const part of initial) await write(part);
      for (;;) { const part = await reader.read(); if (part.done) break; await write(part.value); }
      if (received !== recording.size) fail(400, '音频内容不完整，请重新上传。');
      await writer.close();
    } catch (error) { await Promise.allSettled([writer.abort(error), reader.cancel(error)]); throw error; }
  })();
  const storing = env.BUCKET.put(key, stream.readable, {
    onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: recording.mimeType },
    customMetadata: { expiresAt: String(recording.expiresAt), size: String(recording.size) },
  }).then((stored) => {
    if (!stored) {
      const error = new HttpError(409, '这条录音已上传，请继续提交。');
      void writer.abort(error).catch(() => {});
      void reader.cancel(error).catch(() => {});
      throw error;
    }
    return stored;
  }, (error) => {
    void writer.abort(error).catch(() => {});
    void reader.cancel(error).catch(() => {});
    throw error;
  });
  try {
    const [, stored] = await Promise.all([pumping, storing]);
    if (!stored) fail(409, '这条录音已上传，请继续提交。');
    if (stored.size !== recording.size) { await env.BUCKET.delete(key); fail(400, '音频保存长度不一致，请重新上传。'); }
  } catch (error) {
    await reader.cancel().catch(() => {});
    await writer.abort(error).catch(() => {});
    throw error;
  }
  return json({ id, uploaded: true }, 201);
}

async function finalizeShare(env, token, now) {
  const { manifest, object } = await readManifest(env.BUCKET, token, now, true);
  if (manifest.status === 'published') return json({ teacherUrl: `/teacher/${token}`, expiresAt: manifest.expiresAt });
  for (const recording of manifest.recordings) {
    const audio = await env.BUCKET.head(audioKey(token, recording.id));
    if (!audio || audio.size !== recording.size) fail(409, '还有录音没有上传完成，请重试。');
    if (recording.expiresAt <= now) fail(410, '有录音已过期，请重新选择今天的作业。');
  }
  manifest.status = 'published'; manifest.publishedAt = now;
  const result = await env.BUCKET.put(manifestKey(token), JSON.stringify(manifest), manifestOptions(manifest, { etagMatches: object.etag }));
  if (!result) fail(409, '作业状态已改变，请重新提交。');
  return json({ teacherUrl: `/teacher/${token}`, expiresAt: manifest.expiresAt });
}

async function publicManifest(env, token, now) {
  const { manifest } = await readManifest(env.BUCKET, token, now);
  const recordings = manifest.recordings.filter((r) => r.expiresAt > now).map((r) => ({ ...r, audioUrl: `/api/shares/${token}/audio/${r.id}` }));
  if (!recordings.length) fail(410, '这份作业已过期。');
  return json({ date: manifest.date, publishedAt: manifest.publishedAt, expiresAt: manifest.expiresAt, recordings });
}

export function parseRange(value, size) {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) fail(416, '无效的音频范围。');
  let start, end;
  if (!match[1]) { const suffix = Number(match[2]); if (!Number.isSafeInteger(suffix) || suffix < 1) fail(416, '无效的音频范围。'); start = Math.max(0, size - suffix); end = size - 1; }
  else { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1; }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) fail(416, '音频范围超出文件大小。');
  return { offset: start, length: end - start + 1 };
}

async function publicAudio(request, env, token, id, now) {
  const { manifest } = await readManifest(env.BUCKET, token, now);
  const recording = manifest.recordings.find((r) => r.id === id);
  if (!recording) fail(404, '这条录音未提交给老师。');
  if (recording.expiresAt <= now) fail(410, '这条录音已过期。');
  let range;
  try { range = parseRange(request.headers.get('Range'), recording.size); }
  catch (error) { if (error.status === 416) return json({ error: error.message }, 416, { 'Content-Range': `bytes */${recording.size}` }); throw error; }
  const object = await env.BUCKET.get(audioKey(token, id), range ? { range } : undefined);
  if (!object) fail(404, '录音文件不存在。');
  const extra = { 'Content-Type': recording.mimeType, 'Content-Length': String(range ? range.length : recording.size), 'Accept-Ranges': 'bytes', 'Content-Disposition': `inline; filename="recording"; filename*=UTF-8''${encodeURIComponent(recording.fileName)}` };
  if (range) extra['Content-Range'] = `bytes ${range.offset}-${range.offset + range.length - 1}/${recording.size}`;
  if (request.method === 'HEAD') await object.body?.cancel();
  return new Response(request.method === 'HEAD' ? null : object.body, { status: range ? 206 : 200, headers: headers(extra) });
}

async function purgeShare(bucket, token) {
  // Removing the manifest revokes read access before slower object deletion.
  await bucket.delete(manifestKey(token));
  let cursor;
  do {
    const page = await bucket.list({ prefix: `${PREFIX}${token}/`, limit: 1000, ...(cursor ? { cursor } : {}) });
    if (page.objects.length) await bucket.delete(page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function cleanupExpired(bucket, now = Date.now(), limitPages = 20) {
  let cursor, deleted = 0, pages = 0;
  do {
    const page = await bucket.list({ prefix: PREFIX, limit: 500, include: ['customMetadata'], ...(cursor ? { cursor } : {}) });
    const expired = page.objects.filter((object) => Number(object.customMetadata?.expiresAt) > 0 && Number(object.customMetadata.expiresAt) <= now);
    for (const object of expired) {
      if (object.key.endsWith('/manifest.json')) {
        const token = object.key.slice(PREFIX.length).split('/')[0];
        if (TOKEN_RE.test(token)) await purgeShare(bucket, token);
      } else await bucket.delete(object.key);
      deleted++;
    }
    cursor = page.truncated ? page.cursor : undefined;
    pages++;
  } while (cursor && pages < limitPages);
  return { deleted, pages, more: Boolean(cursor) };
}

async function fetchAPI(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === '/api/health' && request.method === 'GET') return json({ service: 'vocal-recording-share', storageConfigured: Boolean(env.BUCKET), ownerConfigured: (typeof env.OWNER_TOKEN === 'string' && env.OWNER_TOKEN.length >= 32) || (typeof env.OWNER_TOKEN_HASH === 'string' && /^[a-f0-9]{64}$/.test(env.OWNER_TOKEN_HASH)) });
  if (url.pathname !== '/api/shares' && !url.pathname.startsWith('/api/shares/')) return json({ error: '未找到接口。' }, 404);
  if (!env.BUCKET) fail(503, '分享服务尚未配置存储。');
  const now = Date.now();
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 2 && request.method === 'POST') {
    requireUploadOrigin(request, env); await requireOwner(request, env);
    if (ctx?.waitUntil) ctx.waitUntil(cleanupExpired(env.BUCKET, now, 1).catch(() => {}));
    return createShare(request, env, now);
  }
  const token = segments[2];
  if (!TOKEN_RE.test(token || '')) fail(404, '未找到这份作业。');
  if (segments.length === 3 && request.method === 'GET') return publicManifest(env, token, now);
  if (segments.length === 5 && segments[3] === 'audio' && ID_RE.test(segments[4]) && ['GET', 'HEAD'].includes(request.method)) return publicAudio(request, env, token, segments[4], now);
  requireUploadOrigin(request, env); await requireOwner(request, env);
  if (segments.length === 3 && request.method === 'DELETE') { await purgeShare(env.BUCKET, token); return json({ revoked: true }); }
  if (segments.length === 4 && segments[3] === 'finalize' && request.method === 'POST') return finalizeShare(env, token, now);
  if (segments.length === 5 && segments[3] === 'audio' && ID_RE.test(segments[4]) && request.method === 'PUT') return uploadAudio(request, env, token, segments[4], now);
  return json({ error: '不支持这个操作。' }, 405);
}

export default {
  async fetch(request, env, ctx) {
    let response;
    try {
      if (request.method === 'OPTIONS' && new URL(request.url).pathname.startsWith('/api/')) {
        requireUploadOrigin(request, env);
        const requestedMethod = request.headers.get('Access-Control-Request-Method');
        if (requestedMethod && !['GET', 'HEAD', 'POST', 'PUT', 'DELETE'].includes(requestedMethod)) fail(405, '不支持这个操作。');
        const requestedHeaders = (request.headers.get('Access-Control-Request-Headers') || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
        if (requestedHeaders.some((name) => !['authorization', 'content-type'].includes(name))) fail(403, '不支持这些上传请求头。');
        response = new Response(null, { status: 204, headers: headers() });
      } else response = await fetchAPI(request, env, ctx);
    } catch (error) { response = json({ error: error instanceof HttpError ? error.message : '分享服务暂时不可用，请稍后重试。' }, error instanceof HttpError ? error.status : 500); }
    const origin = allowedOrigin(request, env);
    if (origin) {
      response.headers.set('Access-Control-Allow-Origin', origin);
      response.headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE, OPTIONS');
      response.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      response.headers.set('Access-Control-Max-Age', '600');
      response.headers.append('Vary', 'Origin');
    }
    return response;
  },
  async scheduled(controller, env, ctx) {
    const run = cleanupExpired(env.BUCKET, controller.scheduledTime || Date.now(), 100);
    if (ctx?.waitUntil) ctx.waitUntil(run);
    else await run;
  },
};
