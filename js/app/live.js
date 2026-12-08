// 경기 화면: 영상 → 검출·추적·판정 → 표시·음성 → 저장

import { Pipeline } from '../core/pipeline.js';
import { rgbaToGray } from '../core/detector.js';
import { buildCalibration, withCamera, planeToImage, zoneCornersImage } from '../core/calibration.js';
import { ZONE_HALF_CM, BALL_RADIUS_CM } from '../core/constants.js';
import { ClipBuffer } from '../core/clip-buffer.js';
import { ShiftMonitor, platePatch } from '../core/shift-monitor.js';
import { CameraSource, FileSource, SimSource, listCameras } from './sources.js';
import { SessionRecorder } from './session-recorder.js';
import { zoneFromHeight } from './settings.js';
import { patchesForPitch } from '../core/patches.js';

/** 무시한 움직임 중 학습용 잡음으로 저장할 이유 (멀어지지 않음 · 경로가 꺾임 · 존에서 너무 멂) */
const IGNORED_SAVE_REASONS = new Set(['depth', 'path', 'place']);
import { loadBallModel } from './ball-model.js';
import { REJECT_TEXT } from '../core/judge.js';
import { BatterMeter, BatterTracker, pickBatter } from './batter.js';

const $ = (id) => document.getElementById(id);
export const CALL_COLOR = { strike: '#ffd400', ball: '#2ecc71' };
/** 존 위 판정 위치 표시: 뒤 영상이 비쳐 보이도록 반투명 채움 + 같은 색 얇은 테두리 */
export const CALL_FILL = { strike: 'rgba(255, 212, 0, 0.35)', ball: 'rgba(46, 204, 113, 0.35)' };

/** 판정 위치 원 그리기 (경기 화면·기록 검토 공용) */
export function drawCallMark(o, call, x, y, r, lw) {
  o.fillStyle = CALL_FILL[call];
  o.strokeStyle = CALL_COLOR[call];
  o.lineWidth = lw;
  o.beginPath();
  o.arc(x, y, r, 0, Math.PI * 2);
  o.fill();
  o.stroke();
}

export class LiveScreen {
  constructor({ settings, save, voice, toast, go }) {
    this.S = settings;
    this.save = save;
    this.voice = voice;
    this.toast = toast;
    this.go = go;
    this.video = $('video');
    this.simCanvas = $('simCanvas');
    this.overlay = $('overlay');
    this.octx = this.overlay.getContext('2d');
    this.viewport = $('viewport');
    this.stage = $('stage');
    this.work = document.createElement('canvas');
    this.wctx = this.work.getContext('2d', { willReadFrequently: true });
    this.gray = new Uint8Array(1);
    this._reset();
    this._bind();
    new ResizeObserver(() => this._layout()).observe(this.viewport);
  }

  _reset() {
    this.source = null;
    this.frameW = 0;
    this.frameH = 0;
    this.pipeline = null;
    this.clipBuf = null;
    this.shift = null;
    this.candidates = [];
    this.tracks = [];
    this.lastPitch = null;
    this.lastT = -Infinity;
    // 타자 키 자동 인식
    this.batterMeter = null;
    this.batterTrk = new BatterTracker();
    this.batterView = null;
    this._batterNextT = -Infinity;
    this._batterBusySince = null;
    this.calibMode = 'idle';
    this.calibFirst = null;
    this.zoom = { scale: 1, tx: 0, ty: 0 };
    this.fps = { n: 0, since: performance.now(), value: 0 };
    this.paused = false;
    $('btnPause').classList.remove('on');
    $('btnPause').querySelector('span').textContent = '멈춤';
    $('pauseStatus').hidden = true;
    this.session = null;
    this.counts = { strike: 0, ball: 0 };
    this.simCal = null;
    this.simCamera = null;
    this.candLog = []; // 최근 프레임의 후보 기록 (AI 학습 데이터용) {t, cands}
  }

  // ---------- 시작/종료 ----------
  async enter(kind, file) {
    await this.exit(true);
    this._reset();
    this.kind = kind;
    this.video.hidden = kind === 'sim';
    this.simCanvas.hidden = kind !== 'sim';
    $('btnAutoCalib').hidden = kind !== 'sim';
    $('lensBox').hidden = kind !== 'camera';
    $('fileControls').hidden = kind !== 'file';
    this._updateCounts();
    // 타자를 아직 못 찾았으니 가상 존으로 시작 (직접 고른 키는 그대로)
    if (this.S.autoBatter && this.S.batterSource !== 'manual') this._setVirtual({ quiet: true });
    this._updateZoneUi();
    this._closeSheets();
    this._setWarn('');
    this._setStatus('시작하는 중…');
    this._enterFullscreen();
    try {
      this.ballNet = await loadBallModel();
      let src;
      if (kind === 'camera') src = new CameraSource(this.video, { deviceId: this.S.deviceId || undefined });
      else if (kind === 'file') src = new FileSource(this.video, file, { playbackRate: this.S.playbackRate, slowFactor: this.S.slowFactor });
      else src = new SimSource(this.simCanvas, { fps: 120 });
      this.source = src;
      await src.start((d, w, h, t) => this._onFrame(d, w, h, t));
      if (kind === 'sim') this._autoCalibrateSim();
      if (kind === 'camera') await this._setupCameraControls();

      this.session = new SessionRecorder({ kind, settings: this.S });
      this.session.onError = (e) => this._setWarn(`저장 오류: ${e.message || e}`);
      await this.session.start({
        cameraInfo: kind === 'camera' ? src.info() : kind === 'file' ? { file: file?.name } : { sim: true },
        frame: kind === 'sim' ? { width: this.simCanvas.width, height: this.simCanvas.height } : null,
      });
      const cal = this._activeCal();
      if (cal) this.session.noteCalibration(cal);
      if (kind === 'camera' && this.S.recordVideo) {
        const ok = this.session.startVideo(src.stream);
        if (!ok) this.toast('이 기기에서는 전체 영상 녹화를 할 수 없습니다');
      }
      this._wakeLock();
      if (!cal) {
        this._openSheet('sheetCalib');
        this._setHint('먼저 보정이 필요합니다. 카메라 위치를 확인하고 "홈플레이트 지정 시작"을 누릅니다');
        setTimeout(() => this._setHint(''), 5000);
      }
    } catch (e) {
      console.error(e);
      this._setStatus('');
      this.toast(`시작 실패: ${e.message || e.name}`, 5000);
      this.source = null;
      if (kind === 'camera') this._setWarn(cameraHelp(e));
    }
  }

