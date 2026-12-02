/**
 * Durable, single-process R2 subset for the self-hosted Node server.
 * Each committed object is ONE atomic file (metadata header + streamed body).
 * Keys never become paths. Per-root/per-key locks are shared across instances.
 * Do not run multiple Node processes against one directory without an OS lock.
 */
import { constants } from 'node:fs';
import { mkdir, open, realpath, readdir, rename, unlink } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { resolve, join } from 'node:path';
import { Readable } from 'node:stream';

const MAGIC = Buffer.from('VDISK001');
const HEADER_BYTES = 16 * 1024;
const MAX_METADATA_BYTES = 8 * 1024;
const DEFAULT_CAP = 100 * 1024 * 1024;
const ROOTS = new Map();
const FILE_RE = /^[a-f0-9]{64}\.vobj$/;
const HTTP_FIELDS = { contentType: 'Content-Type', contentLanguage: 'Content-Language', contentDisposition: 'Content-Disposition', contentEncoding: 'Content-Encoding', cacheControl: 'Cache-Control' };

export class DiskBucketError extends Error {
  constructor(code, message, status = 500) { super(message); this.name = 'DiskBucketError'; this.code = code; this.status = status; }
}

function keyText(key, prefix = false) {
  if (typeof key !== 'string' || (!prefix && !key) || Buffer.byteLength(key) > 1024 || /[\\:\u0000-\u001f\u007f]/.test(key) || key.startsWith('/') || key.split('/').some((part, index, parts) => part === '.' || part === '..' || (!part && !(prefix && index === parts.length - 1)))) throw new TypeError('Invalid object key.');
  return key;
}
const digestKey = key => createHash('sha256').update(key).digest('hex');
const fileFor = (state, key) => join(state.root, `${digestKey(key)}.vobj`);

function metadataOptions(options) {
  const customMetadata = {};
  if (options.customMetadata !== undefined && (!options.customMetadata || typeof options.customMetadata !== 'object' || Array.isArray(options.customMetadata))) throw new TypeError('Invalid custom metadata.');
  for (const [key, value] of Object.entries(options.customMetadata || {})) {
    if (!key || typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(key)) throw new TypeError('Custom metadata keys and values must be strings.');
    Object.defineProperty(customMetadata, key, { value, enumerable: true, configurable: true, writable: true });
  }
  if (Buffer.byteLength(JSON.stringify(customMetadata)) > MAX_METADATA_BYTES) throw new TypeError('Custom metadata exceeds 8 KiB.');
  const httpMetadata = {};
  const supplied = options.httpMetadata || {};
  for (const [field, header] of Object.entries(HTTP_FIELDS)) {
    const value = supplied instanceof Headers ? supplied.get(header) : supplied[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || value.length > 2048 || /[\r\n\u0000]/.test(value)) throw new TypeError('Invalid HTTP metadata.');
    httpMetadata[field] = value;
  }
  const expiry = supplied instanceof Headers ? supplied.get('Expires') : supplied.cacheExpiry;
  if (expiry !== undefined && expiry !== null) {
    const date = new Date(expiry);
    if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid HTTP cache expiry.');
    httpMetadata.cacheExpiry = date.toISOString();
  }
  return { customMetadata, httpMetadata };
}

function checksum(value) {
  if (value === undefined) return null;
  let result;
  if (typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)) result = Buffer.from(value, 'hex');
  else if (typeof value === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(value)) result = Buffer.from(value, 'base64');
  else if (value instanceof ArrayBuffer) result = Buffer.from(value);
  else if (ArrayBuffer.isView(value)) result = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (!result || result.length !== 32) throw new TypeError('sha256 must contain exactly 32 checksum bytes.');
  return Buffer.from(result);
}

function etags(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Invalid conditional etag.');
  return value.split(',').map(part => {
    const item = part.trim();
    if (item === '*') return item;
    const match = /^(?:"([a-zA-Z0-9_-]+)"|([a-zA-Z0-9_-]+))$/.exec(item);
    if (!match) throw new TypeError('Invalid conditional etag.');
    return match[1] || match[2];
  });
}

function conditional(options) {
  const input = options.onlyIf;
  if (!input) return () => true;
  const matches = input instanceof Headers ? input.get('If-Match') : input.etagMatches;
  const notMatches = input instanceof Headers ? input.get('If-None-Match') : input.etagDoesNotMatch;
  const yes = matches === undefined || matches === null ? null : etags(matches);
  const no = notMatches === undefined || notMatches === null ? null : etags(notMatches);
  return old => (!yes || Boolean(old) && (yes.includes('*') || yes.includes(old.etag))) && (!no || !old || !(no.includes('*') || no.includes(old.etag)));
}

