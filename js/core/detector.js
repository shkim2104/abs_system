// 공 후보 검출: 배경 차분 → 연결 요소 → 크기·모양 필터
// 삼각대로 고정된 카메라를 가정한다. 배경은 천천히 갱신되는 평균 영상이다.

export function rgbaToGray(rgba, out) {
  const n = out.length;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    out[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  }
  return out;
}

export class BallDetector {
  /**
   * @param {number} width
   * @param {number} height
   * @param {{threshold?:number, alpha?:number, minD?:number, maxD?:number, maxFgFraction?:number}} opts
   */
  constructor(width, height, opts = {}) {
    this.w = width;
    this.h = height;
    this.threshold = opts.threshold ?? 24;
    this.alpha = opts.alpha ?? 0.08;
    this.minD = opts.minD ?? 4;
    this.maxD = opts.maxD ?? 60;
    this.maxFgFraction = opts.maxFgFraction ?? 0.25;
    const n = width * height;
    this.bg = new Float32Array(n);
    this.mask = new Uint8Array(n);
    this.stack = new Int32Array(n);
    this.ready = false;
    this.frames = 0;
  }

  reset() {
    this.ready = false;
    this.frames = 0;
  }

  /** @param {Uint8Array|Uint8ClampedArray} gray */
  process(gray) {
    const { w, h, bg, mask } = this;
    const n = w * h;
    if (!this.ready) {
      for (let i = 0; i < n; i++) bg[i] = gray[i];
      this.ready = true;
      this.frames = 1;
      return [];
    }

    const T = this.threshold;
    let fg = 0;
    for (let i = 0; i < n; i++) {
      const d = gray[i] - bg[i];
      if (d > T || d < -T) {
        mask[i] = 1;
        fg++;
      } else {
        mask[i] = 0;
      }
    }

    // 조명 급변·카메라 흔들림: 배경을 새로 잡는다.
    if (fg > n * this.maxFgFraction) {
      for (let i = 0; i < n; i++) bg[i] = gray[i];
      this.frames = 1;
      return [];
    }

    const blobs = this.frames >= 3 ? this._blobs(gray) : [];

    const a = this.alpha;
    const aSlow = a * 0.05;
    for (let i = 0; i < n; i++) {
      bg[i] += (mask[i] ? aSlow : a) * (gray[i] - bg[i]);
    }
    this.frames++;
    return blobs;
  }

  _blobs(gray) {
    const { w, h, bg, mask, stack } = this;
    const n = w * h;
    const out = [];
    for (let start = 0; start < n; start++) {
      if (mask[start] !== 1) continue;
      let sp = 0;
      stack[sp++] = start;
      mask[start] = 2;
      let area = 0;
      let peak = 0;
      let sw = 0;
      let sx = 0;
      let sy = 0;
      let minx = w;
      let maxx = -1;
      let miny = h;
      let maxy = -1;
      while (sp > 0) {
        const i = stack[--sp];
        const y = (i / w) | 0;
        const x = i - y * w;
        const wt = Math.abs(gray[i] - bg[i]);
        area++;
        if (wt > peak) peak = wt;
        sw += wt;
        sx += wt * x;
        sy += wt * y;
        if (x < minx) minx = x;
        if (x > maxx) maxx = x;
        if (y < miny) miny = y;
        if (y > maxy) maxy = y;
        if (x > 0 && mask[i - 1] === 1) { mask[i - 1] = 2; stack[sp++] = i - 1; }
        if (x < w - 1 && mask[i + 1] === 1) { mask[i + 1] = 2; stack[sp++] = i + 1; }
        if (y > 0 && mask[i - w] === 1) { mask[i - w] = 2; stack[sp++] = i - w; }
        if (y < h - 1 && mask[i + w] === 1) { mask[i + w] = 2; stack[sp++] = i + w; }
      }
      // 지름: 가장자리 픽셀의 부분 밝기까지 반영한 "유효 면적"으로 계산 (단순 픽셀 수보다 덜 치우침)
      const effArea = peak > 0 ? sw / peak : area;
      const d = 2 * Math.sqrt(effArea / Math.PI);
      if (d < this.minD || d > this.maxD) continue;
      const bw = maxx - minx + 1;
      const bh = maxy - miny + 1;
      const aspect = Math.max(bw, bh) / Math.min(bw, bh);
      const fill = area / (bw * bh);
      if (aspect > 2.2 || fill < 0.45) continue;
      out.push({ x: sx / sw + 0.5, y: sy / sw + 0.5, d, area, fill, aspect, contrast: sw / area });
    }
    return out;
  }
}
