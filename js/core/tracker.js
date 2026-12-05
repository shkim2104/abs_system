// 프레임별 공 후보를 이어 궤적을 만들고, 궤적이 끝나면(포수 미트에 들어가 사라지면) 투구 하나로 보고한다.

function regressSlope(xs, ys) {
  const n = xs.length;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
  }
  return sxx > 0 ? sxy / sxx : 0;
}

export class PitchTracker {
  constructor(opts = {}) {
    this.maxGap = opts.maxGap ?? 3;
    this.minPoints = opts.minPoints ?? 5;
    this.maxDuration = opts.maxDuration ?? 1.2;
    this.cooldown = opts.cooldown ?? 0.8;
    this.maxTracks = opts.maxTracks ?? 40;
    this.reset();
  }

  reset() {
    this.tracks = [];
    this.lastPitchT = -Infinity;
    this.nextId = 1;
  }

  _predict(tr, t) {
    const p = tr.points;
    const last = p[p.length - 1];
    if (p.length >= 2) {
      const prev = p[p.length - 2];
      const dt = last.t - prev.t || 1e-3;
      const vx = (last.x - prev.x) / dt;
      const vy = (last.y - prev.y) / dt;
      const ahead = t - last.t;
      const step = Math.hypot(vx, vy) * ahead;
      return {
        x: last.x + vx * ahead,
        y: last.y + vy * ahead,
        gate: Math.max(3 * last.d, 20) + 0.5 * step,
      };
    }
    return { x: last.x, y: last.y, gate: Math.max(5 * last.d, 50) };
  }

  _isStatic(tr) {
    const p = tr.points;
    if (p.length < 4) return false;
    const a = p[p.length - 4];
    const b = p[p.length - 1];
    return Math.hypot(b.x - a.x, b.y - a.y) < 0.4 * b.d;
  }

  _isPitch(tr) {
    const p = tr.points;
    if (p.length < this.minPoints) return false;
    const first = p[0];
    const last = p[p.length - 1];
    if (last.t - first.t > this.maxDuration) return false;
    const avgD = p.reduce((s, q) => s + q.d, 0) / p.length;
    if (Math.hypot(last.x - first.x, last.y - first.y) < 1.5 * avgD) return false;
    // 제자리에 머문 프레임이 많으면 공이 아니라 잡음(나뭇잎, 그물 등)이다.
    let still = 0;
    for (let i = 1; i < p.length; i++) {
      if (Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y) < Math.max(1, 0.15 * p[i].d)) still++;
    }
    if (still > 0.3 * (p.length - 1)) return false;
    // 투수 뒤 카메라에서 공은 멀어진다 → 화면상 지름이 작아진다 (1/d 가 시간에 따라 증가)
    const slope = regressSlope(p.map((q) => q.t), p.map((q) => 1 / q.d));
    return slope > 0;
  }

  /**
   * @param {number} t 초
   * @param {{x:number,y:number,d:number}[]} cands
   * @returns {{points:any[], id:number}|null} 끝난 투구 궤적
   */
  update(t, cands) {
    const pairs = [];
    for (const tr of this.tracks) {
      const pr = this._predict(tr, t);
      const lastD = tr.points[tr.points.length - 1].d;
      for (let j = 0; j < cands.length; j++) {
        const c = cands[j];
        const dist = Math.hypot(c.x - pr.x, c.y - pr.y);
        const ratio = c.d / lastD;
        if (dist < pr.gate && ratio > 0.5 && ratio < 1.8) pairs.push({ tr, j, dist });
      }
    }
    pairs.sort((a, b) => a.dist - b.dist);
    const usedC = new Set();
    const usedT = new Set();
    for (const { tr, j } of pairs) {
      if (usedC.has(j) || usedT.has(tr)) continue;
      usedC.add(j);
      usedT.add(tr);
      const c = cands[j];
      tr.points.push({ t, x: c.x, y: c.y, d: c.d });
      tr.missed = 0;
    }

    const finished = [];
    const keep = [];
    for (const tr of this.tracks) {
      if (!usedT.has(tr)) tr.missed++;
      const tooLong = t - tr.points[0].t > this.maxDuration;
      if (tr.missed > this.maxGap || (usedT.has(tr) && this._isStatic(tr) && tr.points.length > this.minPoints)) {
        finished.push(tr);
      } else if (!tooLong) {
        keep.push(tr);
      }
    }
    for (let j = 0; j < cands.length; j++) {
      if (usedC.has(j) || keep.length >= this.maxTracks) continue;
      const c = cands[j];
      keep.push({ id: this.nextId++, points: [{ t, x: c.x, y: c.y, d: c.d }], missed: 0 });
    }
    this.tracks = keep;

    let best = null;
    for (const tr of finished) {
      if (!this._isPitch(tr)) continue;
      if (!best || tr.points.length > best.points.length) best = tr;
    }
    if (best && t - this.lastPitchT > this.cooldown) {
      this.lastPitchT = t;
      return { id: best.id, points: best.points };
    }
    return null;
  }
}
