// 가상 투구 시뮬레이터: 투수 뒤 카메라에서 본 장면을 만든다.
// 실제 영상 없이 검출·판정 로직을 검증하고, 웹앱의 "시뮬레이션" 모드에서 시연하는 데 쓴다.
//
// 월드 좌표 (m): 원점 = 홈플레이트 앞쪽 모서리 중앙의 지면
//   x: 카메라 화면 기준 오른쪽 +, y: 위 +, z: 투수(카메라) 쪽 +
//   플레이트는 z ∈ [-0.4318, 0]

import { BALL_DIAMETER_CM, BALL_RADIUS_CM, PLATE_HALF_CM, PLATE_DEPTH_CM } from './constants.js';
import { zoneMargin } from './judge.js';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const norm = (a) => {
  const l = Math.hypot(a.x, a.y, a.z);
  return { x: a.x / l, y: a.y / l, z: a.z / l };
};

/** 기본값: 1080p, 약 3배 망원, 플레이트에서 22m, 높이 1.5m, 오른쪽으로 1m 비켜 설치 */
export const DEFAULT_SIM_CAMERA = {
  width: 1920,
  height: 1080,
  f: 4000,
  pos: { x: 1.0, y: 1.5, z: 22.0 },
  lookAt: { x: 0, y: 0.7, z: 0 },
};

export function createCamera(opts = {}) {
  const o = { ...DEFAULT_SIM_CAMERA, ...opts };
  const fwd = norm(sub(o.lookAt, o.pos));
  const right = norm(cross(fwd, { x: 0, y: 1, z: 0 }));
  const up = cross(right, fwd);
  const cx = o.width / 2;
  const cy = o.height / 2;
  return {
    ...o,
    project(p) {
      const d = sub(p, o.pos);
      const zc = dot(d, fwd);
      return { u: cx + (o.f * dot(d, right)) / zc, v: cy - (o.f * dot(d, up)) / zc, depth: zc };
    },
    /** 판정기 보정에 넣을 카메라 위치 */
    calibCamera() {
      return { distanceM: o.pos.z, heightM: o.pos.y, offsetM: o.pos.x };
    },
  };
}

/** 플레이트 앞쪽 모서리 양 끝의 화면 좌표 (자동 보정용) */
export function plateFrontCorners(camera) {
  const h = PLATE_HALF_CM / 100;
  const a = camera.project({ x: -h, y: 0, z: 0 });
  const b = camera.project({ x: h, y: 0, z: 0 });
  return [{ x: a.u, y: a.v }, { x: b.u, y: b.v }];
}

/**
 * 무작위 투구 하나.
 * @returns {{release, target, speed, catchDepth, lift, pos:(t:number)=>{x,y,z}, tPlate:number, tCatch:number}}
 */
export function generatePitch(rng, opts = {}) {
  const speedKmh = opts.speedKmh ?? 90 + rng() * 50;
  const speed = speedKmh / 3.6;
  const release = opts.release ?? { x: -0.4 + rng() * 0.8, y: 1.6 + rng() * 0.3, z: 16.8 };
  const target = opts.target ?? { x: -0.45 + rng() * 0.9, y: 0.2 + rng() * 1.2 };
  const catchDepth = opts.catchDepth ?? 0.3 + rng() * 0.5;
  const lift = opts.lift ?? rng() * 4; // 회전에 의한 양력 (m/s²)
  const ay = -9.8 + lift;
  const T0 = release.z / speed;
  const vx = (target.x - release.x) / T0;
  const vy = (target.y - release.y - 0.5 * ay * T0 * T0) / T0;
  const pos = (t) => ({
    x: release.x + vx * t,
    y: release.y + vy * t + 0.5 * ay * t * t,
    z: release.z - speed * t,
  });
  return { release, target, speed, speedKmh, catchDepth, lift, pos, tPlate: T0, tCatch: (release.z + catchDepth) / speed };
}

/** 정답 판정: 플레이트 앞면~뒷면 구간에서 공 일부라도 존에 걸치면 스트라이크 */
export function truthJudge(pitch, zone) {
  let best = -Infinity;
  let bestP = null;
  const K = 40;
  for (let k = 0; k <= K; k++) {
    const z = -((PLATE_DEPTH_CM / 100) * k) / K;
    const t = (pitch.release.z - z) / pitch.speed;
    const p = pitch.pos(t);
    const m = zoneMargin(p.x * 100, p.y * 100, zone);
    if (m > best) { best = m; bestP = p; }
  }
  return { call: best >= 0 ? 'strike' : 'ball', marginCm: best, X: bestP.x * 100, Y: bestP.y * 100 };
}

