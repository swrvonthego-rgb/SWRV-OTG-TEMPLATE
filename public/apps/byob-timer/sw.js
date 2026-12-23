// BYOB Timer service worker: instant, offline-capable shell. Bump VERSION on every deploy.
const VERSION = '2026-12-01-1';
const SHELL = 'byob-shell-' + VERSION;
const IMAGES = 'byob-img-v1';
const ROOT = new URL('./', self.location).pathname;
const SHELL_FILES = [
  ROOT, ROOT + 'manifest.webmanifest',
  ROOT + 'fonts/barlow-condensed-400.woff2', ROOT + 'fonts/barlow-condensed-600.woff2', ROOT + 'fonts/barlow-condensed-700.woff2', ROOT + 'fonts/bebas-neue-400.woff2',
  ROOT + 'icons/icon-192.png', ROOT + 'icons/icon-512.png', ROOT + 'icons/apple-touch-icon.png', ROOT + 'icons/favicon-64.png', ROOT + 'icons/logo-96.webp', ROOT + 'icons/logo-260.webp', ROOT + 'icons/bg-640.webp', ROOT + 'icons/thumb-a.webp', ROOT + 'icons/thumb-b.webp', ROOT + 'icons/rthumb-a.webp', ROOT + 'icons/rthumb-b.webp', ROOT + 'icons/rthumb-c.webp'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => Promise.all(SHELL_FILES.map((u) => c.add(new Request(u, { cache: 'reload' })).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('byob-shell-') && k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

function timeout(ms) { return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)); }

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/')) return;               // never cache API calls
  if (req.headers.has('range')) return;                        // media streaming: leave to the browser
  if (/\.(mp3|mp4|m4a|wav|webm)(\?|$)/i.test(url.pathname)) return;

  // The page itself: network first (so updates arrive), fall back to the cached copy offline or on a slow network.
  if (req.mode === 'navigate' && url.origin === location.origin && url.pathname.startsWith(ROOT)) {
    e.respondWith((async () => {
      const cache = await caches.open(SHELL);
      try {
        const res = await Promise.race([fetch(req), timeout(3500)]);
        if (res && res.ok) cache.put(ROOT, res.clone());
        return res;
      } catch (err) {
        return (await cache.match(ROOT)) || (await cache.match(req)) || Response.error();
      }
    })());
    return;
  }

  // Own static files (fonts, icons, manifest): cache first.
  if (url.origin === location.origin && url.pathname.startsWith(ROOT)) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) caches.open(SHELL).then((c) => c.put(req, res.clone()));
      return res;
    })));
    return;
  }

  // Cloudinary images: show the cached copy instantly, refresh it in the background.
  if (url.hostname === 'res.cloudinary.com' && /\/image\//.test(url.pathname)) {
    e.respondWith(caches.open(IMAGES).then(async (c) => {
      const hit = await c.match(req);
      const net = fetch(req).then((res) => { if (res && (res.ok || res.type === 'opaque')) c.put(req, res.clone()); return res; }).catch(() => hit);
      return hit || net;
    }));
  }
});
