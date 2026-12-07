// 가상 투구로 판정 정확도를 잰다.
//   node scripts/sim-eval.mjs [투구 수] [fps] [seed] [흔들림px] [배경무늬] [AI 모델 json]

import fs from 'node:fs';
import { Pipeline } from '../js/core/pipeline.js';
import { BallNet } from '../js/core/ball-net.js';
import { buildCalibration } from '../js/core/calibration.js';
import {
  createCamera, plateFrontCorners, generatePitch, truthJudge, staticScene, dynamicScene, GrayRenderer, mulberry32,
} from '../js/core/sim.js';

/**
 * shakePx: 카메라 흔들림 진폭(픽셀). 손으로 들고 찍거나 바람에 삼각대가 흔들리는 상황 (약 0.5Hz로 천천히 움직임).
 * texture: 배경 잔무늬 진폭 (나뭇잎·그물). 둘 다 0이면 이상적인 조건.
 * speedKmh: [최소, 최대] 구속 범위 (없으면 90~140km/h)
 */
export function evaluate({
  pitches = 100, fps = 120, seed = 1, zone = { bottom: 45, top: 105 }, boundaryCm = 3, camera: camOpts, shakePx = 0, texture = 0,
  classifier = null, speedKmh = null,
} = {}) {
  const camera = createCamera(camOpts);
  const [a, b] = plateFrontCorners(camera);
  const cal = buildCalibration(a, b, camera.calibCamera(), { width: camera.width, height: camera.height });
  const scene = staticScene(camera);
  const rng = mulberry32(seed);
  const stats = { total: 0, detected: 0, clear: 0, clearCorrect: 0, border: 0, borderCorrect: 0, errors: [], speedErr: [], posErrX: [], posErrY: [] };

  let renderer = null;
  for (let k = 0; k < pitches; k++) {
    const pitch = generatePitch(rng, speedKmh ? { speedKmh: speedKmh[0] + rng() * (speedKmh[1] - speedKmh[0]) } : {});
    const truth = truthJudge(pitch, zone);
    const pipe = new Pipeline({ frameWidth: camera.width, frameHeight: camera.height, cal, zone, catchDepthM: 0.55, classifier });
    if (!renderer) renderer = new GrayRenderer(scene, pipe.roi, { seed: seed + 11, texture });
    const gray = new Uint8Array(pipe.roi.w * pipe.roi.h);
    let result = null;
    const phase = rng() * Math.PI * 2;
    for (let t = -0.5; t < pitch.tCatch + 0.3 && !result; t += 1 / fps) {
      const shift = shakePx
        ? { dx: shakePx * Math.sin(Math.PI * t + phase), dy: shakePx * Math.cos(Math.PI * 0.8 * t + phase * 1.3) }
        : null;
      renderer.frame(dynamicScene(camera, pitch, t, rng), gray, rng, shift);
      const r = pipe.processGray(gray, t);
      if (r.pitch) result = r.pitch;
    }
    stats.total++;
    if (!result) {
      stats.errors.push({ k, kind: 'missed', truth });
      continue;
    }
    stats.detected++;
    const ok = result.call === truth.call;
    if (Math.abs(truth.marginCm) < boundaryCm) {
      stats.border++;
      if (ok) stats.borderCorrect++;
    } else {
      stats.clear++;
      if (ok) stats.clearCorrect++;
      else stats.errors.push({ k, kind: 'wrong', truth, got: result.call, margin: result.marginCm, method: result.method });
    }
    if (result.speedKmh) stats.speedErr.push(result.speedKmh - pitch.speedKmh);
    stats.posErrX.push(result.best.X - truth.X);
    stats.posErrY.push(result.best.Y - truth.Y);
  }
  return stats;
}

const rms = (a) => (a.length ? Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length) : NaN);
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);

export function summarize(s) {
  return {
    검출률: `${s.detected}/${s.total}`,
    확실한_공_정확도: `${s.clearCorrect}/${s.clear} (${((100 * s.clearCorrect) / Math.max(1, s.clear)).toFixed(1)}%)`,
    경계_3cm_이내_정확도: `${s.borderCorrect}/${s.border}`,
    위치오차_좌우_cm: `평균 ${mean(s.posErrX).toFixed(1)}, RMS ${rms(s.posErrX).toFixed(1)}`,
    위치오차_높이_cm: `평균 ${mean(s.posErrY).toFixed(1)}, RMS ${rms(s.posErrY).toFixed(1)}`,
    구속오차_kmh: `평균 ${mean(s.speedErr).toFixed(1)}, RMS ${rms(s.speedErr).toFixed(1)} (${s.speedErr.length}개)`,
  };
}

if (process.argv[1]?.endsWith('sim-eval.mjs')) {
  const pitches = +(process.argv[2] ?? 100);
  const fps = +(process.argv[3] ?? 120);
  const seed = +(process.argv[4] ?? 1);
  const shakePx = +(process.argv[5] ?? 0);
  const texture = +(process.argv[6] ?? 0);
  const modelFile = process.argv[7];
  const classifier = modelFile ? BallNet.fromJSON(JSON.parse(fs.readFileSync(modelFile, 'utf8'))) : null;
  const t0 = Date.now();
  const s = evaluate({ pitches, fps, seed, shakePx, texture, classifier });
  console.log(`fps=${fps}, 투구 ${pitches}개, 흔들림 ${shakePx}px, 배경무늬 ${texture}${classifier ? ', AI 판별' : ''}, ${(Date.now() - t0) / 1000}s`);
  console.table(summarize(s));
  for (const e of s.errors.slice(0, 10)) console.log(JSON.stringify(e));
}
