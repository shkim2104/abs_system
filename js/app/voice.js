// 판정 음성. 우선순위:
//   1) 설정에서 올린 음성 파일 (IndexedDB)
//   2) voice/strike.mp3, voice/ball.mp3 (파일만 넣으면 교체됨)
//   3) 브라우저 한국어 음성 합성
//   4) 신호음
// 아이폰은 사용자 터치 안에서 unlock()을 한 번 불러야 소리가 난다.

import { kvGet, kvSet } from './db.js';

const CALLS = ['strike', 'ball'];

export class Voice {
  constructor(settings) {
    this.settings = settings; // {voiceMode:'auto'|'tts'|'beep'|'off', volume, phrases:{strike,ball}, boundaryTone}
    this.ctx = null;
    this.buffers = {}; // call → {buffer, source:'user'|'file'}
    this.koVoice = null;
    this.unlocked = false;
  }

  async init() {
    if ('speechSynthesis' in window) {
      const pick = () => {
        const vs = speechSynthesis.getVoices();
        this.koVoice = vs.find((v) => v.lang?.toLowerCase().startsWith('ko')) ?? null;
      };
      pick();
      speechSynthesis.addEventListener?.('voiceschanged', pick);
    }
  }

  _ensureCtx() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    return this.ctx;
  }

  /** 터치 이벤트 안에서 호출 */
  async unlock() {
    const ctx = this._ensureCtx();
    if (ctx && ctx.state !== 'running') await ctx.resume().catch(() => {});
    if (ctx && !this.unlocked) {
      const b = ctx.createBuffer(1, 1, 22050);
      const s = ctx.createBufferSource();
      s.buffer = b;
      s.connect(ctx.destination);
      s.start();
    }
    if ('speechSynthesis' in window && !this.unlocked) {
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      speechSynthesis.speak(u);
    }
    this.unlocked = true;
    await this.loadSounds();
  }

  async loadSounds() {
    const ctx = this._ensureCtx();
    if (!ctx || this.probed) return;
    this.probed = true; // 파일 확인은 한 번만 (교체하면 다시 확인)
    for (const call of CALLS) {
      if (this.buffers[call]) continue;
      let data = null;
      let source = null;
      const user = await kvGet(`voice.${call}`).catch(() => null);
      if (user?.blob) {
        data = await user.blob.arrayBuffer();
        source = 'user';
      } else {
        for (const ext of ['mp3', 'm4a', 'wav']) {
          try {
            const r = await fetch(`voice/${call}.${ext}`, { cache: 'no-cache' });
            if (r.ok && (r.headers.get('content-type') || '').startsWith('audio')) {
              data = await r.arrayBuffer();
              source = 'file';
              break;
            }
          } catch { /* 없음 */ }
        }
      }
      if (!data) continue;
      try {
        const buffer = await new Promise((res, rej) => ctx.decodeAudioData(data, res, rej));
        this.buffers[call] = { buffer, source };
      } catch (e) {
        console.warn('음성 파일을 읽을 수 없습니다', call, e);
      }
    }
  }

  /** 사용자가 고른 파일로 교체 (null이면 기본으로 되돌림) */
  async setUserSound(call, file) {
    if (file) await kvSet(`voice.${call}`, { blob: file, name: file.name });
    else await kvSet(`voice.${call}`, null);
    delete this.buffers[call];
    this.probed = false;
    await this.loadSounds();
  }

  describe() {
    const s = this.settings;
    if (s.voiceMode === 'off') return '꺼짐';
    if (s.voiceMode === 'beep') return '신호음';
    const parts = CALLS.map((c) => {
      const b = this.buffers[c];
      const name = c === 'strike' ? '스트라이크' : '볼';
      if (s.voiceMode === 'auto' && b) return `${name}: ${b.source === 'user' ? '올린 파일' : 'voice 폴더 파일'}`;
      return `${name}: ${this.koVoice || s.voiceMode === 'tts' ? '음성 합성' : '신호음'}`;
    });
    return parts.join(' · ');
  }

  /** @param {'strike'|'ball'} call */
  announce(call, { boundary = false } = {}) {
    const s = this.settings;
    if (s.voiceMode === 'off') return;
    const vol = s.volume ?? 1;
    if (s.voiceMode === 'auto' && this.buffers[call]) {
      this._play(this.buffers[call].buffer, vol);
    } else if (s.voiceMode !== 'beep' && 'speechSynthesis' in window && (this.koVoice || s.voiceMode === 'tts')) {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(s.phrases?.[call] ?? (call === 'strike' ? '스트라이크!' : '볼'));
      u.lang = 'ko-KR';
      if (this.koVoice) u.voice = this.koVoice;
      u.rate = 1.15;
      u.volume = vol;
      speechSynthesis.speak(u);
    } else {
      this._beeps(call === 'strike' ? [880, 880] : [520], vol);
    }
    if (boundary && s.boundaryTone) setTimeout(() => this._beeps([1320], vol * 0.6, 0.06), 700);
  }

  _play(buffer, vol) {
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const src = ctx.createBufferSource();
    const g = ctx.createGain();
    g.gain.value = vol;
    src.buffer = buffer;
    src.connect(g).connect(ctx.destination);
    src.start();
  }

  _beeps(freqs, vol, dur = 0.12) {
    const ctx = this._ensureCtx();
    if (!ctx) return;
    let t = ctx.currentTime + 0.01;
    for (const f of freqs) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.5 * vol, t + 0.01);
      g.gain.linearRampToValueAtTime(0, t + dur);
      o.connect(g).connect(ctx.destination);
      o.start(t);
      o.stop(t + dur + 0.02);
      t += dur + 0.08;
    }
  }
}
