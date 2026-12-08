// 영상 소스: 카메라 / 영상 파일 / 시뮬레이션
// 공통: start(onFrame) 에서 프레임마다 onFrame(drawable, width, height, tSeconds) 호출

import {
  createCamera, staticScene, dynamicScene, generatePitch, truthJudge, plateFrontCorners, mulberry32,
} from '../core/sim.js';

function videoFrameLoop(video, getTime, onFrame, isActive) {
  if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
    const cb = (now, meta) => {
      if (!isActive()) return;
      onFrame(video, video.videoWidth, video.videoHeight, getTime(now, meta));
      video.requestVideoFrameCallback(cb);
    };
    video.requestVideoFrameCallback(cb);
  } else {
    let lastT = -1;
    const raf = (now) => {
      if (!isActive()) return;
      if (video.currentTime !== lastT && video.readyState >= 2) {
        lastT = video.currentTime;
        onFrame(video, video.videoWidth, video.videoHeight, getTime(now, { mediaTime: video.currentTime }));
      }
      requestAnimationFrame(raf);
    };
    requestAnimationFrame(raf);
  }
}

export async function listCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devs = await navigator.mediaDevices.enumerateDevices();
  return devs.filter((d) => d.kind === 'videoinput');
}

export class CameraSource {
  constructor(video, { deviceId } = {}) {
    this.kind = 'camera';
    this.video = video;
    this.element = video;
    this.deviceId = deviceId;
    this.active = false;
    this.stream = null;
  }

  async start(onFrame) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('이 브라우저에서는 카메라를 쓸 수 없습니다. https로 시작하는 주소로 접속해야 합니다.');
    }
    const base = this.deviceId ? { deviceId: { exact: this.deviceId } } : { facingMode: { ideal: 'environment' } };
    const tries = [
      { ...base, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 120 } },
      { ...base, width: { ideal: 1920 }, height: { ideal: 1080 } },
      base,
    ];
    let lastErr;
    for (const video of tries) {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!this.stream) throw lastErr;
    this.track = this.stream.getVideoTracks()[0];
    this.video.srcObject = this.stream;
    this.video.muted = true;
    await this.video.play();
    this.active = true;

    // 안드로이드 크롬: 화면 주사율과 무관하게 모든 프레임을 받는다.
    if ('MediaStreamTrackProcessor' in window) {
      try {
        this._startProcessor(onFrame);
        return;
      } catch (e) {
        console.warn('MediaStreamTrackProcessor 사용 불가, 기본 방식으로 처리', e);
      }
    }
    this._startVideoLoop(onFrame);
  }

  _startVideoLoop(onFrame) {
    videoFrameLoop(
      this.video,
      (now, meta) => (meta.captureTime ?? (meta.mediaTime > 0 ? meta.mediaTime * 1000 : now)) / 1000,
      onFrame,
      () => this.active,
    );
  }

  _startProcessor(onFrame) {
    const clone = this.track.clone();
    this.procTrack = clone;
    // eslint-disable-next-line no-undef
    const proc = new MediaStreamTrackProcessor({ track: clone });
    const reader = proc.readable.getReader();
    this.reader = reader;
    let checked = false;
    const pump = async () => {
      while (this.active) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        try {
          if (!checked) {
            checked = true;
            // 회전된 프레임이 오는 기기는 기본 방식으로 전환
            if (frame.displayWidth !== this.video.videoWidth || frame.displayHeight !== this.video.videoHeight) {
              frame.close();
              reader.cancel().catch(() => {});
              clone.stop();
              this._startVideoLoop(onFrame);
              return;
            }
          }
          onFrame(frame, frame.displayWidth, frame.displayHeight, frame.timestamp / 1e6);
        } finally {
          try { frame.close(); } catch { /* 이미 닫힘 */ }
        }
      }
    };
    pump().catch((e) => console.error(e));
  }

  info() {
    const s = this.track?.getSettings?.() ?? {};
    return { width: s.width, height: s.height, frameRate: s.frameRate, label: this.track?.label };
  }

  zoomRange() {
    const c = this.track?.getCapabilities?.();
    if (!c?.zoom) return null;
    return { min: c.zoom.min, max: c.zoom.max, step: c.zoom.step || 0.1, value: this.track.getSettings().zoom ?? c.zoom.min };
  }

  async setZoom(v) {
    await this.track.applyConstraints({ advanced: [{ zoom: v }] });
  }

  /** 초점 고정 지원 여부 */
  canLockFocus() {
    const modes = this.track?.getCapabilities?.()?.focusMode;
    return Array.isArray(modes) && modes.includes('manual');
  }

  async setFocusLocked(locked) {
    await this.track.applyConstraints({ advanced: [{ focusMode: locked ? 'manual' : 'continuous' }] });
  }

  stop() {
    this.active = false;
    this.reader?.cancel().catch(() => {});
    this.procTrack?.stop();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.video.srcObject = null;
  }
}

