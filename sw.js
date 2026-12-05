// LIFE QUEST のサービスワーカー
// Macにつながらないときも、画面（と最後に見た写真）をiPhoneの中から出す。
// 画面のファイルは「まずMacに取りに行き、だめならiPhoneの控え」を使う（直した版がすぐ届くように）。
const CACHE = 'lq-shell-20261205154426';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'icon.svg', 'manifest.webmanifest', 'config.js'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.includes('/api/')) return; // データは app.js が扱う

  // 写真：一度見たものはiPhoneに残す
  if (url.pathname.includes('/photos/')) {
    e.respondWith(caches.open(CACHE).then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }));
    return;
  }

  // 画面：Macに取りに行き（4秒で諦める）、だめなら控え
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    try {
      const res = await withTimeout(fetch(e.request), 4000);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    } catch {
      const hit = (await c.match(e.request)) || (url.pathname.endsWith('/') ? await c.match('index.html') : null);
      return hit || new Response('オフラインです', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  })());
});
