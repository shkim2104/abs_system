// AI 학습·추론용 "후보 조각(patch)": 공 후보 주변을 잘라 24×24 두 장으로 만든다.
//   0번 채널: 지금 프레임 밝기
//   1번 채널: 직전 프레임과의 밝기 차이 (움직임) → 128 + 차이/2
// 앱(실시간 판별·데이터 수집)과 PC 학습 스크립트가 반드시 같은 함수를 써야 학습한 모델이 그대로 맞는다.

export const PATCH = 24;
export const PATCH_CH = 2;
export const PATCH_BYTES = PATCH * PATCH * PATCH_CH;

/** 후보 지름 d(픽셀)에 대해 잘라낼 정사각형 한 변 (공 주변 배경이 같이 보이도록 지름의 4배) */
export function patchSide(d) {
  return Math.min(64, Math.max(12, Math.round(4 * d)));
}

function sample(img, w, h, u, v) {
  // u, v: 픽셀 중심이 i+0.5 인 연속 좌표
  let x = u - 0.5;
  let y = v - 0.5;
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (x > w - 1) x = w - 1;
  if (y > h - 1) y = h - 1;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = x0 + 1 < w ? x0 + 1 : x0;
  const y1 = y0 + 1 < h ? y0 + 1 : y0;
  const fx = x - x0;
  const fy = y - y0;
  const a = img[y0 * w + x0] * (1 - fx) + img[y0 * w + x1] * fx;
  const b = img[y1 * w + x0] * (1 - fx) + img[y1 * w + x1] * fx;
  return a * (1 - fy) + b * fy;
}

/**
 * 후보 하나의 조각을 out[offset..offset+PATCH_BYTES) 에 쓴다.
 * @param {Uint8Array} gray 지금 프레임 (w×h)
 * @param {Uint8Array} prev 직전 프레임 (없으면 gray)
 * @param {number} x 후보 중심 (gray 좌표, 픽셀 중심 = i+0.5)
 */
export function extractPatch(gray, prev, w, h, x, y, d, out, offset = 0) {
  const s = patchSide(d);
  const step = s / PATCH;
  const ox = x - s / 2;
  const oy = y - s / 2;
  const n = PATCH * PATCH;
  for (let j = 0; j < PATCH; j++) {
    const v = oy + (j + 0.5) * step;
    for (let i = 0; i < PATCH; i++) {
      const u = ox + (i + 0.5) * step;
      const g = sample(gray, w, h, u, v);
      const p = sample(prev, w, h, u, v);
      const k = offset + j * PATCH + i;
      out[k] = Math.round(g);
      const dv = Math.round(128 + (g - p) / 2);
      out[k + n] = dv < 0 ? 0 : dv > 255 ? 255 : dv;
    }
  }
  return out;
}

/**
 * 저장된 조각(바이트) → 신경망 입력 (Float32, [채널][y][x]).
 * 밝기는 조각 평균을 빼서 노출(밝기) 차이에 덜 민감하게 한다.
 */
export function patchToInput(bytes, offset, out = new Float32Array(PATCH_BYTES), flip = false) {
  const n = PATCH * PATCH;
  let mean = 0;
  for (let k = 0; k < n; k++) mean += bytes[offset + k];
  mean /= n;
  for (let j = 0; j < PATCH; j++) {
    for (let i = 0; i < PATCH; i++) {
      const src = offset + j * PATCH + (flip ? PATCH - 1 - i : i);
      const dst = j * PATCH + i;
      out[dst] = (bytes[src] - mean) / 64;
      out[dst + n] = (bytes[src + n] - 128) / 32;
    }
  }
  return out;
}

/**
 * 투구 하나 구간의 후보들을 조각으로 만든다 (앱의 데이터 수집과 시뮬레이션 데이터 생성이 같이 쓴다).
 * @param {{t:number, data:Uint8Array}[]} frames 처리 영역 회색조 프레임 (시간순, 연속)
 * @param {Map<number, {x:number,y:number,d:number}[]>} candsAt 프레임 시각 → 그 프레임의 후보 (처리 영역 좌표)
 * @param {(t:number, c:any) => boolean} isBall 이 후보가 공인지 (앱: 궤적 위의 점, 시뮬레이션: 실제 공 위치)
 * @param {{w:number,h:number,t0:number,t1:number,maxNeg?:number, ox?:number, oy?:number}} o
 *        ox, oy: 기록용 원본 좌표 = 처리 영역 좌표 + (ox, oy)
 * @returns {{data:Uint8Array, items:{t:number,x:number,y:number,d:number,ball:0|1}[]}}
 */
export function buildPatches(frames, candsAt, isBall, o) {
  const maxNeg = o.maxNeg ?? 4;
  const picked = [];
  for (let k = 0; k < frames.length; k++) {
    const f = frames[k];
    if (f.t < o.t0 || f.t > o.t1) continue;
    const cands = candsAt.get(f.t) ?? [];
    const pos = [];
    const neg = [];
    for (const c of cands) (isBall(f.t, c) ? pos : neg).push(c);
    // 잡음은 프레임마다 몇 개만 (대비가 큰 것 = 헷갈리기 쉬운 것 우선)
    neg.sort((a, b) => (b.contrast ?? 0) - (a.contrast ?? 0));
    const prev = k > 0 ? frames[k - 1].data : f.data;
    for (const c of pos) picked.push({ f, prev, c, ball: 1 });
    for (const c of neg.slice(0, maxNeg)) picked.push({ f, prev, c, ball: 0 });
  }
  const data = new Uint8Array(picked.length * PATCH_BYTES);
  const items = picked.map((p, i) => {
    extractPatch(p.f.data, p.prev, o.w, o.h, p.c.x, p.c.y, p.c.d, data, i * PATCH_BYTES);
    return { t: p.f.t, x: round2(p.c.x + (o.ox ?? 0)), y: round2(p.c.y + (o.oy ?? 0)), d: round2(p.c.d), ball: p.ball };
  });
  return { data, items };
}

/**
 * 앱에서 투구가 잡혔을 때: 링버퍼 프레임 + 후보 기록 + 궤적 → 조각.
 * 궤적 위의 점 = 공(1), 나머지 후보 = 잡음(0).
 * @param {{frames:{t:number,data:Uint8Array}[], candLog:{t:number,cands:any[]}[], track:{t:number,x:number,y:number}[],
 *          roi:{x:number,y:number,w:number,h:number}, maxNeg?:number}} a  후보·궤적은 원본 영상 좌표 (maxNeg: 프레임당 잡음 수)
 */
export function patchesForPitch({ frames, candLog, track, roi, maxNeg }) {
  if (!track?.length || !frames?.length) return null;
  const candsAt = new Map(candLog.map((e) => [e.t, e.cands.map((c) => ({ ...c, x: c.x - roi.x, y: c.y - roi.y }))]));
  const onTrack = new Map(track.map((q) => [q.t, q]));
  const isBall = (t, c) => {
    const q = onTrack.get(t);
    return !!q && Math.abs(c.x + roi.x - q.x) < 0.5 && Math.abs(c.y + roi.y - q.y) < 0.5;
  };
  const out = buildPatches(frames, candsAt, isBall, {
    w: roi.w, h: roi.h, ox: roi.x, oy: roi.y, maxNeg,
    t0: track[0].t - 0.12, t1: track[track.length - 1].t + 0.1,
  });
  return out.items.length ? out : null;
}

const round2 = (v) => Math.round(v * 100) / 100;