export class FileSource {
  constructor(video, file, { playbackRate = 0.5, slowFactor = 1 } = {}) {
    this.kind = 'file';
    this.video = video;
    this.element = video;
    this.file = file;
    this.playbackRate = playbackRate;
    this.slowFactor = slowFactor;
    this.active = false;
  }

  async start(onFrame) {
    this.url = URL.createObjectURL(this.file);
    const v = this.video;
    v.srcObject = null;
    v.src = this.url;
    v.muted = true;
    v.loop = false;
    v.controls = false;
    await new Promise((res, rej) => {
      v.onloadedmetadata = res;
      v.onerror = () => rej(new Error('영상을 열 수 없습니다. mp4처럼 브라우저가 지원하는 형식이어야 합니다.'));
    });
    v.playbackRate = this.playbackRate;
    this.active = true;
    videoFrameLoop(v, (now, meta) => (meta.mediaTime ?? v.currentTime) / this.slowFactor, onFrame, () => this.active);
    await v.play();
  }

  togglePause() {
    if (this.video.paused) this.video.play();
    else this.video.pause();
  }

  stop() {
    this.active = false;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

/** 가상 투구를 그려 판정기를 시연한다. 시간은 실제 시간과 무관하게 프레임 단위로 진행한다. */
export class SimSource {
  constructor(canvas, { fps = 120, seed = Date.now() & 0xffff } = {}) {
    this.kind = 'sim';
    this.canvas = canvas;
    this.element = canvas;
    this.fps = fps;
    this.rng = mulberry32(seed);
    this.camera = createCamera();
    canvas.width = this.camera.width;
    canvas.height = this.camera.height;
    this.ctx = canvas.getContext('2d');
    this.bg = document.createElement('canvas');
    this.bg.width = canvas.width;
    this.bg.height = canvas.height;
    drawShapes(this.bg.getContext('2d'), staticScene(this.camera));
    this.t = 0;
    this.history = [];
    this.active = false;
    this.interval = 2.4;
    this._newPitch(0.8);
  }

  _newPitch(startAt) {
    this.pitch = generatePitch(this.rng);
    this.pitchStart = startAt;
  }

  /** 판정기 보정값 (자동 보정용) */
  autoCalibration() {
    return { corners: plateFrontCorners(this.camera), camera: this.camera.calibCamera() };
  }

  /** 시각 t 근처에 던진 투구의 정답 */
  truthAt(t, zone) {
    const h = this.history.find((p) => Math.abs(p.start + p.pitch.tPlate - t) < 0.4);
    return h ? truthJudge(h.pitch, zone) : null;
  }

  start(onFrame) {
    this.active = true;
    let acc = 0;
    let last = performance.now();
    const tick = (now) => {
      if (!this.active) return;
      acc += Math.min(0.1, (now - last) / 1000);
      last = now;
      const dt = 1 / this.fps;
      while (acc >= dt) {
        acc -= dt;
        this.t += dt;
        this._render();
        onFrame(this.canvas, this.canvas.width, this.canvas.height, this.t);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  _render() {
    const local = this.t - this.pitchStart;
    if (local > this.pitch.tCatch + this.interval) {
      this._newPitch(this.t + 0.3);
    }
    if (local >= 0 && !this.history.some((h) => h.pitch === this.pitch)) {
      this.history.push({ start: this.pitchStart, pitch: this.pitch });
      if (this.history.length > 20) this.history.shift();
    }
    this.ctx.drawImage(this.bg, 0, 0);
    drawShapes(this.ctx, dynamicScene(this.camera, this.pitch, this.t - this.pitchStart, this.rng));
  }

  stop() {
    this.active = false;
  }
}

function drawShapes(ctx, shapes) {
  for (const s of shapes) {
    ctx.fillStyle = `rgb(${s.color.join(',')})`;
    ctx.beginPath();
    if (s.type === 'poly') {
      s.pts.forEach((p, i) => (i ? ctx.lineTo(p.u, p.v) : ctx.moveTo(p.u, p.v)));
      ctx.closePath();
    } else if (s.type === 'ellipse') {
      ctx.ellipse(s.cx, s.cy, s.rx, s.ry, 0, 0, Math.PI * 2);
    } else {
      ctx.arc(s.cx, s.cy, s.r, 0, Math.PI * 2);
    }
    ctx.fill();
  }
}
