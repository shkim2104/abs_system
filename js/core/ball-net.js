// 공 후보 판별용 작은 합성곱 신경망 (외부 라이브러리 없음).
// 입력: 2×24×24 조각 (patches.js) → 출력: 공일 확률.
//   conv3×3(2→8) ReLU → 2×2 최대풀링 → conv3×3(8→16) ReLU → 2×2 최대풀링 → 완전연결 576→32 ReLU → 32→1 → 시그모이드
// 앱에서는 forward만 쓰고, PC 학습(scripts/train-ball.mjs)은 backward·Adam까지 쓴다.

import { PATCH, PATCH_CH } from './patches.js';

const S0 = PATCH; // 24
const S1 = S0 / 2; // 12
const S2 = S1 / 2; // 6
const C0 = PATCH_CH;
const C1 = 8;
const C2 = 16;
const FLAT = C2 * S2 * S2; // 576
const HID = 32;

export const NET_FORMAT = 'abs-ballnet-v1';

/** 같은 순서로 저장·불러오기·최적화하는 매개변수 목록 */
const PARAMS = [
  ['w1', C1 * C0 * 9], ['b1', C1],
  ['w2', C2 * C1 * 9], ['b2', C2],
  ['w3', HID * FLAT], ['b3', HID],
  ['w4', HID], ['b4', 1],
];

function conv3(inp, C, S, w, b, O, out) {
  for (let o = 0; o < O; o++) {
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        let s = b[o];
        for (let c = 0; c < C; c++) {
          const wb = (o * C + c) * 9;
          const ib = c * S * S;
          for (let ky = -1; ky <= 1; ky++) {
            const yy = y + ky;
            if (yy < 0 || yy >= S) continue;
            for (let kx = -1; kx <= 1; kx++) {
              const xx = x + kx;
              if (xx < 0 || xx >= S) continue;
              s += w[wb + (ky + 1) * 3 + kx + 1] * inp[ib + yy * S + xx];
            }
          }
        }
        out[(o * S + y) * S + x] = s > 0 ? s : 0; // ReLU
      }
    }
  }
}

function pool2(inp, C, S, out, idx) {
  const H = S / 2;
  for (let c = 0; c < C; c++) {
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < H; x++) {
        const base = c * S * S + 2 * y * S + 2 * x;
        let bi = base;
        let bv = inp[base];
        for (const k of [base + 1, base + S, base + S + 1]) {
          if (inp[k] > bv) {
            bv = inp[k];
            bi = k;
          }
        }
        const o = (c * H + y) * H + x;
        out[o] = bv;
        if (idx) idx[o] = bi;
      }
    }
  }
}

function makeCache() {
  return {
    a1: new Float32Array(C1 * S0 * S0),
    p1: new Float32Array(C1 * S1 * S1),
    i1: new Int32Array(C1 * S1 * S1),
    a2: new Float32Array(C2 * S1 * S1),
    p2: new Float32Array(FLAT),
    i2: new Int32Array(FLAT),
    h: new Float32Array(HID),
    logit: 0,
  };
}

export class BallNet {
  constructor(params, meta = {}) {
    this.p = params; // {w1,b1,...} Float32Array
    this.meta = meta; // {threshold, trainedAt, stats ...}
    this.threshold = meta.threshold ?? 0.5;
    this._cache = makeCache();
  }

