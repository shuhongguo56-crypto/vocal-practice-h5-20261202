import * as storage from './storage.js';
import { exercises as localExercises } from './catalog.js';
import { VoiceRecorder } from './recorder.js';
import { downloadBlob, exportTeacherPage, safeFileName } from './sharing.js';
import { cloudPractice } from './practice-sync.js';

const $ = selector => document.querySelector(selector);
const accompaniment = $('#reference-audio');
const recorder = new VoiceRecorder();
const tz = 'Asia/Shanghai';
const dateFormat = new Intl.DateTimeFormat('sv-SE', {timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'});
const timeFormat = new Intl.DateTimeFormat('en-GB', {timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
const MIME = {wav:'audio/wav', mp3:'audio/mpeg', m4a:'audio/mp4', aac:'audio/aac', ogg:'audio/ogg', webm:'audio/webm'};
const exercises = [...localExercises];
const sources = new Map(exercises.map((exercise,index) => [exercise.id,index]));
const waveform = Array.from({length: 44}, () => document.createElement('i'));
$('#waveform').append(...waveform);
const state = { current: 0, recordings: [], view: 'practice', session: null, pending: null, testUrl: null, urls: [], ready: false, trackReady: false, upload: false, cloud: null, cloudRows: [], trackLoad: null, syncing: false };
let toastTimer, refreshTimer, refreshIndex = 0, sessionIndex = 0;
const dateKey = date => dateFormat.format(date);
const clock = seconds => `${String(Math.floor(seconds / 60)).padStart(2,'0')}:${String(Math.floor(seconds % 60)).padStart(2,'0')}`;
const onlyToday = () => state.recordings.filter(recording => dateKey(recording.createdAt) === dateKey(Date.now()));
const message = error => error?.message || String(error);
const timeLabel = date => timeFormat.format(date).slice(0,5);
const byPractice = (a,b) => (sources.get(a.templateId) ?? exercises.length) - (sources.get(b.templateId) ?? exercises.length) || b.createdAt - a.createdAt;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function toast(text) {
  clearTimeout(toastTimer);
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  toastTimer = setTimeout(() => { el.hidden = true; }, 5500);
}

function showError(text) {
  $('#app-error').textContent = text;
  $('#app-error').hidden = !text;
}

function persisted(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function remember(key, value) {
  try { localStorage.setItem(key,value); } catch { /* page works without preferences */ }
}

function syncVolume() {
  const slider = $('#backing-volume');
  const percentage = Number(slider.value);
  try { accompaniment.volume = percentage / 100; } catch { /* some mobile browsers require hardware volume buttons */ }
  const adjustable = Math.abs(accompaniment.volume - percentage / 100) < 0.02;
  $('#volume-readout').value = adjustable ? `${percentage}%` : '系统调节';
  $('#volume-help').textContent = adjustable ? '试录时用扬声器外放，回听后再调音量。' : '请用手机的媒体音量键调节扬声器音量。';
}

function renderDate() {
  const date = new Date();
  $('#date-main').textContent = new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',timeZone:tz}).format(date);
  $('#date-week').textContent = new Intl.DateTimeFormat('zh-CN',{weekday:'long',timeZone:tz}).format(date);
}

function renderExercises() {
  const recorded = new Set(onlyToday().map(recording => recording.templateId));
  $('#exercise-count').textContent = `${recorded.size} / ${exercises.length}`;
  const buttons = exercises.map((exercise,index) => {
    const button = element('button', undefined, `exercise-item${index === state.current ? ' active' : ''}`);
    button.type = 'button';
    button.disabled = Boolean(state.session);
    button.setAttribute('aria-pressed', String(index === state.current));
    const icon = element('span', String(index + 1).padStart(2,'0'), 'music-icon');
    icon.setAttribute('aria-hidden','true');
    button.append(icon,element('span',exercise.name));
    if (recorded.has(exercise.id)) {
      const check = element('span','✓','done-mark');
      check.setAttribute('aria-label','已录');
      button.append(check);
    }
    button.addEventListener('click', () => selectExercise(index));
    return button;
  });
  $('#exercise-list').replaceChildren(...buttons);
}

function resetTrial() {
  $('#trial-audio').pause();
  $('#trial-audio').removeAttribute('src');
  if (state.testUrl) URL.revokeObjectURL(state.testUrl);
  state.testUrl = null;
  $('#trial-result').hidden = true;
}

function selectExercise(index, scroll = false) {
  if (state.session || !exercises[index]) return;
  state.current = index;
  const exercise = exercises[index];
  accompaniment.pause();
  clearPlayerError();
  $('#reload-track').hidden = true;
  $('#exercise-title').textContent = exercise.name;
  $('#exercise-category').textContent = `${index + 1} / ${exercises.length}`;
  $('#reference-name').textContent = exercise.audioName;
  $('#reference-duration').textContent = clock(exercise.duration);
  const note = $('#exercise-notes');
  note.textContent = exercise.id === 'rnb' ? '这首使用你提供的 R&B 人声版。它的人声也会随外放被收进录音。' : '';
  note.hidden = !note.textContent;
  const remembered = Number(persisted(`vocal-volume-${exercise.id}`));
  $('#backing-volume').value = remembered >= 5 && remembered <= 100 ? String(remembered) : '30';
  syncVolume();
  resetTrial();
  renderExercises();
  void loadTrack(exercise);
  if (scroll) $('#exercise-title').scrollIntoView({block:'nearest'});
}

async function loadTrack(exercise) {
  state.trackLoad?.abort();
  clearPlayerError();
  $('#reload-track').hidden = true;
  if (!state.cloud) {
    accompaniment.src = exercise.audioUrl;
    state.trackReady = true;
    updateRecorder();
    return;
  }
  const controller = new AbortController();
  state.trackLoad = controller;
  state.trackReady = false;
  state.streamActive = false;
  accompaniment.removeAttribute('src');
  accompaniment.load();
  $('#reference-name').textContent = '正在加载这首练习曲…';
  updateRecorder('练习曲加载完成后就可以录音。');
  try {
    const track = await (state.streamFailed ? state.cloud.readTrack(exercise.id,{signal:controller.signal}) : state.cloud.streamTrack(exercise.id,{signal:controller.signal}));
    if (controller.signal.aborted) return;
    state.streamActive = Boolean(track.streaming);
    accompaniment.src = track.url;
    $('#reference-name').textContent = exercise.audioName;
    state.trackReady = true;
    updateRecorder();
  } catch (error) {
    if (controller.signal.aborted) return;
    $('#reference-name').textContent = message(error);
    $('#reload-track').hidden = false;
    updateRecorder('这首练习曲暂时无法加载。');
  }
}

function clearPlayerError() {
  if ($('#app-error').dataset.kind === 'player') {
    $('#app-error').dataset.kind = '';
    showError('');
  }
}

function drawWave(level = 0, clipped = false) {
  waveform.forEach((bar,index) => {
    const length = 8 + ((index*17)%21) + level * (13 + ((index*23)%34));
    bar.style.height = `${length}px`;
  });
  $('#recorder').classList.toggle('clipping', clipped);
}

function updateRecorder(status) {
  const session = state.session;
  const running = session?.phase === 'recording';
  const delayed = session?.phase === 'play-needed';
  $('#recorder').classList.toggle('recording', running);
  $('#record-button-label').textContent = running ? (session.trial ? '停止试录' : '停止并保存') : delayed ? '点这里播放并录音' : session ? (session.phase === 'saving' ? '正在保存…' : '正在打开麦克风…') : '播放伴奏并录音';
  $('#record-toggle').disabled = !state.ready || !state.trackReady || Boolean(state.pending) || Boolean(session && !running && !delayed);
  $('#trial-toggle').disabled = !state.ready || !state.trackReady || Boolean(session || state.pending);
  $('#import-recording').disabled = !state.ready || Boolean(session || state.pending);
  $('#next-exercise').disabled = Boolean(session) || state.current === exercises.length - 1;
  document.querySelectorAll('.exercise-item').forEach(button => { button.disabled = Boolean(session); });
  document.querySelectorAll('.nav-item').forEach(button => { button.disabled = Boolean(session); });
  accompaniment.controls = !session;
  if (!running) drawWave();
  if (!session) $('#record-time').textContent = '00:00';
  $('#record-status').textContent = status || (running ? (session.trial ? '正在试录，照平常的音量唱。' : '正在录音，伴奏正在外放。') : '伴奏从头播放，同时用麦克风收音。');
}

function showTrial(blob) {
  resetTrial();
  state.testUrl = URL.createObjectURL(blob);
  $('#trial-audio').src = state.testUrl;
  $('#trial-result').hidden = false;
}

async function beginRecording(trial) {
  if (state.session || !state.ready || !state.trackReady || state.pending) return;
  accompaniment.pause();
  resetTrial();
  const session = { id: ++sessionIndex, trial, exercise: exercises[state.current], phase: 'starting', baseTime: 0, latestTime: 0, startedAt: Date.now() };
  state.session = session;
  updateRecorder('请允许麦克风收音。');
  try {
    await recorder.start();
    if (state.session?.id !== session.id) return;
    await startPlayback(session, true);
  } catch (error) {
    if (state.session?.id !== session.id) return;
    state.session = null;
    updateRecorder(message(error));
  }
}

async function startPlayback(session, offerTap) {
  try {
    accompaniment.currentTime = 0;
    await accompaniment.play();
    if (state.session?.id !== session.id) return;
    session.phase = 'recording';
    session.startedAt = Date.now();
    session.baseTime = session.latestTime;
    updateRecorder();
  } catch (error) {
    if (state.session?.id !== session.id) return;
    if (error?.name === 'NotAllowedError' && offerTap) {
      await recorder.cancel();
      if (state.session?.id !== session.id) return;
      session.phase = 'play-needed';
      updateRecorder('设备需要再点一次，才会同时打开外放和录音。');
      return;
    }
    await recorder.cancel();
    accompaniment.pause();
    state.session = null;
    updateRecorder('伴奏没能播放。请先试播这一首，然后重新录音。');
  }
}

async function restartWithGesture(session) {
  session.phase = 'starting';
  session.latestTime = 0;
  updateRecorder('正在同时开启外放和麦克风。');
  const start = recorder.start();
  try {
    accompaniment.currentTime = 0;
    await Promise.all([start, accompaniment.play()]);
    if (state.session?.id !== session.id) return;
    session.startedAt = Date.now();
    session.phase = 'recording';
    updateRecorder();
  } catch (error) {
    accompaniment.pause();
    await recorder.cancel();
    state.session = null;
    updateRecorder(message(error));
  }
}

function recordName(name, timestamp, extension) {
  return `${safeFileName(name)}_${dateKey(timestamp)}_${timeFormat.format(timestamp).replaceAll(':','-')}.${extension}`;
}

async function saveTake(result, exercise, createdAt, extension = 'wav') {
  const recording = {
    id: crypto.randomUUID(), templateId: exercise.id, exerciseName: exercise.name, category: exercise.category || '练声', createdAt,
    duration: result.duration, mimeType: result.mimeType, blob: result.blob,
    fileName: recordName(exercise.name, createdAt, extension)
  };
  try {
    await storage.saveRecording(recording);
  } catch (error) {
    state.pending = recording;
    $('#recovery-error').textContent = message(error);
    $('#recovery-dialog').showModal();
    return;
  }
  queueUpload(recording.id);
  state.recordings = [recording,...state.recordings.filter(row => row.id !== recording.id)];
  renderRecordings();
  toast(`已保存 · ${exercise.name}`);
  void refreshRecordings();
}

async function finishRecording(result, reason) {
  const session = state.session;
  if (!session || session.phase === 'saving') return;
  session.phase = 'saving';
  accompaniment.pause();
  updateRecorder('正在结束录音。');
  let status;
  try {
    const take = result || await recorder.stop();
    if (session.trial) {
      showTrial(take.blob);
      status = '回听两种声音，再调到人声更清楚。';
    } else {
      await saveTake(take,session.exercise,session.startedAt);
      status = state.pending ? '录音未保存，请下载或重试。' : reason === 'device' || reason === 'context' ? '录音被设备中断，已保留收录到的部分。' : '已保存，可以回听或练下一首。';
    }
  } catch (error) {
    status = message(error);
  } finally {
    state.session = null;
    updateRecorder(status);
  }
}

recorder.addEventListener('level',event => {
  if (state.session?.phase === 'recording') drawWave(event.detail, event.detail > .97);
});
recorder.addEventListener('time',event => {
  const session = state.session;
  if (!session) return;
  session.latestTime = event.detail;
  if (session.phase !== 'recording') return;
  const time = Math.max(0,event.detail-session.baseTime);
  $('#record-time').textContent = clock(time);
  if (session.trial && time >= 8) void finishRecording();
});
recorder.addEventListener('autostop',event => void finishRecording(event.detail, event.detail.reason));
recorder.addEventListener('settings',event => {
  if (event.detail.echoCancellation === true) $('#record-hint').textContent = '设备开启了回声消除。先试录确认能听见外放，再录作业。';
  else $('#record-hint').textContent = '人声清楚，伴奏听得见。录完自动命名保存。';
});
recorder.addEventListener('state',event => {
  if (state.session?.phase === 'recording' && event.detail.message) $('#record-status').textContent = event.detail.message;
});
recorder.addEventListener('error',event => {
  if (!state.session || state.session.phase === 'saving') return;
  accompaniment.pause();
  state.session = null;
  updateRecorder(message(event.detail));
});

async function recordingBlob(recording) {
  return recording.blob ?? await state.cloud.readRecording(recording.id);
}

function recordingItem(recording, full) {
  const card = element('article', undefined, 'recording-item');
  card.append(element('strong',recording.exerciseName,'recording-name'),element('p',`${timeLabel(recording.createdAt)} · ${clock(recording.duration)}`,'recording-meta'));
  const player = element('audio');
  player.controls = true;
  player.preload = 'none';
  player.setAttribute('aria-label',`回听 ${recording.exerciseName}`);
  if (recording.blob) {
    const url = URL.createObjectURL(recording.blob);
    state.urls.push(url);
    player.src = url;
  } else {
    const load = element('button','加载录音','text-button');
    player.hidden = true;
    load.addEventListener('click', async () => {
      load.disabled = true;
      try {
        const blob = await recordingBlob(recording);
        if (!card.isConnected) return;
        const url = URL.createObjectURL(blob);
        state.urls.push(url);
        player.src = url;
        player.hidden = false;
        load.remove();
        try { await player.play(); } catch { /* an extra tap works on some phones */ }
      } catch (error) { toast(message(error)); load.disabled = false; }
    });
    card.append(load);
  }
  const actions = element('div',undefined,'recording-actions');
  const download = element('button','下载','text-button');
  download.addEventListener('click', async () => {
    try { downloadBlob(await recordingBlob(recording),recording.fileName); } catch (error) { toast(message(error)); }
  });
  actions.append(download);
  if (full) {
    const remove = element('button','删除','text-button delete-recording');
    remove.addEventListener('click', async () => {
      if (!confirm(`删除这条「${recording.exerciseName}」录音？已生成的作业链接仍可收听到期。`)) return;
      try {
        if (state.cloud) await state.cloud.deleteRecording(recording.id);
        dequeueUpload(recording.id);
        await storage.deleteRecording(recording.id);
        state.cloudRows = state.cloudRows.filter(row => row.id !== recording.id);
        await refreshRecordings();
      } catch (error) { toast(message(error)); }
    });
    actions.append(remove);
  }
  card.append(player,actions);
  return card;
}

function empty(title, description) {
  const el = element('div',undefined,'empty');
  const icon = element('span','♫','empty-symbol');
  icon.setAttribute('aria-hidden','true');
  el.append(icon,element('h3',title),element('p',description));
  return el;
}

function renderRecordings() {
  state.urls.forEach(url => URL.revokeObjectURL(url));
  state.urls = [];
  const today = onlyToday().sort(byPractice);
  $('#today-count').textContent = today.length ? `${today.length} 条` : '';
  $('#today-recordings').replaceChildren(...(today.length ? today.map(item => recordingItem(item,false)) : [empty('还没有录音','录好的练习会出现在这里。')]));
  $('#export-today').disabled = !today.length;
  const grouped = Object.groupBy ? Object.groupBy(state.recordings,r => dateKey(r.createdAt)) : state.recordings.reduce((groups,item) => ((groups[dateKey(item.createdAt)] ||= []).push(item),groups),{});
  const history = Object.keys(grouped).sort().reverse().map(date => {
    const group = element('section',undefined,'history-group');
    const list = element('div',undefined,'history-recordings');
    list.append(...grouped[date].sort(byPractice).map(item => recordingItem(item,true)));
    group.append(element('h2',date === dateKey(Date.now()) ? `${date} · 今天` : date),list);
    return group;
  });
  $('#history-list').replaceChildren(...(history.length ? history : [empty('最近三天还没有录音','完成录音后可以在这里回听。')]));
  renderExercises();
}

function uploadQueue() {
  try { return new Set(JSON.parse(persisted('vocal-upload-queue') || '[]')); }
  catch { return new Set(); }
}

function queueUpload(id) {
  if (!state.cloud) return;
  const queue = uploadQueue();
  queue.add(id);
  remember('vocal-upload-queue',JSON.stringify([...queue]));
}

function dequeueUpload(id) {
  const queue = uploadQueue();
  if (!queue.delete(id)) return;
  remember('vocal-upload-queue',JSON.stringify([...queue]));
}

async function pushQueuedRecordings(localRows) {
  if (!state.cloud || state.syncing) return;
  state.syncing = true;
  try {
    const queue = uploadQueue();
    const local = new Map(localRows.map(row => [row.id,row]));
    for (const id of queue) {
      const row = local.get(id);
      // Another tab may have just queued a take after this tab read IndexedDB.
      if (!row) continue;
      try {
        await state.cloud.uploadRecording(row);
        dequeueUpload(id);
      } catch (error) {
        if (error.status === 410 || error.code === 'DELETED_OR_EXPIRED') { dequeueUpload(id); continue; }
        if (!state.syncWarning) toast('录音已保存在这台设备，恢复网络后会继续同步。');
        state.syncWarning = true;
        return;
      }
    }
    state.syncWarning = false;
  } finally { state.syncing = false; }
}

async function refreshRecordings() {
  const index = ++refreshIndex;
  try {
    let localRows = await storage.listRecordings();
    if (state.cloud) {
      try {
        const cloud = await state.cloud.listRecordings();
        if (index !== refreshIndex) return;
        const deleted = new Set(cloud.deleted.map(row => row.id));
        for (const row of localRows) {
          if (!deleted.has(row.id)) continue;
          dequeueUpload(row.id);
          await storage.deleteRecording(row.id);
        }
        localRows = localRows.filter(row => !deleted.has(row.id));
        state.cloudRows = cloud.recordings;
      } catch (error) {
        if (error.status === 401 || error.status === 403) showError('私人练习链接无法验证，请重新打开你收到的完整链接。');
      }
      void pushQueuedRecordings(localRows);
    }
    if (index !== refreshIndex) return;
    const merged = new Map(state.cloudRows.filter(row => !storage.isExpired(row.createdAt)).map(row => [row.id,row]));
    localRows.forEach(row => merged.set(row.id,row));
    const recordings = [...merged.values()].sort((a,b) => b.createdAt - a.createdAt);
    const before = state.recordings.map(item => item.id).join();
    state.recordings = recordings;
    if (before !== recordings.map(item => item.id).join() || !$('#today-recordings').firstChild || $('#today-recordings').dataset.day !== dateKey(Date.now())) {
      $('#today-recordings').dataset.day = dateKey(Date.now());
      renderRecordings();
    }
    renderDate();
  } catch (error) { showError(message(error)); }
}

const titles = {practice:['今日练声','按顺序跟唱，录好后选今天的作业发给老师。'], history:['作业记录','回听、下载或整理这三天的录音。'], library:['练习库','你提供的八首原练习曲。']};
function showView(view) {
  if (state.session || !titles[view]) return;
  state.view = view;
  if (view !== 'practice') accompaniment.pause();
  for (const name of Object.keys(titles)) $(`#view-${name}`).hidden = name !== view;
  document.querySelectorAll('.nav-item').forEach(button => {
    button.classList.toggle('active',button.dataset.view === view);
    if (button.dataset.view === view) button.setAttribute('aria-current','page'); else button.removeAttribute('aria-current');
  });
  $('#page-title').textContent = titles[view][0];
  $('#page-subtitle').textContent = titles[view][1];
}

function renderLibrary() {
  $('#library-list').replaceChildren(...exercises.map((exercise,index) => {
    const row = element('article',undefined,'library-row');
    const details = element('div');
    details.append(element('h2',`${index+1}. ${exercise.name}`),element('p',clock(exercise.duration)));
    const actions = element('div',undefined,'row-actions');
    const use = element('button','开始练习','text-button');
    use.addEventListener('click',() => { showView('practice'); selectExercise(index,true); });
    actions.append(use);
    row.append(details,element('p',exercise.audioName),actions);
    return row;
  }));
}

async function readAudioDuration(blob) {
  const url = URL.createObjectURL(blob);
  const player = new Audio();
  try {
    return await new Promise((resolve,reject) => {
      const timeout = setTimeout(() => reject(new Error('读取音频超时，请尝试 MP3、M4A 或 WAV。')),8000);
      player.onloadedmetadata = () => {
        clearTimeout(timeout);
        if (!Number.isFinite(player.duration) || player.duration <= 0) reject(new Error('无法识别这条音频的时长。'));
        else resolve(player.duration);
      };
      player.onerror = () => { clearTimeout(timeout); reject(new Error('浏览器无法播放这个音频，请尝试 MP3、M4A 或 WAV。')); };
      player.src = url;
    });
  } finally { player.removeAttribute('src'); URL.revokeObjectURL(url); }
}

function openSubmission() {
  const list = $('#submit-list');
  const today = onlyToday().sort(byPractice);
  if (!today.length) { toast('今天还没有可以提交的录音。'); return; }
  const selectAll = element('button','全选今日录音','text-button');
  selectAll.type = 'button';
  selectAll.addEventListener('click',() => {
    const boxes = [...list.querySelectorAll('input')];
    const checked = boxes.some(box => !box.checked);
    boxes.forEach(box => { box.checked = checked; });
  });
  list.replaceChildren(selectAll,...today.map(item => {
    const label = element('label',undefined,'submit-item');
    const box = element('input');
    box.type = 'checkbox';
    box.value = item.id;
    label.append(box,element('strong',item.exerciseName),element('small',`${timeLabel(item.createdAt)} · ${clock(item.duration)}`));
    return label;
  }));
  $('#service-url').value = persisted('vocal-share-service') || (location.protocol === 'https:' ? location.origin : '');
  $('#local-service-fields').hidden = Boolean(state.cloud);
  $('#submit-note').textContent = state.cloud || $('#service-url').value ? '老师打开链接后，可以直接播放这些录音。' : '先填写已部署的 HTTPS 收听服务地址。';
  $('#share-result').hidden = true;
  $('#submit-dialog').showModal();
}

function selectedRecordings() {
  const ids = new Set([...$('#submit-list').querySelectorAll('input:checked')].map(input => input.value));
  const selected = onlyToday().filter(item => ids.has(item.id)).sort(byPractice);
  if (!selected.length) throw new Error('请勾选今天要交的录音。');
  if (selected.length !== ids.size) throw new Error('日期已经变更，请关闭后重新选择今天的作业。');
  return selected;
}

async function withAudio(recordings) {
  const complete = [];
  for (const recording of recordings) complete.push({...recording,blob:await recordingBlob(recording)});
  return complete;
}

async function publish() {
  if (state.upload) return;
  const note = $('#submit-note');
  const button = $('#publish-teacher');
  let base, bearer, token, finalizing = false;
  const call = async (path,init={}) => {
    const response = await fetch(new URL(path,base), { ...init, redirect:'error', headers:{...init.headers,Authorization:bearer} });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.message || data.error || `收听服务请求失败（${response.status}）。`);
      error.status = response.status;
      throw error;
    }
    return data;
  };
  const retry = async (path,init) => {
    for (const delay of [500,1500]) {
      try { return await call(path,init); }
      catch (error) {
        if (!(error instanceof TypeError || error.status === 408 || error.status === 429 || error.status >= 500)) throw error;
      }
      await new Promise(resolve => setTimeout(resolve,delay));
    }
    return call(path,init);
  };
  try {
    const selected = selectedRecordings();
    try { base = new URL(state.cloud ? location.origin : $('#service-url').value); } catch { throw new Error('请填写线上收听服务的 HTTPS 地址。'); }
    const localPreview = state.cloud && base.protocol === 'http:' && base.origin === location.origin && ['localhost','127.0.0.1','[::1]'].includes(base.hostname);
    if ((!localPreview && base.protocol !== 'https:') || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw new Error('请填写线上收听服务的 HTTPS 网站地址。');
    const secret = state.cloud?.token ?? $('#owner-token').value.trim();
    if (!secret) throw new Error('请输入发布密钥。');
    bearer = `Bearer ${secret}`;
    state.upload = true;
    button.disabled = true;
    $('#share-result').hidden = true;
    note.textContent = '正在准备今天的作业链接…';
    const metadata = selected.map(({id,exerciseName,category,fileName,createdAt,duration,mimeType,blob,size}) => ({id,exerciseName,category,fileName,createdAt,duration,mimeType,size:blob?.size ?? size}));
    const share = await call('/api/shares',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({recordings:metadata})});
    token = share.token;
    if (!/^[a-f0-9]{64}$/.test(token) || !Array.isArray(share.uploads) || share.uploads.length !== selected.length) throw new Error('收听服务返回了无效的链接信息。');
    for (const [position,recording] of selected.entries()) {
      const entry = share.uploads.find(upload => upload.id === recording.id);
      const path = `/api/shares/${token}/audio/${recording.id}`;
      if (!entry || entry.url !== path) throw new Error('上传路径无效。');
      note.textContent = `正在上传 ${position+1} / ${selected.length} · ${recording.exerciseName}`;
      const blob = await recordingBlob(recording);
      await retry(path,{method:'PUT',headers:{'Content-Type':recording.mimeType},body:blob});
    }
    finalizing = true;
    const sharePath = `/api/shares/${token}`;
    try { await retry(`${sharePath}/finalize`,{method:'POST'}); }
    catch (error) {
      const manifest = await call(sharePath).catch(() => null);
      if (!manifest || !Array.isArray(manifest.recordings) || manifest.recordings.length !== selected.length) throw error;
    }
    $('#teacher-url').value = new URL(`/teacher/${token}`,base).href;
    $('#share-result').hidden = false;
    $('#owner-token').value = '';
    remember('vocal-share-service',base.origin);
    note.textContent = '已生成。复制链接，在微信里发给老师。';
  } catch (error) {
    if (!finalizing && base && bearer && /^[a-f0-9]{64}$/.test(token || '')) await call(`/api/shares/${token}`,{method:'DELETE'}).catch(() => {});
    note.textContent = error instanceof TypeError ? '连不上线上收听服务，请检查地址和网络。' : message(error);
  } finally { state.upload = false; button.disabled = false; }
}

$('#record-toggle').addEventListener('click',() => {
  if (state.session?.phase === 'recording') void finishRecording();
  else if (state.session?.phase === 'play-needed') void restartWithGesture(state.session);
  else void beginRecording(false);
});
$('#trial-toggle').addEventListener('click',() => void beginRecording(true));
$('#backing-volume').addEventListener('input',event => {
  remember(`vocal-volume-${exercises[state.current].id}`,event.target.value);
  syncVolume();
});
accompaniment.addEventListener('error',() => {
  if (state.cloud && state.streamActive) {
    state.streamActive = false;
    state.streamFailed = true;
    state.trackReady = false;
    $('#reference-name').textContent = '当前浏览器无法直接播放这首曲子，可以重新加载。';
    $('#reload-track').hidden = false;
    if (!state.session) updateRecorder('请点重新加载音频。');
    else if (state.session.phase === 'recording') void finishRecording();
    return;
  }
  $('#app-error').dataset.kind = 'player';
  showError('这首练习曲没能播放。请通过启动程序打开页面，并确认 tracks 文件夹完整。');
  if (state.session?.phase === 'recording') void finishRecording();
});
accompaniment.addEventListener('ended',() => {
  if (state.session?.phase === 'recording') $('#record-status').textContent = '伴奏已播完，唱完后点停止并保存。';
});
$('#next-exercise').addEventListener('click',() => selectExercise(state.current+1,true));
document.querySelectorAll('.nav-item').forEach(button => button.addEventListener('click', () => showView(button.dataset.view)));
$('.brand').addEventListener('click',event => { event.preventDefault(); showView('practice'); });
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click',() => { if (!state.upload) button.closest('dialog').close(); }));
$('#export-today').addEventListener('click',openSubmission);
$('#submit-dialog').addEventListener('cancel',event => { if (state.upload) event.preventDefault(); });
$('#submit-form').addEventListener('submit',event => {event.preventDefault(); void publish();});
$('#download-teacher').addEventListener('click',async () => {
  try { const page = await exportTeacherPage(await withAudio(selectedRecordings()),dateKey(Date.now())); downloadBlob(page.blob,page.fileName); }
  catch (error) { $('#submit-note').textContent = message(error); }
});
$('#copy-teacher').addEventListener('click',async () => {
  const input = $('#teacher-url');
  try { await navigator.clipboard.writeText(input.value); toast('已复制老师链接。'); }
  catch { input.select(); toast('已选中链接，请手动复制。'); }
});
$('#backup-open').addEventListener('click',() => $('#backup-dialog').showModal());
$('#copy-practice').addEventListener('click',async () => {
  if (!state.cloud) return;
  const link = new URL('/practice',location.origin);
  link.hash = `key=${state.cloud.token}`;
  try { await navigator.clipboard.writeText(link.href); toast('已复制你的练习链接。'); }
  catch { toast('复制未成功。可在浏览器地址栏复制完整练习链接。'); }
});
$('#help-open').addEventListener('click',() => $('#help-dialog').showModal());
$('#export-backup').addEventListener('click',async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { const backup = await storage.exportData(); downloadBlob(new Blob([JSON.stringify(backup)],{type:'application/json'}),`练声作业备份_${dateKey(Date.now())}.json`); }
  catch (error) { toast(message(error)); }
  finally { button.disabled = false; }
});
$('#import-backup').addEventListener('click',() => $('#restore-file').click());
$('#restore-file').addEventListener('change',async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const result = await storage.importData(await file.text());
    if (state.cloud) for (const row of await storage.listRecordings()) queueUpload(row.id);
    await refreshRecordings();
    $('#backup-dialog').close();
    toast(`已恢复 ${result.recordingsImported} 条录音，跳过 ${result.expiredSkipped} 条过期录音。`);
  } catch (error) { toast(message(error)); }
});
$('#import-recording').addEventListener('click',() => $('#recording-file').click());
$('#recording-file').addEventListener('change',async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file || state.session || state.pending) return;
  const exercise = exercises[state.current];
  try {
    const extension = file.name.toLowerCase().split('.').pop();
    const mimeType = MIME[extension];
    if (!mimeType) throw new Error('请选择 WAV、MP3、M4A、AAC、OGG 或 WebM 录音。');
    if (file.size > 95_000_000) throw new Error('单条录音超过 95 MB，请先分段。');
    const blob = new Blob([file],{type:mimeType});
    const duration = await readAudioDuration(blob);
    await saveTake({blob,duration,mimeType},exercise,Date.now(),extension);
    updateRecorder();
  } catch (error) { toast(message(error)); }
});
$('#recover-download').addEventListener('click',() => {
  if (!state.pending) return;
  downloadBlob(state.pending.blob,state.pending.fileName);
  state.pending = null;
  $('#recovery-dialog').close();
  updateRecorder('请确认录音文件已下载。');
});
$('#recover-retry').addEventListener('click',async () => {
  if (!state.pending) return;
  try {
    await storage.saveRecording(state.pending);
    queueUpload(state.pending.id);
    state.pending = null;
    $('#recovery-dialog').close();
    await refreshRecordings();
    updateRecorder('录音已保存。');
  } catch (error) { $('#recovery-error').textContent = message(error); }
});
$('#recovery-dialog').addEventListener('cancel',event => event.preventDefault());
window.addEventListener('beforeunload',event => {
  if (state.session || state.pending || state.upload) { event.preventDefault(); event.returnValue = ''; }
});
document.addEventListener('visibilitychange',() => { if (!document.hidden) void refreshRecordings(); });
window.addEventListener('online',() => void refreshRecordings());
$('#reload-track').addEventListener('click',() => {
  if (!state.session && exercises[state.current]) void loadTrack(exercises[state.current]);
});
document.addEventListener('play',event => {
  if (!(event.target instanceof HTMLAudioElement)) return;
  if (state.session && event.target !== accompaniment) { event.target.pause(); return; }
  for (const audio of document.querySelectorAll('audio')) if (audio !== event.target) audio.pause();
},true);

