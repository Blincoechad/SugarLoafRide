/* Service worker: the app itself is cache-first so it opens with no signal.
   Map tiles are cached as they are seen, and by the "Save map for offline" button. */
const SHELL = 'shell-v1';
const TILES = 'tiles-v1';
const FILES = [
  './', 'index.html', 'app.css', 'app.js', 'nav-engine.js', 'routes/index.json',
  'manifest.webmanifest', 'icon-192.png', 'icon-512.png',
  'vendor/leaflet.js', 'vendor/leaflet.css',
  'vendor/images/marker-icon.png', 'vendor/images/marker-icon-2x.png',
  'vendor/images/marker-shadow.png', 'vendor/images/layers.png', 'vendor/images/layers-2x.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then(async (c) => {
    await Promise.allSettled(FILES.map((f) => c.add(f)));
    // every route listed in the index, so they all work with no signal
    try {
      const idx = await (await fetch('routes/index.json')).json();
      await Promise.allSettled(idx.map((r) => c.add('routes/' + r.file)));
    } catch {}
  }).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== TILES).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.hostname.endsWith('tile.openstreetmap.org')) {
    e.respondWith(caches.open(TILES).then(async (cache) => {
      const hit = await cache.match(req);
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      } catch {
        return hit || new Response('', { status: 504 });
      }
    }));
    return;
  }

  if (url.origin !== location.origin) return;

  e.respondWith(caches.open(SHELL).then(async (cache) => {
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then((res) => {
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    return hit || (await net) || new Response('Offline', { status: 503 });
  }));
});