async function serial(state, key, action) {
  const hash = digestKey(key);
  const previous = state.locks.get(hash) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  state.locks.set(hash, current);
  await previous;
  try { return await action(); }
  finally { release(); if (state.locks.get(hash) === current) state.locks.delete(hash); }
}

async function syncDirectory(root) {
  let handle;
  try { handle = await open(root, constants.O_RDONLY); await handle.sync(); }
  catch (error) {
    // Windows does not expose directory fsync through Node; files are still fsynced.
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EISDIR', 'EINVAL', 'ENOTSUP'].includes(error.code)) throw error;
  } finally { await handle?.close(); }
}

async function readExactly(handle, buffer, position) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (!bytesRead) throw new DiskBucketError('CORRUPT_OBJECT', 'Stored object header is incomplete.');
    offset += bytesRead;
  }
}

async function readHeader(handle, expectedHash) {
  const prefix = Buffer.alloc(12);
  await readExactly(handle, prefix, 0);
  const headerLength = prefix.readUInt32BE(8);
  if (!prefix.subarray(0, 8).equals(MAGIC) || headerLength < 2 || headerLength > HEADER_BYTES - 12) throw new DiskBucketError('CORRUPT_OBJECT', 'Stored object format is invalid.');
  const json = Buffer.alloc(headerLength);
  await readExactly(handle, json, 12);
  let record;
  try { record = JSON.parse(json.toString('utf8')); keyText(record.key); } catch { throw new DiskBucketError('CORRUPT_OBJECT', 'Stored object metadata is invalid.'); }
  if (record.format !== 1 || digestKey(record.key) !== expectedHash || !Number.isSafeInteger(record.size) || record.size < 0 || !/^[a-f0-9]{32}$/.test(record.etag) || !/^[a-f0-9]{64}$/.test(record.sha256) || !Number.isFinite(Date.parse(record.uploaded)) || !record.httpMetadata || !record.customMetadata) throw new DiskBucketError('CORRUPT_OBJECT', 'Stored object metadata is invalid.');
  const stat = await handle.stat();
  if (!stat.isFile() || stat.size !== HEADER_BYTES + record.size) throw new DiskBucketError('CORRUPT_OBJECT', 'Stored object length is invalid.');
  return record;
}

async function openObject(state, key) {
  let handle;
  try {
    handle = await open(fileFor(state, key), constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const record = await readHeader(handle, digestKey(key));
    return { handle, record };
  } catch (error) {
    await handle?.close();
    if (error.code === 'ENOENT') { state.index.delete(key); return null; }
    throw error;
  }
}

async function initialize(directory) {
  if (typeof directory !== 'string' || !directory.trim()) throw new TypeError('A persistent bucket directory is required.');
  const absolute = resolve(directory);
  await mkdir(absolute, { recursive: true, mode: 0o700 });
  const root = await realpath(absolute);
  const stateKey = process.platform === 'win32' ? root.toLowerCase() : root;
  if (!ROOTS.has(stateKey)) {
    const loading = (async () => {
      const state = { root, index: new Map(), locks: new Map() };
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!FILE_RE.test(entry.name)) continue; // Incomplete crash .part files are never published.
        if (!entry.isFile() || entry.isSymbolicLink()) throw new DiskBucketError('CORRUPT_OBJECT', 'Unexpected entry in the bucket directory.');
        const handle = await open(join(root, entry.name), constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        try { const record = await readHeader(handle, entry.name.slice(0, 64)); state.index.set(record.key, record); }
        finally { await handle.close(); }
      }
      return state;
    })();
    ROOTS.set(stateKey, loading);
    loading.catch(() => { if (ROOTS.get(stateKey) === loading) ROOTS.delete(stateKey); });
  }
  return ROOTS.get(stateKey);
}

function view(record, include = ['httpMetadata', 'customMetadata']) {
  const result = {
    key: record.key, version: record.version, size: record.size,
    etag: record.etag, httpEtag: `"${record.etag}"`,
    uploaded: new Date(record.uploaded), storageClass: 'Standard',
    checksums: { sha256: Uint8Array.from(Buffer.from(record.sha256, 'hex')).buffer },
  };
  if (include.includes('customMetadata')) result.customMetadata = { ...record.customMetadata };
  if (include.includes('httpMetadata')) {
    result.httpMetadata = { ...record.httpMetadata };
    if (result.httpMetadata.cacheExpiry) result.httpMetadata.cacheExpiry = new Date(result.httpMetadata.cacheExpiry);
  }
  Object.defineProperty(result, 'writeHttpMetadata', { value(headers) {
    for (const [field, header] of Object.entries(HTTP_FIELDS)) if (record.httpMetadata[field] !== undefined) headers.set(header, record.httpMetadata[field]);
    if (record.httpMetadata.cacheExpiry) headers.set('Expires', new Date(record.httpMetadata.cacheExpiry).toUTCString());
  } });
  return result;
}