  async exit(silent = false) {
    this.source?.stop();
    this.source = null;
    if (this.session) {
      const s = this.session;
      this.session = null;
      await s.finish();
      if (!silent && s.seq + s.markerSeq > 0) this.toast(`저장됨: 투구 ${s.seq}개${s.videoSeq ? ' · 전체 영상' : ''}`);
    }
    this._releaseWakeLock();
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  }

  // ---------- 프레임 처리 ----------
  _onFrame(drawable, w, h, t) {
    if (w !== this.frameW || h !== this.frameH) {
      this.frameW = w;
      this.frameH = h;
      this._rebuildPipeline();
      this._layout();
      if (this.session && !this.session.session.frame) this.session.session.frame = { width: w, height: h };
    }
    this._countFps();
    const pipe = this.pipeline;
    if (pipe) {
      if (t < this.lastT) {
        pipe.reset();
        this.batterTrk.reset();
        this._batterNextT = -Infinity;
        this.clipBuf?.clear();
        this.candLog = [];
      }
      const { roi } = pipe;
      if (this.work.width !== roi.w || this.work.height !== roi.h) {
        this.work.width = roi.w;
        this.work.height = roi.h;
        this.gray = new Uint8Array(roi.w * roi.h);
      }
      this.wctx.drawImage(drawable, roi.x, roi.y, roi.w, roi.h, 0, 0, roi.w, roi.h);
      rgbaToGray(this.wctx.getImageData(0, 0, roi.w, roi.h).data, this.gray);
      this.clipBuf?.push(this.gray, t);
      if (this.shift) {
        const st = this.shift.update(this.gray, t);
        if (st.moved && !this._shiftWarned) {
          this._shiftWarned = true;
          this._setWarn(`카메라가 움직인 것 같습니다 (${st.dx}, ${st.dy}px). 다시 보정해야 합니다.`);
        }
      }
      if (!this.paused) {
        const res = pipe.processGray(this.gray, t);
        this._logCandidates(t, res.rawCandidates);
        this.candidates = res.candidates;
        this.tracks = res.tracks;
        if (res.pitch) this._onPitch(res.pitch, t);
        else if (res.rejected) this._onRejected(res.rejected, t);
        this._measureBatter(drawable, t);
      }
    }
    this.lastT = t;
    this._queueDraw();
  }

  _isSim() {
    return this.kind === 'sim';
  }

  // ---------- 타자 키 자동 인식 ----------
  /** 투구 사이에 타석의 사람을 찾아 키를 잰다. 키가 정해지기 전에는 0.5초, 정해진 뒤에는 2초마다. */
  _measureBatter(drawable, t) {
    if (!this.S.autoBatter || this._isSim()) return;
    const cal = this._activeCal();
    if (!cal) return;
    if (!this.batterMeter) {
      this.batterMeter = new BatterMeter();
      this._setBatterStatus('자세 인식 모델 불러오는 중…');
      this.batterMeter.load().then(
        () => this._setBatterStatus('타석에 선 타자를 찾는 중'),
        (e) => {
          console.warn(e);
          this._setBatterStatus('자세 인식을 쓸 수 없습니다. 타자 키를 직접 고릅니다');
          this.toast('타자 자동 인식을 쓸 수 없습니다');
        },
      );
      return;
    }
    if (!this.batterMeter.ready || t < this._batterNextT) return;
    // 공이 날아오는 중일 수 있으면(빠르게 움직이는 궤적이 있으면) 미룬다. 3초 넘게 계속이면 그냥 잰다.
    const busy = this.tracks.some((tr) => {
      const p = tr.points;
      return p.length >= 3 && Math.hypot(p[p.length - 1].x - p[0].x, p[p.length - 1].y - p[0].y) > 3 * p[0].d;
    });
    if (busy) {
      this._batterBusySince ??= t;
      if (t - this._batterBusySince < 3) return;
    }
    this._batterBusySince = null;
    this._batterNextT = t + (this.batterTrk.settled ? 2 : 0.5);
    let det;
    try {
      det = this.batterMeter.detect(drawable, cal, this.frameW, this.frameH);
    } catch (e) {
      console.warn(e);
      return;
    }
    const m = pickBatter(det.people, { Dp: cal.camera.distanceM });
    this.batterView = { ...det, batter: m, at: performance.now() };
    const ev = this.batterTrk.add(t, m);
    if (!m && !this.batterTrk.settled) {
      const v = this.S.batterSource === 'virtual' ? `가상 존 (기준 키 ${this.S.batterHeight}cm) · ` : '';
      this._setBatterStatus(v + (det.people.length ? `사람 ${det.people.length}명 · 타석에는 없음` : '타석에 선 타자를 찾는 중'));
    }
    else if (m && !ev && !this.batterTrk.settled) this._setBatterStatus(`재는 중… 약 ${Math.round(m.height)}cm`);
    if (!ev) return;
    if (ev.type === 'gone') {
      this._setVirtual();
      return;
    }
    // 직접 고른 키는 같은 타자 동안 그대로 두고, 새 타자가 오면 자동으로 바꾼다
    if (ev.type === 'update' && this.S.batterSource === 'manual') return;
    this._setBatter(ev.height, 'auto', ev.type === 'new');
  }

