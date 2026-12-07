import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCalibration, imageToPlane, planeToImage, planeToPhysical } from '../js/core/calibration.js';
import { polyfit, polyval, zoneMargin, judgePitch, poleSpeed } from '../js/core/judge.js';
import { PitchTracker } from '../js/core/tracker.js';
import { evaluate } from '../scripts/sim-eval.mjs';

const cam = { distanceM: 22, heightM: 1.5, offsetM: 1 };

test('보정: 화면 ↔ 플레이트 평면 변환이 서로 역변환이다', () => {
  const cal = buildCalibration({ x: 1010, y: 700 }, { x: 930, y: 703 }, cam, { width: 1920, height: 1080 });
  assert.ok(Math.abs(cal.pxPerCm - Math.hypot(80, 3) / 43.18) < 1e-9);
  const L = imageToPlane(cal, cal.L.x, cal.L.y);
  assert.ok(Math.abs(L.X + 21.59) < 1e-6 && Math.abs(L.Y) < 1e-6);
  for (const [X, Y] of [[0, 0], [30, 100], [-50, 80]]) {
    const p = planeToImage(cal, X, Y);
    const q = imageToPlane(cal, p.x, p.y);
    assert.ok(Math.abs(q.X - X) < 1e-9 && Math.abs(q.Y - Y) < 1e-9);
  }
});

test('보정: 플레이트 뒤쪽 공은 카메라 시선을 따라 보정된다', () => {
  const cal = buildCalibration({ x: 0, y: 0 }, { x: 100, y: 0 }, cam, { width: 1920, height: 1080 });
  assert.deepEqual(planeToPhysical(cal, { X: 0, Y: 70 }, 0), { X: 0, Y: 70 });
  const p = planeToPhysical(cal, { X: 0, Y: 70 }, 0.44);
  assert.ok(p.X < 0 && p.Y < 70); // 카메라(오른쪽 위)에서 멀어지는 방향
});

test('다항식 맞춤', () => {
  const xs = [0, 1, 2, 3, 4];
  const c = polyfit(xs, xs.map((x) => 2 - 3 * x + 0.5 * x * x), 2);
  assert.ok(Math.abs(polyval(c, 2.5) - (2 - 7.5 + 3.125)) < 1e-9);
});

test('존 여유: 공 일부만 걸쳐도 스트라이크', () => {
  const zone = { bottom: 45, top: 105 };
  assert.ok(zoneMargin(0, 70, zone) > 0);
  // 존 폭 = 플레이트 + 좌우 2cm (KBO ABS), 공 반지름 3.65 이내면 걸침
  assert.ok(zoneMargin(21.59 + 2 + 3.0, 70, zone) > 0);
  assert.ok(zoneMargin(21.59 + 2 + 4.0, 70, zone) < 0);
  assert.ok(zoneMargin(0, 45 - 3.0, zone) > 0);
  assert.ok(zoneMargin(0, 105 + 4.0, zone) < 0);
});

test('추적기: 정지한 물체는 투구로 보고하지 않는다', () => {
  const tr = new PitchTracker();
  let got = null;
  for (let i = 0; i < 60; i++) got = tr.update(i / 60, i < 40 ? [{ x: 100, y: 100, d: 12 }] : []) ?? got;
  assert.equal(got, null);
});

test('판정: 점이 너무 적으면 판정하지 않는다', () => {
  const cal = buildCalibration({ x: 0, y: 0 }, { x: 100, y: 0 }, cam, { width: 1920, height: 1080 });
  assert.equal(judgePitch([{ t: 0, x: 0, y: 0, d: 10 }], cal, { bottom: 45, top: 105 }), null);
});

test('시뮬레이션 120fps: 모든 투구 검출, 명확한 공은 98% 이상 정확', () => {
  const s = evaluate({ pitches: 40, fps: 120, seed: 11 });
  assert.equal(s.detected, s.total);
  assert.ok(s.clearCorrect / s.clear >= 0.98, JSON.stringify(s.errors));
});

test('시뮬레이션 60fps: 모든 투구 검출, 명확한 공은 95% 이상 정확', () => {
  const s = evaluate({ pitches: 40, fps: 60, seed: 12 });
  assert.equal(s.detected, s.total);
  assert.ok(s.clearCorrect / s.clear >= 0.95, JSON.stringify(s.errors));
});