function asBuffer(value) {
  if (typeof value === 'string') return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('Object streams must yield strings or bytes.');
}

async function* bodyChunks(value) {
  if (typeof value === 'string' || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) { yield asBuffer(value); return; }
  if (value instanceof Blob) value = value.stream();
  if (value?.getReader) {
    const reader = value.getReader(); let complete = false;
    try {
      for (;;) { const part = await reader.read(); if (part.done) { complete = true; break; } yield asBuffer(part.value); }
    } finally { if (!complete) await reader.cancel().catch(() => {}); reader.releaseLock(); }
    return;
  }
  if (value?.[Symbol.asyncIterator]) { for await (const chunk of value) yield asBuffer(chunk); return; }
  if (value === null || value === undefined) return;
  throw new TypeError('Unsupported object body.');
}

function cancelBody(value) {
  if (typeof value?.cancel === 'function') void value.cancel().catch(() => {});
  else if (typeof value?.destroy === 'function') value.destroy();
}

async function writeExactly(handle, buffer, position) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position + offset);
    if (!bytesWritten) throw new DiskBucketError('WRITE_FAILED', 'Object write made no progress.');
    offset += bytesWritten;
  }
}

function objectRange(range, size) {
  if (!range) return null;
  let offset, length;
  if (range.suffix !== undefined) {
    if (!Number.isSafeInteger(range.suffix) || range.suffix < 1) throw new DiskBucketError('INVALID_RANGE', 'Invalid object range.', 416);
    length = Math.min(size, range.suffix); offset = size - length;
  } else {
    offset = range.offset ?? 0;
    length = range.length ?? size - offset;
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 1 || offset >= size) throw new DiskBucketError('INVALID_RANGE', 'Invalid object range.', 416);
    length = Math.min(length, size - offset);
  }
  if (!length) throw new DiskBucketError('INVALID_RANGE', 'Invalid object range.', 416);
  return { offset, length };
}

export class DiskBucket {
  #state;
  constructor(directory, { maxObjectBytes = DEFAULT_CAP } = {}) {
    if (!Number.isSafeInteger(maxObjectBytes) || maxObjectBytes < 1) throw new TypeError('maxObjectBytes must be a positive integer.');
    this.maxObjectBytes = maxObjectBytes;
    this.#state = initialize(directory);
    this.#state.catch(() => {}); // ready()/first operation reports initialization errors.
  }

