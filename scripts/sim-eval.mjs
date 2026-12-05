// 가상 투구로 판정 정확도를 잰다.
//   node scripts/sim-eval.mjs [투구 수] [fps] [seed]

import { Pipeline } from '../js/core/pipeline.js';
import { buildCalibration } from '../js/core/calibration.js';
import {
  createCamera, plateFrontCorners, generatePitch, truthJudge, staticScene, dynamicScene, GrayRenderer, mulberry32,
} from '../js/core/sim.js';

export function evaluate({ pitches = 100, fps = 120, seed = 1, zone = { bottom: 45, top: 105 }, boundaryCm = 3, camera: camOpts } = {}) {
  const camera = createCamera(camOpts);
  const [a, b] = plateFrontCorners(camera);
  const cal = buildCalibration(a, b, camera.calibCamera(), { width: camera.width, height: camera.height });
  const scene = staticScene(camera);
  const rng = mulberry32(seed);
  const stats = { total: 0, detected: 0, clear: 0, clearCorrect: 0, border: 0, borderCorrect: 0, errors: [], speedErr: [], posErrX: [], posErrY: [] };

  let renderer = null;
  for (let k = 0; k < pitches; k++) {
    const pitch = generatePitch(rng);
    const truth = truthJudge(pitch, zone);
    const pipe = new Pipeline({ frameWidth: camera.width, frameHeight: camera.height, cal, zone, catchDepthM: 0.55 });
    if (!renderer) renderer = new GrayRenderer(scene, pipe.roi, { seed: seed + 11 });
    const gray = new Uint8Array(pipe.roi.w * pipe.roi.h);
    let result = null;
    for (let t = -0.3; t < pitch.tCatch + 0.3 && !result; t += 1 / fps) {
      renderer.frame(dynamicScene(camera, pitch, t, rng), gray, rng);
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
  const t0 = Date.now();
  const s = evaluate({ pitches, fps, seed });
  console.log(`fps=${fps}, 투구 ${pitches}개, ${(Date.now() - t0) / 1000}s`);
  console.table(summarize(s));
  for (const e of s.errors.slice(0, 10)) console.log(JSON.stringify(e));
}
