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
   * @param {{threshold?:number, alpha?:number, minD?:number, maxD?:number, maxFgFraction?:number,
   *          noiseK?:number, stuckFrames?:number, maxAspect?:number, minFill?:number}} opts
   */
  constructor(width, height, opts = {}) {
    this.w = width;
    this.h = height;
    this.threshold = opts.threshold ?? 24;
    this.alpha = opts.alpha ?? 0.08;
    this.minD = opts.minD ?? 4;
    this.maxD = opts.maxD ?? 60;
    this.maxFgFraction = opts.maxFgFraction ?? 0.25;
    // 픽셀마다 "평소에 얼마나 흔들리는지"(나뭇잎, 그물, 압축 잡음, 카메라 미세 흔들림)를 기억해
    // 그만큼 문턱값을 올린다. 조용한 곳은 threshold 그대로, 시끄러운 곳은 noiseK × 평소 변화량.
    this.noiseK = opts.noiseK ?? 4;
    // 이만큼 연속으로 전경인 픽셀은 공이 아니라 배경 변화로 보고 배경에 흡수한다 (유령 제거).
    this.stuckFrames = opts.stuckFrames ?? 8;
    // 모양 필터: 공은 빠르게 움직이면 번져서 길쭉해진다. 30fps 이하 영상도 받도록 여유 있게 둔다.
    this.maxAspect = opts.maxAspect ?? 3;
    this.minFill = opts.minFill ?? 0.4;
    // 흰 공만: 배경보다 밝아진 부분이 이 비율 이상인 덩어리만 공 후보로 본다 (0이면 끔).
    // 포수 장비·그림자·어두운 옷이 움직여 생긴 덩어리를 걸러낸다.
    this.minBright = opts.minBright ?? 0.6;
    const n = width * height;
    this.bg = new Float32Array(n);
    this.noise = new Float32Array(n);
    this.fgRun = new Uint8Array(n);
    this.mask = new Uint8Array(n);
    this.stack = new Int32Array(n);
    this.ready = false;
    this.frames = 0;
    this.lastFgFraction = 0;
  }

  reset() {
    this.ready = false;
    this.frames = 0;
  }

  _rebase(gray) {
    const { bg, noise, fgRun } = this;
    for (let i = 0; i < bg.length; i++) bg[i] = gray[i];
    noise.fill(0);
    fgRun.fill(0);
    this.frames = 1;
  }

  /** @param {Uint8Array|Uint8ClampedArray} gray */
  process(gray) {
    const { w, h, bg, noise, mask } = this;
    const n = w * h;
    if (!this.ready) {
      this._rebase(gray);
      this.ready = true;
      return [];
    }

    const T = this.threshold;
    const K = this.noiseK;
    let fg = 0;
    for (let i = 0; i < n; i++) {
      const d = gray[i] - bg[i];
      const thr = Math.max(T, K * noise[i]);
      if (d > thr || d < -thr) {
        mask[i] = 1;
        fg++;
      } else {
        mask[i] = 0;
      }
    }
    this.lastFgFraction = fg / n;

    // 조명 급변·카메라 이동: 배경을 새로 잡는다.
    if (fg > n * this.maxFgFraction) {
      this._rebase(gray);
      return [];
    }

    // 배경을 새로 잡은 직후에는 잡음 지도가 아직 없으므로 잠시 학습만 한다.
    const blobs = this.frames >= 4 ? this._blobs(gray) : [];

    const a = this.alpha;
    const aSlow = a * 0.05;
    const aN = this.frames < 10 ? 0.3 : 0.05;
    const { fgRun } = this;
    const stuck = this.stuckFrames;
    const cap = 2 * T; // 공이 한두 프레임 지나가도 잡음 지도가 크게 오르지 않게 상한을 둔다
    for (let i = 0; i < n; i++) {
      const d = gray[i] - bg[i];
      const ad = d < 0 ? -d : d;
      noise[i] += aN * ((ad < cap ? ad : cap) - noise[i]);
      if (mask[i]) {
        // 오래 전경으로 남은 픽셀은 배경이 바뀐 것: 빠르게 흡수
        if (fgRun[i] < 255) fgRun[i]++;
        bg[i] += (fgRun[i] > stuck ? a * 2 : aSlow) * d;
      } else {
        fgRun[i] = 0;
        bg[i] += a * d;
      }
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
      let swPos = 0;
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
        const diff = gray[i] - bg[i];
        const wt = diff < 0 ? -diff : diff;
        area++;
        if (wt > peak) peak = wt;
        sw += wt;
        if (diff > 0) swPos += wt;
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
      if (aspect > this.maxAspect || fill < this.minFill) continue;
      const bright = sw > 0 ? swPos / sw : 0;
      if (bright < this.minBright) continue;
      out.push({ x: sx / sw + 0.5, y: sy / sw + 0.5, d, area, fill, aspect, bright, contrast: sw / area });
    }
    return out;
  }
}
