// 앱 시작점: 화면 전환, 공통 알림, 서비스 워커 등록

import { loadSettings, saveSettings } from './settings.js';
import { Voice } from './voice.js';
import { LiveScreen } from './live.js';
import { ReviewScreen } from './review.js';
import { SettingsScreen } from './settings-screen.js';
import { storageInfo, requestPersist, getAll } from './db.js';

export const VERSION = '0.2.0';
const $ = (id) => document.getElementById(id);

const S = loadSettings();
const save = () => saveSettings(S);

let toastTimer = 0;
function toast(msg, ms = 2200) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  // 경기 화면 밖에서도 보이도록 현재 화면에 붙인다
  document.querySelector('.screen:not([hidden])')?.append(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

async function confirmAsk(msg) {
  return window.confirm(msg);
}

const voice = new Voice(S);
voice.init();

const ctx = { settings: S, save, voice, toast, confirmAsk, version: VERSION, go };
const live = new LiveScreen(ctx);
const review = new ReviewScreen(ctx);
const settingsScreen = new SettingsScreen(ctx);
let current = 'home';

async function go(name, opts = {}) {
  if (current === 'review') review.leave();
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== `screen-${name}`;
  current = name;
  if (name === 'home') renderHome();
  if (name === 'guide') openGuide(opts.section);
  if (name === 'review') await review.enter();
  if (name === 'settings') await settingsScreen.enter();
  if (name === 'live') await live.enter(opts.source, opts.file);
}

async function renderHome() {
  const i = await storageInfo();
  const sessions = await getAll('sessions').catch(() => []);
  const pitches = sessions.reduce((s, x) => s + (x.pitchCount || 0), 0);
  $('homeStorage').textContent =
    `저장된 경기 ${sessions.length}개 · 투구 ${pitches}개` +
    (i.quota ? ` · 저장 공간 ${(i.usage / 1e9).toFixed(2)} / ${(i.quota / 1e9).toFixed(1)}GB` : '');
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const hint = $('installHint');
  if (!standalone) {
    hint.hidden = false;
    hint.textContent = /iPhone|iPad/.test(navigator.userAgent)
      ? '설치: Safari 공유 버튼 → "홈 화면에 추가"를 누르면 앱처럼 실행됩니다'
      : '설치: 브라우저 메뉴 → "앱 설치"를 누르면 앱처럼 실행됩니다';
  } else hint.hidden = true;
  $('firstRun').hidden = !!localStorage.getItem(FIRST_KEY);
}

// ---------- 처음 사용 안내 ----------
const FIRST_KEY = 'abs.firstRunDone';
$('btnDismissFirst').addEventListener('click', () => {
  localStorage.setItem(FIRST_KEY, '1');
  $('firstRun').hidden = true;
});

// ---------- 사용 가이드 ----------
const guideBody = $('guideBody');
const guideLinks = [...document.querySelectorAll('#guideNav a')];
function openGuide(section) {
  localStorage.setItem(FIRST_KEY, '1');
  const target = section ? document.getElementById(section) : null;
  guideBody.style.scrollBehavior = 'auto';
  guideBody.scrollTop = target ? target.offsetTop - guideBody.offsetTop : 0;
  guideBody.style.scrollBehavior = '';
  markGuideNav();
}
function markGuideNav() {
  const y = guideBody.scrollTop + guideBody.offsetTop + 40;
  let cur = guideLinks[0];
  for (const a of guideLinks) {
    const sec = document.getElementById(a.getAttribute('href').slice(1));
    if (sec && sec.offsetTop <= y) cur = a;
  }
  // 끝까지 내리면 마지막 항목
  if (guideBody.scrollTop + guideBody.clientHeight >= guideBody.scrollHeight - 4) cur = guideLinks.at(-1);
  if (cur.classList.contains('on')) return;
  for (const a of guideLinks) a.classList.toggle('on', a === cur);
  // 목차가 넘치면 고른 항목이 보이게 목차만 옮긴다 (scrollIntoView는 본문 스크롤까지 건드린다)
  const nav = $('guideNav');
  if (nav.scrollWidth > nav.clientWidth) nav.scrollLeft = cur.offsetLeft - nav.offsetLeft - 12;
  else if (nav.scrollHeight > nav.clientHeight) {
    const top = cur.offsetTop - nav.offsetTop;
    if (top < nav.scrollTop || top + cur.offsetHeight > nav.scrollTop + nav.clientHeight) nav.scrollTop = top - 12;
  }
}
guideLinks.forEach((a) =>
  a.addEventListener('click', (e) => {
    e.preventDefault();
    const sec = document.getElementById(a.getAttribute('href').slice(1));
    guideBody.scrollTop = sec.offsetTop - guideBody.offsetTop;
  }),
);
let guideRaf = 0;
guideBody.addEventListener('scroll', () => {
  cancelAnimationFrame(guideRaf);
  guideRaf = requestAnimationFrame(markGuideNav);
});

// 홈 버튼
document.querySelectorAll('[data-go]').forEach((b) =>
  b.addEventListener('click', async () => {
    await voice.unlock().catch(() => {}); // 아이폰: 터치 안에서 소리 활성화
    const target = b.dataset.go;
    if (target === 'live') {
      requestPersist();
      if (b.dataset.source === 'file') {
        $('fileInput').click();
        return;
      }
      go('live', { source: b.dataset.source });
    } else go(target, { section: b.dataset.section });
  }),
);
$('fileInput').addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (f) go('live', { source: 'file', file: f });
});

// 앱이 백그라운드로 가면 녹화·세션을 안전하게 마무리하지 않고 유지한다 (iOS는 카메라가 멈춤).
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && current === 'live') toast('앱이 가려지면 카메라가 멈출 수 있습니다');
});

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('서비스 워커 등록 실패', e));
}

go('home');