  /** 타자 키를 정하고 존을 바꾼다 (판정 중인 궤적은 그대로 두기 위해 판정기를 새로 만들지 않는다) */
  _setBatter(h, source, isNew = false) {
    this.S.batterHeight = h;
    this.S.batterSource = source;
    this.S.zone = zoneFromHeight(h);
    if (this.pipeline) this.pipeline.zone = this.S.zone;
    if (isNew) {
      this.counts = { strike: 0, ball: 0 };
      this._updateCounts();
      this.toast(`새 타자: 키 약 ${h}cm → 존 ${this.S.zone.bottom}~${this.S.zone.top}cm`);
    }
    this._setBatterStatus(source === 'auto' ? `타자 키 ${h}cm (자동)` : `타자 키 ${h}cm (직접 고름)`);
    this.save();
    this.session?.noteSettings();
    this._updateZoneUi();
    this._queueDraw();
  }

  /** 타석에 타자가 없을 때(연습): 가상 키로 정규 규격(ABS 비율, 폭 47.18cm) 존을 만든다 */
  _setVirtual({ quiet = false } = {}) {
    const h = this.S.virtualHeight ?? 180;
    const was = this.S.batterSource;
    this.S.batterHeight = h;
    this.S.batterSource = 'virtual';
    this.S.zone = zoneFromHeight(h);
    if (this.pipeline) this.pipeline.zone = this.S.zone;
    this._setBatterStatus(`타자 없음 → 가상 존 (기준 키 ${h}cm)`);
    if (!quiet && was !== 'virtual') this.toast(`타자 없음: 가상 존 ${this.S.zone.bottom}~${this.S.zone.top}cm`);
    this.save();
    this.session?.noteSettings();
    this._updateZoneUi();
    this._queueDraw();
  }

  _setBatterStatus(text) {
    this.batterStatus = text;
    const el = $('batterStatus');
    if (el) el.textContent = text;
  }

  _activeCal() {
    const c = this._isSim() ? this.simCal : this.S.cal;
    if (!c) return null;
    if (this.frameW && (c.frame.width !== this.frameW || c.frame.height !== this.frameH)) return null;
    return withCamera(c, this._isSim() ? this.simCamera : this.S.camera);
  }

  _rebuildPipeline() {
    this.pipeline = null;
    this.clipBuf = null;
    this.shift = null;
    this._shiftWarned = false;
    const cal = this._activeCal();
    this._updateCalibStatus();
    if (!cal || !this.frameW) return;
    this.pipeline = new Pipeline({
      frameWidth: this.frameW,
      frameHeight: this.frameH,
      cal,
      zone: this.S.zone,
      catchDepthM: this.S.catchDepthM,
      moundDistM: this.S.moundDistM ?? 18.44,
      threshold: this.S.threshold,
      roiScale: this.S.roiScale,
      classifier: this.S.ai ? this.ballNet : null,
    });
    const { roi } = this.pipeline;
    this.clipBuf = new ClipBuffer(roi.w, roi.h, { seconds: 0.9 });
    if (!this._isSim()) this.shift = new ShiftMonitor(platePatch(cal, roi), roi.w);
  }

  _onPitch(p, t) {
    const truth = this._isSim() ? this.source.truthAt(p.tFront, this.S.zone) : null;
    this.counts[p.call]++;
    this._updateCounts();
    this.lastPitch = { ...p, shownAt: performance.now() };
    this._showCall(p, truth);
    this.voice.announce(p.call, { boundary: p.boundary });
    navigator.vibrate?.(p.call === 'strike' ? [70, 50, 70] : 60);

    if (!this.session) return;
    const cal = this._activeCal();
    const clip = this._cutClip(p, cal);
    const patches = this.S.collectPatches ? this._cutPatches(p) : null;
    const perfMs = performance.now() - Math.max(0, t - p.tFront) * 1000;
    const batter = this.S.batterHeight ? { height: this.S.batterHeight, source: this.S.batterSource ?? 'manual' } : null;
    this.session.savePitch(p, { zone: { ...this.S.zone }, batter, cal, frameTime: p.tFront, perfMs, clip, truth, patches });
  }

  /** 투구가 아니라고 무시한 움직임: 상태줄에 이유를 보여 주고, AI 학습용 잡음 조각으로 저장한다. */
  _onRejected(r, t) {
    this.lastReject = { text: REJECT_TEXT[r.reason] ?? r.reason, at: performance.now() };
    // "포수까지 오지 않음"은 진짜 투구의 일부만 잡힌 것일 수 있어 저장하지 않는다
    if (!this.session || !this.S.collectPatches || !IGNORED_SAVE_REASONS.has(r.reason)) return;
    // 같은 물체가 계속 움직이면 비슷한 것이 쏟아지므로 1초에 한 번, 경기당 최대 300개
    if (t - (this._lastIgnoredT ?? -1e9) < 1 || (this.session.ignoredSeq ?? 0) >= 300) return;
    this._lastIgnoredT = t;
    const patches = this.clipBuf
      ? patchesForPitch({ frames: this.clipBuf.frames, candLog: this.candLog, track: r.track, roi: this.pipeline.roi, maxNeg: 2 })
      : null;
    this.session.saveIgnored(r, { frameTime: t, perfMs: performance.now(), patches });
  }

