/** Local audio library. Templates are permanent; only recordings expire. */
export const RETENTION_MS = 72 * 60 * 60 * 1000;
const DB_NAME = 'vocal-practice-studio';
const DB_VERSION = 1;
let connectionPromise;

function friendlyError(error) {
  if (error?.name === 'QuotaExceededError') return new Error('设备存储空间不足，请先导出作业或完整备份，再清理旧作业。');
  if (error?.name === 'SecurityError' || error?.name === 'InvalidStateError') return new Error('浏览器无法保存数据，请在普通浏览模式中打开，并允许此网页使用本地存储。');
  return error instanceof Error ? error : new Error('本地保存失败，请重试。');
}

export function openDB() {
  if (connectionPromise) return connectionPromise;
  connectionPromise = new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error('当前浏览器不支持本地音频存储，请使用最新版 Safari、Chrome 或 Edge。'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('templates')) db.createObjectStore('templates', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('recordings')) {
        const recordings = db.createObjectStore('recordings', { keyPath: 'id' });
        recordings.createIndex('createdAt', 'createdAt');
        recordings.createIndex('templateId', 'templateId');
      }
    };
    request.onerror = () => reject(friendlyError(request.error));
    request.onblocked = () => reject(new Error('另一个标签页正在使用旧版数据，请关闭其他练声页面后重试。'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); connectionPromise = undefined; };
      resolve(db);
    };
  }).catch(error => { connectionPromise = undefined; throw friendlyError(error); });
  return connectionPromise;
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(friendlyError(transaction.error || new Error('保存已中断，请重试。')));
    transaction.onerror = () => {}; // onabort carries the final transaction error.
  });
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(friendlyError(request.error));
  });
}

async function getAll(storeName) {
  const db = await openDB();
  const transaction = db.transaction(storeName, 'readonly');
  const completion = transactionDone(transaction);
  const [items] = await Promise.all([requestResult(transaction.objectStore(storeName).getAll()), completion]);
  return items;
}

