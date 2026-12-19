// غيّر الرقم عند كل تحديث لتنظيف النسخة القديمة
const CACHE = 'debt-app-v5';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.json',
  'fonts/fonts.css', 'fonts/tajawal-400-arabic.woff2', 'fonts/tajawal-400-latin.woff2',
  'fonts/tajawal-700-arabic.woff2', 'fonts/tajawal-700-latin.woff2',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png', 'violations-template.xlsx'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))) /* نسخة جديدة من الشبكة لا من كاش المتصفح */).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// من الكاش فورًا (يعمل بدون إنترنت) مع تحديث الكاش من الشبكة في الخلفية
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.location.origin)) return;
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then(res => { if (res.ok) c.put(e.request, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});
