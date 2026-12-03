// Isolated namespace so the build can inline this module next to sharing APIs.
export const practiceApi = (() => {
  const RETENTION = 72 * 60 * 60 * 1000;
  const MAX_RECORDING = 95 * 1024 * 1024;
  const RECORDING_PREFIX = 'practice-recordings/';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const TYPES = new Set(['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/ogg', 'audio/aac']);
  const tracks = Object.freeze({
    closed: { size: 14684238, mimeType: 'audio/wav', sha256: '2279497f834fef9188abc8a20bff3a3d5a6a6b7d384f152823dd4107eebf7140' },
    register: { size: 978094, mimeType: 'audio/mpeg', sha256: '8dbdf6becf553d73b664db39722ee0760317ed8b6af80a4d60a3118cd760d7f1' },
    pharyngeal: { size: 1623214, mimeType: 'audio/mpeg', sha256: 'ad8092fc5cfb6cabd66c3b783f4945c91c2b6d00642533d9f063775585461df3' },
    'weak-mix': { size: 1906590, mimeType: 'audio/mpeg', sha256: '873b12b5ea7b40d350b715a77a97c882090203c713269b4b3a7158674feeb898' },
    bor: { size: 11241770, mimeType: 'audio/wav', sha256: 'd7cd17ef194842da4afbca3eadf552d28615b1472b92cfebb3b8a0cedca1cd06' },
    ballad: { size: 8665088, mimeType: 'audio/mpeg', sha256: '116d95cb27cf5a039c63ec997a1a497fa7ce1e30a8379a0df751ef231359c0e9' },
    rnb: { size: 52560850, mimeType: 'audio/wav', sha256: 'ec9c49d6107d387058d8597d362c7d3b9b9a59ae4d426389245927e0f48cf087' },
    groove: { size: 8642351, mimeType: 'audio/mpeg', sha256: '7e5f9a4842b989576dac045d452aecd60299ca2e9453e8b7c1689c0b5bc864d9' },
  });
  const encoder = new TextEncoder();
  class ApiError extends Error { constructor(status, message) { super(message); this.status = status; } }
  const reject = (status, message) => { throw new ApiError(status, message); };
  const commonHeaders = { 'Cache-Control': 'no-store, max-age=0', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow, noarchive' };
  const responseJSON = (value, status = 200, extra = {}) => new Response(JSON.stringify(value), { status, headers: { ...commonHeaders, 'Content-Type': 'application/json; charset=utf-8', ...extra } });
  const mime = (type) => {
    const basic = String(type || '').split(';')[0].toLowerCase().trim();
    return ({ 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav', 'audio/x-m4a': 'audio/mp4', 'audio/mp3': 'audio/mpeg' })[basic] || basic;
  };
  const metadataKey = (id) => `${RECORDING_PREFIX}${id}/meta.json`;
  const dataKey = (id) => `${RECORDING_PREFIX}${id}/audio`;
  const recordOptions = (row, onlyIf) => ({ httpMetadata: { contentType: 'application/json' }, customMetadata: { expiresAt: String(row.expiresAt) }, ...(onlyIf ? { onlyIf } : {}) });

  async function authorize(request, env) {
    const hasHash = typeof env.OWNER_TOKEN_HASH === 'string' && /^[a-f0-9]{64}$/.test(env.OWNER_TOKEN_HASH);
    if (!hasHash && (typeof env.OWNER_TOKEN !== 'string' || env.OWNER_TOKEN.length < 32)) return false;
    const matched = /^Bearer (.{1,1024})$/.exec(request.headers.get('Authorization') || '');
    if (!matched) return false;
    const left = await crypto.subtle.digest('SHA-256',encoder.encode(matched[1]));
    const b = hasHash ? Uint8Array.from(env.OWNER_TOKEN_HASH.match(/../g),value=>Number.parseInt(value,16)) : new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(env.OWNER_TOKEN)));
    const a = new Uint8Array(left); let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  const MEDIA_SESSION_MS = 30 * 60 * 1000;
  function mediaSecret(env) {
    if (typeof env.PRACTICE_MEDIA_SECRET === 'string' && /^[a-f0-9]{64}$/.test(env.PRACTICE_MEDIA_SECRET)) return env.PRACTICE_MEDIA_SECRET;
    return typeof env.OWNER_TOKEN === 'string' && env.OWNER_TOKEN.length >= 32 ? env.OWNER_TOKEN : null;
  }

  async function mediaSignature(secret, expiresAt) {
    const key = await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const bytes = new Uint8Array(await crypto.subtle.sign('HMAC',key,encoder.encode(`practice-media:${expiresAt}`)));
    return [...bytes].map(value=>value.toString(16).padStart(2,'0')).join('');
  }

  async function mediaAuthorized(request, env, now) {
    const secret = mediaSecret(env);
    if (!secret) return false;
    const value = (request.headers.get('Cookie') || '').split(';').map(part=>part.trim()).find(part=>part.startsWith('vocal_media='));
    const match = /^vocal_media=(\d{13})\.([a-f0-9]{64})$/.exec(value || '');
    if (!match) return false;
    const expiresAt = Number(match[1]);
    if (expiresAt <= now || expiresAt > now + MEDIA_SESSION_MS) return false;
    const actual = match[2], expected = await mediaSignature(secret,expiresAt);
    let difference = 0;
    for (let i=0; i<expected.length; i++) difference |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
    return difference === 0;
  }

  function permittedOrigin(request, env) {
    const origin = request.headers.get('Origin');
    if (!origin) return null;
    const set = new Set([new URL(request.url).origin, 'http://localhost:4173', 'http://127.0.0.1:4173']);
    for (const candidate of String(env.ALLOWED_UPLOAD_ORIGINS || '').split(',')) {
      const value = candidate.trim();
      try { if (new URL(value).origin === value && /^https?:/.test(value)) set.add(value); } catch { /* invalid config is ignored */ }
    }
    return set.has(origin) ? origin : null;
  }

  async function readSmallJSON(request) {
    if (mime(request.headers.get('Content-Type')) !== 'application/json' || !request.body) reject(415, '请提交有效的 JSON 录音信息。');
    const reader = request.body.getReader(), chunks = []; let size = 0;
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 8192) { await reader.cancel(); reject(413, '录音信息过大。'); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const value of chunks) { bytes.set(value, offset); offset += value.byteLength; }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { reject(400, '录音信息不是有效 JSON。'); }
  }

  function text(value, maximum, label, optional = false) {
    if (typeof value !== 'string' || value.length > maximum || (!optional && !value.trim()) || /[\u0000-\u001f\u007f]/.test(value)) reject(400, `${label}无效。`);
    return value.trim();
  }
  function normalizeRow(source, now) {
    if (!source || !UUID.test(source.id || '')) reject(400, '录音编号无效。');
    if (!Object.hasOwn(tracks, source.templateId)) reject(400, '练习编号无效。');
    if (!Number.isSafeInteger(source.createdAt) || source.createdAt > now || source.createdAt <= now - RETENTION) reject(400, '只能同步最近 72 小时内的录音。');
    if (!Number.isFinite(source.duration) || source.duration < 0 || source.duration > 902) reject(400, '录音时长无效。');
    if (!Number.isSafeInteger(source.size) || source.size < 16 || source.size > MAX_RECORDING) reject(413, '录音大小超出限制。');
    const type = mime(source.mimeType); if (!TYPES.has(type)) reject(415, '不支持这种录音格式。');
    const fileName = text(source.fileName, 180, '录音文件名');
    if (/[<>:"/\\|?*]/.test(fileName) || /[. ]$/.test(fileName)) reject(400, '录音文件名无效。');
    return {
      id: source.id.toLowerCase(), templateId: source.templateId,
      exerciseName: text(source.exerciseName, 80, '练习名称'), category: text(source.category ?? '', 40, '分类', true),
      fileName, createdAt: source.createdAt, expiresAt: source.createdAt + RETENTION,
      duration: source.duration, mimeType: type, size: source.size,
    };
  }
  const sameRow = (a, b) => ['id','templateId','exerciseName','category','fileName','createdAt','expiresAt','duration','mimeType','size'].every((key) => a[key] === b[key]);

  async function getRow(bucket, id, now, allowDeleted = false) {
    const object = await bucket.get(metadataKey(id));
    if (!object) reject(404, '这条录音尚未同步或已清理。');
    const row = await object.json();
    if (row.expiresAt <= now) reject(410, '这条录音已超过三天保留期。');
    if (row.status === 'deleted' && !allowDeleted) reject(410, '这条录音已在其他设备删除。');
    return { row, object };
  }

  function signature(bytes, type) {
    const ascii = (offset, value) => bytes.length >= offset + value.length && [...value].every((char, i) => bytes[offset + i] === char.charCodeAt(0));
    if (type === 'audio/wav') return ascii(0, 'RIFF') && ascii(8, 'WAVE');
    if (type === 'audio/mpeg') return ascii(0, 'ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
    if (type === 'audio/mp4') return ascii(4, 'ftyp');
    if (type === 'audio/webm') return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    if (type === 'audio/ogg') return ascii(0, 'OggS');
    if (type === 'audio/aac') return bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0;
    return false;
  }

  async function storeAudio(request, bucket, key, expected, extra = {}, requireLength = false) {
    if (mime(request.headers.get('Content-Type')) !== expected.mimeType) reject(415, '音频格式与预期不一致。');
    const declared = request.headers.get('Content-Length');
    if (requireLength && declared === null) reject(411, '上传示范音频需要明确文件长度。');
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== expected.size)) reject(400, '音频长度与预期不一致。');
    if (!request.body) reject(400, '音频内容为空。');
    const existing = await bucket.head(key); if (existing) return { existing: true, object: existing };
    const reader = request.body.getReader(), initial = []; let length = 0;
    while (length < 16) {
      const part = await reader.read(); if (part.done) { await reader.cancel(); reject(400, '音频不完整。'); }
      initial.push(part.value); length += part.value.byteLength;
      if (length > expected.size) { await reader.cancel(); reject(400, '音频超过声明大小。'); }
    }
    const first = new Uint8Array(Math.min(length, 32)); let offset = 0;
    for (const part of initial) { const take = Math.min(first.length - offset, part.byteLength); if (take > 0) first.set(part.subarray(0, take), offset); offset += take; }
    if (!signature(first, expected.mimeType)) { await reader.cancel(); reject(415, '文件内容不符合音频格式。'); }
    const stream = typeof FixedLengthStream === 'function' ? new FixedLengthStream(expected.size) : new TransformStream();
    const writer = stream.writable.getWriter();
    const pumping = (async () => {
      let received = 0;
      try {
        const write = async (part) => { received += part.byteLength; if (received > expected.size) reject(400, '音频超过声明大小。'); await writer.write(part); };
        for (const part of initial) await write(part);
        for (;;) { const part = await reader.read(); if (part.done) break; await write(part.value); }
        if (received !== expected.size) reject(400, '音频未完整上传。');
        await writer.close();
      } catch (error) { await Promise.allSettled([writer.abort(error), reader.cancel(error)]); throw error; }
    })();
    const storing = bucket.put(key, stream.readable, { onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: expected.mimeType }, ...extra }).then((object) => {
      if (!object) { const error = new ApiError(409, '音频已上传，请重试同步状态。'); void writer.abort(error).catch(() => {}); void reader.cancel(error).catch(() => {}); throw error; }
      return object;
    }, (error) => { void writer.abort(error).catch(() => {}); void reader.cancel(error).catch(() => {}); throw error; });
    try {
      const [, object] = await Promise.all([pumping, storing]);
      if (object.size !== expected.size) { await bucket.delete(key); reject(400, '保存的音频长度不一致。'); }
      return { existing: false, object };
    } catch (error) { void writer.abort(error).catch(() => {}); void reader.cancel(error).catch(() => {}); throw error; }
  }

  function byteRange(value, size) {
    if (!value) return null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(value);
    if (!match || (!match[1] && !match[2])) reject(416, '无效的音频范围。');
    let start, end;
    if (!match[1]) { const suffix = Number(match[2]); if (!Number.isSafeInteger(suffix) || suffix < 1) reject(416, '无效的音频范围。'); start = Math.max(0, size - suffix); end = size - 1; }
    else { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1; }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) reject(416, '音频范围超出大小。');
    return { offset: start, length: end - start + 1 };
  }

  async function readAudio(request, bucket, key, expected) {
    let range;
    try { range = byteRange(request.headers.get('Range'), expected.size); }
    catch (error) { if (error.status === 416) return responseJSON({ error: error.message }, 416, { 'Content-Range': `bytes */${expected.size}` }); throw error; }
    const object = await bucket.get(key, range ? { range } : undefined);
    if (!object) reject(404, '音频尚未上传。');
    const headers = { ...commonHeaders, 'Content-Type': expected.mimeType, 'Content-Length': String(range ? range.length : expected.size), 'Accept-Ranges': 'bytes' };
    if (range) headers['Content-Range'] = `bytes ${range.offset}-${range.offset + range.length - 1}/${expected.size}`;
    if (request.method === 'HEAD') await object.body?.cancel();
    return new Response(request.method === 'HEAD' ? null : object.body, { status: range ? 206 : 200, headers });
  }

  function mobileTrack(env,id) {
    return Object.hasOwn(env.PRACTICE_MOBILE_TRACKS || {},id) ? env.PRACTICE_MOBILE_TRACKS[id] : null;
  }

  async function track(request, env, id, variantUpload) {
    if (!Object.hasOwn(tracks, id)) reject(404, '未找到示范音频。');
    const mobile = mobileTrack(env,id);
    const mobileKey = `practice-playback/v1/${id}`;
    if (variantUpload && !mobile) reject(404,'这首练习曲没有手机播放副本。');
    const expected = variantUpload ? mobile : tracks[id];
    const key = variantUpload ? mobileKey : `practice-tracks/${id}`;
    if (!variantUpload && ['GET','HEAD'].includes(request.method)) {
      const ready = mobile && await env.BUCKET.head(mobileKey);
      if (ready && ready.size === mobile.size && ready.customMetadata?.sha256 === mobile.sha256) {
        return readAudio(request,env.BUCKET,mobileKey,mobile);
      }
      return readAudio(request, env.BUCKET, key, expected);
    }
    if (request.method !== 'PUT') reject(405, '不支持这个操作。');
    const result = await storeAudio(request, env.BUCKET, key, expected, { sha256: expected.sha256, customMetadata: { sha256: expected.sha256, permanent: 'true' } }, true);
    if (result.existing && (result.object.size !== expected.size || result.object.customMetadata?.sha256 !== expected.sha256)) reject(409, '已存在不同的永久示范文件，请检查部署。');
    return responseJSON({ id, stored: true, size: expected.size }, result.existing ? 200 : 201);
  }

  async function reserveRecording(request, env, now) {
    const normalized = normalizeRow(await readSmallJSON(request), now), key = metadataKey(normalized.id);
    const existing = await env.BUCKET.get(key);
    if (existing) {
      const old = await existing.json();
      if (old.status === 'deleted') reject(410, '这条录音已删除，不会重新同步。');
      if (old.expiresAt <= now) reject(410, '这条录音已过期。');
      if (!sameRow(old, normalized)) reject(409, '相同编号的录音信息不一致。');
      return responseJSON({ id: normalized.id, ready: old.status === 'ready', uploadUrl: `/api/practice/recordings/${normalized.id}/audio` });
    }
    const row = { ...normalized, status: 'pending' };
    const stored = await env.BUCKET.put(key, JSON.stringify(row), recordOptions(row, { etagDoesNotMatch: '*' }));
    if (!stored) reject(409, '另一台设备正在同步这条录音，请重试。');
    return responseJSON({ id: row.id, ready: false, uploadUrl: `/api/practice/recordings/${row.id}/audio` }, 201);
  }

  async function uploadRecording(request, env, id, now) {
    const { row, object } = await getRow(env.BUCKET, id, now);
    if (row.status === 'ready') return responseJSON({ id, ready: true });
    await storeAudio(request, env.BUCKET, dataKey(id), row, { customMetadata: { expiresAt: String(row.expiresAt) } });
    if (row.expiresAt <= Date.now()) { await env.BUCKET.delete(dataKey(id)); reject(410, '上传期间录音已过期。'); }
    const ready = { ...row, status: 'ready', syncedAt: now };
    const saved = await env.BUCKET.put(metadataKey(id), JSON.stringify(ready), recordOptions(ready, { etagMatches: object.etag }));
    if (!saved) {
      const current = await env.BUCKET.get(metadataKey(id));
      const latest = current ? await current.json() : null;
      if (latest?.status === 'ready' && sameRow(latest, row)) return responseJSON({ id, ready: true });
      if (!latest || latest.status === 'deleted') await env.BUCKET.delete(dataKey(id));
      reject(409, '录音状态已改变，请重新同步。');
    }
    return responseJSON({ id, ready: true }, 201);
  }

  async function deleteRecording(env, id, now) {
    const key = metadataKey(id), existing = await env.BUCKET.get(key);
    const old = existing ? await existing.json() : null;
    const expiresAt = old?.expiresAt > now ? old.expiresAt : now + RETENTION;
    if (old?.status === 'deleted') return responseJSON({ id, deleted: true });
    const row = { id, status: 'deleted', deletedAt: now, expiresAt };
    const stored = await env.BUCKET.put(key, JSON.stringify(row), recordOptions(row, existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: '*' }));
    if (!stored) reject(409, '另一台设备刚刚修改录音，请重试删除。');
    await env.BUCKET.delete(dataKey(id));
    return responseJSON({ id, deleted: true });
  }

  async function listRecordings(env, now) {
    const recordings = [], deleted = []; let cursor, pages = 0;
    do {
      const page = await env.BUCKET.list({ prefix: RECORDING_PREFIX, limit: 500, ...(cursor ? { cursor } : {}) });
      for (const object of page.objects) {
        if (!object.key.endsWith('/meta.json')) continue;
        const data = await env.BUCKET.get(object.key); if (!data) continue;
        const row = await data.json(); if (row.expiresAt <= now) continue;
        if (row.status === 'deleted') deleted.push({ id: row.id, deletedAt: row.deletedAt, expiresAt: row.expiresAt });
        else if (row.status === 'ready') { const { status, syncedAt, ...metadata } = row; recordings.push({ ...metadata, audioUrl: `/api/practice/recordings/${row.id}/audio` }); }
      }
      cursor = page.truncated ? page.cursor : undefined;
      if (++pages >= 20 && cursor) reject(503, '录音数量过多，请稍后重试。');
    } while (cursor);
    recordings.sort((a, b) => b.createdAt - a.createdAt);
    return responseJSON({ recordings, deleted, serverTime: now });
  }

  async function cleanup(bucket, now = Date.now(), maxPages = 100) {
    let cursor, pages = 0, deleted = 0;
    do {
      const page = await bucket.list({ prefix: RECORDING_PREFIX, limit: 500, include: ['customMetadata'], ...(cursor ? { cursor } : {}) });
      const expired = page.objects.filter((object) => Number(object.customMetadata?.expiresAt) > 0 && Number(object.customMetadata.expiresAt) <= now).map((object) => object.key);
      if (expired.length) { await bucket.delete(expired); deleted += expired.length; }
      cursor = page.truncated ? page.cursor : undefined; pages++;
    } while (cursor && pages < maxPages);
    return { deleted, pages, more: Boolean(cursor) };
  }

  async function route(request, env, context) {
    const url = new URL(request.url), path = url.pathname;
    if (!path.startsWith('/api/practice/')) return responseJSON({ error: '未找到接口。' }, 404);
    const now = Date.now();
    const trackMatch = /^\/api\/practice\/track\/([a-z0-9-]+)(\/mobile)?$/.exec(path);
    // Only native playback of permanent tracks may use the short-lived read cookie.
    const mediaAccess = trackMatch && !trackMatch[2] && ['GET','HEAD'].includes(request.method) && await mediaAuthorized(request,env,now);
    if (!mediaAccess && !await authorize(request, env)) reject(401, '请使用自己的完整练声链接。');
    if (!env.BUCKET) reject(503, '练声同步服务尚未配置存储。');
    const origin = request.headers.get('Origin');
    if (origin && !permittedOrigin(request, env)) reject(403, '这个网页地址未获准访问练声资料。');
    if (path === '/api/practice/playback' && request.method === 'POST') {
      const secret = mediaSecret(env);
      if (url.protocol !== 'https:' || !secret) reject(501,'该服务使用音频下载方式。');
      const expiresAt = now + MEDIA_SESSION_MS;
      const signature = await mediaSignature(secret,expiresAt);
      return responseJSON({ready:true,expiresAt},200,{'Set-Cookie':`vocal_media=${expiresAt}.${signature}; Max-Age=${MEDIA_SESSION_MS/1000}; Path=/api/practice/track/; Secure; HttpOnly; SameSite=Strict`});
    }
    if (path === '/api/practice/catalog' && request.method === 'GET') {
      if (!Array.isArray(env.PRACTICE_CATALOG)) reject(503, '练习目录尚未配置。');
      return responseJSON(env.PRACTICE_CATALOG);
    }
    if (trackMatch) return track(request, env, trackMatch[1], Boolean(trackMatch[2]));
    if (path === '/api/practice/recordings') {
      if (context?.waitUntil) context.waitUntil(cleanup(env.BUCKET, now, 1).catch(() => {}));
      if (request.method === 'GET') return listRecordings(env, now);
      if (request.method === 'POST') return reserveRecording(request, env, now);
      reject(405, '不支持这个操作。');
    }
    const matched = /^\/api\/practice\/recordings\/([^/]+)(\/audio)?$/.exec(path);
    if (!matched || !UUID.test(matched[1])) reject(404, '未找到录音。');
    const id = matched[1].toLowerCase();
    if (request.method === 'DELETE' && !matched[2]) return deleteRecording(env, id, now);
    if (request.method === 'PUT' && matched[2]) return uploadRecording(request, env, id, now);
    if (request.method === 'GET' || request.method === 'HEAD') {
      const { row } = await getRow(env.BUCKET, id, now); if (row.status !== 'ready') reject(404, '录音尚未同步完成。');
      return readAudio(request, env.BUCKET, dataKey(id), row);
    }
    reject(405, '不支持这个操作。');
  }

  async function fetch(request, env, context) {
    let response;
    try {
      if (request.method === 'OPTIONS') {
        if (!permittedOrigin(request, env)) reject(403, '这个网页地址未获准访问练声资料。');
        const method = request.headers.get('Access-Control-Request-Method');
        if (method && !['GET','HEAD','POST','PUT','DELETE'].includes(method)) reject(405, '不支持这个操作。');
        const requested = (request.headers.get('Access-Control-Request-Headers') || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
        if (requested.some((name) => !['authorization','content-type','range'].includes(name))) reject(403, '不支持这些请求头。');
        response = new Response(null, { status: 204, headers: commonHeaders });
      } else response = await route(request, env, context);
    } catch (error) { response = responseJSON({ error: error instanceof ApiError ? error.message : '练声同步服务暂时不可用，请稍后重试。' }, error instanceof ApiError ? error.status : 500); }
    const origin = permittedOrigin(request, env);
    if (origin) {
      response.headers.set('Access-Control-Allow-Origin', origin);
      response.headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE, OPTIONS');
      response.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
      response.headers.set('Access-Control-Max-Age', '600'); response.headers.append('Vary', 'Origin');
    }
    return response;
  }

  return { fetch, cleanup, authorize, tracks };
})();

export default practiceApi;
