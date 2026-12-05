// 저장 데이터 형식 (앱과 PC 스크립트가 같이 쓴다)

export const SCHEMA_VERSION = 1;

export const LABELS = {
  strike: '스트라이크',
  ball: '볼',
  not_pitch: '투구 아님',
  unknown: '모름',
};

/** 판정 결과 → 저장할 투구 기록 */
export function makePitchRecord({ id, sessionId, seq, result, zone, settings, wallTime, frameTime }) {
  return {
    schema: SCHEMA_VERSION,
    id,
    sessionId,
    seq,
    wallTime, // ISO 시각
    frameTime, // 영상 프레임 시각 (초). 전체 녹화와 맞출 때 사용
    call: result.call,
    boundary: result.boundary,
    marginCm: round(result.marginCm, 2),
    X: round(result.X, 2),
    Y: round(result.Y, 2),
    best: {
      X: round(result.best.X, 2),
      Y: round(result.best.Y, 2),
      depthM: round(result.best.depthM, 3),
      // 화면에 그릴 때 쓰는 플레이트 앞면 기준 위치
      P0: result.best.P0 ? { X: round(result.best.P0.X, 2), Y: round(result.best.P0.Y, 2) } : null,
    },
    speedKmh: result.speedKmh == null ? null : round(result.speedKmh, 1),
    method: result.method,
    tFront: result.tFront,
    tCatch: result.tCatch ?? null,
    nPoints: result.nPoints,
    track: (result.track ?? []).map((p) => ({ t: p.t, x: round(p.x, 2), y: round(p.y, 2), d: round(p.d, 2) })),
    zone: { ...zone },
    settings: { catchDepthM: settings.catchDepthM, threshold: settings.threshold, roiScale: settings.roiScale },
    label: null, // 나중에 검토 화면에서 입력: strike | ball | not_pitch | unknown
    note: '',
    hasClip: false,
  };
}

function round(v, n) {
  if (v == null || !Number.isFinite(v)) return v;
  const k = 10 ** n;
  return Math.round(v * k) / k;
}

const CSV_HEAD = [
  'seq', 'wall_time', 'frame_time', 'call', 'boundary', 'x_cm', 'y_cm', 'margin_cm', 'speed_kmh', 'method',
  'zone_bottom', 'zone_top', 'label', 'note',
];

function csvCell(v) {
  if (v == null) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function pitchesToCsv(pitches) {
  const rows = pitches.map((p) => [
    p.seq, p.wallTime, p.frameTime?.toFixed(3), p.call, p.boundary, p.X, p.Y, p.marginCm, p.speedKmh, p.method,
    p.zone.bottom, p.zone.top, p.label, p.note,
  ]);
  return '﻿' + [CSV_HEAD, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
}

/** 라벨이 붙은 투구로 시스템 정확도를 요약한다. */
export function summarizePitches(pitches, markers = []) {
  const s = {
    total: pitches.length,
    strikes: pitches.filter((p) => p.call === 'strike').length,
    labeled: 0,
    correct: 0,
    notPitch: 0,
    unknown: 0,
    confusion: { strike: { strike: 0, ball: 0 }, ball: { strike: 0, ball: 0 } }, // [정답][시스템]
    boundary: { n: 0, correct: 0 },
    missedMarked: markers.length,
  };
  for (const p of pitches) {
    if (!p.label) continue;
    if (p.label === 'not_pitch') { s.notPitch++; continue; }
    if (p.label === 'unknown') { s.unknown++; continue; }
    s.labeled++;
    const ok = p.label === p.call;
    if (ok) s.correct++;
    s.confusion[p.label][p.call]++;
    if (p.boundary) {
      s.boundary.n++;
      if (ok) s.boundary.correct++;
    }
  }
  s.accuracy = s.labeled ? s.correct / s.labeled : null;
  return s;
}
