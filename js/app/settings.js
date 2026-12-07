// 앱 설정 (localStorage). 보정값도 여기에 저장해 다음 경기에 다시 쓸 수 있게 한다.

import { ZONE_TOP_RATIO, ZONE_BOTTOM_RATIO } from '../core/constants.js';

const KEY = 'abs.settings.v1';

export const DEFAULTS = {
  camera: { distanceM: 22, heightM: 1.5, offsetM: 1.0 },
  catchDepthM: 0.55,
  moundDistM: 18.44, // 투수판 ~ 홈플레이트 (구속 계산용). 리틀야구 14.02
  zone: { bottom: 48, top: 99 }, // 키 175cm 기준
  batterHeight: 175,
  batterSource: 'manual', // auto | manual | virtual
  autoBatter: true, // 카메라로 타자를 찾아 키를 자동으로 잰다 (js/app/batter.js)
  virtualHeight: 180, // 타자가 없을 때(연습) 쓰는 가상 존의 기준 키
  threshold: 24,
  roiScale: 1,
  ai: true, // 학습한 공 판별 모델(model/ball-classifier.json)이 있으면 사용
  debug: false,
  cal: null, // 실제 카메라 보정
  deviceId: '',
  zoom: null,
  focusLock: false,
  // 음성
  voiceMode: 'auto', // auto | tts | beep | off
  volume: 1,
  phrases: { strike: '스트라이크!', ball: '볼' },
  boundaryTone: false,
  // 데이터
  recordVideo: true,
  videoBitrate: 4_000_000,
  saveClips: true,
  collectPatches: true, // AI 학습용 후보 조각 저장
  // 영상 파일
  playbackRate: 0.5,
  slowFactor: 1,
};

export function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || '{}');
    return {
      ...structuredClone(DEFAULTS),
      ...s,
      camera: { ...DEFAULTS.camera, ...s.camera },
      zone: { ...DEFAULTS.zone, ...s.zone },
      phrases: { ...DEFAULTS.phrases, ...s.phrases },
    };
  } catch {
    return structuredClone(DEFAULTS);
  }
}

export function saveSettings(s) {
  localStorage.setItem(KEY, JSON.stringify(s));
}

/** 타자 키로 존 높이를 정한다 (KBO ABS: 하단 키의 27.64%, 상단 56.35%, cm) */
export function zoneFromHeight(h) {
  return { bottom: Math.round(h * ZONE_BOTTOM_RATIO), top: Math.round(h * ZONE_TOP_RATIO) };
}
