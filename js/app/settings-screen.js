// 설정 화면

import { storageInfo, requestPersist, openDb } from './db.js';
import { loadBallModel, describeModel } from './ball-model.js';

const $ = (id) => document.getElementById(id);

export class SettingsScreen {
  constructor({ settings, save, voice, toast, confirmAsk, version }) {
    this.S = settings;
    this.save = save;
    this.voice = voice;
    this.toast = toast;
    this.confirmAsk = confirmAsk;
    $('appVersion').textContent = version;
    this._bind();
  }

  async enter() {
    const S = this.S;
    $('setVoiceMode').value = S.voiceMode;
    $('setVolume').value = S.volume;
    $('setPhraseStrike').value = S.phrases.strike;
    $('setPhraseBall').value = S.phrases.ball;
    $('setBoundaryTone').checked = S.boundaryTone;
    $('setThreshold').value = S.threshold;
    $('setRoiScale').value = S.roiScale;
    $('setCatchDepth').value = S.catchDepthM;
    $('setMoundDist').value = S.moundDistM ?? 18.44;
    $('setRecordVideo').checked = S.recordVideo;
    $('setBitrate').value = String(S.videoBitrate);
    $('setSaveClips').checked = S.saveClips;
    $('setCollectPatches').checked = S.collectPatches;
    $('setAi').checked = S.ai;
    loadBallModel().then((m) => ($('aiStatus').textContent = describeModel(m)));
    await this.voice.loadSounds().catch(() => {});
    this._voiceDesc();
    this._storage();
  }

  _voiceDesc() {
    $('voiceDesc').textContent = `현재: ${this.voice.describe()}`;
  }

  async _storage() {
    const i = await storageInfo();
    const gb = (b) => (b / 1e9).toFixed(2);
    $('setStorage').textContent = i.quota
      ? `사용 ${gb(i.usage)}GB / 가능 ${gb(i.quota)}GB · ${i.persisted ? '저장 공간 유지됨' : '공간이 부족하면 브라우저가 지울 수 있음'}`
      : '저장 공간 정보를 알 수 없습니다';
  }

  _bind() {
    const S = this.S;
    const on = (id, ev, fn) => $(id).addEventListener(ev, async (e) => {
      await fn(e);
      this.save();
      this._voiceDesc();
    });
    on('setVoiceMode', 'change', (e) => (S.voiceMode = e.target.value));
    on('setVolume', 'input', (e) => (S.volume = +e.target.value));
    on('setPhraseStrike', 'change', (e) => (S.phrases.strike = e.target.value || '스트라이크!'));
    on('setPhraseBall', 'change', (e) => (S.phrases.ball = e.target.value || '볼'));
    on('setBoundaryTone', 'change', (e) => (S.boundaryTone = e.target.checked));
    on('setFileStrike', 'change', async (e) => {
      await this.voice.unlock();
      await this.voice.setUserSound('strike', e.target.files[0]);
      this.toast('스트라이크 음성을 바꿨습니다');
    });
    on('setFileBall', 'change', async (e) => {
      await this.voice.unlock();
      await this.voice.setUserSound('ball', e.target.files[0]);
      this.toast('볼 음성을 바꿨습니다');
    });
    on('resetVoiceFiles', 'click', async () => {
      await this.voice.setUserSound('strike', null);
      await this.voice.setUserSound('ball', null);
      this.toast('올린 음성 파일을 지웠습니다');
    });
    const num = (id, fn) => on(id, 'change', (e) => {
      const v = parseFloat(e.target.value);
      if (Number.isFinite(v)) fn(v);
    });
    num('setThreshold', (v) => (S.threshold = v));
    num('setRoiScale', (v) => (S.roiScale = v));
    num('setCatchDepth', (v) => (S.catchDepthM = v));
    num('setMoundDist', (v) => (S.moundDistM = v));
    on('setRecordVideo', 'change', (e) => (S.recordVideo = e.target.checked));
    on('setBitrate', 'change', (e) => (S.videoBitrate = +e.target.value));
    on('setSaveClips', 'change', (e) => (S.saveClips = e.target.checked));
    on('setCollectPatches', 'change', (e) => (S.collectPatches = e.target.checked));
    on('setAi', 'change', (e) => (S.ai = e.target.checked));
    $('testStrike').addEventListener('click', async () => {
      await this.voice.unlock();
      this.voice.announce('strike');
    });
    $('testBall').addEventListener('click', async () => {
      await this.voice.unlock();
      this.voice.announce('ball');
    });
    $('btnPersist').addEventListener('click', async () => {
      const ok = await requestPersist();
      this.toast(ok ? '저장 공간을 유지하도록 설정했습니다' : '브라우저가 허용하지 않았습니다 (홈 화면에 설치하면 허용될 수 있음)');
      this._storage();
    });
    $('btnWipe').addEventListener('click', async () => {
      const ok = await this.confirmAsk('폰에 저장된 모든 경기 기록·클립·영상을 영구 삭제합니다. 되돌릴 수 없습니다. 삭제할까요?');
      if (!ok) return;
      const db = await openDb();
      await new Promise((res, rej) => {
        const names = ['sessions', 'pitches', 'clips', 'markers', 'video'];
        const tx = db.transaction(names, 'readwrite');
        names.forEach((n) => tx.objectStore(n).clear());
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
      this.toast('모든 기록을 삭제했습니다');
      this._storage();
    });
  }
}
