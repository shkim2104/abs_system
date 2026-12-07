// 학습한 공 판별 모델 불러오기: model/ball-classifier.json (PC에서 `npm run train`으로 만들어 함께 배포)
// 파일이 없으면 AI 없이 기존 방식으로 판정한다.

import { BallNet } from '../core/ball-net.js';

let promise = null;

export function loadBallModel() {
  if (!promise) {
    promise = fetch('model/ball-classifier.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => (j ? BallNet.fromJSON(j) : null))
      .catch((e) => {
        console.warn('AI 모델을 불러오지 못했습니다', e);
        return null;
      });
  }
  return promise;
}

export function describeModel(m) {
  if (!m) return 'AI 모델 없음: 기존 방식으로 판정합니다. 기록을 내보내 PC에서 학습하면 생깁니다 (README 참고).';
  const s = m.meta?.stats;
  const when = m.meta?.trainedAt ? new Date(m.meta.trainedAt).toLocaleDateString() : '';
  const data = s ? ` · 학습 조각 ${s.train} · 검증 정확도 ${(s.valAcc * 100).toFixed(1)}% · 공 놓침 ${(s.valMissRate * 100).toFixed(1)}%` : '';
  return `AI 모델 있음 (${when} 학습${data})`;
}