  _logCandidates(t, cands) {
    const log = this.candLog;
    log.push({ t, cands });
    while (log.length && t - log[0].t > 1.6) log.shift();
  }

  /**
   * AI 학습 데이터: 투구 구간 프레임의 후보마다 조각을 잘라 둔다.
   * 궤적 위의 점 = 공(1), 나머지 후보 = 잡음(0). 검토 화면에서 "투구 아님"으로 표시하면 PC 학습 때 전부 잡음으로 바뀐다.
   */
  _cutPatches(p) {
    if (!this.clipBuf) return null;
    return patchesForPitch({ frames: this.clipBuf.frames, candLog: this.candLog, track: p.track, roi: this.pipeline.roi });
  }

  _cutClip(p, cal) {
    if (!this.clipBuf || !p.track?.length) return null;
    const { roi } = this.pipeline;
    const xs = p.track.map((q) => q.x);
    const ys = p.track.map((q) => q.y);
    for (const c of zoneCornersImage(cal, this.S.zone, ZONE_HALF_CM)) {
      xs.push(c.x);
      ys.push(c.y);
    }
    xs.push(cal.L.x, cal.R.x);
    ys.push(cal.L.y, cal.R.y);
    const m = Math.max(40, 4 * this.pipeline.dPlate);
    const x0 = Math.max(roi.x, Math.floor(Math.min(...xs) - m));
    const y0 = Math.max(roi.y, Math.floor(Math.min(...ys) - m));
    const x1 = Math.min(roi.x + roi.w, Math.ceil(Math.max(...xs) + m));
    const y1 = Math.min(roi.y + roi.h, Math.ceil(Math.max(...ys) + m));
    const crop = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    const frames = this.clipBuf.extract(p.track[0].t - 0.12, p.track[p.track.length - 1].t + 0.1, {
      x: crop.x - roi.x, y: crop.y - roi.y, w: crop.w, h: crop.h,
    });
    return { crop, frames };
  }

  _undoLast() {
    const rec = this.session?.undoLast();
    if (!rec) {
      this.toast('취소할 판정이 없습니다');
      return;
    }
    this.counts[rec.call] = Math.max(0, this.counts[rec.call] - 1);
    this._updateCounts();
    this.lastPitch = null;
    this.toast('마지막 판정을 "투구 아님"으로 표시했습니다');
  }

  _markMissed() {
    if (!this.session) return;
    const perfMs = performance.now();
    this.session.markMissed({ frameTime: this.lastT, perfMs });
    this.toast(`놓친 투구 표시 (${this.session.markerSeq}개)`);
  }

  // ---------- 표시 ----------
  _showCall(p, truth) {
    const el = $('callText');
    el.textContent = p.call === 'strike' ? '스트라이크' : '볼';
    el.className = `call-text ${p.call}`;
    const sub = [];
    if (p.boundary) sub.push('경계');
    if (p.speedKmh) sub.push(`약 ${Math.round(p.speedKmh)}km/h`);
    if (truth) sub.push(`정답 ${truth.call === 'strike' ? '스트라이크' : '볼'} ${truth.call === p.call ? '✓' : '✗'}`);
    $('callSub').textContent = sub.join(' · ');
    $('callBanner').hidden = false;
    clearTimeout(this._bannerTimer);
    this._bannerTimer = setTimeout(() => ($('callBanner').hidden = true), 2500);
  }

  _updateCounts() {
    $('countBox').innerHTML = `<span class="s">S ${this.counts.strike}</span><span class="b">B ${this.counts.ball}</span>`;
  }

  _updateZoneUi() {
    const z = `존 ${this.S.zone.bottom}~${this.S.zone.top}cm`;
    if (this.S.batterSource === 'virtual') {
      $('zoneBox').textContent = `${z} · 가상(키 ${this.S.batterHeight})`;
    } else {
      const src = this.S.batterSource === 'auto' ? '자동' : '직접';
      $('zoneBox').textContent = `${z}${this.S.batterHeight ? ` · 키 ${this.S.batterHeight}(${src})` : ''}`;
    }
    $('virtualHeightVal').textContent = this.S.virtualHeight ?? 180;
    $('zoneTopVal').textContent = this.S.zone.top;
    $('zoneBottomVal').textContent = this.S.zone.bottom;
  }

  _setStatus(t) {
    $('liveStatus').textContent = t;
  }

  _setWarn(t) {
    $('liveWarn').hidden = !t;
    $('liveWarn').textContent = t || '';
  }

  /** 화면 아래 안내. step이 있으면 "1/3"처럼 단계 표시를 붙인다 */
  _setHint(t, step) {
    const el = $('hint');
    el.hidden = !t;
    el.textContent = '';
    if (!t) return;
    if (step) {
      const b = document.createElement('span');
      b.className = 'step';
      b.textContent = step;
      el.append(b);
    }
    el.append(t);
  }

  _countFps() {
    const f = this.fps;
    f.n++;
    const now = performance.now();
    if (now - f.since < 1000) return;
    f.value = (f.n * 1000) / (now - f.since);
    f.n = 0;
    f.since = now;
    const parts = [`${this.frameW}×${this.frameH}`, `${f.value.toFixed(0)}fps`];
    if (this.kind === 'camera' && f.value < 50) parts.push('⚠ 60fps 이상 권장');
    if (this.kind === 'sim') parts.unshift('시뮬레이션');
    if (this.kind === 'file') parts.unshift('영상 파일');
    if (this.pipeline?.classifier) parts.push('AI');
    // 흰 물체가 움직였지만 투구가 아니라고 본 경우, 잠깐 이유를 보여 준다
    if (this.lastReject && now - this.lastReject.at < 3000) parts.push(`무시: ${this.lastReject.text}`);
    this._setStatus(parts.join(' · '));
    $('recStatus').hidden = !this.session?.recordingVideo;
    if (this.session?.recordingVideo) $('recStatus').textContent = `● 녹화 ${(this.session.videoBytes / 1e6).toFixed(0)}MB`;
  }

