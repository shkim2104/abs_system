import test from 'node:test';
import assert from 'node:assert/strict';
import { measureBatter, pickBatter, BatterTracker, SEG_RATIO, BATTER_DEPTH_M } from '../js/app/batter.js';
import { zoneFromHeight, DEFAULTS } from '../js/app/settings.js';

const Dp = 22;

/**
 * 플레이트 평면(cm)에 그린 사람 뼈대. 옆모습, 무릎·허리를 굽힌 타격 자세.
 * 화면에 보이는 크기는 타자가 플레이트 앞모서리보다 뒤에 서므로 Dp/(Dp+0.22) 배 작다.
 */
function skeleton(H, { footX = -90, footY = 0, kneeBend = 35, lean = 25, vis = 0.9 } = {}) {
  const s = Dp / (Dp + BATTER_DEPTH_M);
  const shank = 0.246 * H * s;
  const thigh = 0.245 * H * s;
  const trunk = 0.288 * H * s;
  const rad = (d) => (d * Math.PI) / 180;
  const ankle = { X: footX, Y: footY + 0.039 * H * s };
  // 정강이는 앞으로, 넓적다리는 뒤로 기울어 무릎이 굽는다
  const knee = { X: ankle.X + shank * Math.sin(rad(kneeBend)), Y: ankle.Y + shank * Math.cos(rad(kneeBend)) };
  const hip = { X: knee.X - thigh * Math.sin(rad(kneeBend)), Y: knee.Y + thigh * Math.cos(rad(kneeBend)) };
  const shoulder = { X: hip.X + trunk * Math.sin(rad(lean)), Y: hip.Y + trunk * Math.cos(rad(lean)) };
  const J = Array.from({ length: 33 }, () => ({ X: hip.X, Y: hip.Y + 0.2 * H * s, v: 0.2 }));
  const put = (i, p, dx = 0) => (J[i] = { X: p.X + dx, Y: p.Y, v: vis });
  put(11, shoulder); put(12, shoulder, 3);
  put(23, hip); put(24, hip, 3);
  put(25, knee); put(26, knee, 3);
  put(27, ankle); put(28, ankle, 30);
  put(29, { X: ankle.X - 5, Y: ankle.Y - 4 }); put(30, { X: ankle.X + 25, Y: ankle.Y - 4 });
  return J;
}

test('타자 키: 웅크린 타격 자세에서도 다리·몸통 마디 길이로 키를 잰다', () => {
  for (const H of [160, 175, 190]) {
    for (const [kneeBend, lean] of [[0, 0], [35, 25], [50, 35]]) {
      const m = measureBatter(skeleton(H, { kneeBend, lean }), { Dp });
      assert.ok(m, `${H}cm 자세 ${kneeBend}/${lean}`);
      assert.ok(Math.abs(m.height - H) < 1, `${H} → ${m.height}`);
    }
  }
  assert.ok(Math.abs(SEG_RATIO - (0.246 + 0.245 + 0.288)) < 1e-9);
});

test('타자 고르기: 플레이트 뒤 포수·심판, 타석 밖 사람은 빼고 타석의 사람만', () => {
  const batter = skeleton(182, { footX: 95 });
  const catcher = skeleton(175, { footX: 0 }); // 플레이트 바로 뒤
  const umpire = skeleton(178, { footX: 10, footY: 40 }); // 더 멀리 서서 발이 땅보다 높아 보임
  const onDeck = skeleton(170, { footX: 260 }); // 타석 밖
  const m = pickBatter([catcher, umpire, batter, onDeck], { Dp });
  assert.ok(m && Math.abs(m.height - 182) < 1);
  assert.equal(m.side, 'R');
  assert.equal(pickBatter([catcher, umpire, onDeck], { Dp }), null);
  // 관절이 잘 안 보이면 재지 않는다
  assert.equal(measureBatter(skeleton(180, { vis: 0.3 }), { Dp }), null);
});

test('타자 바뀜: 키가 안정되면 새 타자로 알리고, 잠깐 비켰다 돌아온 같은 타자는 새 타자가 아니다', () => {
  const trk = new BatterTracker();
  let t = 0;
  const feed = (h, n, dt = 0.5) => {
    const evs = [];
    for (let i = 0; i < n; i++) {
      t += dt;
      const ev = trk.add(t, h == null ? null : { height: h + ((i % 3) - 1) * 1.5 });
      if (ev) evs.push(ev);
    }
    return evs;
  };
  assert.deepEqual(feed(181, 8), [{ type: 'new', height: 181 }]);
  // 타자가 2초 정도 타석을 벗어났다가 돌아옴 (사라진 시간 < 2.5초 → 같은 사람이 계속 있는 것)
  assert.deepEqual(feed(null, 3), []);
  assert.deepEqual(feed(181, 6), []);
  // 4초쯤 못 찾아도(가려짐 등) 키가 정해진 타자는 그대로
  assert.deepEqual(feed(null, 8), []);
  assert.deepEqual(feed(181, 2), []);
  // 6초 넘게 비면 타자가 떠난 것 → 가상 존으로
  assert.deepEqual(feed(null, 14), [{ type: 'gone' }]);
  assert.deepEqual(feed(null, 10), []);
  // 같은 키의 사람이 다시 섬 (25초 이내) → 같은 타자
  assert.deepEqual(feed(181, 8), [{ type: 'update', height: 181 }]);
  // 비었다가 다른 키의 사람 → 새 타자
  assert.deepEqual(feed(null, 14), [{ type: 'gone' }]);
  assert.deepEqual(feed(168, 8), [{ type: 'new', height: 168 }]);
  // 키가 정해지기 전에 사라지면 떠났다고 알리지 않는다
  const t2 = new BatterTracker();
  t2.add(0, { height: 170 });
  t2.add(0.5, { height: 170 });
  assert.equal(t2.add(10, null), null);
});

test('가상 존: 타자가 없을 때 기준 키로 정규 비율 존', () => {
  assert.deepEqual(zoneFromHeight(DEFAULTS.virtualHeight), { bottom: 50, top: 101 });
});

test('존 높이: 키 기준 (KBO ABS 하단 27.64%, 상단 56.35%)', () => {
  assert.deepEqual(zoneFromHeight(175), { bottom: 48, top: 99 });
  assert.deepEqual(zoneFromHeight(160), { bottom: 44, top: 90 });
  assert.deepEqual(zoneFromHeight(190), { bottom: 53, top: 107 });
});
