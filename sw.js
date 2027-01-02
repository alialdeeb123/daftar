/* Daftar service worker.
   Caches the app shell so the app installs and opens without a network.
   API calls (/api/*) are never cached and never answered from the cache. */
const CACHE = 'daftar-shell-v3';
const SHELL = [
  '/',
  '/index.html',
  '/admin.html',
  '/privacy.html',
  '/manifest.json',
  '/creator.jpg',
  '/icon-192.png',
  '/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map((url) =>
      cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
    ));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

function isApi(url) {
  return url.pathname === '/api' || url.pathname.startsWith('/api/');
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;               // questions to the API: straight to the network
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Google sign-in, fonts: never intercepted
  if (isApi(url)) return;                          // answers are always live, never cached

  const isPage = req.mode === 'navigate' || req.destination === 'document';

  if (isPage) {
    // Pages: network first, so a new upload shows up immediately; cache only as offline fallback.
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok) {
          const cache = await caches.open(CACHE);
          cache.put(req, fresh.clone()).catch(() => {});
        }
        return fresh;
      } catch (err) {
        const cache = await caches.open(CACHE);
        const hit = (await cache.match(req)) || (await cache.match(url.pathname)) || (await cache.match('/index.html'));
        return hit || new Response('', { status: 504, statusText: 'offline' });
      }
    })());
    return;
  }

  // Static files (icons, manifest): cache first, refreshed in the background.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    const network = fetch(req).then((res) => {
      if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    }).catch(() => null);
    return hit || (await network) || new Response('', { status: 504, statusText: 'offline' });
  })());
});