  _layout() {
    const dpr = window.devicePixelRatio || 1;
    this.overlay.width = Math.round(this.viewport.clientWidth * dpr);
    this.overlay.height = Math.round(this.viewport.clientHeight * dpr);
    this._queueDraw();
  }

  _fit() {
    const vw = this.viewport.clientWidth;
    const vh = this.viewport.clientHeight;
    const sw = this.frameW || 1;
    const sh = this.frameH || 1;
    const scale = Math.min(vw / sw, vh / sh);
    return { scale, ox: (vw - sw * scale) / 2, oy: (vh - sh * scale) / 2, vw, vh };
  }

  _clientToSource(cx, cy) {
    const rect = this.viewport.getBoundingClientRect();
    const lx = ((cx - rect.left) * this.viewport.clientWidth) / rect.width;
    const ly = ((cy - rect.top) * this.viewport.clientHeight) / rect.height;
    const f = this._fit();
    return { x: (lx - f.ox) / f.scale, y: (ly - f.oy) / f.scale, lx, ly };
  }

  _setZoom(scale, lx = 0, ly = 0) {
    const sw = this.stage.clientWidth;
    const sh = this.stage.clientHeight;
    this.zoom = scale === 1 ? { scale: 1, tx: 0, ty: 0 } : { scale, tx: sw / 2 - lx * scale, ty: sh / 2 - ly * scale };
    this.viewport.style.transform = `translate(${this.zoom.tx}px, ${this.zoom.ty}px) scale(${this.zoom.scale})`;
    this._queueDraw();
  }

  _queueDraw() {
    if (this._drawQueued) return;
    this._drawQueued = true;
    requestAnimationFrame(() => {
      this._drawQueued = false;
      this._draw();
    });
  }

  _draw() {
    const o = this.octx;
    const dpr = window.devicePixelRatio || 1;
    o.setTransform(1, 0, 0, 1, 0, 0);
    o.clearRect(0, 0, this.overlay.width, this.overlay.height);
    if (!this.frameW) return;
    const f = this._fit();
    o.setTransform(dpr * f.scale, 0, 0, dpr * f.scale, dpr * f.ox, dpr * f.oy);
    const px = 1 / (f.scale * this.zoom.scale);
    const cal = this._activeCal();
    const line = (a, b) => {
      o.beginPath();
      o.moveTo(a.x, a.y);
      o.lineTo(b.x, b.y);
      o.stroke();
    };

    if (cal) {
      o.strokeStyle = 'rgba(255, 255, 255, 0.9)';
      o.lineWidth = 2 * px;
      line(cal.L, cal.R);
      const zc = zoneCornersImage(cal, this.S.zone, ZONE_HALF_CM);
      const virtual = this.S.batterSource === 'virtual';
      o.strokeStyle = virtual ? 'rgba(180, 230, 255, 0.95)' : 'rgba(80, 200, 255, 0.95)';
      o.lineWidth = 2 * px;
      if (virtual) o.setLineDash([8 * px, 6 * px]);
      o.beginPath();
      zc.forEach((p, i) => (i ? o.lineTo(p.x, p.y) : o.moveTo(p.x, p.y)));
      o.closePath();
      o.stroke();
      o.setLineDash([]);
      if (virtual) {
        // 가상 존 표시 (존 위쪽 가운데)
        const top = planeToImage(cal, 0, this.S.zone.top);
        o.font = `bold ${13 * px}px sans-serif`;
        o.textAlign = 'center';
        o.textBaseline = 'bottom';
        o.lineWidth = 3 * px;
        o.strokeStyle = 'rgba(0, 0, 0, 0.6)';
        const label = `가상 존 (타자 없음 · 키 ${this.S.batterHeight})`;
        o.strokeText(label, top.x, top.y - 4 * px);
        o.fillStyle = 'rgba(180, 230, 255, 0.95)';
        o.fillText(label, top.x, top.y - 4 * px);
        o.textAlign = 'start';
        o.textBaseline = 'alphabetic';
      }
      o.strokeStyle = 'rgba(80, 200, 255, 0.3)';
      o.lineWidth = px;
      for (const k of [1, 2]) {
        const X = -ZONE_HALF_CM + (2 * ZONE_HALF_CM * k) / 3;
        const Y = this.S.zone.bottom + ((this.S.zone.top - this.S.zone.bottom) * k) / 3;
        line(planeToImage(cal, X, this.S.zone.bottom), planeToImage(cal, X, this.S.zone.top));
        line(planeToImage(cal, -ZONE_HALF_CM, Y), planeToImage(cal, ZONE_HALF_CM, Y));
      }
    }

    // 자동 인식한 타자 (뼈대) — 확인용
    const bv = this.batterView;
    if (bv && this.S.autoBatter && performance.now() - bv.at < 2500) {
      const bones = [[11, 12], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28], [11, 13], [13, 15], [12, 14], [14, 16], [27, 29], [28, 30]];
      for (const J of bv.people) {
        const isBatter = bv.batter && Math.abs(((J[27].X + J[28].X) / 2) - bv.batter.footX) < 40;
        if (!isBatter && !this.S.debug) continue;
        o.strokeStyle = isBatter ? 'rgba(255, 212, 0, 0.85)' : 'rgba(255, 255, 255, 0.35)';
        o.lineWidth = (isBatter ? 2.5 : 1.5) * px;
        for (const [a, b] of bones) if (J[a].v > 0.4 && J[b].v > 0.4) line(J[a], J[b]);
      }
      if (bv.batter && this.S.debug) {
        const head = bv.people.find((J) => Math.abs(((J[27].X + J[28].X) / 2) - bv.batter.footX) < 40)?.[0];
        if (head) {
          o.fillStyle = '#ffd400';
          o.font = `${14 * px}px sans-serif`;
          o.fillText(`약 ${Math.round(bv.batter.height)}cm`, head.x + 8 * px, head.y);
        }
      }
    }

