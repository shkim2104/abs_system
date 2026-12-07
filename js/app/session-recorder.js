// 경기(세션) 한 번 동안의 데이터를 폰에 저장한다.
//  - 투구 기록 + 투구 클립(처리 영역을 잘라낸 JPEG 연속 이미지)
//  - 놓친 투구 표시
//  - 전체 영상(MediaRecorder 조각)

import { put, get, newId } from './db.js';
import { makePitchRecord, SCHEMA_VERSION } from '../core/records.js';

export async function grayToJpeg(frame, quality = 0.85) {
  const { w, h, data } = frame;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0, j = 0; i < data.length; i++, j += 4) {
    rgba[j] = rgba[j + 1] = rgba[j + 2] = data[i];
    rgba[j + 3] = 255;
  }
  const img = new ImageData(rgba, w, h);
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d');
    if (ctx) {
      ctx.putImageData(img, 0, 0);
      return c.convertToBlob({ type: 'image/jpeg', quality });
    }
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d').putImageData(img, 0, 0);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', quality));
}

function deviceInfo() {
  return {
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    screen: { w: screen.width, h: screen.height, dpr: devicePixelRatio },
  };
}

export class SessionRecorder {
  constructor({ kind, settings }) {
    this.kind = kind;
    this.settings = settings;
    this.id = newId();
    this.seq = 0;
    this.markerSeq = 0;
    this.ignoredSeq = 0;
    this.videoSeq = 0;
    this.recorder = null;
    this.videoBytes = 0;
    this.queue = Promise.resolve(); // 저장 작업 순서 보장
    this.onError = null;
  }

  async start(meta) {
    this.session = {
      schema: SCHEMA_VERSION,
      id: this.id,
      kind: this.kind,
      startedAt: new Date().toISOString(),
      endedAt: null,
      device: deviceInfo(),
      camera: meta.cameraInfo ?? null,
      frame: meta.frame ?? null,
      settings: snapshot(this.settings),
      calibrations: [], // {perfMs, cal}
      pitchCount: 0,
      markerCount: 0,
      ignoredCount: 0, // 무시한 움직임 (AI 학습용 잡음)
      video: null, // {mimeType, startPerfMs, chunks, bytes}
      note: '',
    };
    await put('sessions', this.session);
  }

  async _saveSession() {
    await put('sessions', this.session);
  }

  _enqueue(fn) {
    this.queue = this.queue.then(fn).catch((e) => {
      console.error(e);
      this.onError?.(e);
    });
    return this.queue;
  }

  noteCalibration(cal) {
    this.session.calibrations.push({ perfMs: performance.now(), wallTime: new Date().toISOString(), cal });
    return this._enqueue(() => this._saveSession());
  }

  noteSettings() {
    this.session.settings = snapshot(this.settings);
    return this._enqueue(() => this._saveSession());
  }

  /**
   * @param result judgePitch 결과 (+track)
   * @param clip {crop:{x,y,w,h}(원본 좌표), frames:[{t,w,h,data}]}
   * @param patches AI 학습용 후보 조각 {data:Uint8Array, items:[{t,x,y,d,ball}]} (patches.js)
   */
  savePitch(result, { zone, batter, cal, frameTime, perfMs, clip, truth, patches }) {
    const seq = ++this.seq;
    const rec = makePitchRecord({
      id: `${this.id}-p${String(seq).padStart(4, '0')}`,
      sessionId: this.id,
      seq,
      result,
      zone,
      settings: this.settings,
      wallTime: new Date().toISOString(),
      frameTime,
    });
    rec.perfMs = perfMs;
    rec.calibration = cal;
    if (batter) rec.batter = batter; // 그때 타자 키 {height, source: auto|manual}
    if (truth) rec.simTruth = truth; // 시뮬레이션 정답 (검증용)
    this.session.pitchCount = seq;
    this.lastRecord = rec; // 저장이 끝나기 전에도 바로 참조할 수 있게
    return this._enqueue(async () => {
      const saveFrames = clip?.frames?.length && this.settings.saveClips;
      if (saveFrames || patches) {
        const frames = [];
        if (saveFrames) for (const f of clip.frames) frames.push({ t: f.t, blob: await grayToJpeg(f) });
        await put('clips', { pitchId: rec.id, sessionId: this.id, crop: clip?.crop ?? null, frames, patches: patches ?? null });
        rec.hasClip = frames.length > 0;
        rec.patchCount = patches?.items.length ?? 0;
      }
      await put('pitches', rec);
      await this._saveSession();
      return rec;
    });
  }

