import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { exercises } from '../catalog.js';
import { mobileTracks } from '../mobile-tracks.js';
import { DiskBucket } from './disk-bucket.mjs';
import { practiceApi } from './practice-api.mjs';
import app from './dist/server/index.js';

const MAX_REQUEST_BYTES = 100 * 1024 * 1024;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const REPLIT_MODE = process.env.VOCAL_STORAGE === 'postgres';
const DATA_DIRECTORY = resolve(process.env.VOCAL_DATA_DIRECTORY || './vocal-private-data');
const LISTEN_HOST = process.env.VOCAL_LISTEN_HOST || (REPLIT_MODE ? '0.0.0.0' : '127.0.0.1');
const LISTEN_PORT = Number(process.env.VOCAL_LISTEN_PORT || process.env.PORT || '8787');
const LOOPBACK = new Set(['127.0.0.1','localhost','[::1]']);
const PUBLIC_ORIGIN = new URL(process.env.VOCAL_PUBLIC_ORIGIN || 'http://127.0.0.1:8787');
if (PUBLIC_ORIGIN.username || PUBLIC_ORIGIN.password || PUBLIC_ORIGIN.pathname !== '/' || PUBLIC_ORIGIN.search || PUBLIC_ORIGIN.hash ||
    (PUBLIC_ORIGIN.protocol !== 'https:' && !(PUBLIC_ORIGIN.protocol === 'http:' && LOOPBACK.has(PUBLIC_ORIGIN.hostname)))) {
  throw new Error('VOCAL_PUBLIC_ORIGIN 必须是完整 HTTPS 网址，或仅供本机测试的地址。');
}
if (!Number.isInteger(LISTEN_PORT) || LISTEN_PORT < 1 || LISTEN_PORT > 65535) throw new Error('监听端口不正确。');