test('시뮬레이션: 카메라가 흔들리고 배경이 잔무늬(나뭇잎)여도 잡음을 공으로 착각하지 않는다', () => {
  const s = evaluate({ pitches: 30, fps: 30, seed: 13, shakePx: 4, texture: 50 });
  assert.ok(s.detected >= s.total - 1);
  assert.ok(s.clearCorrect / s.clear >= 0.95, JSON.stringify(s.errors));
  const rms = (a) => Math.sqrt(a.reduce((x, v) => x + v * v, 0) / a.length);
  assert.ok(rms(s.posErrX) < 5 && rms(s.posErrY) < 8, `위치 오차 ${rms(s.posErrX)}, ${rms(s.posErrY)}`);
});

test('판정: 공이 포수까지 오지 않고 날아오는 중에 끊기면 판정하지 않는다', () => {
  const cal = buildCalibration({ x: 900, y: 700 }, { x: 1000, y: 700 }, cam, { width: 1920, height: 1080 });
  const dPlate = 7.3 * cal.pxPerCm; // 약 17px
  const mk = (dEnd) => Array.from({ length: 8 }, (_, i) => ({
    t: i / 60, x: 950, y: 560 + i * 12, d: dEnd * (1 + (7 - i) * 0.06),
  }));
  assert.equal(judgePitch(mk(2.5 * dPlate), cal, { bottom: 45, top: 105 }), null);
  assert.notEqual(judgePitch(mk(1.0 * dPlate), cal, { bottom: 45, top: 105 }), null);
});

test('검출기: 흰 공(배경보다 밝음)만 후보로 잡고, 어두운 물체는 무시한다', async () => {
  const { BallDetector } = await import('../js/core/detector.js');
  const w = 80;
  const h = 80;
  const frame = (val) => {
    const g = new Uint8Array(w * h).fill(100);
    if (val != null) for (let y = 36; y < 44; y++) for (let x = 36; x < 44; x++) g[y * w + x] = val;
    return g;
  };
  const run = (val) => {
    const det = new BallDetector(w, h, { minD: 3, maxD: 20 });
    for (let i = 0; i < 6; i++) det.process(frame(null));
    return det.process(frame(val));
  };
  assert.equal(run(230).length, 1);
  assert.equal(run(20).length, 0);
});

test('추적기: 포구 뒤 미트 속 공(반대로 튀고 커진 점)을 궤적 끝에 붙이지 않는다', () => {
  // sample1.mp4 실제 기록: 2.00초에 공이 도착한 뒤 2.04~2.17초 미트 속 공이 붙어 위치가 1m 넘게 틀어졌던 경우
  const ball = [[1.67, 348, 535, 11], [1.71, 363, 542, 9.7], [1.75, 373, 548, 8.55], [1.79, 381, 554, 6.74],
    [1.83, 393, 565, 5.07], [1.88, 397, 570, 4.71], [2.0, 409, 590, 3]];
  const mitt = [2.04, 2.08, 2.13, 2.17, 2.21, 2.25, 2.29].map((t) => [t, 398, 584, 5]);
  const tr = new PitchTracker();
  let got = null;
  for (const [t, x, y, d] of [...ball, ...mitt]) got = tr.update(t, [{ x, y, d }]) ?? got;
  for (let i = 1; i < 10; i++) got = tr.update(2.29 + i / 24, []) ?? got;
  assert.ok(got);
  assert.equal(got.points.at(-1).t, 2.0);
});

test('판정: 미트에 잡혀 멈춘 공이 보이면 포구 시점으로 판정한다 (먼 곳으로 늘려 계산하지 않음)', () => {
  // sample1.mp4를 앱에서 돌린 실제 기록. 예전에는 크기 추정으로 0.14초 뒤까지 늘려 계산해 X가 50cm로 튀었다.
  const cal = buildCalibration({ x: 391.75, y: 652.14 }, { x: 410.85, y: 652.14 }, { distanceM: 18, heightM: 1.5, offsetM: 0 },
    { width: 720, height: 1280 });
  const track = [[1.67, 348, 535, 10.82], [1.71, 363, 542, 9.68], [1.75, 373, 548, 8.58], [1.79, 381, 554, 6.81],
    [1.83, 393, 565, 5.19], [1.88, 398, 570, 4.67], [1.92, 400, 575, 4.47], [2.0, 400, 604, 4.33], [2.04, 400, 603, 3.96],
    [2.08, 400, 603, 4.4], [2.13, 400, 603, 4.05]].map(([t, x, y, d]) => ({ t, x, y, d }));
  const p = judgePitch(track, cal, { bottom: 45, top: 105 });
  assert.equal(p.method, 'catch');
  const end = imageToPlane(cal, 400, 604);
  assert.ok(Math.abs(p.best.P0.X - end.X) < 10, `X ${p.best.P0.X} vs ${end.X}`);
  assert.equal(p.tCatch, 2.0);
});

