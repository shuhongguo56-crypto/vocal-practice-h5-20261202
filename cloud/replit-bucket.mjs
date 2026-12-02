/** Replit-managed PostgreSQL R2 adapter. Dependency: pg. No local disk storage. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const CHUNK_BYTES = 1024 * 1024;
const DEFAULT_CAP = 100 * CHUNK_BYTES;
const HTTP_FIELDS = { contentType: 'Content-Type', contentLanguage: 'Content-Language', contentDisposition: 'Content-Disposition', contentEncoding: 'Content-Encoding', cacheControl: 'Cache-Control' };

export class ReplitBucketError extends Error {
  constructor(code, message, status = 500) { super(message); this.name = 'ReplitBucketError'; this.code = code; this.status = status; }
}
function keyText(key, prefix = false) {
  if (typeof key !== 'string' || (!prefix && !key) || Buffer.byteLength(key) > 1024 || /[\\:\u0000-\u001f\u007f]/.test(key) || key.startsWith('/') || key.split('/').some((part, i, all) => part === '.' || part === '..' || (!part && !(prefix && i === all.length - 1)))) throw new TypeError('Invalid object key.');
  return key;
}
function extras(options) {
  const customMetadata = JSON.parse(JSON.stringify(options.customMetadata || {}));
  if (!customMetadata || Array.isArray(customMetadata) || typeof customMetadata !== 'object' || Object.entries(customMetadata).some(([key, value]) => !key || typeof value !== 'string') || Buffer.byteLength(JSON.stringify(customMetadata)) > 8192) throw new TypeError('Invalid custom metadata.');
  const httpMetadata = {}, source = options.httpMetadata || {};
  for (const [field, header] of Object.entries(HTTP_FIELDS)) {
    const value = source instanceof Headers ? source.get(header) : source[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || value.length > 2048 || /[\r\n\u0000]/.test(value)) throw new TypeError('Invalid HTTP metadata.');
    httpMetadata[field] = value;
  }
  if (source.cacheExpiry !== undefined) {
    const date = new Date(source.cacheExpiry);
    if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid cache expiry.');
    httpMetadata.cacheExpiry = date.toISOString();
  }
  return { customMetadata, httpMetadata };
}
function expectedChecksum(value) {
  if (value === undefined) return null;
  let bytes;
  if (typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)) bytes = Buffer.from(value, 'hex');
  else if (typeof value === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(value)) bytes = Buffer.from(value, 'base64');
  else if (value instanceof ArrayBuffer) bytes = Buffer.from(value);
  else if (ArrayBuffer.isView(value)) bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (!bytes || bytes.length !== 32) throw new TypeError('Invalid SHA256 checksum.');
  return Buffer.from(bytes);
}
function condition(options, old) {
  const input = options.onlyIf || {};
  const yes = input instanceof Headers ? input.get('If-Match') : input.etagMatches;
  const no = input instanceof Headers ? input.get('If-None-Match') : input.etagDoesNotMatch;
  const matches = value => String(value).split(',').map(part => part.trim().replace(/^"|"$/g, '')).some(tag => tag === '*' || tag === old?.etag);
  return (!(yes !== undefined && yes !== null) || Boolean(old) && matches(yes)) && (!(no !== undefined && no !== null) || !old || !matches(no));
}
function advisoryKey(key) { return createHash('sha256').update(key).digest().readBigInt64BE().toString(); }
function cancelSource(value) { if (typeof value?.cancel === 'function') void value.cancel().catch(() => {}); else value?.destroy?.(); }
function buffer(value) {
  if (typeof value === 'string') return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('Object body chunks must be bytes or strings.');
}
async function* chunks(value) {
  if (typeof value === 'string' || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) { yield buffer(value); return; }
  if (value instanceof Blob) value = value.stream();
  if (value?.getReader) {
    const reader = value.getReader(); let complete = false;
    try { for (;;) { const part = await reader.read(); if (part.done) { complete = true; break; } yield buffer(part.value); } }
    finally { if (!complete) await reader.cancel().catch(() => {}); reader.releaseLock(); }
  } else if (value?.[Symbol.asyncIterator]) { for await (const part of value) yield buffer(part); }
  else if (value !== null && value !== undefined) throw new TypeError('Unsupported object body.');
}
function view(row, include = ['httpMetadata', 'customMetadata']) {
  const result = { key: row.key, size: Number(row.size), etag: row.etag, httpEtag: `"${row.etag}"`, version: row.version, uploaded: new Date(row.uploaded), storageClass: 'Standard', checksums: { sha256: Uint8Array.from(Buffer.from(row.sha256, 'hex')).buffer } };
  if (include.includes('customMetadata')) result.customMetadata = { ...row.custom_metadata };
  if (include.includes('httpMetadata')) {
    result.httpMetadata = { ...row.http_metadata };
    if (result.httpMetadata.cacheExpiry) result.httpMetadata.cacheExpiry = new Date(result.httpMetadata.cacheExpiry);
  }
  Object.defineProperty(result, 'writeHttpMetadata', { value(headers) {
    for (const [field, header] of Object.entries(HTTP_FIELDS)) if (row.http_metadata[field] !== undefined) headers.set(header, row.http_metadata[field]);
    if (row.http_metadata.cacheExpiry) headers.set('Expires', new Date(row.http_metadata.cacheExpiry).toUTCString());
  } });
  return result;
}
function rangeOf(range, size) {
  if (!range) return { offset: 0, length: size };
  let offset, length;
  if (range.suffix !== undefined) { if (!Number.isSafeInteger(range.suffix) || range.suffix < 1) throw new ReplitBucketError('INVALID_RANGE', 'Invalid byte range.', 416); length = Math.min(range.suffix, size); offset = size - length; }
  else { offset = range.offset ?? 0; length = range.length ?? size - offset; }
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || offset >= size || length < 1) throw new ReplitBucketError('INVALID_RANGE', 'Invalid byte range.', 416);
  return { offset, length: Math.min(length, size - offset) };
}

export class ReplitBucket {
  #poolPromise; #readyPromise; #ownsPool;
  constructor(input = {}, additional = {}) {
    const options = typeof input === 'string' ? { ...additional, connectionString: input } : input;
    this.maxObjectBytes = options.maxObjectBytes ?? DEFAULT_CAP;
    this.readIdleTimeoutMs = options.readIdleTimeoutMs ?? 120_000;
    if (!Number.isSafeInteger(this.maxObjectBytes) || this.maxObjectBytes < 1) throw new TypeError('Invalid object limit.');
    this.#ownsPool = !options.pool;
    this.#poolPromise = options.pool ? Promise.resolve(options.pool) : (async () => {
      const connectionString = options.connectionString ?? process.env.DATABASE_URL;
      if (!connectionString) throw new ReplitBucketError('DATABASE_NOT_CONFIGURED', 'Replit DATABASE_URL is required.');
      const { Pool } = await import('pg');
      const pool = new Pool({ connectionString, max: options.maxConnections ?? 8, connectionTimeoutMillis: 15_000, idleTimeoutMillis: 30_000, allowExitOnIdle: true });
      pool.on('error', () => {}); // Per-request operations report connection errors without logging credentials.
      return pool;
    })();
    this.#poolPromise.catch(() => {});
  }
  async ready() {
    if (!this.#readyPromise) this.#readyPromise = (async () => {
      const pool = await this.#poolPromise, client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', ['680620261202']);
        await client.query(`CREATE TABLE IF NOT EXISTS vocal_bucket_objects (
          key text COLLATE "C" PRIMARY KEY CHECK (octet_length(key) BETWEEN 1 AND 1024),
          size bigint NOT NULL CHECK (size >= 0), etag text NOT NULL, version text NOT NULL,
          uploaded timestamptz NOT NULL, sha256 text NOT NULL,
          http_metadata jsonb NOT NULL DEFAULT '{}', custom_metadata jsonb NOT NULL DEFAULT '{}'
        )`);
        await client.query(`CREATE TABLE IF NOT EXISTS vocal_bucket_chunks (
          key text COLLATE "C" NOT NULL REFERENCES vocal_bucket_objects(key) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
          version text NOT NULL, seq integer NOT NULL CHECK (seq >= 0),
          data bytea NOT NULL CHECK (octet_length(data) <= 1048576), PRIMARY KEY (key, version, seq)
        )`);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
      finally { client.release(); }
    })();
    await this.#readyPromise; return this;
  }
  async #pool() { await this.ready(); return this.#poolPromise; }

  async put(key, value, options = {}) {
    keyText(key); const metadata = extras(options), expectedHash = expectedChecksum(options.sha256);
    const known = typeof value === 'string' ? Buffer.byteLength(value) : value instanceof Blob ? value.size : value instanceof ArrayBuffer || ArrayBuffer.isView(value) ? value.byteLength : undefined;
    const expected = options.expectedSize ?? known;
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) throw new TypeError('Invalid expectedSize.');
    if (expected > this.maxObjectBytes || known > this.maxObjectBytes) { cancelSource(value); throw new ReplitBucketError('OBJECT_TOO_LARGE', 'Object exceeds its streaming limit.', 413); }
    const client = await (await this.#pool()).connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [advisoryKey(key)]);
      const old = (await client.query('SELECT * FROM vocal_bucket_objects WHERE key=$1', [key])).rows[0];
      if (!condition(options, old)) { await client.query('ROLLBACK'); cancelSource(value); return null; }
      await client.query('DELETE FROM vocal_bucket_chunks WHERE key=$1', [key]);
      const version = randomBytes(16).toString('hex'), hash = createHash('sha256');
      let size = 0, seq = 0, filled = 0, pending = Buffer.allocUnsafe(CHUNK_BYTES);
      const save = async data => { await client.query('INSERT INTO vocal_bucket_chunks(key,version,seq,data) VALUES($1,$2,$3,$4)', [key, version, seq++, data]); };
      for await (const part of chunks(value)) {
        if (size + part.length > this.maxObjectBytes) throw new ReplitBucketError('OBJECT_TOO_LARGE', 'Object exceeds its streaming limit.', 413);
        if (expected !== undefined && size + part.length > expected) throw new ReplitBucketError('SIZE_MISMATCH', 'Object exceeds its declared size.', 400);
        hash.update(part); size += part.length;
        let offset = 0;
        while (offset < part.length) {
          const take = Math.min(CHUNK_BYTES - filled, part.length - offset);
          part.copy(pending, filled, offset, offset + take); filled += take; offset += take;
          if (filled === CHUNK_BYTES) { await save(pending); pending = Buffer.allocUnsafe(CHUNK_BYTES); filled = 0; }
        }
      }
      if (expected !== undefined && size !== expected) throw new ReplitBucketError('SIZE_MISMATCH', 'Object is shorter than its declared size.', 400);
      const actualHash = hash.digest();
      if (expectedHash && !timingSafeEqual(actualHash, expectedHash)) throw new ReplitBucketError('CHECKSUM_MISMATCH', 'SHA256 does not match.', 400);
      if (filled) await save(pending.subarray(0, filled));
      const row = { key, size, etag: randomBytes(16).toString('hex'), version, uploaded: new Date(), sha256: actualHash.toString('hex'), http_metadata: metadata.httpMetadata, custom_metadata: metadata.customMetadata };
      await client.query(`INSERT INTO vocal_bucket_objects(key,size,etag,version,uploaded,sha256,http_metadata,custom_metadata)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(key) DO UPDATE SET
        size=EXCLUDED.size,etag=EXCLUDED.etag,version=EXCLUDED.version,uploaded=EXCLUDED.uploaded,
        sha256=EXCLUDED.sha256,http_metadata=EXCLUDED.http_metadata,custom_metadata=EXCLUDED.custom_metadata`, [key,size,row.etag,version,row.uploaded,row.sha256,row.http_metadata,row.custom_metadata]);
      await client.query('COMMIT'); return view(row);
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }

  async head(key) {
    keyText(key); const result = await (await this.#pool()).query('SELECT * FROM vocal_bucket_objects WHERE key=$1', [key]);
    return result.rows[0] ? view(result.rows[0]) : null;
  }

  async get(key, options = {}) {
    keyText(key); const client = await (await this.#pool()).connect(); let released = false, timer;
    const finish = async error => {
      if (released) return; released = true; clearTimeout(timer);
      try { await client.query(error ? 'ROLLBACK' : 'COMMIT'); }
      finally { client.release(); }
    };
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const row = (await client.query('SELECT * FROM vocal_bucket_objects WHERE key=$1', [key])).rows[0];
      if (!row) { await finish(); return null; }
      const range = rangeOf(options.range, Number(row.size)), result = view(row);
      if (options.range) result.range = range;
      let position = range.offset, remaining = range.length, streamController;
      const armTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          const error = new ReplitBucketError('READ_TIMEOUT', 'Audio stream was idle for too long.');
          if (!released) { try { streamController?.error(error); } catch {} void finish(error).catch(() => {}); }
        }, this.readIdleTimeoutMs);
        timer.unref?.();
      };
      const body = new ReadableStream({
        start(controller) { streamController = controller; },
        async pull(controller) {
          if (released) return;
          clearTimeout(timer);
          try {
            if (!remaining) { await finish(); controller.close(); return; }
            const seq = Math.floor(position / CHUNK_BYTES), offset = position % CHUNK_BYTES;
            const record = (await client.query('SELECT data FROM vocal_bucket_chunks WHERE key=$1 AND version=$2 AND seq=$3', [key, row.version, seq])).rows[0];
            if (released) return;
            const data = record?.data;
            if (!Buffer.isBuffer(data) || offset >= data.length) throw new ReplitBucketError('CORRUPT_OBJECT', 'Stored audio chunk is missing.');
            const length = Math.min(remaining, data.length - offset);
            const part = data.subarray(offset, offset + length);
            position += length; remaining -= length;
            controller.enqueue(part);
            if (!remaining) { await finish(); controller.close(); } else armTimer();
          } catch (error) { await finish(error).catch(() => {}); try { controller.error(error); } catch {} }
        },
        async cancel(reason) { await finish(reason || new Error('Cancelled')); },
      }, { highWaterMark: CHUNK_BYTES, size: data => data.byteLength });
      armTimer();
      const response = new Response(body, { headers: row.http_metadata.contentType ? { 'Content-Type': row.http_metadata.contentType } : {} });
      result.body = response.body;
      Object.defineProperty(result, 'bodyUsed', { get: () => response.bodyUsed, enumerable: true });
      for (const method of ['arrayBuffer','text','json','blob']) result[method] = () => response[method]();
      return result;
    } catch (error) { await finish(error).catch(() => {}); throw error; }
  }

  async delete(keys) {
    const input = [...new Set(Array.isArray(keys) ? keys : [keys])]; input.forEach(key => keyText(key));
    // Consistent ordering avoids advisory-lock deadlocks between bulk deletes.
    input.sort(); const client = await (await this.#pool()).connect();
    try {
      await client.query('BEGIN');
      for (const key of input) {
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [advisoryKey(key)]);
        await client.query('DELETE FROM vocal_bucket_objects WHERE key=$1', [key]);
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }

  async list({ prefix = '', limit = 1000, cursor, include = [] } = {}) {
    keyText(prefix, true);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || !Array.isArray(include) || include.some(field => !['httpMetadata','customMetadata'].includes(field))) throw new TypeError('Invalid list options.');
    let after = '';
    if (cursor) {
      try {
        if (typeof cursor !== 'string' || cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
        const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString());
        if (decoded.version !== 1 || decoded.prefix !== prefix) throw new Error();
        after = keyText(decoded.after);
      } catch { throw new TypeError('Invalid list cursor.'); }
    }
    const rows = (await (await this.#pool()).query('SELECT * FROM vocal_bucket_objects WHERE starts_with(key,$1) AND key > $2 ORDER BY key LIMIT $3', [prefix,after,limit + 1])).rows;
    const truncated = rows.length > limit, page = rows.slice(0, limit);
    return { objects: page.map(row => view(row, include)), truncated, delimitedPrefixes: [], ...(truncated ? { cursor: Buffer.from(JSON.stringify({ version: 1, prefix, after: page.at(-1).key })).toString('base64url') } : {}) };
  }

  async close() { if (this.#ownsPool) await (await this.#poolPromise).end(); }
}

export default ReplitBucket;
