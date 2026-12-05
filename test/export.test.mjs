import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildZip } from '../js/core/zip.js';
import { loadExport, report } from '../scripts/summarize-export.mjs';

test('PC 요약 스크립트: 내보낸 ZIP을 읽어 정확도를 요약한다', () => {
  const pitches = [
    { seq: 1, call: 'strike', label: 'strike', boundary: false, X: 0, Y: 70, marginCm: 10, method: 'catch' },
    { seq: 2, call: 'ball', label: 'strike', boundary: true, X: 24, Y: 70, marginCm: -1, method: 'catch' },
    { seq: 3, call: 'ball', label: 'not_pitch', boundary: false, X: 80, Y: 30, marginCm: -50, method: 'size' },
    { seq: 4, call: 'ball', label: null, boundary: false, X: 40, Y: 60, marginCm: -15, method: 'catch' },
  ];
  const parts = buildZip([
    { name: 'session.json', data: JSON.stringify({ startedAt: '2026-12-05T10:00:00Z', kind: 'camera', device: { platform: 'iPhone' } }) },
    { name: 'pitches.json', data: JSON.stringify(pitches) },
    { name: 'markers.json', data: JSON.stringify([{ seq: 1 }]) },
    { name: 'clips/0001/000.jpg', data: new Uint8Array([255, 216, 255]) },
  ]);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-')), 'export.zip');
  fs.writeFileSync(file, Buffer.concat(parts));
  const r = report(loadExport(file));
  assert.equal(r.summary.labeled, 2);
  assert.equal(r.summary.correct, 1);
  assert.equal(r.summary.notPitch, 1);
  assert.equal(r.summary.missedMarked, 1);
  assert.match(r.text, /정확도 50\.0%/);
  assert.match(r.text, /✗ #2/);
});