// ---------- 장면 (그리기 목록) ----------
// 도형: {type:'poly', pts:[{u,v}], color:[r,g,b]} | {type:'ellipse', cx, cy, rx, ry, color} | {type:'disc', cx, cy, r, color}

function quad(camera, pts3, color) {
  return { type: 'poly', pts: pts3.map((p) => camera.project(p)), color };
}

function ellipseAt(camera, center, rxM, ryM, color) {
  const c = camera.project(center);
  return { type: 'ellipse', cx: c.u, cy: c.v, rx: (camera.f * rxM) / c.depth, ry: (camera.f * ryM) / c.depth, color };
}

export function staticScene(camera) {
  const W = camera.width;
  const H = camera.height;
  const far = camera.project({ x: 0, y: 0, z: -18 }); // 백네트 아래
  const h = PLATE_HALF_CM / 100;
  const d = PLATE_DEPTH_CM / 100;
  return [
    { type: 'poly', pts: [{ u: 0, v: 0 }, { u: W, v: 0 }, { u: W, v: far.v }, { u: 0, v: far.v }], color: [62, 84, 70] },
    { type: 'poly', pts: [{ u: 0, v: far.v }, { u: W, v: far.v }, { u: W, v: H }, { u: 0, v: H }], color: [150, 118, 86] },
    // 홈플레이트
    {
      type: 'poly',
      pts: [
        { x: -h, y: 0, z: 0 }, { x: h, y: 0, z: 0 }, { x: h, y: 0, z: -h }, { x: 0, y: 0, z: -d }, { x: -h, y: 0, z: -h },
      ].map((p) => camera.project(p)),
      color: [235, 235, 232],
    },
    // 심판, 포수, 타자
    ellipseAt(camera, { x: 0.25, y: 1.1, z: -1.7 }, 0.35, 0.65, [40, 48, 70]),
    ellipseAt(camera, { x: 0, y: 0.55, z: -1.0 }, 0.42, 0.5, [52, 52, 56]),
    quad(camera, [{ x: -1.15, y: 1.85, z: -0.2 }, { x: -0.62, y: 1.85, z: -0.2 }, { x: -0.62, y: 0, z: -0.2 }, { x: -1.15, y: 0, z: -0.2 }], [70, 70, 95]),
  ];
}

/** t초(투구 시작=0)의 움직이는 물체: 포수 미트와 공 */
export function dynamicScene(camera, pitch, t, rng) {
  const out = [];
  const jitter = rng ? (rng() - 0.5) * 0.02 : 0;
  const mitt = { x: pitch.target.x + jitter, y: pitch.target.y + 0.05 + jitter, z: -pitch.catchDepth - 0.08 };
  out.push(ellipseAt(camera, mitt, 0.15, 0.15, [96, 62, 40]));
  if (t >= 0 && t < pitch.tCatch) {
    const p = pitch.pos(t);
    const c = camera.project(p);
    out.push({ type: 'disc', cx: c.u, cy: c.v, r: (camera.f * BALL_RADIUS_CM) / 100 / c.depth, color: [242, 242, 238] });
  }
  return out;
}

// ---------- 회색조 래스터라이저 (테스트용, 캔버스 없이 동작) ----------

const lum = (c) => (c[0] * 77 + c[1] * 150 + c[2] * 29) >> 8;

function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if (a.v > y !== b.v > y && x < ((b.u - a.u) * (y - a.v)) / (b.v - a.v) + a.u) inside = !inside;
  }
  return inside;
}

function drawShape(buf, region, s) {
  const { x: x0, y: y0, w, h } = region;
  const g = lum(s.color);
  let bx0, by0, bx1, by1;
  if (s.type === 'poly') {
    bx0 = Math.min(...s.pts.map((p) => p.u)); bx1 = Math.max(...s.pts.map((p) => p.u));
    by0 = Math.min(...s.pts.map((p) => p.v)); by1 = Math.max(...s.pts.map((p) => p.v));
  } else {
    const rx = s.type === 'disc' ? s.r + 1 : s.rx;
    const ry = s.type === 'disc' ? s.r + 1 : s.ry;
    bx0 = s.cx - rx; bx1 = s.cx + rx; by0 = s.cy - ry; by1 = s.cy + ry;
  }
  const ix0 = Math.max(0, Math.floor(bx0 - x0));
  const ix1 = Math.min(w - 1, Math.ceil(bx1 - x0));
  const iy0 = Math.max(0, Math.floor(by0 - y0));
  const iy1 = Math.min(h - 1, Math.ceil(by1 - y0));
  for (let iy = iy0; iy <= iy1; iy++) {
    const py = iy + y0 + 0.5;
    for (let ix = ix0; ix <= ix1; ix++) {
      const px = ix + x0 + 0.5;
      const i = iy * w + ix;
      if (s.type === 'poly') {
        if (pointInPoly(px, py, s.pts)) buf[i] = g;
      } else if (s.type === 'ellipse') {
        const dx = (px - s.cx) / s.rx;
        const dy = (py - s.cy) / s.ry;
        if (dx * dx + dy * dy <= 1) buf[i] = g;
      } else {
        const cov = Math.min(1, Math.max(0, s.r + 0.5 - Math.hypot(px - s.cx, py - s.cy)));
        if (cov > 0) buf[i] = buf[i] + (g - buf[i]) * cov;
      }
    }
  }
}

