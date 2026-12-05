import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCalibration, imageToPlane, planeToImage, planeToPhysical } from '../js/core/calibration.js';
import { polyfit, polyval, zoneMargin, judgePitch } from '../js/core/judge.js';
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
  assert.ok(zoneMargin(21.59 + 3.0, 70, zone) > 0); // 공 반지름 3.65 이내
  assert.ok(zoneMargin(21.59 + 4.0, 70, zone) < 0);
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

test('추적기: 제자리에서 깜빡이는 잡음은 크기가 줄어도 투구로 보지 않는다', () => {
  const tr = new PitchTracker();
  let got = null;
  // 실제 영상에서 나온 잡음 궤적: 한 번 움직인 뒤 같은 자리에 머물며 크기만 조금씩 변함
  const pts = [[384, 545, 3.5], [391, 541, 3.7], [391, 541, 3.7], [391, 541, 3.3], [391, 541, 3.3], [391, 541, 3.1]];
  pts.forEach(([x, y, d], i) => { got = tr.update(i / 24, [{ x, y, d }]) ?? got; });
  for (let i = 0; i < 6; i++) got = tr.update((pts.length + i) / 24, []) ?? got;
  assert.equal(got, null);
});
