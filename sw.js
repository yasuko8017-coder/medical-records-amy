// 醫療紀錄 家人版：離線快取
const SHELL = 'shell-v52';
const IMG_CACHE = 'full-images';
const FILES = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'logo.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== SHELL && k !== IMG_CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // 報告清晰版（Google 雲端硬碟縮圖網址）：有存就用存的，沒有就上網抓，不另外存
  if (url.hostname === 'drive.google.com' && url.pathname === '/thumbnail') {
    e.respondWith(caches.open(IMG_CACHE).then(c => c.match(e.request.url)).then(hit => hit || fetch(e.request)));
    return;
  }

  if (url.origin !== location.origin || e.request.method !== 'GET') return;

  // 資料檔一律上網抓（由頁面自己存起來）
  if (url.pathname.endsWith('/data.json') || /family-media-/.test(url.pathname)) return;

  // 網頁本身：有網路就抓最新的（最多等 4 秒），沒網路才用存的
  e.respondWith(caches.open(SHELL).then(async c => {
    const key = e.request.mode === 'navigate' ? 'index.html' : e.request;
    const hit = await c.match(key);
    const net = fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok) c.put(key, r.clone()); return r; });
    if (!hit) return net;
    return Promise.race([net, new Promise((_, no) => setTimeout(no, 4000))]).catch(() => hit);
  }));
});