  async ready() { await this.#state; return this; }

  async put(key, value, options = {}) {
    keyText(key);
    const extras = metadataOptions(options), expectedHash = checksum(options.sha256), accepts = conditional(options);
    const knownSize = typeof value === 'string' ? Buffer.byteLength(value) : value instanceof Blob ? value.size : value instanceof ArrayBuffer ? value.byteLength : ArrayBuffer.isView(value) ? value.byteLength : undefined;
    const expectedSize = options.expectedSize ?? knownSize;
    if (expectedSize !== undefined && (!Number.isSafeInteger(expectedSize) || expectedSize < 0)) throw new TypeError('expectedSize must be a nonnegative integer.');
    if (expectedSize > this.maxObjectBytes || knownSize > this.maxObjectBytes) { cancelBody(value); throw new DiskBucketError('OBJECT_TOO_LARGE', 'Object exceeds the configured streaming limit.', 413); }
    const state = await this.#state;
    return serial(state, key, async () => {
      if (!accepts(state.index.get(key))) { cancelBody(value); return null; }
      const temporary = join(state.root, `${digestKey(key)}.${randomBytes(16).toString('hex')}.part`);
      let handle, committed = false;
      try {
        handle = await open(temporary, 'wx', 0o600);
        await handle.truncate(HEADER_BYTES);
        const hasher = createHash('sha256'); let size = 0;
        for await (const chunk of bodyChunks(value)) {
          if (size + chunk.byteLength > this.maxObjectBytes) throw new DiskBucketError('OBJECT_TOO_LARGE', 'Object exceeds the configured streaming limit.', 413);
          if (expectedSize !== undefined && size + chunk.byteLength > expectedSize) throw new DiskBucketError('SIZE_MISMATCH', 'Object exceeds its exact declared length.', 400);
          await writeExactly(handle, chunk, HEADER_BYTES + size);
          hasher.update(chunk); size += chunk.byteLength;
        }
        if (expectedSize !== undefined && size !== expectedSize) throw new DiskBucketError('SIZE_MISMATCH', 'Object is shorter than its exact declared length.', 400);
        const actualHash = hasher.digest();
        if (expectedHash && !timingSafeEqual(actualHash, expectedHash)) throw new DiskBucketError('CHECKSUM_MISMATCH', 'Object SHA256 checksum does not match.', 400);
        const record = { format: 1, key, size, etag: randomBytes(16).toString('hex'), version: randomBytes(16).toString('hex'), uploaded: new Date().toISOString(), sha256: actualHash.toString('hex'), ...extras };
        const json = Buffer.from(JSON.stringify(record));
        if (json.length > HEADER_BYTES - 12) throw new TypeError('Object metadata header is too large.');
        const header = Buffer.alloc(HEADER_BYTES);
        MAGIC.copy(header); header.writeUInt32BE(json.length, 8); json.copy(header, 12);
        await writeExactly(handle, header, 0);
        await handle.sync(); await handle.close(); handle = undefined;
        await rename(temporary, fileFor(state, key));
        committed = true;
        state.index.set(key, record);
        await syncDirectory(state.root);
        return view(record);
      } finally {
        await handle?.close();
        if (!committed) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    });
  }

  async head(key) {
    keyText(key); const state = await this.#state;
    return serial(state, key, async () => {
      const object = await openObject(state, key);
      if (!object) return null;
      try { return view(object.record); } finally { await object.handle.close(); }
    });
  }

  async get(key, options = {}) {
    keyText(key); const state = await this.#state;
    return serial(state, key, async () => {
      const object = await openObject(state, key);
      if (!object) return null;
      let range;
      try { range = objectRange(options.range, object.record.size); }
      catch (error) { await object.handle.close(); throw error; }
      const result = view(object.record);
      if (range) result.range = range;
      const length = range?.length ?? object.record.size;
      let body;
      if (!length) { await object.handle.close(); body = new ReadableStream({ start(controller) { controller.close(); } }); }
      else body = Readable.toWeb(object.handle.createReadStream({ start: HEADER_BYTES + (range?.offset ?? 0), end: HEADER_BYTES + (range?.offset ?? 0) + length - 1, autoClose: true }), { strategy: { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength } });
      const response = new Response(body, { headers: object.record.httpMetadata.contentType ? { 'Content-Type': object.record.httpMetadata.contentType } : {} });
      result.body = response.body;
      Object.defineProperty(result, 'bodyUsed', { get: () => response.bodyUsed, enumerable: true });
      result.arrayBuffer = () => response.arrayBuffer();
      result.text = () => response.text();
      result.json = () => response.json();
      result.blob = () => response.blob();
      return result;
    });
  }

  async delete(keys) {
    const input = Array.isArray(keys) ? keys : [keys];
    input.forEach(key => keyText(key));
    const state = await this.#state;
    let changed = false;
    for (const key of new Set(input)) await serial(state, key, async () => {
      try { await unlink(fileFor(state, key)); changed = true; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      state.index.delete(key);
    });
    if (changed) await syncDirectory(state.root);
  }

  async list({ prefix = '', limit = 1000, cursor, include = [] } = {}) {
    keyText(prefix, true);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || !Array.isArray(include) || include.some(value => !['httpMetadata', 'customMetadata'].includes(value))) throw new TypeError('Invalid list options.');
    let after = '';
    if (cursor !== undefined && cursor !== '') {
      try {
        if (typeof cursor !== 'string' || cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
        const data = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (data.version !== 1 || data.prefix !== prefix) throw new Error();
        after = keyText(data.after);
      } catch { throw new TypeError('Invalid object-list cursor.'); }
    }
    const state = await this.#state;
    const sorted = [...state.index.values()].filter(record => record.key.startsWith(prefix) && record.key > after).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const page = sorted.slice(0, limit), truncated = sorted.length > page.length;
    return {
      objects: page.map(record => view(record, include)), truncated, delimitedPrefixes: [],
      ...(truncated ? { cursor: Buffer.from(JSON.stringify({ version: 1, prefix, after: page.at(-1).key })).toString('base64url') } : {}),
    };
  }
}

export default DiskBucket;
