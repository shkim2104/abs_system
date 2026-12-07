// 타자 키 자동 인식
//
// 카메라 영상에서 사람 자세(관절 위치)를 찾고(Google MediaPipe Pose, vendor/mediapipe),
//  1) 발이 타석(홈플레이트 옆, 플레이트 앞모서리 기준 좌우 35~170cm, 땅 높이)에 있는 사람 = 타자
//     (포수·심판은 플레이트 바로 뒤라 좌우 위치와 발 높이로 빠진다)
//  2) 키 = (발목→무릎 + 무릎→엉덩이 + 엉덩이→어깨) ÷ 0.779
//     세 마디 길이는 웅크린 타격 자세에서도 거의 그대로다. 투수 뒤에서 보면 타자는 옆모습이라
//     무릎·허리를 굽혀도 마디 길이가 화면에 그대로 보인다. (비율: Drillis & Contini 인체 치수)
//  3) 몇 초 동안 잰 값의 중앙값이 안정되면 그 타자의 키로 정한다. 타석이 비었다가 키가 다른 사람이 들어오면 새 타자.
// 화면 픽셀 → 플레이트 평면 cm 변환은 보정값(imageToPlane)을 쓴다. 타자는 플레이트 앞모서리보다 조금 뒤에 서므로 그만큼 키운다.

import { imageToPlane, planeToImage } from '../core/calibration.js';

const BASE = new URL('../../vendor/mediapipe/', import.meta.url).href;

/** (발목→무릎) + (무릎→엉덩이) + (엉덩이→어깨) 가 키에서 차지하는 비율 */
export const SEG_RATIO = 0.779;
/** 타자가 서는 곳: 플레이트 앞모서리에서 뒤로 약 22cm (플레이트 가운데) */
export const BATTER_DEPTH_M = 0.22;

// MediaPipe Pose 관절 번호
const L = { shoulder: 11, hip: 23, knee: 25, ankle: 27, heel: 29 };
const R = { shoulder: 12, hip: 24, knee: 26, ankle: 28, heel: 30 };

const dist = (a, b) => Math.hypot(a.X - b.X, a.Y - b.Y);
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** 자세를 찾을 영역 (화면 픽셀): 플레이트 평면에서 좌우 ±2.5m, 높이 -0.4~2.6m */
export function batterArea(cal, frameW, frameH) {
  const pts = [[-250, -40], [250, -40], [250, 260], [-250, 260]].map(([X, Y]) => planeToImage(cal, X, Y));
  const x0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.x))));
  const x1 = Math.min(frameW, Math.ceil(Math.max(...pts.map((p) => p.x))));
  const y0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.y))));
  const y1 = Math.min(frameH, Math.ceil(Math.max(...pts.map((p) => p.y))));
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/**
 * 한 사람의 관절(플레이트 평면 cm)로 타자인지 보고 키를 잰다.
 * @param {{X:number,Y:number,v:number}[]} J 33개 관절 (v = 보이는 정도 0~1)
 * @param {{Dp:number}} o Dp = 카메라~플레이트 거리 (m)
 * @returns {null | {height:number, footX:number, footY:number, side:'L'|'R', vis:number}}
 */
export function measureBatter(J, { Dp }) {
  const feet = [L.ankle, R.ankle, L.heel, R.heel].map((i) => J[i]).filter((p) => p && p.v >= 0.4);
  if (feet.length < 2) return null;
  const footX = median(feet.map((p) => p.X));
  const footY = median(feet.map((p) => p.Y));
  // 타석: 플레이트(반폭 21.6cm) 옆 약 15cm부터 타석 폭(122cm)까지, 발은 땅 높이
  if (Math.abs(footX) < 35 || Math.abs(footX) > 170) return null;
  if (footY < -35 || footY > 35) return null;
  const seg = (a, b) => {
    // 양쪽 중 더 잘 보이는 쪽 마디를 쓴다
    const cand = [L, R].map((S) => {
      const p = J[S[a]];
      const q = J[S[b]];
      return p && q ? { len: dist(p, q), v: Math.min(p.v, q.v) } : null;
    }).filter((s) => s && s.v >= 0.5);
    if (!cand.length) return null;
    return cand.reduce((x, y) => (y.v > x.v ? y : x));
  };
  const shank = seg('ankle', 'knee');
  const thigh = seg('knee', 'hip');
  const trunk = seg('hip', 'shoulder');
  if (!shank || !thigh || !trunk) return null;
  const depthScale = (Dp + BATTER_DEPTH_M) / Dp;
  const height = ((shank.len + thigh.len + trunk.len) / SEG_RATIO) * depthScale;
  if (height < 120 || height > 215) return null;
  // 각 마디 길이 비율이 사람 몸에서 크게 벗어나면(관절을 잘못 잡음) 버린다
  const ratios = [shank.len / height, thigh.len / height, trunk.len / height];
  if (ratios.some((r) => r < 0.15 * depthScale || r > 0.4 * depthScale)) return null;
  return { height, footX, footY, side: footX < 0 ? 'L' : 'R', vis: Math.min(shank.v, thigh.v, trunk.v) };
}

/** 여러 사람 중 타자를 고른다 (타석에 있는 사람 중 관절이 가장 잘 보이는 사람) */
export function pickBatter(people, o) {
  let best = null;
  for (const J of people) {
    const m = measureBatter(J, o);
    if (m && (!best || m.vis > best.vis)) best = m;
  }
  return best;
}