  /** 마지막 판정을 "투구 아님"으로 표시 (저장 대기 중이어도 순서대로 반영) */
  undoLast() {
    const rec = this.lastRecord;
    if (!rec || rec.label === 'not_pitch') return null;
    rec.label = 'not_pitch';
    rec.note = (rec.note ? rec.note + ' ' : '') + '[현장에서 취소]';
    this._enqueue(() => put('pitches', rec));
    return rec;
  }

  /**
   * 투구가 아니라고 무시한 움직임(흰 옷·장갑 등)의 AI 학습 조각을 저장한다.
   * 궤적 위의 점은 "공처럼 보였지만 공이 아닌 것" = 가장 헷갈리는 잡음이라 학습에 특히 쓸모 있다.
   * PC 학습 때 근처(±1.5초)에 판정된 투구나 "놓친 투구" 표시가 있으면 진짜 투구였을 수 있어 뺀다.
   */
  saveIgnored(rej, { frameTime, perfMs, patches }) {
    if (!patches?.items?.length) return null;
    const seq = ++this.ignoredSeq;
    this.session.ignoredCount = seq;
    const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : v ?? null);
    const rec = {
      id: `${this.id}-i${String(seq).padStart(4, '0')}`,
      sessionId: this.id,
      seq,
      frameTime,
      perfMs,
      wallTime: new Date().toISOString(),
      reason: rej.reason,
      shrink: r2(rej.shrink),
      straight: r2(rej.straight),
      vDepth: r2(rej.vDepth),
      track: (rej.track ?? []).map((p) => ({ t: p.t, x: r2(p.x), y: r2(p.y), d: r2(p.d) })),
      patches,
    };
    return this._enqueue(async () => {
      await put('ignored', rec);
      await this._saveSession();
    });
  }

  markMissed({ frameTime, perfMs }) {
    const seq = ++this.markerSeq;
    this.session.markerCount = seq;
    const m = { id: `${this.id}-m${String(seq).padStart(4, '0')}`, sessionId: this.id, seq, frameTime, perfMs, wallTime: new Date().toISOString() };
    return this._enqueue(async () => {
      await put('markers', m);
      await this._saveSession();
    });
  }

  /** 전체 영상 녹화 시작 */
  startVideo(stream) {
    if (!window.MediaRecorder || !stream) return false;
    const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    const mimeType = types.find((t) => MediaRecorder.isTypeSupported?.(t));
    let rec;
    try {
      rec = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: this.settings.videoBitrate });
    } catch (e) {
      console.warn('녹화 불가', e);
      return false;
    }
    this.recorder = rec;
    rec.ondataavailable = (e) => {
      if (!e.data?.size) return;
      const seq = this.videoSeq++;
      this.videoBytes += e.data.size;
      const v = this.session.video;
      v.chunks = this.videoSeq;
      v.bytes = this.videoBytes;
      this._enqueue(async () => {
        await put('video', { sessionId: this.id, seq, blob: e.data });
        await this._saveSession();
      });
    };
    rec.onstart = () => {
      this.session.video.startPerfMs = performance.now();
      this._enqueue(() => this._saveSession());
    };
    rec.onerror = (e) => this.onError?.(e.error ?? new Error('녹화 오류'));
    this.session.video = { mimeType: rec.mimeType || mimeType || 'video/webm', startPerfMs: null, chunks: 0, bytes: 0 };
    rec.start(2000);
    return true;
  }

  get recordingVideo() {
    return this.recorder?.state === 'recording';
  }

  async stopVideo() {
    const rec = this.recorder;
    if (!rec || rec.state === 'inactive') return;
    await new Promise((res) => {
      rec.addEventListener('stop', res, { once: true });
      rec.stop();
    });
    this.recorder = null;
  }

  async finish() {
    await this.stopVideo();
    this.session.endedAt = new Date().toISOString();
    await this._enqueue(() => this._saveSession());
    await this.queue;
  }
}

function snapshot(s) {
  return {
    camera: { ...s.camera },
    catchDepthM: s.catchDepthM,
    zone: { ...s.zone },
    threshold: s.threshold,
    roiScale: s.roiScale,
    recordVideo: s.recordVideo,
    videoBitrate: s.videoBitrate,
  };
}

export async function loadSession(id) {
  return get('sessions', id);
}
