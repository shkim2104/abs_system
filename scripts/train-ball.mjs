// 공 후보 판별 AI 학습 (PC에서 실행, 외부 패키지 없음)
//
//   npm run train -- <내보낸 ZIP 또는 폴더>... [--epochs 8] [--out model/ball-classifier.json] [--seed 1]
//
// 폰에서 내보낸 경기 ZIP의 train/ 조각을 모아 학습하고, 결과 모델을 model/ball-classifier.json 에 쓴다.
// 이 파일을 함께 배포(git push)하면 앱이 자동으로 AI 판별을 사용한다.
//
// 정답 규칙 (투구별):
//   - 검토 화면 라벨이 "투구 아님"  → 그 투구의 조각은 전부 잡음(0)
//   - 라벨이 "모름"                 → 그 투구는 학습에서 뺀다
//   - 그 외(스트라이크/볼/미입력)    → 궤적 위의 점은 공(1), 나머지 후보는 잡음(0)
//   - ignored/ (앱이 투구가 아니라고 무시한 움직임) → 전부 잡음(0).
//     단, 근처(±1.5초)에 판정된 투구나 "놓친 투구" 표시가 있으면 진짜 투구였을 수 있어 뺀다.
//
// --sim N : 시뮬레이션 투구 N개를 섞는다 (기본 60, 0이면 끔). 실제 데이터가 적을 때 공 모양을 넓게 익히게 한다.
// --no-ignored : ignored/ 조각을 쓰지 않는다.
// --threshold T : 공으로 볼 점수 문턱값 (기본 0.5). auto = 검증 데이터에서 공 놓침 2% 이하가 되도록 자동.
//   영상 15개로 하나씩 빼고 시험했을 때 0.5가 auto보다 공은 약간 덜 남기지만(110 vs 114/119) 잡음 통과가 1/5 (0.6% vs 3.1%).

import fs from 'node:fs';
import path from 'node:path';
import { readZip } from '../js/core/zip.js';
import { PATCH_BYTES, patchToInput } from '../js/core/patches.js';
import { BallNet, Adam, newCache, zeroGrads, backward, backwardBuffers } from '../js/core/ball-net.js';
import { mulberry32 } from '../js/core/sim.js';
import { simPatchSets } from './sim-dataset.mjs';

/** ZIP 하나 → 투구별 조각 묶음 */
export function loadPatchSets(file, { ignored = true, nearSec = 1.5 } = {}) {
  const entries = readZip(new Uint8Array(fs.readFileSync(file)));
  const byName = new Map(entries.map((e) => [e.name, e.data]));
  const json = (n) => JSON.parse(new TextDecoder().decode(byName.get(n)));
  const pitches = byName.has('pitches.json') ? json('pitches.json') : [];
  const labelBySeq = new Map(pitches.map((p) => [p.seq, p.label ?? null]));
  const sets = [];
  for (const e of entries) {
    const m = /^train\/(\d+)\.json$/.exec(e.name);
    if (!m) continue;
    const meta = json(e.name);
    const data = byName.get(`train/${m[1]}.bin`);
    if (!data || data.length !== meta.items.length * PATCH_BYTES) {
      console.warn(`${path.basename(file)}: ${e.name} 조각 크기가 맞지 않아 건너뜀`);
      continue;
    }
    sets.push({ source: path.basename(file), seq: meta.seq, label: labelBySeq.get(meta.seq) ?? null, items: meta.items, data });
  }
  if (!ignored) return sets;
  // 무시한 움직임: 판정된 투구·"놓친 투구" 표시 근처는 진짜 투구였을 수 있어 뺀다
  const markers = byName.has('markers.json') ? json('markers.json') : [];
  const busy = [...pitches, ...markers].map((p) => p.frameTime).filter(Number.isFinite);
  for (const e of entries) {
    const m = /^ignored\/(\d+)\.json$/.exec(e.name);
    if (!m) continue;
    const meta = json(e.name);
    const data = byName.get(`ignored/${m[1]}.bin`);
    if (!data || data.length !== meta.items.length * PATCH_BYTES) continue;
    if (busy.some((t) => Math.abs(t - meta.frameTime) <= nearSec)) continue;
    sets.push({ source: path.basename(file), seq: `i${meta.seq}`, label: 'ignored', reason: meta.reason, items: meta.items, data });
  }
  return sets;
}

