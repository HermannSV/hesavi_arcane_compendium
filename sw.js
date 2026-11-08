/**
 * Hesavi's Arcane Compendium - Offline-First PWA Service Worker
 * Compatible with Cloudflare Workers & GitHub Pages hosting (relative './' scope).
 */
const CACHE_NAME = 'hesavi-arcane-compendium-v10';

// Core files to pre-cache on install. We cache each individually via Promise.allSettled
// so whether your HTML file is named 'index.html' or
// 'hesavi_arcane_compendium_prod.html', installation succeeds cleanly.
const PRECACHE_URLS = [
  './',
  './index.html',
  './hesavi_arcane_compendium_prod.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.allSettled(
        PRECACHE_URLS.map(async (url) => {
          try {
            const response = await fetch(url, { cache: 'reload' });
            if (response && response.ok) {
              await cache.put(url, response);
            }
          } catch (_) {
            // Ignore optional alias URLs that do not exist on this host
          }
        })
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never cache Arcane Vault KV API or Edge Gatekeeper auth endpoints
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__hesavi_auth')) {
    return;
  }

  // Only handle same-origin requests and Google Fonts (for offline typography)
  const isSameOrigin = url.origin === self.location.origin;
  const isGoogleFonts =
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com';

  if (!isSameOrigin && !isGoogleFonts) return;

  // Navigation requests (HTML page load): Network-first with offline cache fallback
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((networkResp) => {
          if (networkResp && networkResp.ok) {
            const copy = networkResp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return networkResp;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE_NAME);
          return (
            (await cache.match(req)) ||
            (await cache.match('./index.html')) ||
            (await cache.match('./hesavi_arcane_compendium_prod.html')) ||
            (await cache.match('./'))
          );
        })
    );
    return;
  }

  // Static assets & Google Fonts: Cache-first with background network update (Stale-While-Revalidate)
  event.respondWith(
    caches.match(req).then((cachedResp) => {
      const fetchPromise = fetch(req)
        .then((networkResp) => {
          if (networkResp && (networkResp.ok || networkResp.type === 'opaque')) {
            const copy = networkResp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return networkResp;
        })
        .catch(() => cachedResp);

      return cachedResp || fetchPromise;
    })
  );
});
