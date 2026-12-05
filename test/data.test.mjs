import test from 'node:test';
import assert from 'node:assert/strict';
import { ClipBuffer } from '../js/core/clip-buffer.js';
import { bestShift, ShiftMonitor } from '../js/core/shift-monitor.js';
import { buildZip, readZip, crc32 } from '../js/core/zip.js';
import { makePitchRecord, pitchesToCsv, summarizePitches } from '../js/core/records.js';
import { mulberry32 } from '../js/core/sim.js';

test('링버퍼: 오래된 프레임은 버리고 구간·영역을 잘라낸다', () => {
  const buf = new ClipBuffer(4, 3, { seconds: 0.5 });
  for (let k = 0; k < 20; k++) buf.push(new Uint8Array(12).fill(k), k / 10);
  assert.ok(Math.abs(buf.frames[0].t - 1.4) < 1e-9); // 1.9 - 0.5
  const clip = buf.extract(1.55, 1.85, { x: 1, y: 1, w: 2, h: 2 });
  assert.deepEqual(clip.map((f) => Math.round(f.t * 10)), [16, 17, 18]);
  assert.equal(clip[0].w, 2);
  assert.equal(clip[0].data.length, 4);
  assert.equal(clip[0].data[0], 16);
});

test('링버퍼: 시간이 되돌아가면 비운다', () => {
  const buf = new ClipBuffer(2, 2);
  buf.push(new Uint8Array(4), 5);
  buf.push(new Uint8Array(4), 1);
  assert.equal(buf.frames.length, 1);
});

function texture(w, h, seed) {
  const r = mulberry32(seed);
  const img = new Uint8Array(w * h);
  for (let i = 0; i < img.length; i++) img[i] = r() * 255;
  // 살짝 흐리게 해서 실제 영상처럼
  const out = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    out[y * w + x] = (img[y * w + x] * 4 + img[y * w + x - 1] + img[y * w + x + 1] + img[(y - 1) * w + x] + img[(y + 1) * w + x]) / 8;
  }
  return out;
}

function shifted(src, w, h, dx, dy) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx = Math.min(w - 1, Math.max(0, x - dx));
    const sy = Math.min(h - 1, Math.max(0, y - dy));
    out[y * w + x] = src[sy * w + sx];
  }
  return out;
}

test('흔들림 감지: 이동량을 찾는다', () => {
  const w = 80;
  const h = 40;
  const ref = texture(w, h, 3);
  const r = bestShift(ref, shifted(ref, w, h, 3, -2), w, h, 6);
  assert.deepEqual([r.dx, r.dy], [3, -2]);
  assert.ok(r.score > 0.9);
});

test('흔들림 감지: 계속 어긋나면 경고, 제자리면 경고 없음', () => {
  const w = 80;
  const h = 40;
  const ref = texture(w, h, 4);
  const still = new ShiftMonitor({ x: 0, y: 0, w, h }, w);
  const moved = new ShiftMonitor({ x: 0, y: 0, w, h }, w);
  const cur = shifted(ref, w, h, 4, 0);
  for (let k = 0; k <= 5; k++) {
    still.update(ref, k);
    moved.update(k === 0 ? ref : cur, k);
  }
  assert.equal(still.status.moved, false);
  assert.equal(moved.status.moved, true);
});

test('ZIP: 만들고 다시 읽으면 내용이 같다 (한글 파일명 포함)', () => {
  const files = [
    { name: 'session.json', data: '{"a":1}' },
    { name: '투구/001.jpg', data: new Uint8Array([1, 2, 3, 255]) },
  ];
  const parts = buildZip(files);
  const total = parts.reduce((s, p) => s + p.length, 0);
  const buf = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  const back = readZip(buf);
  assert.equal(back.length, 2);
  assert.equal(new TextDecoder().decode(back[0].data), '{"a":1}');
  assert.equal(back[1].name, '투구/001.jpg');
  assert.deepEqual([...back[1].data], [1, 2, 3, 255]);
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('기록: 저장 형식·CSV·정확도 요약', () => {
  const result = {
    call: 'strike', boundary: false, marginCm: 5.123, X: 1.5, Y: 70.25, best: { X: 1, Y: 70, depthM: 0.2 },
    speedKmh: 121.44, method: 'catch', tFront: 3.2, nPoints: 12, track: [{ t: 3, x: 1.234, y: 2.345, d: 12.3 }],
  };
  const settings = { catchDepthM: 0.55, threshold: 24, roiScale: 1 };
  const a = makePitchRecord({ id: 'a', sessionId: 's', seq: 1, result, zone: { bottom: 45, top: 105 }, settings, wallTime: 'x', frameTime: 3.1 });
  const b = { ...a, id: 'b', seq: 2, call: 'ball', boundary: true };
  a.label = 'strike';
  b.label = 'strike';
  b.note = '낮음, "애매"';
  const csv = pitchesToCsv([a, b]);
  assert.ok(csv.includes('"낮음, ""애매"""'));
  assert.equal(csv.trim().split('\n').length, 3);
  const s = summarizePitches([a, b], [{}]);
  assert.equal(s.labeled, 2);
  assert.equal(s.correct, 1);
  assert.equal(s.confusion.strike.ball, 1);
  assert.equal(s.boundary.n, 1);
  assert.equal(s.missedMarked, 1);
});
