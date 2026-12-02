import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import ReplitBucket, { CHUNK_BYTES } from './replit-bucket.mjs';

const connectionString = process.env.REPLIT_BUCKET_TEST_DATABASE_URL || process.env.DATABASE_URL;
const prefix = `adapter-tests/${randomBytes(12).toString('hex')}/`;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('reject invalid keys and metadata before accessing a database', async () => {
  const bucket = new ReplitBucket({ pool: { connect() { throw new Error('must not connect'); } } });
  for (const key of ['../outside', '/absolute', 'a/../b', 'a\\b', 'a//b', 'x\u0000y']) {
    await assert.rejects(bucket.put(key, 'bad'), TypeError);
    await assert.rejects(bucket.get(key), TypeError);
    await assert.rejects(bucket.head(key), TypeError);
    await assert.rejects(bucket.delete(key), TypeError);
  }
  await assert.rejects(bucket.put('safe', 'data', { sha256: 'not-a-checksum' }), TypeError);
  await assert.rejects(bucket.put('safe', 'data', { httpMetadata: { contentType: 'audio/wav\r\nInvalid: yes' } }), TypeError);
  await assert.rejects(bucket.list({ prefix: '../outside' }), TypeError);
});

test('known oversized bodies fail before any connection or allocation of chunk buffers', async () => {
  const bucket = new ReplitBucket({ pool: { connect() { throw new Error('must not connect'); } }, maxObjectBytes: 3 });
  await assert.rejects(bucket.put('test', Buffer.from('four')), error => error.code === 'OBJECT_TOO_LARGE' && error.status === 413);
  await assert.rejects(bucket.put('test', 'x', { expectedSize: -1 }), TypeError);
});

test('real PostgreSQL persistence, snapshot ranges, transactional checksum rollback, CAS and cleanup', { skip: !connectionString }, async t => {
  const bucket = await new ReplitBucket({ connectionString }).ready();
  const second = await new ReplitBucket({ connectionString }).ready();
  const key = `${prefix}audio`;
  const payload = Buffer.alloc(CHUNK_BYTES * 2 + 37);
  for (let index = 0; index < payload.length; index++) payload[index] = index % 251;
  t.after(async () => {
    let cursor;
    do {
      const page = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
      await bucket.delete(page.objects.map(row => row.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    await Promise.all([bucket.close(), second.close()]);
  });

  const saved = await bucket.put(key, new Blob([payload]), { sha256: digest(payload), expectedSize: payload.length, customMetadata: { expiresAt: '1' }, httpMetadata: { contentType: 'audio/wav' } });
  assert.equal(saved.size, payload.length);
  assert.equal(Buffer.from(saved.checksums.sha256).toString('hex'), digest(payload));
  assert.equal((await second.head(key)).etag, saved.etag);
  const selected = await second.get(key, { range: { offset: CHUNK_BYTES - 5, length: 20 } });
  assert.deepEqual(Buffer.from(await selected.arrayBuffer()), payload.subarray(CHUNK_BYTES - 5, CHUNK_BYTES + 15));
  assert.equal(selected.size, payload.length);

  const snapshot = await bucket.get(key);
  await second.put(key, 'replacement');
  assert.deepEqual(Buffer.from(await snapshot.arrayBuffer()), payload, 'an open stream sees its committed snapshot across replacement');
  assert.equal(await (await bucket.get(key)).text(), 'replacement');
  await assert.rejects(bucket.put(key, 'broken', { sha256: '0'.repeat(64) }), error => error.code === 'CHECKSUM_MISMATCH');
  assert.equal(await (await bucket.get(key)).text(), 'replacement');

  const old = await bucket.head(key);
  const writes = await Promise.all(Array.from({ length: 16 }, (_, i) => (i % 2 ? bucket : second).put(key, 'same bytes', { onlyIf: { etagMatches: old.etag } })));
  assert.equal(writes.filter(Boolean).length, 1);
  const creates = await Promise.all(Array.from({ length: 8 }, () => bucket.put(`${prefix}create-once`, 'created', { onlyIf: { etagDoesNotMatch: '*' } })));
  assert.equal(creates.filter(Boolean).length, 1);

  const short = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('short')); controller.close(); } });
  await assert.rejects(bucket.put(`${prefix}partial`, short, { expectedSize: 10 }), error => error.code === 'SIZE_MISMATCH');
  assert.equal(await bucket.head(`${prefix}partial`), null);
  const headOnly = await bucket.get(key); await headOnly.body.cancel();
  await bucket.put(`${prefix}empty`, new Uint8Array());
  assert.equal(await (await bucket.get(`${prefix}empty`)).text(), '');
  const page = await bucket.list({ prefix, limit: 1, include: ['customMetadata'] });
  assert.equal(page.objects.length, 1); assert.equal(page.truncated, true);
  await bucket.delete(page.objects[0].key);
  const next = await bucket.list({ prefix, cursor: page.cursor });
  assert.ok(next.objects.length >= 1);
});
