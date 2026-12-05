// 최근 프레임(처리 영역, 회색조)을 일정 시간만큼 보관하는 링버퍼.
// 투구가 잡히면 그 구간을 잘라 클립으로 저장한다.

export class ClipBuffer {
  /**
   * @param {number} w 처리 영역 너비
   * @param {number} h 처리 영역 높이
   * @param {{seconds?:number, maxFrames?:number}} opts
   */
  constructor(w, h, opts = {}) {
    this.w = w;
    this.h = h;
    this.seconds = opts.seconds ?? 0.9;
    this.maxFrames = opts.maxFrames ?? 130;
    this.frames = []; // {t, data} 시간순
    this.pool = [];
  }

  push(gray, t) {
    // 오래된 프레임은 풀로 돌려 재사용 (메모리 할당 최소화)
    while (this.frames.length && (t - this.frames[0].t > this.seconds || this.frames.length >= this.maxFrames)) {
      this.pool.push(this.frames.shift().data);
    }
    if (this.frames.length && t <= this.frames[this.frames.length - 1].t) {
      // 시간이 되돌아감(영상 되감기 등): 비운다
      this.clear();
    }
    const data = this.pool.pop() ?? new Uint8Array(this.w * this.h);
    data.set(gray);
    this.frames.push({ t, data });
  }

  clear() {
    for (const f of this.frames) this.pool.push(f.data);
    this.frames = [];
  }

  /**
   * [t0, t1] 구간 프레임을 crop(처리 영역 좌표) 영역만 잘라 복사해서 반환한다.
   * @returns {{t:number, w:number, h:number, data:Uint8Array}[]}
   */
  extract(t0, t1, crop) {
    const x0 = Math.max(0, Math.floor(crop.x));
    const y0 = Math.max(0, Math.floor(crop.y));
    const x1 = Math.min(this.w, Math.ceil(crop.x + crop.w));
    const y1 = Math.min(this.h, Math.ceil(crop.y + crop.h));
    const cw = x1 - x0;
    const ch = y1 - y0;
    if (cw <= 0 || ch <= 0) return [];
    const out = [];
    for (const f of this.frames) {
      if (f.t < t0 || f.t > t1) continue;
      const data = new Uint8Array(cw * ch);
      for (let y = 0; y < ch; y++) {
        const src = (y + y0) * this.w + x0;
        data.set(f.data.subarray(src, src + cw), y * cw);
      }
      out.push({ t: f.t, w: cw, h: ch, data });
    }
    return out;
  }
}