/**
 * 잰 값을 모아 타자 키를 정하고, 새 타자가 들어온 것과 타자가 타석을 떠난 것을 알아챈다.
 * add() 반환: {type:'new'|'update', height} 또는 {type:'gone'} 또는 null
 *  - 키가 정해지기 전에는 absentSec 동안 안 보이면 잰 값을 버린다.
 *  - 키가 정해진 타자는 absentSettledSec 동안 안 보여야 떠난 것으로 본다
 *    (투구 사이 잠깐 비키거나 포수·심판에 가려 몇 번 못 찾는 것은 그대로 둔다).
 */
export class BatterTracker {
  constructor({ absentSec = 2.5, absentSettledSec = 6, minSamples = 5, maxSpread = 6, sameTol = 4, sameWithinSec = 25 } = {}) {
    Object.assign(this, { absentSec, absentSettledSec, minSamples, maxSpread, sameTol, sameWithinSec });
    this.reset();
  }

  reset() {
    this.samples = [];
    this.lastSeen = -Infinity;
    this.current = null; // {height, since}
    this.lastBatter = null; // {height, leftAt}
    this.emitted = false;
  }

  /** @param {number} t 초  @param {null|{height:number}} m */
  add(t, m) {
    if (!m) {
      const limit = this.emitted ? this.absentSettledSec : this.absentSec;
      if (this.samples.length && t - this.lastSeen > limit) {
        // 타석이 비었다
        const wasSettled = this.emitted;
        if (this.current) this.lastBatter = { height: this.current.height, leftAt: this.lastSeen };
        this.samples = [];
        this.current = null;
        this.emitted = false;
        if (wasSettled) return { type: 'gone' };
      }
      return null;
    }
    this.lastSeen = t;
    this.samples.push(m.height);
    if (this.samples.length > 15) this.samples.shift();
    if (this.samples.length < this.minSamples) return null;
    const s = [...this.samples].sort((a, b) => a - b);
    const q1 = s[Math.floor(s.length * 0.25)];
    const q3 = s[Math.floor(s.length * 0.75)];
    if (q3 - q1 > this.maxSpread) return null;
    const h = Math.round(median(s));
    if (!this.emitted) {
      this.emitted = true;
      this.current = { height: h, since: t };
      // 잠깐 타석을 벗어났다 돌아온 같은 타자는 새 타자로 보지 않는다
      const same = this.lastBatter && t - this.lastBatter.leftAt < this.sameWithinSec && Math.abs(this.lastBatter.height - h) <= this.sameTol;
      return { type: same ? 'update' : 'new', height: h };
    }
    if (Math.abs(h - this.current.height) >= 3) {
      this.current.height = h;
      return { type: 'update', height: h };
    }
    return null;
  }

  /** 이미 키가 정해졌으면 자주 잴 필요가 없다 */
  get settled() {
    return this.emitted;
  }
}

/** 브라우저에서 MediaPipe Pose를 불러 화면에서 타자를 찾는다 */
export class BatterMeter {
  constructor() {
    this.ready = false;
    this.loading = null;
    this.error = null;
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: false });
    this.lastTs = 0;
  }

  load() {
    this.loading ??= (async () => {
      const { FilesetResolver, PoseLandmarker } = await import(`${BASE}vision_bundle.mjs`);
      const files = await FilesetResolver.forVisionTasks(`${BASE}wasm`);
      const opts = (delegate) => ({
        baseOptions: { modelAssetPath: `${BASE}pose_landmarker_lite.task`, delegate },
        runningMode: 'VIDEO',
        numPoses: 4,
        minPoseDetectionConfidence: 0.4,
        minPosePresenceConfidence: 0.4,
      });
      try {
        this.pose = await PoseLandmarker.createFromOptions(files, opts('GPU'));
      } catch (e) {
        console.warn('GPU 자세 인식 실패, CPU로', e);
        this.pose = await PoseLandmarker.createFromOptions(files, opts('CPU'));
      }
      this.ready = true;
    })().catch((e) => {
      this.error = e;
      this.loading = null;
      throw e;
    });
    return this.loading;
  }

  /**
   * @param drawable 카메라 프레임 (video·canvas·ImageBitmap)
   * @returns {{people: {X,Y,v}[][], area, ms:number}}
   */
  detect(drawable, cal, frameW, frameH) {
    const area = batterArea(cal, frameW, frameH);
    // 사람이 화면에서 작으므로 타석 주변만 잘라 키운다 (긴 변 640px)
    const s = Math.min(2, 640 / Math.max(area.w, area.h));
    const w = Math.max(1, Math.round(area.w * s));
    const h = Math.max(1, Math.round(area.h * s));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx.drawImage(drawable, area.x, area.y, area.w, area.h, 0, 0, w, h);
    const t0 = performance.now();
    const ts = Math.max(this.lastTs + 1, Math.round(t0));
    this.lastTs = ts;
    const res = this.pose.detectForVideo(this.canvas, ts);
    const people = (res.landmarks ?? []).map((lms) =>
      lms.map((p) => {
        const P = imageToPlane(cal, area.x + p.x * area.w, area.y + p.y * area.h);
        return { X: P.X, Y: P.Y, v: p.visibility ?? 1, x: area.x + p.x * area.w, y: area.y + p.y * area.h };
      }),
    );
    return { people, area, ms: performance.now() - t0 };
  }
}
