// 카메라 보정: 투수 뒤에서 찍은 화면의 홈플레이트 앞쪽 모서리(투수 쪽 직선) 양 끝 두 점으로
// "플레이트 평면" 좌표계를 만든다.
//
// 플레이트 평면 = 홈플레이트 앞쪽 모서리를 지나는 수직 평면.
//   X: 오른쪽(화면 기준) +, 플레이트 중앙이 0 (cm)
//   Y: 위쪽 +, 지면이 0 (cm)
// 카메라가 약 20m 떨어져 있어 이 평면 근처는 거의 정사영처럼 보이므로,
// 화면 좌표 → 평면 좌표는 회전 + 축척(픽셀/cm)으로 충분히 근사된다.

import { PLATE_WIDTH_CM, BALL_DIAMETER_CM } from './constants.js';

/**
 * @param {{x:number,y:number}} a 앞쪽 모서리 한쪽 끝 (원본 영상 픽셀)
 * @param {{x:number,y:number}} b 앞쪽 모서리 다른 쪽 끝
 * @param {{distanceM:number,heightM:number,offsetM:number}} camera 카메라 위치
 * @param {{width:number,height:number}} frame 보정할 때의 영상 크기
 */
export function buildCalibration(a, b, camera, frame) {
  const [L, R] = a.x <= b.x ? [a, b] : [b, a];
  const dx = R.x - L.x;
  const dy = R.y - L.y;
  const lenPx = Math.hypot(dx, dy);
  if (lenPx < 8) throw new Error('두 점이 너무 가깝습니다. 플레이트 양 끝을 탭하세요.');
  return {
    L: { x: L.x, y: L.y },
    R: { x: R.x, y: R.y },
    pxPerCm: lenPx / PLATE_WIDTH_CM,
    angle: Math.atan2(dy, dx),
    origin: { x: (L.x + R.x) / 2, y: (L.y + R.y) / 2 },
    camera: { ...camera },
    frame: { width: frame.width, height: frame.height },
  };
}

export function withCamera(cal, camera) {
  return cal ? { ...cal, camera: { ...camera } } : cal;
}

/** 화면 픽셀 → 플레이트 평면 cm */
export function imageToPlane(cal, x, y) {
  const c = Math.cos(-cal.angle);
  const s = Math.sin(-cal.angle);
  const dx = x - cal.origin.x;
  const dy = y - cal.origin.y;
  const rx = dx * c - dy * s;
  const ry = dx * s + dy * c;
  return { X: rx / cal.pxPerCm, Y: -ry / cal.pxPerCm };
}

/** 플레이트 평면 cm → 화면 픽셀 */
export function planeToImage(cal, X, Y) {
  const rx = X * cal.pxPerCm;
  const ry = -Y * cal.pxPerCm;
  const c = Math.cos(cal.angle);
  const s = Math.sin(cal.angle);
  return { x: cal.origin.x + rx * c - ry * s, y: cal.origin.y + rx * s + ry * c };
}

/** 플레이트 위치에서 공이 화면에 보이는 지름 (픽셀) */
export function ballDiameterAtPlatePx(cal) {
  return BALL_DIAMETER_CM * cal.pxPerCm;
}

/**
 * 화면에서 읽은 평면 좌표 P0는 "공이 플레이트 앞면에 있다"고 가정한 값이다.
 * 실제로 공이 앞면보다 depthM 만큼 뒤(포수 쪽)에 있으면 카메라 시선을 따라 연장해 실제 위치를 구한다.
 */
export function planeToPhysical(cal, P0, depthM) {
  const cam = cal.camera;
  const D = cam.distanceM;
  const k = (D + depthM) / D;
  const cx = cam.offsetM * 100;
  const cy = cam.heightM * 100;
  return { X: cx + (P0.X - cx) * k, Y: cy + (P0.Y - cy) * k };
}

/** 스트라이크존 앞면 사각형의 화면 좌표 4점 */
export function zoneCornersImage(cal, zone, halfWidthCm) {
  return [
    planeToImage(cal, -halfWidthCm, zone.top),
    planeToImage(cal, halfWidthCm, zone.top),
    planeToImage(cal, halfWidthCm, zone.bottom),
    planeToImage(cal, -halfWidthCm, zone.bottom),
  ];
}

/** 처리할 관심 영역(ROI): 존 주변만 잘라 처리해 속도를 확보한다. */
export function computeRoi(cal, frameW, frameH, roiScale = 1) {
  const halfX = 160 * roiScale;
  const top = 280 * roiScale;
  const pts = [
    planeToImage(cal, -halfX, top),
    planeToImage(cal, halfX, top),
    planeToImage(cal, halfX, -40),
    planeToImage(cal, -halfX, -40),
  ];
  let x0 = Math.floor(Math.min(...pts.map((p) => p.x)));
  let x1 = Math.ceil(Math.max(...pts.map((p) => p.x)));
  let y0 = Math.floor(Math.min(...pts.map((p) => p.y)));
  let y1 = Math.ceil(Math.max(...pts.map((p) => p.y)));
  x0 = Math.max(0, x0);
  y0 = Math.max(0, y0);
  x1 = Math.min(frameW, x1);
  y1 = Math.min(frameH, y1);
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}
