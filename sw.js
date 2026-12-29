const CACHE = 'ai-office-v12';
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icon.png',
  './logo-deepseek.png',
  './logo-kimi.png',
  './logo-doubao.png',
  './logo-workbuddy.png',
  './three.min.js',
  './config.js',
  './login.css',
  './login-scene.js',
  './login-mark.png'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  // The Worker API is cross-origin and authenticated. Never put it in the
  // offline shell cache, and never cache other origins' responses here.
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/api/')) return;
  e.respondWith(
    fetch(e.request).then(res => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy)).catch(()=>{});
      }
      return res;
    }).catch(() => caches.match(e.request))
  );
});
