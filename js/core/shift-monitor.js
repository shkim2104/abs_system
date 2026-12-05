// 카메라가 밀렸는지 감지: 보정 직후 홈플레이트 주변 영상(기준)과 지금 영상을 비교해
// 가장 잘 맞는 이동량을 찾는다. 같은 방향으로 계속 어긋나면 "다시 보정" 경고를 낸다.

/** 평균을 뺀 정규화 상관계수로 ref와 cur의 최적 이동량(dx, dy)을 찾는다. */
export function bestShift(ref, cur, w, h, maxShift = 6) {
  let best = { dx: 0, dy: 0, score: -Infinity };
  const m = maxShift;
  for (let dy = -m; dy <= m; dy++) {
    for (let dx = -m; dx <= m; dx++) {
      let n = 0;
      let sa = 0;
      let sb = 0;
      let saa = 0;
      let sbb = 0;
      let sab = 0;
      for (let y = m; y < h - m; y++) {
        const ry = y * w;
        const cy = (y + dy) * w;
        for (let x = m; x < w - m; x++) {
          const a = ref[ry + x];
          const b = cur[cy + x + dx];
          n++;
          sa += a;
          sb += b;
          saa += a * a;
          sbb += b * b;
          sab += a * b;
        }
      }
      const va = saa - (sa * sa) / n;
      const vb = sbb - (sb * sb) / n;
      if (va <= 1e-6 || vb <= 1e-6) continue;
      const score = (sab - (sa * sb) / n) / Math.sqrt(va * vb);
      if (score > best.score) best = { dx, dy, score };
    }
  }
  return best;
}

export class ShiftMonitor {
  /**
   * @param {{x:number,y:number,w:number,h:number}} patch 처리 영역 안의 비교 영역
   * @param {number} roiW 처리 영역 너비
   */
  constructor(patch, roiW, opts = {}) {
    this.patch = patch;
    this.roiW = roiW;
    this.interval = opts.interval ?? 1.0;
    this.need = opts.need ?? 3;
    this.minScore = opts.minScore ?? 0.6;
    this.threshold = opts.threshold ?? 3;
    this.ref = null;
    this.lastT = -Infinity;
    this.bad = 0;
    this.status = { moved: false, dx: 0, dy: 0, score: null };
  }

  _cut(gray) {
    const { x, y, w, h } = this.patch;
    const out = new Uint8Array(w * h);
    for (let r = 0; r < h; r++) out.set(gray.subarray((y + r) * this.roiW + x, (y + r) * this.roiW + x + w), r * w);
    return out;
  }

  /** 프레임마다 호출. 검사 주기가 되면 상태를 갱신하고 반환한다. */
  update(gray, t) {
    if (!this.ref) {
      this.ref = this._cut(gray);
      this.lastT = t;
      return this.status;
    }
    if (t - this.lastT < this.interval) return this.status;
    this.lastT = t;
    const cur = this._cut(gray);
    const r = bestShift(this.ref, cur, this.patch.w, this.patch.h, 6);
    if (r.score < this.minScore) {
      // 사람 등에 가려 비교가 어려움: 판단 보류
      this.status = { ...this.status, score: r.score };
      return this.status;
    }
    const off = Math.hypot(r.dx, r.dy);
    this.bad = off >= this.threshold ? this.bad + 1 : 0;
    this.status = { moved: this.bad >= this.need, dx: r.dx, dy: r.dy, score: r.score };
    return this.status;
  }
}

/** 보정 결과로 처리 영역 안의 플레이트 주변 비교 영역을 만든다. */
export function platePatch(cal, roi, pad = 24) {
  const x0 = Math.floor(Math.min(cal.L.x, cal.R.x) - pad - roi.x);
  const x1 = Math.ceil(Math.max(cal.L.x, cal.R.x) + pad - roi.x);
  const yc = (cal.L.y + cal.R.y) / 2 - roi.y;
  const y0 = Math.floor(yc - pad);
  const y1 = Math.ceil(yc + pad);
  const x = Math.max(0, x0);
  const y = Math.max(0, y0);
  return { x, y, w: Math.max(16, Math.min(roi.w, x1) - x), h: Math.max(16, Math.min(roi.h, y1) - y) };
}
