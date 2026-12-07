// 시뮬레이터로 AI 학습용 연습 데이터를 만든다 (폰에서 내보낸 ZIP과 같은 형식).
// 실제 경기 데이터가 쌓이기 전에 학습 과정을 시험하거나, 실제 데이터에 섞어 양을 늘리는 용도.
//
//   npm run sim-data -- [투구 수=200] [출력=sim-train.zip] [seed=1]
//
// 투구마다 fps(30/60/120), 카메라 흔들림(0~4px), 배경 잔무늬(0~60)를 무작위로 바꾼다.
// 정답: 실제 공의 화면 위치에 있는 후보 = 공(1), 나머지 = 잡음(0).
// 잡음 조각을 충분히 얻으려고, 검출기를 앱보다 민감하게 두고 잠깐 반짝이는 흰 점(햇빛 반사·먼지 등)을 섞는다.

import fs from 'node:fs';
import { Pipeline } from '../js/core/pipeline.js';
import { buildCalibration } from '../js/core/calibration.js';
import { buildPatches, PATCH, PATCH_CH } from '../js/core/patches.js';
import { buildZip } from '../js/core/zip.js';
import {
  createCamera, plateFrontCorners, generatePitch, truthJudge, staticScene, dynamicScene, GrayRenderer, mulberry32,
} from '../js/core/sim.js';

export function simPatchSets({ pitches = 200, seed = 1, zone = { bottom: 45, top: 105 } } = {}) {
  const camera = createCamera();
  const [a, b] = plateFrontCorners(camera);
  const cal = buildCalibration(a, b, camera.calibCamera(), { width: camera.width, height: camera.height });
  const scene = staticScene(camera);
  const rng = mulberry32(seed);
  const renderers = new Map();
  const out = [];
  for (let k = 0; k < pitches; k++) {
    const fps = [30, 60, 120][Math.floor(rng() * 3)];
    const shakePx = rng() < 0.4 ? 0 : rng() * 4;
    const texture = rng() < 0.3 ? 0 : Math.round(rng() * 6) * 10;
    const pitch = generatePitch(rng);
    const pipe = new Pipeline({ frameWidth: camera.width, frameHeight: camera.height, cal, zone, catchDepthM: 0.55 });
    const { roi } = pipe;
    // 앱보다 민감한 검출기: 헷갈리는 잡음 후보를 많이 모은다
    pipe.detector.threshold = 14;
    pipe.detector.noiseK = 3;
    pipe.detector.minBright = 0.3;
    const ballR = (camera.f * 0.0365) / 22;
    const key = texture;
    if (!renderers.has(key)) renderers.set(key, new GrayRenderer(scene, roi, { seed: seed + 11 + texture, texture }));
    const renderer = renderers.get(key);
    const phase = rng() * Math.PI * 2;
    const frames = [];
    const candsAt = new Map();
    const truthAt = new Map();
    for (let i = 0; ; i++) {
      const t = -0.5 + i / fps;
      if (t > pitch.tCatch + 0.2) break;
      const shift = shakePx ? { dx: shakePx * Math.sin(Math.PI * t + phase), dy: shakePx * Math.cos(Math.PI * 0.8 * t + phase * 1.3) } : null;
      const gray = new Uint8Array(roi.w * roi.h);
      const shapes = dynamicScene(camera, pitch, t, rng);
      // 방해물: 1~2프레임 반짝이는 점, 공 크기 비슷하게
      const nGlint = rng() < 0.6 ? 1 + Math.floor(rng() * 3) : 0;
      for (let g = 0; g < nGlint; g++) {
        const v = 120 + Math.floor(rng() * 135);
        shapes.push({ type: 'disc', cx: roi.x + rng() * roi.w, cy: roi.y + rng() * roi.h, r: ballR * (0.5 + rng() * 1.5), color: [v, v, v] });
      }
      renderer.frame(shapes, gray, rng, shift);
      const r = pipe.processGray(gray, t);
      frames.push({ t, data: gray });
      candsAt.set(t, r.rawCandidates.map((c) => ({ ...c, x: c.x - roi.x, y: c.y - roi.y })));
      if (t >= 0 && t < pitch.tCatch) {
        const c = camera.project(pitch.pos(t));
        truthAt.set(t, { x: c.u + (shift?.dx ?? 0) - roi.x, y: c.v + (shift?.dy ?? 0) - roi.y });
      }
    }
    const isBall = (t, c) => {
      const q = truthAt.get(t);
      return !!q && Math.hypot(c.x - q.x, c.y - q.y) < Math.max(1.5, 0.5 * c.d);
    };
    const p = buildPatches(frames, candsAt, isBall, { w: roi.w, h: roi.h, ox: roi.x, oy: roi.y, t0: -0.3, t1: pitch.tCatch + 0.15, maxNeg: 3 });
    out.push({ seq: k + 1, label: truthJudge(pitch, zone).call, fps, shakePx, texture, ...p });
  }
  return out;
}

if (process.argv[1]?.endsWith('sim-dataset.mjs')) {
  const n = +(process.argv[2] ?? 200);
  const file = process.argv[3] ?? 'sim-train.zip';
  const seed = +(process.argv[4] ?? 1);
  const t0 = Date.now();
  const sets = simPatchSets({ pitches: n, seed });
  const files = [
    { name: 'session.json', data: JSON.stringify({ kind: 'sim-dataset', startedAt: new Date().toISOString(), seed }) },
    { name: 'pitches.json', data: JSON.stringify(sets.map((s) => ({ seq: s.seq, label: s.label, fps: s.fps, shakePx: s.shakePx, texture: s.texture }))) },
  ];
  let pos = 0;
  let total = 0;
  for (const s of sets) {
    const nm = String(s.seq).padStart(4, '0');
    files.push({ name: `train/${nm}.json`, data: JSON.stringify({ seq: s.seq, patch: PATCH, channels: PATCH_CH, items: s.items }) });
    files.push({ name: `train/${nm}.bin`, data: s.data });
    total += s.items.length;
    pos += s.items.filter((i) => i.ball).length;
  }
  fs.writeFileSync(file, Buffer.concat(buildZip(files)));
  console.log(`${file}: 투구 ${n}개, 조각 ${total} (공 ${pos}, 잡음 ${total - pos}), ${((Date.now() - t0) / 1000).toFixed(0)}초`);
}
