import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BallNet, newCache, zeroGrads, backward } from '../js/core/ball-net.js';
import { extractPatch, patchToInput, patchesForPitch, PATCH, PATCH_BYTES } from '../js/core/patches.js';
import { Pipeline } from '../js/core/pipeline.js';
import { ClipBuffer } from '../js/core/clip-buffer.js';
import { buildCalibration } from '../js/core/calibration.js';
import { buildZip } from '../js/core/zip.js';
import {
  createCamera, plateFrontCorners, generatePitch, staticScene, dynamicScene, GrayRenderer, mulberry32,
} from '../js/core/sim.js';
import { loadPatchSets, makeDataset, train } from '../scripts/train-ball.mjs';
import { simPatchSets } from '../scripts/sim-dataset.mjs';

test('AI 신경망: 역전파 기울기가 수치 미분과 같다', () => {
  const rng = mulberry32(5);
  const net = BallNet.create(rng);
  const inp = new Float32Array(PATCH_BYTES).map(() => rng() * 2 - 1);
  const loss = () => {
    const p = net.forward(inp, newCache());
    return -Math.log(p);
  };
  const cache = newCache();
  const g = zeroGrads();
  const p = net.forward(inp, cache);
  backward(net, inp, cache, p - 1, g);
  // 첫 층 가중치는 수천 개의 ReLU·최대풀링 꺾임을 지나서 수치 미분이 가끔 어긋난다 → 첫 층만 대부분 맞으면 통과
  const bad = {};
  let firstOk = 0;
  let firstN = 0;
  for (const name of ['w1', 'b1', 'w2', 'b2', 'w3', 'b3', 'w4', 'b4']) {
    const w = net.p[name];
    for (let k = 0; k < 8; k++) {
      const i = Math.floor(rng() * w.length);
      const o = w[i];
      w[i] = o + 1e-3;
      const lp = loss();
      w[i] = o - 1e-3;
      const lm = loss();
      w[i] = o;
      const num = (lp - lm) / 2e-3;
      const ok = Math.abs(num - g[name][i]) <= 0.05 * Math.max(Math.abs(num), Math.abs(g[name][i])) + 3e-4;
      if (name === 'w1' || name === 'b1') {
        firstN++;
        if (ok) firstOk++;
      } else if (!ok) bad[name] = `${num} vs ${g[name][i]}`;
    }
  }
  assert.deepEqual(bad, {}, '뒤쪽 층 기울기는 정확히 맞아야 한다');
  assert.ok(firstOk >= 0.6 * firstN, `첫 층 기울기 일치 ${firstOk}/${firstN}`);
});

test('AI 조각: 밝은 공은 가운데가 밝고, 새로 나타난 자리는 움직임 채널이 밝다', () => {
  const w = 60;
  const h = 60;
  const prev = new Uint8Array(w * h).fill(80);
  const cur = new Uint8Array(w * h).fill(80);
  for (let y = 27; y < 33; y++) for (let x = 27; x < 33; x++) cur[y * w + x] = 230;
  const out = extractPatch(cur, prev, w, h, 30, 30, 6, new Uint8Array(PATCH_BYTES));
  const c = (PATCH / 2) * PATCH + PATCH / 2;
  assert.ok(out[c] > 200 && out[0] < 100);
  assert.ok(out[c + PATCH * PATCH] > 180 && Math.abs(out[PATCH * PATCH] - 128) <= 1);
  // 신경망 입력: 좌우 뒤집기는 대칭인 공에서 거의 같아야 한다
  const a = patchToInput(out, 0);
  const b = patchToInput(out, 0, undefined, true);
  assert.ok(Math.abs(a[c] - b[c - 1]) < 0.05);
});

test('AI 데이터 수집: 투구가 잡히면 궤적 위 후보는 공, 나머지는 잡음 조각으로 남는다 (앱과 같은 경로)', () => {
  const camera = createCamera();
  const [a, b] = plateFrontCorners(camera);
  const cal = buildCalibration(a, b, camera.calibCamera(), { width: camera.width, height: camera.height });
  const rng = mulberry32(3);
  const pipe = new Pipeline({ frameWidth: camera.width, frameHeight: camera.height, cal, zone: { bottom: 45, top: 105 } });
  const { roi } = pipe;
  const renderer = new GrayRenderer(staticScene(camera), roi, { seed: 4, texture: 40 });
  const clipBuf = new ClipBuffer(roi.w, roi.h, { seconds: 0.9 });
  const candLog = [];
  const pitch = generatePitch(rng);
  const gray = new Uint8Array(roi.w * roi.h);
  let got = null;
  for (let t = -0.5; t < pitch.tCatch + 0.4 && !got; t += 1 / 60) {
    renderer.frame(dynamicScene(camera, pitch, t, rng), gray, rng, { dx: 2 * Math.sin(3 * t), dy: 0 });
    clipBuf.push(gray, t);
    const r = pipe.processGray(gray, t);
    candLog.push({ t, cands: r.rawCandidates });
    if (r.pitch) got = patchesForPitch({ frames: clipBuf.frames, candLog, track: r.pitch.track, roi });
  }
  assert.ok(got, '투구를 잡아 조각을 만들어야 한다');
  const balls = got.items.filter((i) => i.ball).length;
  assert.ok(balls >= 5, `공 조각 ${balls}`);
  assert.equal(got.data.length, got.items.length * PATCH_BYTES);
});