export class GrayRenderer {
  /**
   * @param {any[]} staticShapes
   * @param {{x:number,y:number,w:number,h:number}} region
   * @param {{noise?:number, seed?:number, texture?:number}} opts
   *   texture: 배경에 나뭇잎·그물 같은 잔무늬를 더한다 (밝기 진폭). 카메라가 조금만 움직여도 차이가 크게 나는 배경.
   */
  constructor(staticShapes, region, opts = {}) {
    this.region = region;
    const { w, h } = region;
    this.bg = new Float32Array(w * h);
    for (const s of staticShapes) drawShape(this.bg, region, s);
    const nr = mulberry32(opts.seed ?? 7);
    if (opts.texture) {
      const cell = 3;
      const gw = Math.ceil(w / cell) + 2;
      const grid = new Float32Array(gw * (Math.ceil(h / cell) + 2)).map(() => (nr() - 0.5) * 2 * opts.texture);
      for (let y = 0; y < h; y++) {
        const gy = y / cell;
        const y0 = Math.floor(gy);
        const fy = gy - y0;
        for (let x = 0; x < w; x++) {
          const gx = x / cell;
          const x0 = Math.floor(gx);
          const fx = gx - x0;
          const a = grid[y0 * gw + x0] * (1 - fx) + grid[y0 * gw + x0 + 1] * fx;
          const b = grid[(y0 + 1) * gw + x0] * (1 - fx) + grid[(y0 + 1) * gw + x0 + 1] * fx;
          const i = y * w + x;
          this.bg[i] = Math.min(255, Math.max(0, this.bg[i] + a * (1 - fy) + b * fy));
        }
      }
    }
    this.buf = new Float32Array(w * h);
    const noiseAmp = opts.noise ?? 4;
    this.noise = new Float32Array(1 << 16);
    for (let i = 0; i < this.noise.length; i++) this.noise[i] = (nr() + nr() + nr() - 1.5) * noiseAmp * 2;
  }

  /** 배경을 (dx, dy) 픽셀만큼 옮겨 그린다 (소수 픽셀은 선형 보간). 손떨림·삼각대 흔들림 흉내. */
  _shiftedBg(dx, dy) {
    const { w, h } = this.region;
    const { bg, buf } = this;
    const ix = Math.floor(dx);
    const iy = Math.floor(dy);
    const fx = dx - ix;
    const fy = dy - iy;
    for (let y = 0; y < h; y++) {
      const sy0 = Math.min(h - 1, Math.max(0, y - iy - 1));
      const sy1 = Math.min(h - 1, Math.max(0, y - iy));
      for (let x = 0; x < w; x++) {
        const sx0 = Math.min(w - 1, Math.max(0, x - ix - 1));
        const sx1 = Math.min(w - 1, Math.max(0, x - ix));
        const top = bg[sy0 * w + sx0] * fx + bg[sy0 * w + sx1] * (1 - fx);
        const bot = bg[sy1 * w + sx0] * fx + bg[sy1 * w + sx1] * (1 - fx);
        buf[y * w + x] = top * fy + bot * (1 - fy);
      }
    }
  }

  /**
   * @param {any[]} dynamicShapes
   * @param {Uint8Array} out
   * @param {() => number} [rng]
   * @param {{dx:number, dy:number}} [shift] 화면 전체 이동 (픽셀)
   * @returns {Uint8Array}
   */
  frame(dynamicShapes, out, rng, shift) {
    if (shift && (shift.dx || shift.dy)) {
      this._shiftedBg(shift.dx, shift.dy);
      for (const s of dynamicShapes) drawShape(this.buf, this.region, { ...s, cx: s.cx + shift.dx, cy: s.cy + shift.dy });
    } else {
      this.buf.set(this.bg);
      for (const s of dynamicShapes) drawShape(this.buf, this.region, s);
    }
    const off = Math.floor((rng ? rng() : Math.random()) * 65536);
    const n = this.buf.length;
    for (let i = 0; i < n; i++) {
      const v = this.buf[i] + this.noise[(i + off) & 0xffff];
      out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    return out;
  }
}
