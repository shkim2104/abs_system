// 검출 → 추적 → 판정을 하나로 묶는다. 웹앱과 테스트가 같은 코드를 쓴다.

import { BallDetector } from './detector.js';
import { PitchTracker } from './tracker.js';
import { judgePitch } from './judge.js';
import { computeRoi, ballDiameterAtPlatePx } from './calibration.js';

export class Pipeline {
  /**
   * @param {{frameWidth:number, frameHeight:number, cal:any, zone:{bottom:number,top:number},
   *          catchDepthM?:number, threshold?:number, roiScale?:number}} opts
   */
  constructor(opts) {
    this.cal = opts.cal;
    this.zone = opts.zone;
    this.catchDepthM = opts.catchDepthM ?? 0.55;
    this.roi = computeRoi(opts.cal, opts.frameWidth, opts.frameHeight, opts.roiScale ?? 1);
    const dPlate = ballDiameterAtPlatePx(opts.cal);
    this.dPlate = dPlate;
    this.detector = new BallDetector(this.roi.w, this.roi.h, {
      threshold: opts.threshold ?? 24,
      minD: Math.max(3, 0.5 * dPlate),
      maxD: Math.max(12, 3.2 * dPlate),
    });
    this.tracker = new PitchTracker();
  }

  reset() {
    this.detector.reset();
    this.tracker.reset();
  }

  /** 궤적이 처리 영역 가장자리에서 끝났으면 포수가 잡은 게 아니라 화면 밖으로 나간 것이다. */
  _leftRoi(p) {
    const { roi } = this;
    const m = Math.max(2, p.d);
    return p.x < roi.x + m || p.x > roi.x + roi.w - m || p.y < roi.y + m || p.y > roi.y + roi.h - m;
  }

  /** @param {Uint8Array} gray ROI 크기의 회색조 영상  @param {number} t 초 */
  processGray(gray, t) {
    const { roi } = this;
    const candidates = this.detector.process(gray).map((c) => ({ ...c, x: c.x + roi.x, y: c.y + roi.y }));
    const track = this.tracker.update(t, candidates);
    let pitch = null;
    if (track && !this._leftRoi(track.points[track.points.length - 1])) {
      pitch = judgePitch(track.points, this.cal, this.zone, { catchDepthM: this.catchDepthM });
      if (pitch) pitch.track = track.points;
    }
    return { candidates, pitch, tracks: this.tracker.tracks };
  }
}