    if (this.S.debug && this.pipeline) {
      const r = this.pipeline.roi;
      o.setLineDash([8 * px, 6 * px]);
      o.strokeStyle = 'rgba(255,255,255,0.35)';
      o.lineWidth = px;
      o.strokeRect(r.x, r.y, r.w, r.h);
      o.setLineDash([]);
      o.strokeStyle = 'rgba(255, 0, 255, 0.9)';
      for (const c of this.candidates) {
        o.beginPath();
        o.arc(c.x, c.y, c.d / 2 + 3 * px, 0, Math.PI * 2);
        o.stroke();
      }
      o.strokeStyle = 'rgba(255, 160, 0, 0.9)';
      for (const tr of this.tracks) {
        if (tr.points.length < 2) continue;
        o.beginPath();
        tr.points.forEach((p, i) => (i ? o.lineTo(p.x, p.y) : o.moveTo(p.x, p.y)));
        o.stroke();
      }
    }

    // 포구 순간에 판정이 나면, 공이 존을 지난 위치를 다음 투구까지 표시한다 (스트라이크 노랑, 볼 초록, 반투명).
    const lp = this.lastPitch;
    if (lp && cal) {
      const color = CALL_COLOR[lp.call];
      const fresh = performance.now() - lp.shownAt < 3000;
      if (fresh) {
        o.strokeStyle = color;
        o.globalAlpha = 0.6;
        o.lineWidth = 2 * px;
        o.beginPath();
        lp.track.forEach((p, i) => (i ? o.lineTo(p.x, p.y) : o.moveTo(p.x, p.y)));
        o.stroke();
        o.globalAlpha = 1;
      }
      const c = planeToImage(cal, lp.best.P0.X, lp.best.P0.Y);
      const r = Math.max(BALL_RADIUS_CM * cal.pxPerCm, 6 * px);
      drawCallMark(o, lp.call, c.x, c.y, r, 1.5 * px);
      if (lp.boundary) {
        // 경계 공: 바깥에 흰 점선 고리
        o.strokeStyle = '#ffffff';
        o.setLineDash([3 * px, 3 * px]);
        o.beginPath();
        o.arc(c.x, c.y, r + 4 * px, 0, Math.PI * 2);
        o.stroke();
        o.setLineDash([]);
      }
    }

