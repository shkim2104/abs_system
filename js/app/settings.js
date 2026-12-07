// 앱 설정 (localStorage). 보정값도 여기에 저장해 다음 경기에 다시 쓸 수 있게 한다.

const KEY = 'abs.settings.v1';

export const DEFAULTS = {
  camera: { distanceM: 22, heightM: 1.5, offsetM: 1.0 },
  catchDepthM: 0.55,
  moundDistM: 18.44, // 투수판 ~ 홈플레이트 (구속 계산용). 리틀야구 14.02
  zone: { bottom: 45, top: 105 },
  batterHeight: 175,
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

/** 서 있는 자세 기준의 대략적인 존 높이 (cm) */
export function zoneFromHeight(h) {
  return { bottom: Math.round(h * 0.26), top: Math.round(h * 0.6) };
}