test('추적기: 제자리에서 깜빡이는 잡음은 크기가 줄어도 투구로 보지 않는다', () => {
  const tr = new PitchTracker();
  let got = null;
  // 실제 영상에서 나온 잡음 궤적: 한 번 움직인 뒤 같은 자리에 머물며 크기만 조금씩 변함
  const pts = [[384, 545, 3.5], [391, 541, 3.7], [391, 541, 3.7], [391, 541, 3.3], [391, 541, 3.3], [391, 541, 3.1]];
  pts.forEach(([x, y, d], i) => { got = tr.update(i / 24, [{ x, y, d }]) ?? got; });
  for (let i = 0; i < 6; i++) got = tr.update((pts.length + i) / 24, []) ?? got;
  assert.equal(got, null);
});

test('투구 판별: 크기가 그대로인 움직임·꺾이는 경로는 투구가 아니다', async () => {
  const { pitchShapeReject } = await import('../js/core/judge.js');
  const line = (n, f) => Array.from({ length: n }, (_, i) => ({ t: i / 60, ...f(i) }));
  // 옆으로 걷는 흰 물체: 크기 그대로
  assert.equal(pitchShapeReject(line(12, (i) => ({ x: 100 + 6 * i, y: 300, d: 12 })), 0.5)?.reason, 'depth');
  // 흔드는 물체: 크기는 줄어도 경로가 왔다 갔다
  assert.equal(pitchShapeReject(line(16, (i) => ({ x: 300 + 40 * Math.sin(i), y: 300, d: 14 - 0.4 * i })), 20)?.reason, 'path');
  // 투구: 작아지며 곧게
  assert.equal(pitchShapeReject(line(12, (i) => ({ x: 300 + 2 * i, y: 200 + 8 * i, d: 24 - i })), 30), null);
});

test('시뮬레이션: 투구가 아닌 흰 물체의 움직임(위로 던진 공, 흔들기, 걷기, 반짝임, 송구)에는 판정을 내지 않는다', async () => {
  const { falseAlarms } = await import('../scripts/sim-false.mjs');
  const r = falseAlarms({ trials: 6, fps: 30, seed: 31 });
  const calls = Object.entries(r).filter(([, v]) => v.calls).map(([k, v]) => `${k} ${v.calls}/${v.trials}`);
  assert.deepEqual(calls, []);
});

test('시뮬레이션: 느린 공(55~75km/h)도 빠짐없이 판정한다', () => {
  const s = evaluate({ pitches: 20, fps: 30, seed: 32, speedKmh: [55, 75] });
  assert.equal(s.detected, s.total);
});

test('구속: 화면 위치만으로 구속을 구한다 (공 크기·첫 점 시각과 무관)', () => {
  // 카메라(높이 1.5m, 옆 1m)에서 22m 앞 플레이트로 곧게 날아가는 공을 핀홀 카메라로 찍는다
  const f = 1500;
  for (const [kmh, delay, fps] of [[90, 0, 30], [130, 0.12, 60], [110, 0.05, 24]]) {
    const v = kmh / 3.6;
    const rel = { x: -1.2, y: 0.3, z: 22 - 16.84 }; // 카메라 기준, z = 카메라에서 앞으로
    const tc = (22.55 - rel.z) / v;
    const pts = [];
    for (let t = delay; t < tc; t += 1 / fps) { // 마지막 점 = 포구 직전 프레임
      const z = rel.z + v * t;
      const x = rel.x + 0.4 * t;
      const y = rel.y - 1.2 * t - 4.9 * t * t;
      pts.push({ t, x: 960 + (f * x) / z, y: 540 - (f * y) / z, d: (f * 0.073) / z });
    }
    const last = pts[pts.length - 1].t;
    const got = poleSpeed(pts, { tc: last + 0.5 / fps, Dp: 22, catchDepth: 0.55 }) * 3.6;
    assert.ok(Math.abs(got - kmh) < 0.05 * kmh, `${kmh}km/h → ${got}`);
  }
  // 너무 짧게 보인 궤적은 구속을 내지 않는다
  const short = Array.from({ length: 4 }, (_, i) => ({ t: i / 30, x: 900 + i, y: 500 + i, d: 8 }));
  assert.equal(poleSpeed(short, { tc: 0.15, Dp: 22, catchDepth: 0.55 }), null);
});
