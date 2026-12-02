const MAX_SECONDS = 15 * 60;
const RECOVERY_MS = 2000;
const MICROPHONE_RECOVERY_MS = 6000;
const PROCESSING_CONSTRAINTS = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

function trackSettings(track) {
  let settings = {};
  try { settings = track?.getSettings?.() || {}; } catch { /* Some embedded browsers do not expose settings. */ }
  const known = name => Object.hasOwn(settings, name) ? settings[name] : null;
  return {
    echoCancellation: known('echoCancellation'),
    noiseSuppression: known('noiseSuppression'),
    autoGainControl: known('autoGainControl'),
    sampleRate: known('sampleRate'),
    channelCount: known('channelCount'),
  };
}

async function preferUnprocessedAudio(track) {
  if (typeof track?.applyConstraints !== 'function') return;
  // Plain false is a preference; retry any reported enabled processing with an
  // exact constraint. Failure is non-fatal: report the effective settings instead
  // of claiming the platform honored the request or discarding microphone access.
  for (const name of Object.keys(PROCESSING_CONSTRAINTS)) {
    const effective = trackSettings(track)[name];
    if (effective === false || effective === null) continue;
    let capabilities;
    try { capabilities = track.getCapabilities?.()[name]; } catch { /* Optional API. */ }
    if (Array.isArray(capabilities) && !capabilities.includes(false)) continue;
    try {
      const existing = track.getConstraints?.() || {};
      await track.applyConstraints({ ...PROCESSING_CONSTRAINTS, ...existing, [name]: { exact: false } });
    } catch { /* The settings event will expose processing that remains active. */ }
  }
}