  /** He 초기화로 새 신경망 */
  static create(rng = Math.random) {
    const gauss = () => {
      let u = 0;
      let v = 0;
      while (u === 0) u = rng();
      while (v === 0) v = rng();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
    const fanIn = { w1: C0 * 9, w2: C1 * 9, w3: FLAT, w4: HID };
    const p = {};
    for (const [name, n] of PARAMS) {
      const a = new Float32Array(n);
      if (fanIn[name]) {
        const sd = Math.sqrt(2 / fanIn[name]);
        for (let i = 0; i < n; i++) a[i] = gauss() * sd;
      }
      p[name] = a;
    }
    return new BallNet(p);
  }

  static fromJSON(obj) {
    if (obj?.format !== NET_FORMAT) throw new Error('모델 형식이 다릅니다');
    const p = {};
    for (const [name, n] of PARAMS) {
      const a = Float32Array.from(obj.params[name]);
      if (a.length !== n) throw new Error(`모델 크기가 맞지 않습니다: ${name}`);
      p[name] = a;
    }
    return new BallNet(p, obj.meta ?? {});
  }

  toJSON() {
    const params = {};
    for (const [name] of PARAMS) params[name] = Array.from(this.p[name], (v) => Math.round(v * 1e6) / 1e6);
    return { format: NET_FORMAT, meta: { ...this.meta, threshold: this.threshold }, params };
  }

  /** @returns {number} 공일 확률 (cache를 주면 학습용 중간값을 남긴다) */
  forward(input, cache = this._cache) {
    const { p } = this;
    conv3(input, C0, S0, p.w1, p.b1, C1, cache.a1);
    pool2(cache.a1, C1, S0, cache.p1, cache.i1);
    conv3(cache.p1, C1, S1, p.w2, p.b2, C2, cache.a2);
    pool2(cache.a2, C2, S1, cache.p2, cache.i2);
    let z = p.b4[0];
    for (let j = 0; j < HID; j++) {
      let s = p.b3[j];
      const wb = j * FLAT;
      for (let i = 0; i < FLAT; i++) s += p.w3[wb + i] * cache.p2[i];
      const hj = s > 0 ? s : 0;
      cache.h[j] = hj;
      z += p.w4[j] * hj;
    }
    cache.logit = z;
    return 1 / (1 + Math.exp(-z));
  }
}

// ---------------- 학습용 (PC) ----------------

export function newCache() {
  return makeCache();
}

export function zeroGrads() {
  const g = {};
  for (const [name, n] of PARAMS) g[name] = new Float32Array(n);
  return g;
}

/**
 * forward(input, cache) 직후 호출. dLogit = (예측 확률 - 정답) × 가중치 (이진 교차 엔트로피의 기울기)
 * 기울기를 grads 에 더한다.
 */
export function backward(net, input, cache, dLogit, grads, tmp = backwardBuffers()) {
  const { p } = net;
  const g = grads;
  // 마지막 층
  g.b4[0] += dLogit;
  const dh = tmp.dh;
  for (let j = 0; j < HID; j++) {
    g.w4[j] += dLogit * cache.h[j];
    dh[j] = cache.h[j] > 0 ? p.w4[j] * dLogit : 0;
  }
  // 완전연결 576→32
  const dp2 = tmp.dp2.fill(0);
  for (let j = 0; j < HID; j++) {
    const d = dh[j];
    if (d === 0) continue;
    g.b3[j] += d;
    const wb = j * FLAT;
    for (let i = 0; i < FLAT; i++) {
      g.w3[wb + i] += d * cache.p2[i];
      dp2[i] += p.w3[wb + i] * d;
    }
  }
  // 풀링2 되돌리기 + ReLU
  const da2 = tmp.da2.fill(0);
  for (let k = 0; k < FLAT; k++) da2[cache.i2[k]] += dp2[k];
  for (let k = 0; k < da2.length; k++) if (cache.a2[k] <= 0) da2[k] = 0;
  // 합성곱2
  const dp1 = tmp.dp1.fill(0);
  convBack(cache.p1, C1, S1, p.w2, C2, da2, g.w2, g.b2, dp1);
  // 풀링1 되돌리기 + ReLU
  const da1 = tmp.da1.fill(0);
  for (let k = 0; k < dp1.length; k++) da1[cache.i1[k]] += dp1[k];
  for (let k = 0; k < da1.length; k++) if (cache.a1[k] <= 0) da1[k] = 0;
  // 합성곱1 (입력 기울기는 필요 없음)
  convBack(input, C0, S0, p.w1, C1, da1, g.w1, g.b1, null);
}

export function backwardBuffers() {
  return {
    dh: new Float32Array(HID),
    dp2: new Float32Array(FLAT),
    da2: new Float32Array(C2 * S1 * S1),
    dp1: new Float32Array(C1 * S1 * S1),
    da1: new Float32Array(C1 * S0 * S0),
  };
}

function convBack(inp, C, S, w, O, dout, gw, gb, din) {
  for (let o = 0; o < O; o++) {
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const d = dout[(o * S + y) * S + x];
        if (d === 0) continue;
        gb[o] += d;
        for (let c = 0; c < C; c++) {
          const wb = (o * C + c) * 9;
          const ib = c * S * S;
          for (let ky = -1; ky <= 1; ky++) {
            const yy = y + ky;
            if (yy < 0 || yy >= S) continue;
            for (let kx = -1; kx <= 1; kx++) {
              const xx = x + kx;
              if (xx < 0 || xx >= S) continue;
              const wi = wb + (ky + 1) * 3 + kx + 1;
              const ii = ib + yy * S + xx;
              gw[wi] += d * inp[ii];
              if (din) din[ii] += d * w[wi];
            }
          }
        }
      }
    }
  }
}

/** Adam 최적화 */
export class Adam {
  constructor(net, { lr = 1e-3, b1 = 0.9, b2 = 0.999, eps = 1e-8, weightDecay = 1e-4 } = {}) {
    this.net = net;
    this.lr = lr;
    this.b1 = b1;
    this.b2 = b2;
    this.eps = eps;
    this.wd = weightDecay;
    this.m = zeroGrads();
    this.v = zeroGrads();
    this.t = 0;
  }

  /** grads는 배치 합계, n은 배치 크기 */
  step(grads, n) {
    this.t++;
    const { b1, b2, eps, lr, wd } = this;
    const c1 = 1 - b1 ** this.t;
    const c2 = 1 - b2 ** this.t;
    for (const [name, len] of PARAMS) {
      const w = this.net.p[name];
      const g = grads[name];
      const m = this.m[name];
      const v = this.v[name];
      const decay = name.startsWith('w') ? wd : 0;
      for (let i = 0; i < len; i++) {
        const gi = g[i] / n + decay * w[i];
        m[i] = b1 * m[i] + (1 - b1) * gi;
        v[i] = b2 * v[i] + (1 - b2) * gi * gi;
        w[i] -= (lr * (m[i] / c1)) / (Math.sqrt(v[i] / c2) + eps);
      }
    }
  }
}

export const PARAM_NAMES = PARAMS.map(([n]) => n);
