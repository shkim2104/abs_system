// 기록 검토: 경기 목록 → 투구 클립 재생 → 정답(라벨) 입력 → 내보내기

import { getAll, get, bySession, put, deleteSession } from './db.js';
import { summarizePitches, LABELS } from '../core/records.js';
import { zoneCornersImage, planeToImage } from '../core/calibration.js';
import { ZONE_HALF_CM, BALL_RADIUS_CM } from '../core/constants.js';
import { CALL_COLOR, drawCallMark } from './live.js';
import { buildSessionZip, buildSessionVideo, deliver, videoTimeOf } from './exporter.js';

const $ = (id) => document.getElementById(id);
const KIND = { camera: '카메라', sim: '시뮬레이션', file: '영상 파일' };

function fmtDate(iso) {
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtSec(s) {
  if (s == null) return '';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

export class ReviewScreen {
  constructor({ toast, confirmAsk }) {
    this.toast = toast;
    this.confirmAsk = confirmAsk;
    this.canvas = $('clipCanvas');
    this.ctx = this.canvas.getContext('2d');
    this.speed = 0.25;
    this._bind();
  }

  async enter() {
    this._stopPlayer();
    $('reviewDetail').hidden = true;
    $('reviewSessions').hidden = false;
    await this._renderSessions();
  }

  leave() {
    this._stopPlayer();
  }

  async _renderSessions() {
    const box = $('reviewSessions');
    const sessions = (await getAll('sessions')).sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
    box.innerHTML = '';
    if (!sessions.length) {
      box.innerHTML = '<p class="muted">아직 저장된 경기가 없습니다.<br>경기 시작이나 연습 모드로 판정하면 이곳에 기록이 쌓입니다.</p>';
      return;
    }
    for (const s of sessions) {
      const pitches = await bySession('pitches', s.id);
      const sum = summarizePitches(pitches);
      const labeled = pitches.filter((p) => p.label).length;
      const card = document.createElement('div');
      card.className = 'session-card';
      const acc = sum.accuracy == null ? '' : ` · 정확도 ${(sum.accuracy * 100).toFixed(0)}%`;
      const video = s.video?.chunks ? ` · 영상 ${(s.video.bytes / 1e6).toFixed(0)}MB` : '';
      card.innerHTML = `
        <div class="title">${fmtDate(s.startedAt)} · ${KIND[s.kind] ?? s.kind}</div>
        <div class="muted small">투구 ${pitches.length} · 정답 입력 ${labeled}/${pitches.length}${acc} · 놓친 투구 표시 ${s.markerCount ?? 0}${s.ignoredCount ? ` · 무시한 움직임 ${s.ignoredCount}(학습용)` : ''}${video}</div>`;
      const open = document.createElement('button');
      open.textContent = '열기';
      open.className = 'primary';
      open.addEventListener('click', () => this._openSession(s.id));
      card.append(open);
      box.append(card);
    }
  }

  async _openSession(id) {
    this.session = await get('sessions', id);
    this.pitches = (await bySession('pitches', id)).sort((a, b) => a.seq - b.seq);
    this.markers = (await bySession('markers', id)).sort((a, b) => a.seq - b.seq);
    $('reviewSessions').hidden = true;
    $('reviewDetail').hidden = false;
    $('reviewTitle').textContent = `${fmtDate(this.session.startedAt)} · ${KIND[this.session.kind] ?? ''}`;
    $('btnExportVideo').hidden = !this.session.video?.chunks;
    this._renderList();
    const first = this.pitches.find((p) => !p.label) ?? this.pitches[0];
    if (first) this._select(first.id);
    else this._clearPlayer('투구 기록이 없습니다');
  }

  _visible() {
    return $('onlyUnlabeled').checked ? this.pitches.filter((p) => !p.label || p.id === this.selId) : this.pitches;
  }

  _renderSummary() {
    const s = summarizePitches(this.pitches, this.markers);
    const parts = [`투구 ${s.total} (S ${s.strikes} · B ${s.total - s.strikes})`];
    if (s.labeled) {
      parts.push(`정답 대비 정확도 ${(s.accuracy * 100).toFixed(1)}% (${s.correct}/${s.labeled})`);
      const c = s.confusion;
      parts.push(`스트라이크를 볼로 ${c.strike.ball} · 볼을 스트라이크로 ${c.ball.strike}`);
    }
    if (s.notPitch) parts.push(`투구 아님 ${s.notPitch}`);
    $('reviewSummary').textContent = parts.join(' · ');
    const sim = this.pitches.filter((p) => p.simTruth);
    if (sim.length) {
      const ok = sim.filter((p) => p.simTruth.call === p.call).length;
      $('reviewSummary').textContent += ` · 시뮬레이션 정답 일치 ${ok}/${sim.length}`;
    }
  }

  _renderList() {
    this._renderSummary();
    const list = $('pitchList');
    list.innerHTML = '';
    for (const p of this._visible()) {
      const li = document.createElement('li');
      li.dataset.id = p.id;
      if (p.id === this.selId) li.className = 'sel';
      const lab = p.label ? LABELS[p.label] : '정답 미입력';
      const wrong = p.label && (p.label === 'strike' || p.label === 'ball') && p.label !== p.call;
      li.innerHTML = `<span>#${p.seq} <span class="${p.call}">${p.call === 'strike' ? 'S' : 'B'}</span>${p.boundary ? ' · 경계' : ''}
        <span class="muted small">${p.X?.toFixed(0)}, ${p.Y?.toFixed(0)}cm${p.speedKmh ? ` · ${Math.round(p.speedKmh)}km/h` : ''}</span></span>
        <span class="lab ${p.label ? 'done' : ''} ${wrong ? 'bad' : ''}">${lab}${wrong ? ' ✗' : p.label && !wrong && p.label !== 'not_pitch' && p.label !== 'unknown' ? ' ✓' : ''}</span>`;
      li.addEventListener('click', () => this._select(p.id));
      list.append(li);
    }
    const ml = $('markerList');
    if (this.markers.length) {
      ml.innerHTML = `<b>놓친 투구 표시 ${this.markers.length}개</b> (전체 영상에서 확인): ` +
        this.markers.map((m) => `#${m.seq} ${fmtSec(videoTimeOf(this.session, m.perfMs)) || new Date(m.wallTime).toLocaleTimeString()}`).join(', ');
    } else ml.textContent = '';
  }

  async _select(id) {
    this.selId = id;
    const p = this.pitches.find((q) => q.id === id);
    if (!p) return;
    document.querySelectorAll('#pitchList li').forEach((li) => li.classList.toggle('sel', li.dataset.id === id));
    document.querySelector('#pitchList li.sel')?.scrollIntoView({ block: 'nearest' });
    document.querySelectorAll('.label-buttons button').forEach((b) => b.classList.toggle('sel', b.dataset.label === p.label));
    $('pitchNote').value = p.note || '';
    const vt = videoTimeOf(this.session, p.perfMs);
    const info = [
      `#${p.seq} 시스템 판정: ${p.call === 'strike' ? '스트라이크' : '볼'}${p.boundary ? ' (경계)' : ''}`,
      `통과 위치 좌우 ${p.X?.toFixed(1)}cm · 높이 ${p.Y?.toFixed(1)}cm · 존 여유 ${p.marginCm?.toFixed(1)}cm`,
      `존 ${p.zone.bottom}~${p.zone.top}cm${p.batter?.source === 'virtual' ? ' (가상 존, 타자 없음)' : p.batter ? ` (키 ${p.batter.height})` : ''}${p.speedKmh ? ` · 약 ${Math.round(p.speedKmh)}km/h` : ''}${vt != null ? ` · 전체 영상 ${fmtSec(vt)}` : ''}`,
    ];
    if (p.simTruth) info.push(`시뮬레이션 정답: ${p.simTruth.call === 'strike' ? '스트라이크' : '볼'}`);
    $('pitchInfo').innerHTML = info.join('<br>');
    await this._loadClip(p);
  }

  async _loadClip(p) {
    this._stopPlayer();
    const clip = p.hasClip ? await get('clips', p.id) : null;
    if (!clip?.frames?.length) {
      this._clearPlayer('저장된 클립이 없습니다');
      return;
    }
    const bitmaps = [];
    for (const f of clip.frames) {
      try {
        bitmaps.push({ t: f.t, img: await createImageBitmap(f.blob) });
      } catch {
        const url = URL.createObjectURL(f.blob);
        const img = new Image();
        img.src = url;
        await img.decode().catch(() => {});
        bitmaps.push({ t: f.t, img });
      }
    }
    this.player = { p, clip, bitmaps, k: 0, last: performance.now(), acc: 0 };
    this.canvas.width = clip.crop.w;
    this.canvas.height = clip.crop.h;
    this._startTick();
  }

  _startTick() {
    const pl = this.player;
    if (!pl) return;
    pl.last = performance.now();
    const tick = (now) => {
      if (this.player !== pl) return;
      const n = pl.bitmaps.length;
      pl.acc += (now - pl.last) / 1000;
      pl.last = now;
      const cur = pl.bitmaps[pl.k];
      const next = pl.bitmaps[(pl.k + 1) % n];
      const dt = pl.k + 1 < n ? (next.t - cur.t) / this.speed : 0.8; // 끝에서 잠깐 멈춤
      if (pl.acc >= dt) {
        pl.acc = 0;
        pl.k = (pl.k + 1) % n;
      }
      this._drawClip();
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  _drawClip() {
    const { p, clip, bitmaps, k } = this.player;
    const c = this.ctx;
    const cur = bitmaps[k];
    c.drawImage(cur.img, 0, 0);
    const ox = clip.crop.x;
    const oy = clip.crop.y;
    if (p.calibration) {
      const zc = zoneCornersImage(p.calibration, p.zone, ZONE_HALF_CM);
      c.strokeStyle = 'rgba(80,200,255,0.9)';
      c.lineWidth = 1.5;
      c.beginPath();
      zc.forEach((q, i) => (i ? c.lineTo(q.x - ox, q.y - oy) : c.moveTo(q.x - ox, q.y - oy)));
      c.closePath();
      c.stroke();
    }
    // 지금 프레임까지의 궤적
    const color = CALL_COLOR[p.call];
    c.strokeStyle = color;
    c.lineWidth = 1.5;
    c.beginPath();
    let started = false;
    for (const q of p.track) {
      if (q.t > cur.t + 1e-6) break;
      if (!started) c.moveTo(q.x - ox, q.y - oy);
      else c.lineTo(q.x - ox, q.y - oy);
      started = true;
    }
    c.stroke();
    // 포구 시점부터 존 위에 판정 위치 표시
    const tCatch = p.tCatch ?? p.track[p.track.length - 1]?.t;
    if (p.calibration && p.best?.P0 && tCatch != null && cur.t >= tCatch - 1e-6) {
      const q = planeToImage(p.calibration, p.best.P0.X, p.best.P0.Y);
      drawCallMark(c, p.call, q.x - ox, q.y - oy, Math.max(4, BALL_RADIUS_CM * p.calibration.pxPerCm), 1.5);
    }
    $('clipInfo').textContent = `프레임 ${k + 1}/${bitmaps.length} · ${this.speed}배속 · 탭하면 멈춤`;
  }

  _clearPlayer(msg) {
    this._stopPlayer();
    this.canvas.width = 400;
    this.canvas.height = 300;
    this.ctx.fillStyle = '#000';
    this.ctx.fillRect(0, 0, 400, 300);
    this.ctx.fillStyle = '#8b9aa7';
    this.ctx.font = '16px sans-serif';
    this.ctx.fillText(msg, 20, 150);
    $('clipInfo').textContent = '';
  }

  _stopPlayer() {
    cancelAnimationFrame(this._raf);
    this.player?.bitmaps.forEach((b) => b.img.close?.());
    this.player = null;
  }

  async _setLabel(label) {
    const p = this.pitches.find((q) => q.id === this.selId);
    if (!p) return;
    p.label = p.label === label ? null : label;
    p.note = $('pitchNote').value;
    p.labeledAt = new Date().toISOString();
    await put('pitches', p);
    this._renderList();
    if (p.label) {
      // 다음 미입력 투구로
      const idx = this.pitches.indexOf(p);
      const next = this.pitches.slice(idx + 1).find((q) => !q.label);
      if (next) this._select(next.id);
      else this._select(p.id);
    } else this._select(p.id);
  }

  _step(d) {
    const vis = this._visible();
    const i = vis.findIndex((q) => q.id === this.selId);
    const n = vis[i + d];
    if (n) this._select(n.id);
  }

  _bind() {
    document.querySelectorAll('.label-buttons button').forEach((b) => b.addEventListener('click', () => this._setLabel(b.dataset.label)));
    $('pitchNote').addEventListener('change', async () => {
      const p = this.pitches?.find((q) => q.id === this.selId);
      if (!p) return;
      p.note = $('pitchNote').value;
      await put('pitches', p);
    });
    $('prevPitch').addEventListener('click', () => this._step(-1));
    $('nextPitch').addEventListener('click', () => this._step(1));
    $('onlyUnlabeled').addEventListener('change', () => this._renderList());
    $('btnBackSessions').addEventListener('click', () => this.enter());
    $('clipSlower').addEventListener('click', () => (this.speed = Math.max(0.05, +(this.speed / 2).toFixed(3))));
    $('clipFaster').addEventListener('click', () => (this.speed = Math.min(1, this.speed * 2)));
    this.canvas.addEventListener('click', () => {
      if (!this.player) return;
      if (this._raf) {
        cancelAnimationFrame(this._raf);
        this._raf = 0;
      } else this._startTick();
    });
    $('btnExportZip').addEventListener('click', async () => {
      try {
        this.toast('ZIP 만드는 중…');
        const r = await buildSessionZip(this.session.id);
        const how = await deliver(r);
        if (how !== 'cancelled') this.toast(`내보냈습니다: ${r.name} (${(r.blob.size / 1e6).toFixed(1)}MB)`);
      } catch (e) {
        this.toast(`내보내기 실패: ${e.message}`, 4000);
      }
    });
    $('btnExportVideo').addEventListener('click', async () => {
      try {
        const r = await buildSessionVideo(this.session.id);
        if (!r) return this.toast('저장된 영상이 없습니다');
        const how = await deliver(r);
        if (how !== 'cancelled') this.toast(`내보냈습니다: ${r.name} (${(r.blob.size / 1e6).toFixed(0)}MB)`);
      } catch (e) {
        this.toast(`내보내기 실패: ${e.message}`, 4000);
      }
    });
    $('btnDeleteSession').addEventListener('click', async () => {
      const ok = await this.confirmAsk(`이 경기의 기록(투구 ${this.pitches.length}개, 클립, 영상)을 폰에서 영구 삭제합니다. 내보내지 않았다면 되돌릴 수 없습니다. 삭제할까요?`);
      if (!ok) return;
      await deleteSession(this.session.id);
      this.toast('삭제했습니다');
      this.enter();
    });
  }
}