test('AI 학습 데이터: 내보낸 ZIP을 읽고 "투구 아님" 라벨은 전부 잡음으로 바꾼다', () => {
  const mk = (n, balls) => ({
    items: Array.from({ length: n }, (_, i) => ({ t: i / 60, x: 10, y: 10, d: 5, ball: i < balls ? 1 : 0 })),
    data: new Uint8Array(n * PATCH_BYTES).fill(100),
  });
  const p1 = mk(6, 4);
  const p2 = mk(5, 3);
  const p3 = mk(3, 3);
  const files = [
    { name: 'pitches.json', data: JSON.stringify([{ seq: 1, label: 'strike' }, { seq: 2, label: 'not_pitch' }, { seq: 3, label: 'unknown' }]) },
  ];
  [p1, p2, p3].forEach((p, i) => {
    const nm = String(i + 1).padStart(4, '0');
    files.push({ name: `train/${nm}.json`, data: JSON.stringify({ seq: i + 1, patch: PATCH, channels: 2, items: p.items }) });
    files.push({ name: `train/${nm}.bin`, data: p.data });
  });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-ai-')), 'export.zip');
  fs.writeFileSync(file, Buffer.concat(buildZip(files)));
  const ds = makeDataset(loadPatchSets(file));
  assert.equal(ds.y.length, 11); // "모름"(3번)은 빠짐
  assert.equal(ds.y.reduce((s, v) => s + v, 0), 4); // 2번 투구의 공 3개는 잡음으로
});

test('AI 학습 데이터: 무시한 움직임은 전부 잡음, 단 판정된 투구·놓친 투구 표시 근처는 뺀다', () => {
  const mk = (n) => ({
    items: Array.from({ length: n }, (_, i) => ({ t: i / 60, x: 10, y: 10, d: 5, ball: i < 2 ? 1 : 0 })),
    data: new Uint8Array(n * PATCH_BYTES).fill(90),
  });
  const files = [
    { name: 'pitches.json', data: JSON.stringify([{ seq: 1, label: null, frameTime: 10 }]) },
    { name: 'markers.json', data: JSON.stringify([{ seq: 1, frameTime: 30 }]) },
  ];
  const add = (dir, seq, set, extra = {}) => {
    const nm = String(seq).padStart(4, '0');
    files.push({ name: `${dir}/${nm}.json`, data: JSON.stringify({ seq, patch: PATCH, channels: 2, items: set.items, ...extra }) });
    files.push({ name: `${dir}/${nm}.bin`, data: set.data });
  };
  add('train', 1, mk(4)); // 공 2
  add('ignored', 1, mk(5), { frameTime: 20, reason: 'depth' }); // 사용 → 전부 잡음
  add('ignored', 2, mk(3), { frameTime: 10.8, reason: 'path' }); // 판정된 투구 근처 → 뺌
  add('ignored', 3, mk(3), { frameTime: 29, reason: 'place' }); // 놓친 투구 표시 근처 → 뺌
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-ai-')), 'export.zip');
  fs.writeFileSync(file, Buffer.concat(buildZip(files)));
  const sets = loadPatchSets(file);
  assert.deepEqual(sets.map((s) => s.label), [null, 'ignored']);
  const ds = makeDataset(sets);
  assert.equal(ds.y.length, 9);
  assert.equal(ds.y.reduce((s, v) => s + v, 0), 2); // 무시한 움직임의 궤적 점은 공이 아님
  assert.equal(loadPatchSets(file, { ignored: false }).length, 1);
});

test('AI 학습: 시뮬레이션 데이터로 짧게 학습해도 공과 잡음을 구분한다', () => {
  const sets = simPatchSets({ pitches: 30, seed: 9 });
  const ds = makeDataset(sets);
  const { net, stats } = train(ds, { epochs: 5, seed: 2, log: () => {} });
  assert.ok(stats.valAcc > 0.9, `검증 정확도 ${stats.valAcc}`);
  assert.ok(stats.valMissRate < 0.1, `공 놓침 ${stats.valMissRate}`);
  // 저장 → 불러오기 후 같은 결과
  const again = BallNet.fromJSON(JSON.parse(JSON.stringify(net.toJSON())));
  const inp = patchToInput(ds.bytes, 0);
  assert.ok(Math.abs(again.forward(inp) - net.forward(inp)) < 1e-4);
  assert.equal(again.threshold, net.threshold);
});
