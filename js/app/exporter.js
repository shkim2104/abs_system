// 세션 데이터를 파일로 내보낸다: ZIP(기록·클립) / 전체 영상

import { get, bySession } from './db.js';
import { buildZip } from '../core/zip.js';
import { pitchesToCsv, summarizePitches } from '../core/records.js';
import { PATCH, PATCH_CH } from '../core/patches.js';

const pad = (n, k = 4) => String(n).padStart(k, '0');

function stampOf(iso) {
  return (iso || new Date().toISOString()).replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}

/** 투구 시각을 전체 영상 안의 시각(초)으로 바꾼다 (대략값) */
export function videoTimeOf(session, perfMs) {
  const start = session?.video?.startPerfMs;
  if (start == null || perfMs == null) return null;
  return Math.max(0, (perfMs - start) / 1000);
}

export async function buildSessionZip(sessionId, onProgress) {
  const session = await get('sessions', sessionId);
  if (!session) throw new Error('세션을 찾을 수 없습니다');
  const pitches = (await bySession('pitches', sessionId)).sort((a, b) => a.seq - b.seq);
  const markers = (await bySession('markers', sessionId)).sort((a, b) => a.seq - b.seq);
  const clips = await bySession('clips', sessionId);
  const clipBy = new Map(clips.map((c) => [c.pitchId, c]));
  const ignored = (await bySession('ignored', sessionId)).sort((a, b) => a.seq - b.seq);

  for (const p of pitches) p.videoTime = videoTimeOf(session, p.perfMs);
  for (const m of markers) m.videoTime = videoTimeOf(session, m.perfMs);

  const files = [];
  const summary = summarizePitches(pitches, markers);
  files.push({ name: 'session.json', data: JSON.stringify({ ...session, summary }, null, 2) });
  files.push({ name: 'pitches.json', data: JSON.stringify(pitches, null, 2) });
  files.push({ name: 'pitches.csv', data: pitchesToCsv(pitches) });
  files.push({ name: 'markers.json', data: JSON.stringify(markers, null, 2) });
  files.push({ name: 'README.txt', data: ZIP_README });

  let i = 0;
  for (const p of pitches) {
    const clip = clipBy.get(p.id);
    onProgress?.(++i / pitches.length);
    if (!clip) continue;
    if (clip.patches?.items?.length) {
      files.push({ name: `train/${pad(p.seq)}.json`, data: JSON.stringify({ pitchId: p.id, seq: p.seq, patch: PATCH, channels: PATCH_CH, items: clip.patches.items }) });
      files.push({ name: `train/${pad(p.seq)}.bin`, data: clip.patches.data });
    }
    if (!clip.frames?.length) continue;
    const dir = `clips/${pad(p.seq)}`;
    files.push({ name: `${dir}/clip.json`, data: JSON.stringify({ pitchId: p.id, crop: clip.crop, frames: clip.frames.map((f, k) => ({ file: `${pad(k, 3)}.jpg`, t: f.t })) }, null, 2) });
    for (let k = 0; k < clip.frames.length; k++) {
      files.push({ name: `${dir}/${pad(k, 3)}.jpg`, data: new Uint8Array(await clip.frames[k].blob.arrayBuffer()) });
    }
  }
  // 무시한 움직임: 궤적 위 점(ball=1)도 "공처럼 보인 잡음". PC 학습이 전부 잡음으로 바꿔 쓴다.
  for (const g of ignored) {
    if (!g.patches?.items?.length) continue;
    const { patches, ...meta } = g;
    files.push({ name: `ignored/${pad(g.seq)}.json`, data: JSON.stringify({ ...meta, patch: PATCH, channels: PATCH_CH, items: patches.items }) });
    files.push({ name: `ignored/${pad(g.seq)}.bin`, data: patches.data });
  }
  const blob = new Blob(buildZip(files), { type: 'application/zip' });
  return { blob, name: `abs-${stampOf(session.startedAt)}-${session.kind}.zip` };
}

export async function buildSessionVideo(sessionId) {
  const session = await get('sessions', sessionId);
  const chunks = (await bySession('video', sessionId)).sort((a, b) => a.seq - b.seq);
  if (!chunks.length) return null;
  const type = session?.video?.mimeType || chunks[0].blob.type || 'video/webm';
  const ext = type.includes('mp4') ? 'mp4' : 'webm';
  return { blob: new Blob(chunks.map((c) => c.blob), { type }), name: `abs-${stampOf(session?.startedAt)}-video.${ext}` };
}

/** 공유 시트(아이폰) 또는 다운로드(안드로이드·PC)로 내보낸다 */
export async function deliver({ blob, name }) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return 'shared';
    } catch (e) {
      if (e.name === 'AbortError') return 'cancelled';
      console.warn('공유 실패, 다운로드로 전환', e);
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 4000);
  return 'downloaded';
}

const ZIP_README = `ABS 판정기 내보내기 파일

session.json   경기 정보 (기기, 카메라 위치, 보정값 기록, 설정, 정확도 요약)
pitches.json   투구별 전체 기록 (궤적 점, 통과 위치, 판정, 라벨)
pitches.csv    투구 요약 표 (엑셀에서 열 수 있음)
markers.json   "놓친 투구" 표시 시각
clips/NNNN/    투구 클립: 처리 영역에서 잘라낸 회색조 프레임(JPEG)과 시각(clip.json)
               crop은 원본 영상 픽셀 좌표 기준 잘라낸 영역
train/NNNN.*   AI 학습용 후보 조각. .bin = 조각마다 24×24×2바이트(밝기, 128+움직임/2),
               .json의 items = 조각별 {t, x, y, d, ball(궤적 위=1, 잡음=0)}
               PC에서: npm run train -- 내보낸파일.zip
ignored/NNNN.* 투구가 아니라고 무시한 움직임(흰 옷·장갑 등)의 조각. 형식은 train/과 같고
               .json에 무시한 이유(reason)와 시각(frameTime)이 있다. 학습 때는 전부 잡음으로 쓴다
               (근처 ±1.5초에 판정된 투구나 "놓친 투구" 표시가 있으면 뺀다)

좌표: X = 플레이트 중앙 기준 좌우(cm, 화면 오른쪽 +), Y = 지면 기준 높이(cm)
label: strike | ball | not_pitch | unknown | null(미입력)
videoTime: 전체 영상 파일 안의 대략적인 시각(초)
`;