/** 투구별 조각 묶음 → 학습 데이터 (정답 규칙 적용) */
export function makeDataset(sets) {
  const keep = sets.filter((s) => s.label !== 'unknown');
  let n = 0;
  for (const s of keep) n += s.items.length;
  const bytes = new Uint8Array(n * PATCH_BYTES);
  const y = new Uint8Array(n);
  const group = new Int32Array(n);
  let k = 0;
  keep.forEach((s, gi) => {
    bytes.set(s.data, k * PATCH_BYTES);
    for (const it of s.items) {
      y[k] = s.label === 'not_pitch' || s.label === 'ignored' ? 0 : it.ball ? 1 : 0;
      group[k] = gi;
      k++;
    }
  });
  return { bytes, y, group, pitches: keep.length };
}

function evaluateSet(net, ds, idx, input) {
  const scores = new Float32Array(idx.length);
  idx.forEach((i, j) => {
    patchToInput(ds.bytes, i * PATCH_BYTES, input);
    scores[j] = net.forward(input);
  });
  return scores;
}

/** 검증 조각에서 공을 거의 놓치지 않는(놓침 ≤ 2%) 가장 높은 문턱값 */
export function pickThreshold(scores, labels, maxMiss = 0.02) {
  const pos = [];
  for (let i = 0; i < scores.length; i++) if (labels[i]) pos.push(scores[i]);
  if (pos.length < 10) return 0.3;
  pos.sort((a, b) => a - b);
  const t = pos[Math.floor(maxMiss * pos.length)];
  return Math.min(0.5, Math.max(0.05, t - 1e-4));
}

function metrics(scores, labels, thr) {
  let tp = 0;
  let fn = 0;
  let tn = 0;
  let fp = 0;
  for (let i = 0; i < scores.length; i++) {
    const p = scores[i] >= thr;
    if (labels[i]) p ? tp++ : fn++;
    else p ? fp++ : tn++;
  }
  const n = scores.length || 1;
  return {
    acc: (tp + tn) / n,
    missRate: tp + fn ? fn / (tp + fn) : 0, // 공인데 버린 비율
    keepNoise: tn + fp ? fp / (tn + fp) : 0, // 잡음인데 통과시킨 비율
    pos: tp + fn,
    neg: tn + fp,
  };
}

/**
 * @param ds makeDataset 결과
 * @returns {{net: BallNet, stats: any}}
 */
export function train(ds, { epochs = 12, seed = 1, lr = 2e-3, batch = 32, log = console.log, threshold: fixedThr = null } = {}) {
  const rng = mulberry32(seed);
  const N = ds.y.length;
  if (!N) throw new Error('학습할 조각이 없습니다. 내보낸 ZIP에 train/ 폴더가 있는지 확인하세요.');
  // 검증용 분리: 투구 단위로 5개 중 1개 (같은 투구의 비슷한 조각이 양쪽에 섞이지 않게)
  const groups = ds.pitches;
  const isVal = (i) => (groups >= 5 ? ds.group[i] % 5 === 4 : i % 5 === 4);
  const trainIdx = [];
  const valIdx = [];
  for (let i = 0; i < N; i++) (isVal(i) ? valIdx : trainIdx).push(i);
  let nPos = 0;
  for (const i of trainIdx) nPos += ds.y[i];
  const nNeg = trainIdx.length - nPos;
  if (!nPos || !nNeg) throw new Error(`공(${nPos})과 잡음(${nNeg}) 조각이 모두 있어야 학습할 수 있습니다.`);
  const posW = Math.min(10, Math.max(1, nNeg / nPos));
  log(`학습 조각 ${trainIdx.length} (공 ${nPos}, 잡음 ${nNeg}) · 검증 조각 ${valIdx.length} · 투구 ${groups}`);

  const net = BallNet.create(rng);
  const opt = new Adam(net, { lr });
  const cache = newCache();
  const buf = backwardBuffers();
  const input = new Float32Array(PATCH_BYTES);
  const valY = valIdx.map((i) => ds.y[i]);

  for (let ep = 1; ep <= epochs; ep++) {
    // 섞기
    for (let i = trainIdx.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [trainIdx[i], trainIdx[j]] = [trainIdx[j], trainIdx[i]];
    }
    if (ep === Math.ceil(epochs * 0.7)) opt.lr = lr * 0.3;
    let loss = 0;
    let grads = zeroGrads();
    let inBatch = 0;
    for (const i of trainIdx) {
      patchToInput(ds.bytes, i * PATCH_BYTES, input, rng() < 0.5);
      // 밝기 대비 흔들기 (조명·노출 차이에 강하게)
      const gain = 0.75 + rng() * 0.5;
      for (let k = 0; k < input.length; k++) input[k] *= gain;
      const target = ds.y[i];
      const p = net.forward(input, cache);
      const w = target ? posW : 1;
      const pc = Math.min(1 - 1e-7, Math.max(1e-7, p));
      loss += -w * (target ? Math.log(pc) : Math.log(1 - pc));
      backward(net, input, cache, (p - target) * w, grads, buf);
      if (++inBatch === batch) {
        opt.step(grads, batch);
        grads = zeroGrads();
        inBatch = 0;
      }
    }
    if (inBatch) opt.step(grads, inBatch);
    let line = `에폭 ${ep}/${epochs} · 손실 ${(loss / trainIdx.length).toFixed(4)}`;
    if (valIdx.length) {
      const m = metrics(evaluateSet(net, ds, valIdx, input), valY, 0.5);
      line += ` · 검증 정확도 ${(m.acc * 100).toFixed(1)}% · 공 놓침 ${(m.missRate * 100).toFixed(1)}% · 잡음 통과 ${(m.keepNoise * 100).toFixed(1)}%`;
    }
    log(line);
  }

  const vs = valIdx.length ? evaluateSet(net, ds, valIdx, input) : new Float32Array(0);
  const threshold = fixedThr ?? pickThreshold(vs, valY);
  const m = metrics(vs, valY, threshold);
  net.threshold = threshold;
  const stats = {
    train: trainIdx.length, trainPos: nPos, val: valIdx.length, valPos: m.pos,
    valAcc: m.acc, valMissRate: m.missRate, valKeepNoise: m.keepNoise, threshold, pitches: groups,
  };
  net.meta = { trainedAt: new Date().toISOString(), stats };
  log(`문턱값 ${threshold.toFixed(3)} (${fixedThr == null ? "자동: 공을 놓치지 않는 쪽으로" : "고정"}) → 검증: 정확도 ${(m.acc * 100).toFixed(1)}%, 공 놓침 ${(m.missRate * 100).toFixed(1)}%, 잡음 통과 ${(m.keepNoise * 100).toFixed(1)}%`);
  return { net, stats };
}