async function resumeWithin(context, milliseconds) {
  if (context.state === 'running') return;
  let timer;
  try {
    await Promise.race([
      context.resume(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('浏览器没有恢复录音，请保持网页在前台，再次点击开始录音。')), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function clampSample(sample) {
  const value = Math.max(-1, Math.min(1, Number.isFinite(sample) ? sample : 0));
  return Math.round(value < 0 ? value * 32768 : value * 32767);
}

/** Encode mono PCM audio as a standard, little-endian 16-bit WAV file. */
export function encodeWav(chunks, sampleRate) {
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
    throw new Error('录音采样率无效。');
  }
  const parts = ArrayBuffer.isView(chunks) ? [chunks] : chunks;
  if (!Array.isArray(parts) || parts.some(part => !(part instanceof Float32Array || part instanceof Int16Array))) {
    throw new TypeError('录音数据格式无效。');
  }
  const frames = parts.reduce((total, part) => total + part.length, 0);
  if (frames * 2 > 0xffffffff - 36) throw new Error('录音文件过大，请分段录制。');
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const text = (offset, value) => [...value].forEach((letter, index) => view.setUint8(offset + index, letter.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + frames * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, frames * 2, true);
  const output = [header];
  for (const part of parts) {
    // DataView also gives correct WAV bytes on non-little-endian platforms.
    const bytes = new ArrayBuffer(part.length * 2);
    const samples = new DataView(bytes);
    for (let index = 0; index < part.length; index += 1) {
      samples.setInt16(index * 2, part instanceof Int16Array ? part[index] : clampSample(part[index]), true);
    }
    output.push(bytes);
  }
  return new Blob(output, { type: 'audio/wav' });
}

function abortError() {
  return new DOMException('录音已取消。', 'AbortError');
}

function recordingError(error) {
  if (error?.name === 'AbortError') return error;
  const messages = {
    NotAllowedError: '麦克风未获授权，请在浏览器的网站设置中允许麦克风，然后重试。',
    PermissionDeniedError: '麦克风未获授权，请在浏览器的网站设置中允许麦克风，然后重试。',
    NotFoundError: '没有找到麦克风，请连接麦克风后重试。',
    DevicesNotFoundError: '没有找到麦克风，请连接麦克风后重试。',
    NotReadableError: '麦克风暂时无法使用，请关闭占用麦克风的应用后重试。',
    TrackStartError: '麦克风暂时无法使用，请关闭占用麦克风的应用后重试。',
    SecurityError: '浏览器禁止了麦克风，请通过 HTTPS 或本机启动地址打开此网页。',
    OverconstrainedError: '当前麦克风无法使用这些录音设置，请换一个麦克风重试。',
  };
  return new Error(messages[error?.name] || error?.message || '无法开始录音，请重新打开网页后重试。', { cause: error });
}

/**
 * Events: level(detail: 0..1), time(detail: seconds),
 * interrupted(detail: {message, reason}), autostop(detail: recording result),
 * error(detail: Error), settings(detail: effective audioSettings),
 * state(detail: {state: 'recovering'|'recording', reason: 'microphone'|'context', message}).
 * stop() also returns the recording result. Missing reported settings are null.
 */
export class VoiceRecorder extends EventTarget {
  constructor() {
    super();
    this._active = false;
    this._starting = false;
    this._disposed = false;
    this._generation = 0;
    this._chunks = [];
    this._frames = 0;
    this._sampleRate = 0;
    this._stopPromise = null;
    this._stream = null;
    this._context = null;
    this._source = null;
    this._processor = null;
    this._gain = null;
    this._timeTimer = null;
    this._limitTimer = null;
    this._recoveryTimer = null;
    this._muteTimer = null;
    this._mutedTrack = null;
    this._audioSettings = trackSettings(null);
  }

  get isRecording() {
    return this._active;
  }

  get audioSettings() {
    return { ...this._audioSettings };
  }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  async start() {
    if (this._disposed) throw new Error('录音器已关闭，请刷新网页后重试。');
    if (this._active || this._starting || this._stopPromise) throw new Error('已有录音正在进行或保存，请稍候。');
    if (globalThis.isSecureContext === false) {
      throw new Error('录音需要安全地址。请通过 HTTPS 网站或电脑上的本机启动地址打开，手机请使用 HTTPS。');
    }
    if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
      throw new Error('当前浏览器无法录音，请使用新版 Safari、Chrome 或 Edge，并通过 HTTPS 或本机启动地址打开。');
    }
    const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioContextClass) throw new Error('当前浏览器不支持录音，请换用新版 Safari、Chrome 或 Edge。');
    this._starting = true;
    const generation = ++this._generation;
    this._chunks = [];
    this._frames = 0;
    this._audioSettings = trackSettings(null);
    try {
      // Create/resume in the click gesture, before waiting for permission (iOS).
      const context = new AudioContextClass();
      this._context = context;
      if (typeof context.createScriptProcessor !== 'function') {
        throw new Error('当前浏览器缺少录音功能，请换用新版 Safari、Chrome 或 Edge。');
      }
      // Issue both requests in the original tap. Waiting for resume() first can
      // stall on iOS while its audio session is switching to microphone capture.
      Promise.resolve(context.resume()).catch(() => {});
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...PROCESSING_CONSTRAINTS },
        video: false,
      });
      if (generation !== this._generation || this._disposed) {
        stream.getTracks().forEach(track => track.stop());
        throw abortError();
      }
      this._stream = stream;
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error('麦克风没有提供音频轨道，请重新选择麦克风。');
      if (track.readyState === 'ended') throw new Error('麦克风已断开，请重新连接后再录音。');
      await preferUnprocessedAudio(track);
      if (generation !== this._generation || this._disposed) throw abortError();
      await resumeWithin(context, RECOVERY_MS);
      if (generation !== this._generation || this._disposed) throw abortError();
      if (context.state !== 'running') throw new Error('浏览器暂停了录音，请保持网页在前台并再次点击开始录音。');
      this._audioSettings = trackSettings(track);
      this._sampleRate = context.sampleRate;
      this._source = context.createMediaStreamSource(stream);
      this._processor = context.createScriptProcessor(4096, 1, 1);
      this._gain = context.createGain();
      this._gain.gain.value = 0;
      this._processor.onaudioprocess = event => {
        if (!this._active) return;
        const input = event.inputBuffer.getChannelData(0);
        const remaining = Math.max(0, this._sampleRate * MAX_SECONDS - this._frames);
        const count = Math.min(input.length, remaining);
        const pcm = new Int16Array(count);
        let power = 0;
        for (let index = 0; index < count; index += 1) {
          const sample = Number.isFinite(input[index]) ? input[index] : 0;
          pcm[index] = clampSample(sample);
          power += sample * sample;
        }
        if (count) {
          this._chunks.push(pcm);
          this._frames += count;
          this._emit('level', Math.min(1, Math.sqrt(power / count) * 4));
        }
        if (count < input.length || this._frames >= this._sampleRate * MAX_SECONDS) {
          this._autoStop('limit');
        }
      };
      this._source.connect(this._processor);
      this._processor.connect(this._gain);
      this._gain.connect(context.destination);
      this._active = true;
      stream.getAudioTracks().forEach(track => {
        track.onended = () => this._autoStop('device');
        track.onmute = () => this._handleTrackMute(track);
        track.onunmute = () => this._handleTrackMute(track);
      });
      context.onstatechange = () => {
        this._handleContextState(context);
      };
      this._timeTimer = setInterval(() => {
        this._emit('time', this._frames / this._sampleRate);
      }, 200);
      this._limitTimer = setTimeout(() => this._autoStop('limit'), MAX_SECONDS * 1000);
      this._emit('time', 0);
      this._emit('level', 0);
      this._emit('settings', this.audioSettings);
      if (track.muted) this._handleTrackMute(track);
    } catch (error) {
      await this._cleanup();
      throw recordingError(error);
    } finally {
      this._starting = false;
    }
  }

  _handleTrackMute(track) {
    if (!this._active || !this._stream?.getAudioTracks().includes(track)) return;
    if (!track.muted) {
      if (this._mutedTrack !== track) return;
      clearTimeout(this._muteTimer);
      this._muteTimer = null;
      this._mutedTrack = null;
      if (this._context?.state === 'running') {
        this._emit('state', { state: 'recording', reason: 'microphone', message: '麦克风已恢复，继续录音。' });
      } else if (this._context) this._handleContextState(this._context);
      return;
    }
    if (this._muteTimer !== null) return;
    this._mutedTrack = track;
    this._emit('state', { state: 'recovering', reason: 'microphone', message: '麦克风暂时被系统静音，正在等待设备恢复…' });
    // Bluetooth/speaker audio routes can take several seconds to settle on iOS.
    // Distinguish the track's explicit mute signal from ordinary quiet singing.
    this._muteTimer = setTimeout(() => {
      this._muteTimer = null;
      if (this._active && this._mutedTrack === track && track.muted) this._autoStop('device');
    }, MICROPHONE_RECOVERY_MS);
  }

  _handleContextState(context) {
    if (!this._active || this._context !== context) return;
    if (context.state === 'running') {
      const wasRecovering = this._recoveryTimer !== null;
      clearTimeout(this._recoveryTimer);
      this._recoveryTimer = null;
      if (wasRecovering && !this._mutedTrack?.muted) this._emit('state', { state: 'recording', reason: 'context', message: '录音已恢复。' });
      return;
    }
    if (context.state === 'closed') {
      this._autoStop('context');
      return;
    }
    if (!['suspended', 'interrupted'].includes(context.state) || this._recoveryTimer !== null) return;
    // Starting simultaneous loudspeaker playback may briefly change the iOS
    // audio route. Give that transition a bounded chance to recover; a lasting
    // interruption still saves the samples already captured.
    this._emit('state', { state: 'recovering', reason: 'context', message: '音频暂时中断，正在恢复…' });
    this._recoveryTimer = setTimeout(() => {
      this._recoveryTimer = null;
      if (this._active && this._context === context && context.state !== 'running' && !this._mutedTrack?.muted) this._autoStop('context');
    }, RECOVERY_MS);
    if (globalThis.document?.visibilityState !== 'hidden') {
      Promise.resolve(context.resume()).then(() => this._handleContextState(context)).catch(() => {});
    }
  }

  async _autoStop(reason) {
    if (!this._active) return;
    if (reason !== 'limit') {
      this._emit('interrupted', {
        reason,
        message: '麦克风或浏览器中断了录音，已采集的声音将自动保存。',
      });
    }
    try {
      const result = await this.stop();
      this._emit('autostop', { ...result, reason });
    } catch (error) {
      this._emit('error', error);
    }
  }

  stop() {
    if (this._stopPromise) return this._stopPromise;
    if (!this._active) return Promise.reject(new Error('当前没有正在进行的录音。'));
    this._active = false;
    const chunks = this._chunks;
    const sampleRate = this._sampleRate;
    const frames = this._frames;
    this._chunks = [];
    this._stopPromise = (async () => {
      await this._cleanup();
      if (!frames) throw new Error('没有采集到声音，请确认麦克风可用，并保持网页在前台后重新录制。');
      const blob = encodeWav(chunks, sampleRate);
      this._emit('level', 0);
      this._emit('time', frames / sampleRate);
      return { blob, duration: frames / sampleRate, mimeType: 'audio/wav' };
    })().finally(() => { this._stopPromise = null; });
    return this._stopPromise;
  }

  async cancel() {
    this._generation += 1;
    this._active = false;
    this._chunks = [];
    this._frames = 0;
    await this._cleanup();
    this._emit('level', 0);
    this._emit('time', 0);
  }

  async dispose() {
    this._disposed = true;
    await this.cancel();
  }

  async _cleanup() {
    clearInterval(this._timeTimer);
    clearTimeout(this._limitTimer);
    clearTimeout(this._recoveryTimer);
    clearTimeout(this._muteTimer);
    this._timeTimer = null;
    this._limitTimer = null;
    this._recoveryTimer = null;
    this._muteTimer = null;
    this._mutedTrack = null;
    if (this._processor) this._processor.onaudioprocess = null;
    for (const node of [this._source, this._processor, this._gain]) {
      try { node?.disconnect(); } catch { /* Already disconnected. */ }
    }
    this._source = null;
    this._processor = null;
    this._gain = null;
    if (this._stream) {
      for (const track of this._stream.getTracks()) {
        track.onended = null;
        track.onmute = null;
        track.onunmute = null;
        track.stop();
      }
      this._stream = null;
    }
    const context = this._context;
    this._context = null;
    if (context) {
      context.onstatechange = null;
      if (context.state !== 'closed') {
        try { await context.close(); } catch { /* Cleanup should not hide the original error. */ }
      }
    }
  }
}