    if (this.calibFirst) {
      o.fillStyle = '#ffd23c';
      o.beginPath();
      o.arc(this.calibFirst.x, this.calibFirst.y, 4 * px, 0, Math.PI * 2);
      o.fill();
    }
  }

  // ---------- 보정 ----------
  _beginPlate() {
    if (!this.frameW) {
      this.toast('영상이 아직 나오지 않았습니다');
      return;
    }
    this._closeSheets();
    this.calibMode = 'center';
    this.calibFirst = null;
    this._setZoom(1);
    this._setHint('화면에서 홈플레이트 근처를 탭합니다. 그 부분이 확대됩니다', '1/3');
  }

  _onTap(e) {
    if (this.calibMode === 'idle') {
      if (this.kind === 'file') this.source?.togglePause();
      return;
    }
    const p = this._clientToSource(e.clientX, e.clientY);
    if (this.calibMode === 'center') {
      const f = this._fit();
      const z = Math.min(8, Math.max(3, (f.vw * 0.5) / (90 * f.scale)));
      this._setZoom(z, p.lx, p.ly);
      this.calibMode = 'first';
      this._setHint('플레이트 앞 모서리(화면 아래쪽 긴 직선)의 한쪽 끝을 탭합니다', '2/3');
    } else if (this.calibMode === 'first') {
      this.calibFirst = { x: p.x, y: p.y };
      this.calibMode = 'second';
      this._setHint('같은 모서리의 반대쪽 끝을 탭합니다', '3/3');
      this._queueDraw();
    } else if (this.calibMode === 'second') {
      try {
        const cam = this._isSim() ? this.simCamera : this.S.camera;
        const cal = buildCalibration(this.calibFirst, { x: p.x, y: p.y }, cam, { width: this.frameW, height: this.frameH });
        this._applyCalibration(cal);
        this._setHint('보정을 마쳤습니다. 하늘색 존이 플레이트 위에 똑바로 서 있으면 됩니다', '완료');
        setTimeout(() => this._setHint(''), 3500);
      } catch (err) {
        this._setHint(err.message);
        setTimeout(() => this._setHint(''), 3000);
      }
      this.calibMode = 'idle';
      this.calibFirst = null;
      this._setZoom(1);
    }
  }

  _applyCalibration(cal) {
    if (this._isSim()) this.simCal = cal;
    else {
      this.S.cal = cal;
      this.save();
    }
    this._setWarn('');
    this._rebuildPipeline();
    this.session?.noteCalibration(withCamera(cal, this._isSim() ? this.simCamera : this.S.camera));
  }

  _autoCalibrateSim() {
    const { corners, camera } = this.source.autoCalibration();
    this.simCamera = camera;
    this.simCal = buildCalibration(corners[0], corners[1], camera, { width: this.simCanvas.width, height: this.simCanvas.height });
    this._fillCalibInputs();
    this._rebuildPipeline();
  }

  _updateCalibStatus() {
    const el = $('calibStatus');
    const raw = this._isSim() ? this.simCal : this.S.cal;
    const cal = this._activeCal();
    if (!raw) {
      el.textContent = '아직 보정하지 않았습니다. 아래 순서대로 진행합니다.';
      el.className = 'note bad';
    } else if (!cal) {
      el.textContent = `영상 크기가 보정 때(${raw.frame.width}×${raw.frame.height})와 다릅니다. 다시 보정해야 합니다.`;
      el.className = 'note bad';
    } else {
      el.textContent = `${this._isSim() ? '[시뮬레이션] ' : ''}보정됨 · 플레이트 ${(cal.pxPerCm * 43.18).toFixed(0)}px · 공 약 ${(cal.pxPerCm * 7.3).toFixed(1)}px`;
      el.className = 'note ok';
      if (cal.pxPerCm * 7.3 < 6) {
        el.textContent += ' · ⚠ 공이 너무 작게 보입니다. 줌을 높여야 합니다';
        el.className = 'note bad';
      }
    }
  }

  _fillCalibInputs() {
    const cam = this._isSim() && this.simCamera ? this.simCamera : this.S.camera;
    $('camDist').value = cam.distanceM;
    $('camHeight').value = cam.heightM;
    $('camOffset').value = cam.offsetM;
    $('catchDepth').value = this.S.catchDepthM;
    for (const id of ['camDist', 'camHeight', 'camOffset']) $(id).disabled = this._isSim();
  }

  async _setupCameraControls() {
    const sel = $('deviceSelect');
    const cams = await listCameras();
    sel.innerHTML = '<option value="">기본 후면 카메라</option>';
    for (const c of cams) {
      const o = document.createElement('option');
      o.value = c.deviceId;
      o.textContent = c.label || `카메라 ${sel.length}`;
      sel.append(o);
    }
    sel.value = this.S.deviceId && cams.some((c) => c.deviceId === this.S.deviceId) ? this.S.deviceId : '';
    const z = this.source.zoomRange();
    $('zoomLabel').hidden = !z;
    if (z) {
      const r = $('zoom');
      Object.assign(r, { min: z.min, max: z.max, step: z.step });
      let v = z.value;
      if (this.S.zoom != null && this.S.zoom >= z.min && this.S.zoom <= z.max) {
        v = this.S.zoom;
        await this.source.setZoom(v).catch(() => {});
      }
      r.value = v;
      $('zoomValue').textContent = `${(+v).toFixed(1)}x`;
    }
    const canFocus = this.source.canLockFocus();
    $('focusLabel').hidden = !canFocus;
    $('focusLock').checked = this.S.focusLock;
    if (canFocus && this.S.focusLock) this.source.setFocusLocked(true).catch(() => {});
  }

  // ---------- 시트 ----------
  _openSheet(id) {
    const el = $(id);
    const wasOpen = !el.hidden;
    this._closeSheets();
    if (wasOpen) return;
    el.hidden = false;
    if (id === 'sheetCalib') {
      this._fillCalibInputs();
      this._updateCalibStatus();
    }
    if (id === 'sheetZone') {
      $('autoBatter').checked = !!this.S.autoBatter;
      $('batterStatus').textContent = this.S.autoBatter ? (this.batterStatus ?? '타석에 선 타자를 찾는 중') : '자동 인식 꺼짐';
    }
    if (id === 'sheetMore') {
      $('liveVoice').value = this.S.voiceMode;
      $('liveThreshold').value = this.S.threshold;
      $('liveDebug').checked = this.S.debug;
      $('liveRecord').checked = this.S.recordVideo;
      $('playbackRate').value = this.S.playbackRate;
      $('slowFactor').value = this.S.slowFactor;
    }
  }

  _closeSheets() {
    for (const id of ['sheetCalib', 'sheetZone', 'sheetMore']) $(id).hidden = true;
  }

  _changed({ rebuild = true } = {}) {
    this.save();
    this.session?.noteSettings();
    if (rebuild) this._rebuildPipeline();
    this._updateZoneUi();
    this._queueDraw();
  }

  // ---------- 화면 유지 ----------
  async _wakeLock() {
    try {
      this._wl = await navigator.wakeLock?.request('screen');
    } catch { /* 지원 안 함 */ }
    if (!this._wlHandler) {
      this._wlHandler = () => {
        if (document.visibilityState === 'visible' && this.source) this._wakeLock();
      };
      document.addEventListener('visibilitychange', this._wlHandler);
    }
  }

  _releaseWakeLock() {
    this._wl?.release?.().catch(() => {});
    this._wl = null;
  }

  _enterFullscreen() {
    const el = document.documentElement;
    if (el.requestFullscreen && !document.fullscreenElement) {
      el.requestFullscreen({ navigationUI: 'hide' })
        .then(() => screen.orientation?.lock?.('landscape').catch(() => {}))
        .catch(() => {});
    }
  }

  // ---------- 이벤트 ----------
  _bind() {
    this.overlay.addEventListener('pointerup', (e) => this._onTap(e));
    $('btnExit').addEventListener('click', async () => {
      await this.exit();
      this.go('home');
    });
    $('btnCalib').addEventListener('click', () => this._openSheet('sheetCalib'));
    $('btnZone').addEventListener('click', () => this._openSheet('sheetZone'));
    $('btnLiveMore').addEventListener('click', () => this._openSheet('sheetMore'));
    $('btnMissed').addEventListener('click', () => this._markMissed());
    $('btnUndo').addEventListener('click', () => this._undoLast());
    $('btnPause').addEventListener('click', () => {
      this.paused = !this.paused;
      $('btnPause').classList.toggle('on', this.paused);
      $('btnPause').querySelector('span').textContent = this.paused ? '재개' : '멈춤';
      $('pauseStatus').hidden = !this.paused;
      if (!this.paused) this.pipeline?.reset();
    });
    document.querySelectorAll('.sheet [data-close]').forEach((b) => b.addEventListener('click', () => this._closeSheets()));
    $('btnPlate').addEventListener('click', () => this._beginPlate());
    $('btnAutoCalib').addEventListener('click', () => {
      this._autoCalibrateSim();
      this.toast('자동 보정했습니다');
    });
    $('liveWarn').addEventListener('click', () => this._openSheet('sheetCalib'));

    const num = (id, set, opts) =>
      $(id).addEventListener('change', (e) => {
        const v = parseFloat(e.target.value);
        if (!Number.isFinite(v)) return;
        set(v);
        this._changed(opts);
      });
    num('camDist', (v) => (this.S.camera.distanceM = v));
    num('camHeight', (v) => (this.S.camera.heightM = v));
    num('camOffset', (v) => (this.S.camera.offsetM = v));
    num('catchDepth', (v) => (this.S.catchDepthM = v));
    num('liveThreshold', (v) => (this.S.threshold = v));
    num('playbackRate', (v) => {
      this.S.playbackRate = v;
      if (this.kind === 'file') this.source.video.playbackRate = v;
    }, { rebuild: false });
    num('slowFactor', (v) => {
      this.S.slowFactor = v;
      if (this.kind === 'file') this.source.slowFactor = v;
    }, { rebuild: false });

    $('liveVoice').addEventListener('change', (e) => {
      this.S.voiceMode = e.target.value;
      this._changed({ rebuild: false });
    });
    $('autoBatter').addEventListener('change', (e) => {
      this.S.autoBatter = e.target.checked;
      this.batterTrk.reset();
      this.batterView = null;
      $('batterStatus').textContent = this.S.autoBatter ? (this.batterStatus ?? '타석에 선 타자를 찾는 중') : '자동 인식 꺼짐';
      this._changed({ rebuild: false });
    });
    $('liveDebug').addEventListener('change', (e) => {
      this.S.debug = e.target.checked;
      this._changed({ rebuild: false });
    });
    $('liveRecord').addEventListener('change', (e) => {
      this.S.recordVideo = e.target.checked;
      this._changed({ rebuild: false });
    });
    $('btnTestVoice').addEventListener('click', async () => {
      await this.voice.unlock();
      this.voice.announce('strike');
      setTimeout(() => this.voice.announce('ball'), 1300);
    });

    // 존
    const presets = $('heightPresets');
    for (const h of [155, 160, 165, 170, 175, 180, 185, 190]) {
      const b = document.createElement('button');
      b.textContent = `${h}cm`;
      b.addEventListener('click', () => {
        this._setBatter(h, 'manual');
      });
      presets.append(b);
    }
    $('btnVirtualZone').addEventListener('click', () => {
      this.batterTrk.reset();
      this._setVirtual();
    });
    document.querySelectorAll('[data-vh]').forEach((b) =>
      b.addEventListener('click', () => {
        this.S.virtualHeight = Math.min(210, Math.max(130, (this.S.virtualHeight ?? 180) + +b.dataset.vh));
        if (this.S.batterSource === 'virtual') this._setVirtual({ quiet: true });
        else this._changed({ rebuild: false });
      }),
    );
    document.querySelectorAll('[data-zone]').forEach((b) =>
      b.addEventListener('click', () => {
        const k = b.dataset.zone;
        this.S.zone[k] += +b.dataset.d;
        if (this.S.zone.top - this.S.zone.bottom < 20) this.S.zone[k] -= +b.dataset.d;
        this.S.batterSource = 'manual';
        this._changed();
      }),
    );

    // 카메라
    $('deviceSelect').addEventListener('change', async (e) => {
      this.S.deviceId = e.target.value;
      this.S.zoom = null;
      this.save();
      this.toast('렌즈를 바꾸면 다시 보정해야 합니다');
      const kind = this.kind;
      await this.exit(true);
      this.enter(kind);
    });
    $('zoom').addEventListener('input', async (e) => {
      const v = +e.target.value;
      $('zoomValue').textContent = `${v.toFixed(1)}x`;
      this.S.zoom = v;
      this.save();
      try { await this.source?.setZoom?.(v); } catch (err) { console.warn(err); }
      if (this.S.cal) this._setWarn('줌을 바꿨습니다. 다시 보정해야 합니다.');
    });
    $('focusLock').addEventListener('change', async (e) => {
      this.S.focusLock = e.target.checked;
      this.save();
      try { await this.source?.setFocusLocked?.(e.target.checked); } catch (err) { this.toast('초점 고정 실패'); }
    });
  }
}

function cameraHelp(e) {
  if (e?.name === 'NotAllowedError') return '카메라 권한이 거부되었습니다. 브라우저나 폰 설정에서 카메라를 허용해야 합니다.';
  if (e?.name === 'NotFoundError') return '카메라를 찾을 수 없습니다.';
  if (!window.isSecureContext) return 'HTTPS 주소로 접속해야 카메라를 쓸 수 있습니다.';
  return '카메라를 시작하지 못했습니다. 다른 앱이 카메라를 쓰고 있으면 닫아야 합니다.';
}
