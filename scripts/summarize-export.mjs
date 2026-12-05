// 폰에서 내보낸 ZIP을 PC에서 요약한다.
//   node scripts/summarize-export.mjs <파일.zip> [더 많은 zip...]

import fs from 'node:fs';
import { readZip } from '../js/core/zip.js';
import { summarizePitches } from '../js/core/records.js';

export function loadExport(file) {
  const entries = readZip(new Uint8Array(fs.readFileSync(file)));
  const byName = new Map(entries.map((e) => [e.name, e.data]));
  const json = (n) => JSON.parse(new TextDecoder().decode(byName.get(n)));
  return {
    session: json('session.json'),
    pitches: json('pitches.json'),
    markers: byName.has('markers.json') ? json('markers.json') : [],
    clipFiles: entries.filter((e) => e.name.startsWith('clips/') && e.name.endsWith('.jpg')).length,
  };
}

export function report(exp) {
  const { session, pitches, markers } = exp;
  const s = summarizePitches(pitches, markers);
  const lines = [];
  lines.push(`경기 ${session.startedAt} (${session.kind}) · 기기 ${session.device?.platform ?? ''}`);
  lines.push(`투구 ${s.total} (S ${s.strikes} / B ${s.total - s.strikes}) · 클립 이미지 ${exp.clipFiles}장 · 놓친 투구 표시 ${s.missedMarked}`);
  if (s.labeled) {
    lines.push(`정답 대비 정확도 ${(s.accuracy * 100).toFixed(1)}% (${s.correct}/${s.labeled})`);
    lines.push(`  정답 S → 시스템 S ${s.confusion.strike.strike}, B ${s.confusion.strike.ball}`);
    lines.push(`  정답 B → 시스템 S ${s.confusion.ball.strike}, B ${s.confusion.ball.ball}`);
    if (s.boundary.n) lines.push(`  경계 표시된 공 정확도 ${s.boundary.correct}/${s.boundary.n}`);
  } else {
    lines.push('정답(라벨)이 아직 입력되지 않았습니다.');
  }
  if (s.notPitch) lines.push(`투구 아님(오검출) ${s.notPitch}개`);
  const sim = pitches.filter((p) => p.simTruth);
  if (sim.length) lines.push(`시뮬레이션 정답 일치 ${sim.filter((p) => p.simTruth.call === p.call).length}/${sim.length}`);
  const wrong = pitches.filter((p) => (p.label === 'strike' || p.label === 'ball') && p.label !== p.call);
  for (const p of wrong.slice(0, 20)) {
    lines.push(`  ✗ #${p.seq} 시스템 ${p.call} / 정답 ${p.label} · X ${p.X}cm Y ${p.Y}cm 여유 ${p.marginCm}cm · ${p.method}`);
  }
  return { summary: s, text: lines.join('\n') };
}

if (process.argv[1]?.endsWith('summarize-export.mjs')) {
  const files = process.argv.slice(2);
  if (!files.length) {
    console.log('사용법: node scripts/summarize-export.mjs <내보낸 파일.zip> ...');
    process.exit(1);
  }
  for (const f of files) {
    console.log(`\n== ${f}`);
    console.log(report(loadExport(f)).text);
  }
}
