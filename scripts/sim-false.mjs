// 투구가 아닌 흰 물체의 움직임을 시뮬레이션해서, 판정기가 잘못 "스트라이크/볼"을 내는 횟수를 센다.
//   node scripts/sim-false.mjs [장면당 횟수=40] [fps=60] [seed=1]
//
// 장면 (좌표: x 오른쪽, y 위, z 플레이트에서 투수·카메라 쪽으로 m)
//   walk    흰 유니폼·장갑 조각이 옆으로 걷듯 움직이다 멈추거나 화면 밖으로 나감
//   return  포수가 투수에게 공을 돌려 던짐 (카메라 쪽으로 다가옴)
//   infield 내야에서 옆으로 가로지르는 송구
//   toss    플레이트 근처에서 공을 위로 던졌다 받음
//   wave    흰 물체를 손으로 흔듦 (앞뒤로도 조금 움직임)
//   jitter  반짝이는 점이 제멋대로 튐 (나뭇잎·그물 반사)
//   away    흰 물체가 플레이트 쪽으로 천천히 멀어짐 (사람이 걸어감)

import { Pipeline } from '../js/core/pipeline.js';
import { buildCalibration } from '../js/core/calibration.js';
import { createCamera, plateFrontCorners, staticScene, GrayRenderer, mulberry32 } from '../js/core/sim.js';

const R_BALL = 0.0365;

function scenario(kind, rng) {
  const u = (a, b) => a + rng() * (b - a);
  const sgn = rng() < 0.5 ? -1 : 1;
  switch (kind) {
    case 'walk': {
      const v = u(0.8, 2.5) * sgn;
      const x0 = -sgn * u(0.6, 1.6);
      const y = u(0.2, 1.5);
      const z = u(-1.2, 2);
      const stopAt = rng() < 0.5 ? u(0.4, 0.9) : 9;
      const r = u(1, 2.5) * R_BALL;
      return { dur: 1.2, r, pos: (t) => ({ x: x0 + v * Math.min(t, stopAt), y, z }) };
    }
    case 'return': {
      const v = u(12, 25);
      const y0 = u(0.6, 1.3);
      const T = 16.5 / v;
      const vy = (1.7 - y0 + 0.5 * 9.8 * T * T) / T;
      const x0 = u(-0.3, 0.3);
      return { dur: T, r: R_BALL, pos: (t) => ({ x: x0, y: y0 + vy * t - 4.9 * t * t, z: -0.6 + v * t }) };
    }
    case 'infield': {
      const v = u(20, 32) * sgn;
      const z = u(3, 20);
      const y = u(1, 2.2);
      const x0 = -sgn * u(3, 6);
      return { dur: 0.6, r: R_BALL, pos: (t) => ({ x: x0 + v * t, y, z }) };
    }
    case 'toss': {
      const vy = u(2.5, 5);
      const x = u(-0.8, 0.8);
      const y0 = u(0.8, 1.5);
      const z = u(-1, 1);
      const T = (2 * vy) / 9.8;
      return { dur: T, r: R_BALL, pos: (t) => ({ x, y: y0 + vy * t - 4.9 * t * t, z }) };
    }
    case 'wave': {
      const A = u(0.15, 0.5);
      const f = u(1, 2.5);
      const x0 = u(-0.8, 0.8);
      const y0 = u(0.4, 1.6);
      const z0 = u(-1, 2);
      const r = u(0.8, 2) * R_BALL;
      return {
        dur: 1.0, r,
        pos: (t) => ({ x: x0 + A * Math.sin(2 * Math.PI * f * t), y: y0 + 0.3 * A * Math.sin(4 * Math.PI * f * t), z: z0 + 0.6 * Math.sin(2 * Math.PI * f * t + 1) }),
      };
    }
    case 'jitter': {
      let p = { x: u(-0.8, 0.8), y: u(0.2, 1.6), z: u(-1, 3) };
      const vx = u(-0.6, 0.6);
      const vy = u(-0.6, 0.6);
      let last = 0;
      return {
        dur: 0.8, r: u(0.7, 1.3) * R_BALL,
        pos: (t) => {
          const dt = t - last;
          last = t;
          p = { x: p.x + vx * dt + (rng() - 0.5) * 0.04, y: p.y + vy * dt + (rng() - 0.5) * 0.04, z: p.z + (rng() - 0.5) * 0.3 };
          return p;
        },
      };
    }
    case 'away': {
      const v = u(1.5, 6);
      const z0 = u(4, 9);
      const x = u(-0.6, 0.6);
      const y = u(0.3, 1.4);
      const r = u(1, 2) * R_BALL;
      return { dur: Math.min(1.2, z0 / v), r, pos: (t) => ({ x, y, z: z0 - v * t }) };
    }
    default:
      throw new Error(kind);
  }
}

export const KINDS = ['walk', 'return', 'infield', 'toss', 'wave', 'jitter', 'away'];

export function falseAlarms({ trials = 40, fps = 60, seed = 1, kinds = KINDS, camera: camOpts, texture = 20 } = {}) {
  const camera = createCamera(camOpts);
  const [a, b] = plateFrontCorners(camera);
  const cal = buildCalibration(a, b, camera.calibCamera(), { width: camera.width, height: camera.height });
  const scene = staticScene(camera);
  const rng = mulberry32(seed);
  const out = {};
  let renderer = null;
  for (const kind of kinds) {
    out[kind] = { trials: 0, calls: 0 };
    for (let k = 0; k < trials; k++) {
      const pipe = new Pipeline({ frameWidth: camera.width, frameHeight: camera.height, cal, zone: { bottom: 45, top: 105 } });
      if (!renderer) renderer = new GrayRenderer(scene, pipe.roi, { seed: seed + 3, texture });
      const gray = new Uint8Array(pipe.roi.w * pipe.roi.h);
      const sc = scenario(kind, rng);
      let calls = 0;
      for (let t = -0.6; t < sc.dur + 0.6; t += 1 / fps) {
        const shapes = [];
        if (t >= 0 && t <= sc.dur) {
          const p = sc.pos(t);
          const depth = camera.project(p).depth;
          if (depth > 0.5) {
            const c = camera.project(p);
            shapes.push({ type: 'disc', cx: c.u, cy: c.v, r: (camera.f * sc.r) / depth, color: [240, 240, 236] });
          }
        }
        renderer.frame(shapes, gray, rng);
        if (pipe.processGray(gray, t).pitch) calls++;
      }
      out[kind].trials++;
      if (calls) out[kind].calls++;
    }
  }
  return out;
}

if (process.argv[1]?.endsWith('sim-false.mjs')) {
  const trials = +(process.argv[2] ?? 40);
  const fps = +(process.argv[3] ?? 60);
  const seed = +(process.argv[4] ?? 1);
  const t0 = Date.now();
  const r = falseAlarms({ trials, fps, seed });
  const rows = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, `${v.calls}/${v.trials}`]));
  const tot = Object.values(r).reduce((s, v) => [s[0] + v.calls, s[1] + v.trials], [0, 0]);
  console.log(`투구 아닌 움직임에서 판정이 나온 횟수 (fps ${fps}, ${((Date.now() - t0) / 1000).toFixed(0)}초): 전체 ${tot[0]}/${tot[1]}`);
  console.table(rows);
}
