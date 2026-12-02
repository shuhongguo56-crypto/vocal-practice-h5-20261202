const MAX_EXPORT_BYTES = 200 * 1024 * 1024;

export function safeFileName(text) {
  const cleaned = String(text ?? '')
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120)
    .replace(/[. ]+$/g, '');
  const value = cleaned || '练声作业';
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value) ? `_${value}` : value;
}

function validDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('录音日期无效，无法整理作业。');
  return date;
}

function dateParts(value) {
  const date = validDate(value);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`,
  };
}

export function formatRecordingName(name, createdAt, ext = 'wav') {
  const { day, time } = dateParts(createdAt);
  const suffix = String(ext).replace(/^\./, '').toLowerCase();
  if (!/^[a-z0-9]{1,10}$/.test(suffix)) throw new Error('录音文件格式无效。');
  return `${safeFileName(name)}_${day}_${time}.${suffix}`;
}

export function downloadBlob(blob, name) {
  if (!(blob instanceof Blob) || !blob.size) throw new Error('没有可下载的文件。');
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeFileName(name);
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Some mobile browsers begin consuming the URL after the click handler ends.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function extensionFor(type) {
  const mime = String(type || '').split(';')[0];
  return ({ 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3' })[mime] || 'wav';
}

function recordingFileName(recording) {
  return recording.fileName ? safeFileName(recording.fileName) : formatRecordingName(recording.exerciseName, recording.createdAt, extensionFor(recording.blob.type));
}

export async function shareRecording(recording) {
  if (!(recording?.blob instanceof Blob) || !recording.blob.size) throw new Error('这条录音没有音频内容。');
  const name = recordingFileName(recording);
  const canUseShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function' && typeof navigator.canShare === 'function' && typeof File === 'function';
  if (canUseShare) {
    const file = new File([recording.blob], name, { type: recording.blob.type || recording.mimeType || 'audio/wav' });
    let supported = false;
    try { supported = navigator.canShare({ files: [file] }); } catch { /* Fall back to download below. */ }
    if (supported) {
      try {
        await navigator.share({ files: [file], title: recording.exerciseName || '练声作业' });
        return { method: 'share' };
      } catch (error) {
        if (error?.name === 'AbortError') return { method: 'cancelled' };
        if (!['NotSupportedError', 'DataError'].includes(error?.name)) {
          throw new Error('暂时无法分享，请使用下载按钮保存音频后发送。', { cause: error });
        }
      }
    }
  }
  downloadBlob(recording.blob, name);
  return { method: 'download' };
}

function escapeHTML(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function displayDate(value) {
  const { day, time } = dateParts(value);
  return `${day} ${time.replaceAll('-', ':')}`;
}

function displayDuration(value) {
  const seconds = Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

async function blobDataURL(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const parts = [];
  for (let index = 0; index < bytes.length; index += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(index, index + 0x8000)));
  }
  const type = /^audio\/[a-z0-9.+-]+$/i.test(blob.type.split(';')[0]) ? blob.type.split(';')[0] : 'audio/wav';
  return `data:${type};base64,${btoa(parts.join(''))}`;
}

export async function exportTeacherPage(recordings, dateLabel = '') {
  if (!Array.isArray(recordings) || !recordings.length) throw new Error('还没有录音，完成一次练习后再整理给老师。');
  let totalSize = 0;
  for (const recording of recordings) {
    if (!(recording?.blob instanceof Blob) || !recording.blob.size) throw new Error('有一条录音缺少音频，请检查后再导出。');
    validDate(recording.createdAt);
    totalSize += recording.blob.size;
  }
  if (totalSize > MAX_EXPORT_BYTES) throw new Error('作业音频超过 200 MB，请分日期整理，或逐条下载发送。');
  const exportedAt = Date.now();
  const label = dateLabel || dateParts(recordings[0].createdAt).day;
  const entries = [];
  // Process one recording at a time to bound temporary ArrayBuffer memory.
  for (const [index, recording] of recordings.entries()) {
    const url = await blobDataURL(recording.blob);
    entries.push(`<article class="recording">
      <div class="entry-head"><span class="number">${String(index + 1).padStart(2, '0')}</span><div><h2>${escapeHTML(recording.exerciseName || '未命名练习')}</h2><p>${escapeHTML(recording.category || '练声')} · ${escapeHTML(displayDate(recording.createdAt))} · ${displayDuration(recording.duration)}</p></div></div>
      <audio controls preload="none" src="${url}" aria-label="${escapeHTML(recording.exerciseName || '练声作业')}"></audio>
      <a class="download" href="${url}" download="${escapeHTML(recordingFileName(recording))}">下载这条录音 <span aria-hidden="true">↓</span></a>
    </article>`);
  }
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHTML(label)} · 练声作业</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f7f8f5;color:#263a33;font:16px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}main{width:min(100% - 40px,740px);margin:64px auto}header{padding-bottom:30px;border-bottom:1px solid #dce3dc}.brand{font-size:14px;color:#64766a;margin:0 0 24px}h1{font-size:34px;line-height:1.3;margin:0 0 12px;font-weight:650;color:#183b32}.subtitle{margin:0;color:#64766a}.recording{padding:28px 0;border-bottom:1px solid #dce3dc}.entry-head{display:flex;gap:18px;align-items:baseline}.number{font-size:14px;font-variant-numeric:tabular-nums;color:#8c9e90}h2{font-size:20px;margin:0 0 4px;font-weight:600;overflow-wrap:anywhere}.entry-head p{font-size:13px;color:#6d7e72;margin:0 0 18px}audio{display:block;width:100%;height:48px}.download{display:inline-block;color:#285947;font-size:14px;margin-top:12px;text-decoration:none;min-height:36px;padding:5px 0}.download:hover{text-decoration:underline}a:focus-visible{outline:2px solid #285947;outline-offset:4px}footer{font-size:12px;color:#738377;margin-top:30px}footer p{margin:6px 0}@media(max-width:450px){main{width:calc(100% - 32px);margin:32px auto}h1{font-size:28px}.entry-head{gap:12px}h2{font-size:19px}.recording{padding:24px 0}}
</style></head><body><main>
<header><p class="brand">练声日记</p><h1>练声作业</h1><p class="subtitle">${escapeHTML(label)} · 共 ${recordings.length} 条录音</p></header>
${entries.join('\n')}
<footer><p>整理时间：${escapeHTML(displayDate(exportedAt))}</p><p>这是导出的离线副本，不会随练声台的三天清理自动删除。</p><p>用浏览器打开此文件，即可播放音频，无需登录。</p></footer>
</main></body></html>`;
  return { blob: new Blob([html], { type: 'text/html;charset=utf-8' }), fileName: `${safeFileName(label)}_练声作业.html` };
}