async function loadOwnerToken() {
  const configured = process.env.VOCAL_OWNER_TOKEN;
  if (configured !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(configured)) throw new Error('VOCAL_OWNER_TOKEN 需要 64 个随机十六进制字符。');
    return configured;
  }
  const location = resolve(DATA_DIRECTORY,'owner-token');
  await mkdir(DATA_DIRECTORY,{recursive:true,mode:0o700});
  try { await writeFile(location,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600}); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const token = (await readFile(location,'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('数据目录内的所有者密钥格式不正确。');
  return token;
}

const ownerHash = process.env.VOCAL_OWNER_TOKEN_HASH;
const mediaSecret = process.env.VOCAL_MEDIA_SECRET;
if (REPLIT_MODE && (typeof ownerHash !== 'string' || !/^[a-f0-9]{64}$/.test(ownerHash))) {
  throw new Error('云端部署需要有效的个人练习密钥摘要。');
}
if (mediaSecret !== undefined && !/^[a-f0-9]{64}$/.test(mediaSecret)) throw new Error('VOCAL_MEDIA_SECRET 需要 64 个随机十六进制字符。');
const ownerToken = REPLIT_MODE ? undefined : await loadOwnerToken();
if (process.argv.includes('--owner-link')) {
  if (!ownerToken) throw new Error('云端部署的个人链接由发布者保管。');
  const url = new URL('/practice',PUBLIC_ORIGIN);
  url.hash = `key=${ownerToken}`;
  console.log(url.href);
} else {
  await serve(ownerToken);
}

async function importPracticeTracks(bucket) {
  for (const exercise of exercises) {
    const track = practiceApi.tracks[exercise.id];
    if (!track) throw new Error(`未知练习曲 ${exercise.id}`);
    await importTrack(bucket,`practice-tracks/${exercise.id}`,exercise.audioUrl,track);
    const mobile = mobileTracks[exercise.id];
    if (mobile) await importTrack(bucket,`practice-playback/v1/${exercise.id}`,mobile.url,mobile,true);
  }
}

async function importTrack(bucket,key,path,track,optional=false) {
  const existing = await bucket.head(key);
  if (existing) {
    if (existing.size !== track.size || existing.customMetadata?.sha256 !== track.sha256) throw new Error(`已有音频与校验清单不符：${key}`);
    return;
  }
  const source = new URL(`../${path}`,import.meta.url);
  let info;
  try { info = await stat(source); }
  catch (error) { if (optional && error.code === 'ENOENT') return; throw error; }
  if (!info.isFile() || info.size !== track.size) throw new Error(`练习曲长度不符：${key}`);
  await bucket.put(key,createReadStream(source),{
    onlyIf:{etagDoesNotMatch:'*'},sha256:track.sha256,expectedSize:track.size,
    httpMetadata:{contentType:track.mimeType},customMetadata:{sha256:track.sha256,permanent:'true'}
  });
}

function errorResponse(response,status,message) {
  if (response.headersSent) { response.destroy(); return; }
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  response.end(JSON.stringify({error:message}));
}

function requestOrigin(request) {
  if (!REPLIT_MODE || process.env.VOCAL_PUBLIC_ORIGIN) return PUBLIC_ORIGIN;
  // Only known Replit deployment/preview domains may define this public origin.
  for (const header of ['host','x-forwarded-host']) {
    const host = request.headers[header];
    if (typeof host === 'string' && /^[a-z0-9][a-z0-9.-]*\.(?:replit\.app|replit\.dev|repl\.co)(?::443)?$/i.test(host)) return new URL(`https://${host}`);
  }
  return PUBLIC_ORIGIN;
}

async function handle(request,response,environment) {
  const target = request.url;
  if (!target || !target.startsWith('/') || target.startsWith('//') || /[\\\x00-\x20\x7f]/.test(target)) {
    errorResponse(response,400,'网页地址格式无效。');
    return;
  }
  const allowed = new Set(['GET','HEAD','POST','PUT','DELETE','OPTIONS']);
  if (!allowed.has(request.method)) { errorResponse(response,405,'不支持此请求。'); return; }
  const length = request.headers['content-length'];
  if (length && (!/^\d+$/.test(length) || Number(length)>MAX_REQUEST_BYTES)) {
    errorResponse(response,413,'录音文件过大。');
    return;
  }
  const headers = new Headers();
  for (const name of ['authorization','cookie','origin','content-type','content-length','range','if-none-match','access-control-request-method','access-control-request-headers']) {
    const value = request.headers[name];
    if (typeof value === 'string') headers.set(name,value);
  }
  const hasBody = !['GET','HEAD'].includes(request.method) && (length !== undefined || request.headers['transfer-encoding']);
  const upstream = new Request(new URL(target,requestOrigin(request)),{
    method:request.method,
    headers,
    ...(hasBody ? {body:Readable.toWeb(request),duplex:'half'} : {})
  });
  const result = await app.fetch(upstream,environment,{
    waitUntil(promise) { void promise.catch(() => console.error('一次后台录音清理失败，将按时重试。')); }
  });
  const outgoing = Object.fromEntries(result.headers);
  const compress = result.body && /^text\/(?:html|css|javascript)\b/i.test(outgoing['content-type'] || '') && /(?:^|,\s*)gzip\b/.test(request.headers['accept-encoding'] || '');
  if (compress) {
    delete outgoing['content-length'];
    outgoing['content-encoding'] = 'gzip';
    outgoing.vary = outgoing.vary ? `${outgoing.vary}, Accept-Encoding` : 'Accept-Encoding';
  }
  response.writeHead(result.status,outgoing);
  if (compress) await pipeline(Readable.fromWeb(result.body),createGzip(),response);
  else if (result.body) await pipeline(Readable.fromWeb(result.body),response);
  else response.end();
}

async function serve(token) {
  const bucket = REPLIT_MODE ? new (await import('./replit-bucket.mjs')).ReplitBucket() : new DiskBucket(resolve(DATA_DIRECTORY,'objects'));
  await bucket.ready();
  if (!REPLIT_MODE) await importPracticeTracks(bucket);
  const environment = {BUCKET:bucket,OWNER_TOKEN:token,OWNER_TOKEN_HASH:REPLIT_MODE ? ownerHash : undefined,PRACTICE_MEDIA_SECRET:mediaSecret};
  let cleaning = false;
  async function cleanup() {
    if (cleaning) return;
    cleaning = true;
    try { await app.scheduled({scheduledTime:Date.now()},environment); }
    catch { console.error('录音清理失败，下次定时执行会重试。'); }
    finally { cleaning = false; }
  }
  await cleanup();
  const timer = setInterval(cleanup,CLEANUP_INTERVAL_MS);
  timer.unref();
  const server = createServer({requestTimeout:900_000,headersTimeout:20_000},(request,response) => {
    void handle(request,response,environment).catch(error => {
      if (error.code !== 'ECONNRESET' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('一次请求未完成。');
      errorResponse(response,500,'练声服务暂时无法处理，请重试。');
    });
  });
  server.maxConnections = 128;
  server.listen(LISTEN_PORT,LISTEN_HOST,() => console.log(`练声网页已就绪：${REPLIT_MODE ? LISTEN_PORT : PUBLIC_ORIGIN.origin}`));
  function close() { clearInterval(timer); server.close(() => { void bucket.close?.(); }); }
  process.once('SIGINT',close);
  process.once('SIGTERM',close);
}