function requiredString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}不能为空。`);
  return value.trim();
}

function optionalString(value, label) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`${label}格式不正确。`);
  return value;
}

function timestamp(value, label) {
  if (!Number.isFinite(value) || value < 0 || value > 8640000000000000) throw new Error(`${label}时间格式不正确。`);
  return value;
}

function newId() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function isExpired(createdAt, now = Date.now()) {
  return createdAt <= now - RETENTION_MS;
}

function templateFields(template, allowDefaults = false) {
  if (!template || typeof template !== 'object' || Array.isArray(template)) throw new Error('练习模板格式不正确。');
  const now = Date.now();
  return {
    id: requiredString(template.id || (allowDefaults ? newId() : ''), '练习编号'),
    name: requiredString(template.name, '练习名称'),
    category: requiredString(template.category || (allowDefaults ? '未分类' : ''), '练习分类'),
    notes: optionalString(template.notes, '练习说明'),
    audioName: optionalString(template.audioName, '示范音频名称'),
    createdAt: timestamp(template.createdAt ?? (allowDefaults ? now : undefined), '练习创建'),
    updatedAt: timestamp(template.updatedAt ?? (allowDefaults ? now : undefined), '练习更新'),
  };
}

function recordingFields(recording, allowDefaults = false) {
  if (!recording || typeof recording !== 'object' || Array.isArray(recording)) throw new Error('作业录音格式不正确。');
  const id = requiredString(recording.id || (allowDefaults ? newId() : ''), '作业编号');
  const exerciseName = requiredString(recording.exerciseName, '作业练习名称');
  if (!Number.isFinite(recording.duration) || recording.duration < 0) throw new Error('录音时长格式不正确。');
  return {
    id,
    templateId: requiredString(recording.templateId, '作业所属练习编号'),
    exerciseName,
    category: requiredString(recording.category || (allowDefaults ? '未分类' : ''), '作业分类'),
    createdAt: timestamp(recording.createdAt ?? (allowDefaults ? Date.now() : undefined), '录音'),
    duration: recording.duration,
    mimeType: optionalString(recording.mimeType, '录音格式'),
    fileName: requiredString(recording.fileName || (allowDefaults ? `${exerciseName}_${id}.webm` : ''), '录音文件名'),
  };
}

function validateBlob(blob, label, nullable = false) {
  if (nullable && (blob === null || blob === undefined)) return null;
  if (!(blob instanceof Blob) || blob.size === 0) throw new Error(`${label}为空或格式不正确。`);
  return blob;
}

export async function listTemplates() {
  return (await getAll('templates')).sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name, 'zh-CN'));
}

export async function saveTemplate(template) {
  const value = { ...templateFields(template, true), audioBlob: validateBlob(template.audioBlob, '示范音频', true) };
  value.updatedAt = Date.now();
  const db = await openDB();
  const transaction = db.transaction('templates', 'readwrite');
  const completion = transactionDone(transaction);
  transaction.objectStore('templates').put(value);
  await completion;
  return value;
}

export async function deleteTemplate(id) {
  requiredString(id, '练习编号');
  const db = await openDB();
  const transaction = db.transaction('templates', 'readwrite');
  const completion = transactionDone(transaction);
  transaction.objectStore('templates').delete(id);
  await completion;
}

export async function cleanupExpired(now = Date.now()) {
  timestamp(now, '当前');
  const db = await openDB();
  const transaction = db.transaction('recordings', 'readwrite');
  const completion = transactionDone(transaction);
  let removed = 0;
  const request = transaction.objectStore('recordings').index('createdAt').openCursor(IDBKeyRange.upperBound(now - RETENTION_MS));
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    cursor.delete();
    removed += 1;
    cursor.continue();
  };
  await completion;
  return removed;
}

export async function listRecordings() {
  await cleanupExpired();
  return (await getAll('recordings')).sort((a, b) => b.createdAt - a.createdAt);
}

export async function saveRecording(recording) {
  const value = { ...recordingFields(recording, true), blob: validateBlob(recording.blob, '作业录音') };
  if (isExpired(value.createdAt)) throw new Error('这份录音已超过三天保留期，请保存到设备文件中。');
  if (!value.mimeType) value.mimeType = value.blob.type || 'application/octet-stream';
  const db = await openDB();
  const transaction = db.transaction('recordings', 'readwrite');
  const completion = transactionDone(transaction);
  transaction.objectStore('recordings').put(value);
  await completion;
  return value;
}

export async function deleteRecording(id) {
  requiredString(id, '作业编号');
  const db = await openDB();
  const transaction = db.transaction('recordings', 'readwrite');
  const completion = transactionDone(transaction);
  transaction.objectStore('recordings').delete(id);
  await completion;
}

async function encodeBlob(blob) {
  if (!blob) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return { type: blob.type, data: btoa(binary) };
}

function validateEncodedBlob(value, label, nullable = false) {
  if (nullable && (value === null || value === undefined)) return null;
  if (!value || typeof value !== 'object' || typeof value.type !== 'string' || typeof value.data !== 'string' || !value.data.length) throw new Error(`${label}数据不完整。`);
  // A flat character class avoids RegExp stack overflow on multi-megabyte audio.
  if (value.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)) throw new Error(`${label}数据已损坏。`);
  return { type: value.type, data: value.data };
}

function decodeBlob(encoded) {
  if (!encoded) return null;
  const binary = atob(encoded.data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: encoded.type });
}

/** Validate the entire backup before any writes; returns a normalized copy. */
export function validateBackup(payload) {
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { throw new Error('无法读取备份，请选择从练声作业台导出的 JSON 文件。'); }
  }
  if (!payload || payload.version !== 1 || payload.app !== 'vocal-practice' || !Array.isArray(payload.templates) || !Array.isArray(payload.recordings)) throw new Error('备份格式或版本不正确，请选择练声作业台的完整备份。');
  const seenTemplates = new Set();
  const seenRecordings = new Set();
  const templates = payload.templates.map(item => {
    const result = { ...templateFields(item), audioBlob: validateEncodedBlob(item.audioBlob, '示范音频', true) };
    if (seenTemplates.has(result.id)) throw new Error('备份中存在重复的练习编号。');
    seenTemplates.add(result.id);
    return result;
  });
  const recordings = payload.recordings.map(item => {
    const result = { ...recordingFields(item), blob: validateEncodedBlob(item.blob, '作业录音') };
    if (seenRecordings.has(result.id)) throw new Error('备份中存在重复的作业编号。');
    seenRecordings.add(result.id);
    return result;
  });
  return { app: 'vocal-practice', version: 1, generatedAt: payload.generatedAt, templates, recordings };
}

export async function exportData() {
  const [templates, recordings] = await Promise.all([listTemplates(), listRecordings()]);
  return {
    app: 'vocal-practice', version: 1, generatedAt: new Date().toISOString(),
    templates: await Promise.all(templates.map(async item => ({ ...item, audioBlob: await encodeBlob(item.audioBlob) }))),
    recordings: await Promise.all(recordings.map(async item => ({ ...item, blob: await encodeBlob(item.blob) }))),
  };
}

export async function importData(payload) {
  const validated = validateBackup(payload);
  const now = Date.now();
  const templates = validated.templates.map(item => ({ ...item, audioBlob: decodeBlob(item.audioBlob) }));
  const recordings = validated.recordings.filter(item => !isExpired(item.createdAt, now)).map(item => ({ ...item, blob: decodeBlob(item.blob) }));
  const db = await openDB();
  const transaction = db.transaction(['templates', 'recordings'], 'readwrite');
  const completion = transactionDone(transaction);
  try {
    for (const template of templates) transaction.objectStore('templates').put(template);
    for (const recording of recordings) transaction.objectStore('recordings').put(recording);
  } catch (error) {
    transaction.abort();
    await completion.catch(() => {});
    throw friendlyError(error);
  }
  await completion;
  return { templatesImported: templates.length, recordingsImported: recordings.length, expiredSkipped: validated.recordings.length - recordings.length };
}

export async function requestPersistence() {
  try { return await globalThis.navigator?.storage?.persist?.() ?? false; } catch { return false; }
}

export async function storageEstimate() {
  try {
    const [estimate, persisted] = await Promise.all([
      globalThis.navigator?.storage?.estimate?.() ?? {},
      globalThis.navigator?.storage?.persisted?.() ?? false,
    ]);
    return { usage: estimate.usage ?? null, quota: estimate.quota ?? null, persisted };
  } catch { return { usage: null, quota: null, persisted: false }; }
}