function listZips(p) {
  const st = fs.statSync(p);
  if (st.isDirectory()) return fs.readdirSync(p).filter((f) => f.toLowerCase().endsWith('.zip')).map((f) => path.join(p, f));
  return [p];
}

if (process.argv[1]?.endsWith('train-ball.mjs')) {
  const args = process.argv.slice(2);
  const opt = { epochs: 8, out: 'model/ball-classifier.json', seed: 1, sim: 60, ignored: true, threshold: 0.5 };
  const inputs = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--epochs') opt.epochs = +args[++i];
    else if (a === '--out') opt.out = args[++i];
    else if (a === '--seed') opt.seed = +args[++i];
    else if (a === '--sim') opt.sim = +args[++i];
    else if (a === '--threshold') { const v = args[++i]; opt.threshold = v === 'auto' ? null : +v; }
    else if (a === '--no-ignored') opt.ignored = false;
    else inputs.push(a);
  }
  if (!inputs.length) {
    console.log('사용법: npm run train -- <내보낸 ZIP 또는 폴더>... [--epochs 8] [--sim 60] [--threshold 0.5|auto] [--no-ignored] [--out model/ball-classifier.json]');
    process.exit(1);
  }
  const files = inputs.flatMap(listZips);
  const sets = files.flatMap((f) => {
    const s = loadPatchSets(f, { ignored: opt.ignored });
    const ig = s.filter((x) => x.label === 'ignored');
    const count = (a) => a.reduce((n, x) => n + x.items.length, 0);
    console.log(`${path.basename(f)}: 투구 ${s.length - ig.length}개 조각 ${count(s) - count(ig)}` + (ig.length ? ` · 무시한 움직임 ${ig.length}개 조각 ${count(ig)}` : ''));
    return s;
  });
  if (opt.sim > 0) {
    const sim = simPatchSets({ pitches: opt.sim, seed: 77 }).map((x, i) => ({ ...x, seq: `s${i}`, label: null, source: 'sim' }));
    console.log(`시뮬레이션: 투구 ${sim.length}개 조각 ${sim.reduce((n, x) => n + x.items.length, 0)}`);
    sets.push(...sim);
  }
  const ds = makeDataset(sets);
  const t0 = Date.now();
  const { net } = train(ds, opt);
  fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
  fs.writeFileSync(opt.out, JSON.stringify({ ...net.toJSON(), meta: { ...net.meta, threshold: net.threshold, sources: files.map((f) => path.basename(f)), sim: opt.sim } }));
  console.log(`저장: ${opt.out} (${((Date.now() - t0) / 1000).toFixed(0)}초). 앱에 쓰려면 이 파일을 함께 배포(git push)하세요.`);
}
