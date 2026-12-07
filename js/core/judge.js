// 궤적 → 스트라이크/볼 판정
//
// 1) 공이 플레이트를 지나는 시점 찾기
//    - 기본: 궤적이 끝난 시점 = 포수 미트에 들어간 시점. 포구 위치(플레이트 앞면에서 catchDepthM 뒤)와
//      속도로 거슬러 올라가 플레이트 앞면·뒷면 통과 시각을 구한다.
//    - 공 크기(멀어질수록 작아짐)로 거리를 추정해, 궤적이 플레이트보다 한참 앞에서 끊겼으면 그 추정으로 대신한다.
// 2) 통과 구간(플레이트 앞면~뒷면)의 공 위치를 궤적 곡선 맞춤으로 구하고
// 3) 공의 일부라도 존에 걸치면 스트라이크.

import { BALL_DIAMETER_CM, BALL_RADIUS_CM, PLATE_HALF_CM, PLATE_DEPTH_CM } from './constants.js';
import { imageToPlane, planeToPhysical } from './calibration.js';

const DEFAULT_SPEED_MS = 33; // 약 120km/h

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** 가중 다항식 맞춤 (차수 ≤ 2). 반환: 계수 [c0, c1, c2] */
export function polyfit(xs, ys, deg, ws) {
  const m = deg + 1;
  const A = Array.from({ length: m }, () => new Array(m).fill(0));
  const b = new Array(m).fill(0);
  for (let i = 0; i < xs.length; i++) {
    const w = ws ? ws[i] : 1;
    const pw = [1, xs[i], xs[i] * xs[i]];
    for (let r = 0; r < m; r++) {
      b[r] += w * pw[r] * ys[i];
      for (let c = 0; c < m; c++) A[r][c] += w * pw[r] * pw[c];
    }
  }
  // 가우스 소거
  for (let col = 0; col < m; col++) {
    let piv = col;
    for (let r = col + 1; r < m; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    [A[col], A[piv]] = [A[piv], A[col]];
    [b[col], b[piv]] = [b[piv], b[col]];
    if (Math.abs(A[col][col]) < 1e-12) return null;
    for (let r = 0; r < m; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      for (let c = col; c < m; c++) A[r][c] -= f * A[col][c];
      b[r] -= f * b[col];
    }
  }
  const coef = b.map((v, i) => v / A[i][i]);
  while (coef.length < 3) coef.push(0);
  return coef;
}

export function polyval(c, x) {
  return c[0] + c[1] * x + c[2] * x * x;
}

/** 공 중심이 (X,Y)일 때 존과의 여유 (cm). 양수 = 공 일부가 존에 걸침 */
export function zoneMargin(X, Y, zone) {
  return Math.min(
    PLATE_HALF_CM + BALL_RADIUS_CM - Math.abs(X),
    Y - (zone.bottom - BALL_RADIUS_CM),
    zone.top + BALL_RADIUS_CM - Y,
  );
}

/** 맨 끝의 정지한 점(미트 안의 공)은 제거한다. 남은 마지막 점 = 공이 미트에 들어간 순간. */
function trimStaticTail(pts) {
  const out = [...pts];
  let trimmed = 0;
  while (out.length > 4) {
    const a = out[out.length - 2];
    const b = out[out.length - 1];
    // 작은 공은 제자리에서도 1픽셀 정도 흔들려 보인다
    if (Math.hypot(b.x - a.x, b.y - a.y) < Math.max(1.2, 0.15 * b.d)) {
      out.pop();
      trimmed++;
    } else break;
  }
  return { pts: out, trimmed };
}

/** 투구가 아니라고 본 이유 (화면 표시용) */
export const REJECT_TEXT = {
  depth: '멀어지지 않음 (크기 변화 없음)',
  path: '경로가 꺾이거나 흔들림',
  place: '스트라이크 존에서 너무 멂',
  end: '포수까지 오지 않음',
};

/**
 * 투구다운 움직임인지 본다. 투수 뒤 카메라에서 공은
 *  - 빠르게 멀어진다: 화면 크기가 눈에 띄게 작아지고, 크기로 잰 거리가 초속 수십 m로 늘어난다
 *  - 거의 곧게 날아간다: 경로가 꺾이거나 되돌아오지 않는다
 * 옆으로 걷는 사람, 위로 던진 공, 손으로 흔드는 흰 물체, 반짝이는 잎은 크기가 거의 그대로이거나 경로가 흔들린다.
 * @param pts 정지 꼬리를 뺀 궤적 (시간순)
 * @param {number} vDepth 크기로 잰 멀어지는 속도 (m/s)
 * @returns {null | {reason:string, shrink:number, straight:number, turn:number}} 투구가 아니면 이유
 */
export function pitchShapeReject(pts, vDepth, cfg = {}) {
  const n = pts.length;
  const head = median(pts.slice(0, 3).map((p) => p.d));
  const tail = median(pts.slice(-3).map((p) => p.d));
  const shrink = head / tail;
  let path = 0;
  for (let i = 1; i < n; i++) path += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  const straight = path > 0 ? Math.hypot(pts[n - 1].x - pts[0].x, pts[n - 1].y - pts[0].y) / path : 0;
  let turns = 0;
  let steps = 0;
  for (let i = 2; i < n; i++) {
    const ax = pts[i - 1].x - pts[i - 2].x;
    const ay = pts[i - 1].y - pts[i - 2].y;
    const bx = pts[i].x - pts[i - 1].x;
    const by = pts[i].y - pts[i - 1].y;
    const la = Math.hypot(ax, ay);
    const lb = Math.hypot(bx, by);
    if (la < 1 || lb < 1) continue; // 1픽셀 미만 움직임은 방향을 믿을 수 없다
    steps++;
    if ((ax * bx + ay * by) / (la * lb) < 0.5) turns++; // 60° 넘게 꺾임
  }
  const turn = steps ? turns / steps : 0;
  const info = { shrink, straight, turn, vDepth };
  if (!(vDepth >= (cfg.minDepthSpeed ?? 9)) || shrink < (cfg.minShrink ?? 1.1)) return { reason: 'depth', ...info };
  if (straight < (cfg.minStraight ?? 0.75) || turn > (cfg.maxTurn ?? 0.25)) return { reason: 'path', ...info };
  return null;
}

/**
 * @param {{t:number,x:number,y:number,d:number}[]} points 화면 픽셀 궤적
 * @param {*} cal buildCalibration 결과
 * @param {{bottom:number, top:number}} zone 존 높이 (cm, 지면 기준)
 * @param {{catchDepthM?:number, boundaryCm?:number, shapeCheck?:boolean, requireCatch?:boolean,
 *          onReject?:(r:{reason:string})=>void}} cfg
 *   shapeCheck: 투구다운 움직임인지 검사 (기본 켬). onReject: 투구가 아니라고 본 이유를 받는다.
 */
export function judgePitch(points, cal, zone, cfg = {}) {
  if (!cal || !points || points.length < 4) return null;
  const { pts, trimmed } = trimStaticTail([...points].sort((a, b) => a.t - b.t));
  // 궤적 끝에서 공이 멈춰 보였다 = 미트에 잡힌 것이 화면에 보였다. 이때는 크기 추정보다 포구 시점을 믿는다.
  const caughtSeen = trimmed >= 2;
  const n = pts.length;
  const Dp = cal.camera.distanceM;
  const catchDepth = cfg.catchDepthM ?? 0.55;
  const boundaryCm = cfg.boundaryCm ?? 2.5;
  const dPlate = BALL_DIAMETER_CM * cal.pxPerCm;

  const t0 = pts[0].t;
  const ts = pts.map((p) => p.t - t0);
  const dts = [];
  for (let i = 1; i < n; i++) dts.push(ts[i] - ts[i - 1]);
  const frameDt = median(dts);

  // 공 크기 → 카메라 거리 (m). 가까운(큰) 공일수록 상대 오차가 작으므로 가중치를 크게 준다.
  const Ds = pts.map((p) => (Dp * dPlate) / p.d);
  let ws = pts.map((p) => (p.d / dPlate) ** 4);
  let fitD = polyfit(ts, Ds, 1, ws);
  if (fitD) {
    const res = Ds.map((D, i) => Math.abs(D - polyval(fitD, ts[i])));
    const mad = median(res);
    ws = ws.map((w, i) => (res[i] > 3 * mad + 0.5 ? 0 : w));
    fitD = polyfit(ts, Ds, 1, ws) ?? fitD;
  }
  const vSize = fitD ? fitD[1] : NaN;
  const speedValid = vSize > 15 && vSize < 50;
  const v = speedValid ? vSize : DEFAULT_SPEED_MS;

  // 포구 시점에만 판정: 공이 플레이트(포수) 근처까지 와서 사라진 궤적만 판정한다.
  // 끝 무렵 공이 플레이트에서 보일 크기보다 한참 크면 아직 날아오는 중에 끊긴 것(또는 공이 아닌 것)이다.
  const dEnd = median(pts.slice(-3).map((p) => p.d));
  const reject = (r) => {
    cfg.onReject?.(r);
    return null;
  };
  if (cfg.requireCatch !== false && !caughtSeen && dEnd > (cfg.maxEndSizeRatio ?? 1.5) * dPlate) return reject({ reason: 'end', dEnd: dEnd / dPlate });
  if (cfg.shapeCheck !== false) {
    const bad = pitchShapeReject(pts, vSize, cfg);
    if (bad) return reject(bad);
  }

  const tEnd = ts[n - 1];
  let tFront;
  let method;
  const DendSize = fitD ? polyval(fitD, tEnd) : NaN;
  if (speedValid && DendSize < Dp - 2.5 && !caughtSeen) {
    // 궤적이 플레이트 한참 앞에서 끊김 (가려짐 등) → 크기 기반 거리로 통과 시점 추정
    tFront = (Dp - fitD[0]) / fitD[1];
    method = 'size';
  } else {
    tFront = tEnd + 0.5 * frameDt - catchDepth / v;
    method = 'catch';
  }
  const tBack = tFront + PLATE_DEPTH_CM / 100 / v;

  // 통과 구간 주변 점으로 화면 궤적 맞춤 (플레이트 평면 좌표)
  const plane = pts.map((p) => imageToPlane(cal, p.x, p.y));
  let idx = [];
  for (let i = 0; i < n; i++) if (ts[i] >= tFront - 0.15) idx.push(i);
  const minPts = Math.min(6, n);
  if (idx.length < minPts) idx = Array.from({ length: minPts }, (_, k) => n - minPts + k);
  const wt = idx.map((i) => ts[i]);
  // 마지막 점보다 한참 뒤로 늘려 계산해야 하면(공이 일찍 가려짐) 2차 곡선은 크게 튈 수 있으므로 직선으로 늘린다.
  const extrapolating = tBack > tEnd + 1.5 * frameDt;
  const deg = idx.length >= 6 && !extrapolating ? 2 : 1;
  const fx = polyfit(wt, idx.map((i) => plane[i].X), deg);
  const fy = polyfit(wt, idx.map((i) => plane[i].Y), deg);
  if (!fx || !fy) return null;

  const samples = [];
  const K = 6;
  for (let k = 0; k <= K; k++) {
    const tk = tFront + ((tBack - tFront) * k) / K;
    const depth = ((PLATE_DEPTH_CM / 100) * k) / K;
    const P0 = { X: polyval(fx, tk), Y: polyval(fy, tk) };
    const P = planeToPhysical(cal, P0, depth);
    samples.push({ t: tk + t0, depthM: depth, P0, X: P.X, Y: P.Y, margin: zoneMargin(P.X, P.Y, zone) });
  }
  const best = samples.reduce((a, b) => (b.margin > a.margin ? b : a));
  const mid = samples[K >> 1];

  // 존과 동떨어진 결과는 투구가 아닌 것으로 본다 (다른 물체의 움직임 등). 폭투도 대부분 이 안에 든다.
  if (Math.abs(mid.X) > 120 || mid.Y < -40 || mid.Y > 220) return reject({ reason: 'place', X: mid.X, Y: mid.Y });

  return {
    call: best.margin >= 0 ? 'strike' : 'ball',
    boundary: Math.abs(best.margin) < boundaryCm,
    marginCm: best.margin,
    X: mid.X,
    Y: mid.Y,
    front: samples[0],
    best,
    samples,
    method,
    speedKmh: speedValid ? vSize * 3.6 : null,
    tFront: tFront + t0,
    tCatch: pts[n - 1].t,
    nPoints: n,
  };
}