async function init() {
  renderDate();
  const hosted = location.pathname.replace(/\/$/,'') === '/practice';
  if (hosted) {
    $('#view-practice').hidden = true;
    showError('正在打开你的练习曲…');
    try {
      state.cloud = cloudPractice();
      if (!state.cloud) throw new Error('请打开你收到的完整练习链接。发给老师的作业链接只用于收听。');
      exercises.push(...await state.cloud.readCatalog());
      exercises.forEach((exercise,index) => sources.set(exercise.id,index));
      $('#practice-link-action').hidden = false;
      $('#backup-description').textContent = '录音会同步到你的其他设备。这里可以备份本设备上的录音。';
      showError('');
      showView('practice');
    } catch (error) {
      $('#page-title').textContent = '打开练习日记';
      $('#page-subtitle').textContent = '请使用你的练习链接。';
      document.querySelectorAll('.nav-item').forEach(button => { button.disabled = true; });
      $('#backup-open').disabled = true;
      showError(message(error));
      return;
    }
  }
  renderLibrary();
  try {
    await storage.openDB();
    state.ready = true;
    selectExercise(0);
    void refreshRecordings();
    refreshTimer = setInterval(() => void refreshRecordings(),60_000);
  } catch (error) { showError(message(error)); }
}
window.addEventListener('pagehide',event => {
  if (!event.persisted) { clearInterval(refreshTimer); state.trackLoad?.abort(); state.cloud?.dispose(); void recorder.dispose(); }
});
void init();
