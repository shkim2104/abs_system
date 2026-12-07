// 검출 → 추적 → 판정을 하나로 묶는다. 웹앱과 테스트가 같은 코드를 쓴다.

import { BallDetector } from './detector.js';
import { PitchTracker } from './tracker.js';
import { judgePitch } from './judge.js';
import { computeRoi, ballDiameterAtPlatePx } from './calibration.js';
import { extractPatch, patchToInput, PATCH_BYTES } from './patches.js';

export class Pipeline {
  /**
   * @param {{frameWidth:number, frameHeight:number, cal:any, zone:{bottom:number,top:number},
   *          catchDepthM?:number, moundDistM?:number, threshold?:number, roiScale?:number,
   *          classifier?:import('./ball-net.js').BallNet|null, aiThreshold?:number, aiMax?:number}} opts
   *   classifier: 학습한 공 판별 모델. 있으면 후보마다 공일 확률을 매겨 낮은 것은 버린다.
   */
  constructor(opts) {
    this.cal = opts.cal;
    this.zone = opts.zone;
    this.catchDepthM = opts.catchDepthM ?? 0.55;
    this.moundDistM = opts.moundDistM ?? 18.44;
    this.roi = computeRoi(opts.cal, opts.frameWidth, opts.frameHeight, opts.roiScale ?? 1);
    const dPlate = ballDiameterAtPlatePx(opts.cal);
    this.dPlate = dPlate;
    this.detector = new BallDetector(this.roi.w, this.roi.h, {
      threshold: opts.threshold ?? 24,
      minD: Math.max(3, 0.5 * dPlate),
      maxD: Math.max(12, 3.2 * dPlate),
    });
    this.tracker = new PitchTracker();
    this.classifier = opts.classifier ?? null;
    this.aiThreshold = opts.aiThreshold ?? this.classifier?.threshold ?? 0.5;
    this.aiMax = opts.aiMax ?? 12; // 한 프레임에 판별할 최대 후보 수 (폰 계산량 제한)
    this.prevGray = null;
    this._patch = new Uint8Array(PATCH_BYTES);
    this._input = null;
  }

  reset() {
    this.detector.reset();
    this.tracker.reset();
    this.prevGray = null;
  }

  /** 후보마다 공일 확률(ai)을 매긴다. 처리 영역 좌표의 후보를 받는다. */
  _score(gray, raw) {
    const { w, h } = this.roi;
    const prev = this.prevGray ?? gray;
    const order = raw.map((c, i) => i).sort((a, b) => raw[b].contrast - raw[a].contrast);
    order.forEach((i, rank) => {
      const c = raw[i];
      if (rank >= this.aiMax) {
        c.ai = 0;
        return;
      }
      extractPatch(gray, prev, w, h, c.x, c.y, c.d, this._patch, 0);
      this._input = patchToInput(this._patch, 0, this._input ?? undefined);
      c.ai = this.classifier.forward(this._input);
    });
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
    const raw = this.detector.process(gray);
    if (this.classifier && raw.length) this._score(gray, raw);
    if (this.classifier) {
      if (!this.prevGray) this.prevGray = new Uint8Array(gray.length);
      this.prevGray.set(gray);
    }
    // rawCandidates: 판별 전 전체 후보 (학습 데이터 수집용), candidates: 추적에 쓰는 후보
    const rawCandidates = raw.map((c) => ({ ...c, x: c.x + roi.x, y: c.y + roi.y }));
    const candidates = this.classifier ? rawCandidates.filter((c) => c.ai >= this.aiThreshold) : rawCandidates;
    const track = this.tracker.update(t, candidates);
    let pitch = null;
    let rejected = null; // 궤적은 끝났지만 투구가 아니라고 본 것 (이유 표시용)
    if (track && !this._leftRoi(track.points[track.points.length - 1])) {
      pitch = judgePitch(track.points, this.cal, this.zone, {
        catchDepthM: this.catchDepthM,
        moundDistM: this.moundDistM,
        onReject: (r) => { rejected = { ...r, t, track: track.points }; },
      });
      if (pitch) pitch.track = track.points;
    }
    return { candidates, rawCandidates, pitch, rejected, tracks: this.tracker.tracks };
  }
}
