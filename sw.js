// 오프라인 실행용 서비스 워커: 앱 파일을 캐시해 야구장에서 인터넷 없이도 열리게 한다.
// 앱 파일을 바꾸면 VERSION을 올린다.

const VERSION = 'abs-v0.1.8';
// 자세 인식 모델(vendor/, 약 21MB)은 앱을 고쳐도 바뀌지 않으므로 따로 두고, 한 번 받으면 다시 받지 않는다.
const VENDOR = 'abs-vendor-mediapipe-1.3.0';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './js/app/main.js',
  './js/app/live.js',
  './js/app/review.js',
  './js/app/settings-screen.js',
  './js/app/settings.js',
  './js/app/sources.js',
  './js/app/voice.js',
  './js/app/db.js',
  './js/app/session-recorder.js',
  './js/app/exporter.js',
  './js/app/ball-model.js',
  './js/core/constants.js',
  './js/core/calibration.js',
  './js/core/detector.js',
  './js/core/tracker.js',
  './js/core/judge.js',
  './js/core/pipeline.js',
  './js/core/sim.js',
  './js/core/clip-buffer.js',
  './js/core/shift-monitor.js',
  './js/core/zip.js',
  './js/core/records.js',
  './js/core/patches.js',
  './js/core/ball-net.js',
  './js/app/batter.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== VENDOR).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 인터넷이 되면 항상 새 파일을 받고(받은 파일은 캐시에 갱신), 안 되면 캐시를 쓴다.
// 3초 안에 응답이 없으면(야구장의 느린 망) 캐시로 바로 연다.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  if (new URL(req.url).pathname.includes('/vendor/')) {
    e.respondWith(
      caches.open(VENDOR).then(async (cache) => {
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok && res.type === 'basic') cache.put(req, res.clone());
        return res;
      }),
    );
    return;
  }
  e.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const network = fetch(req, { cache: 'no-cache' })
        .then((res) => {
          if (res.ok && res.type === 'basic') cache.put(req, res.clone());
          return res;
        });
      const cached = await cache.match(req, { ignoreSearch: true });
      if (!cached) return network.catch(() => new Response('오프라인', { status: 503 }));
      const timeout = new Promise((res) => setTimeout(() => res(cached), 3000));
      return Promise.race([network.catch(() => cached), timeout]);
    }),
  );
});
