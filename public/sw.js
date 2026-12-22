/**
 * Hesavi's Arcane Compendium - Offline-First PWA Service Worker
 * Compatible with GitHub Pages, Cloudflare Workers, and self-hosted Docker (relative './' scope).
 */
const RAW_CACHE_VERSION = '__CACHE_VERSION__';
const CACHE_NAME = RAW_CACHE_VERSION.includes('__')
  ? 'hesavi-arcane-compendium-v25'
  : RAW_CACHE_VERSION;

const INJECTED_PRECACHE = /*__PRECACHE_MANIFEST__*/ [];
const BASE_PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png',
  './data/base-classes.json',
  './data/base-races.json',
  './data/srd-supplements.json'
];
const PRECACHE_URLS = Array.from(new Set([...BASE_PRECACHE_URLS, ...INJECTED_PRECACHE]));

const GOOGLE_FONTS_CSS_URL = 'https://fonts.googleapis.com/css2?family=Cinzel+Decorative:wght@700;900&family=Cinzel:wght@600;700;800;900&family=Crimson+Pro:ital,wght@0,400;0,600;1,400&family=Inter:wght@400;500;600;700;800&display=swap';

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
            // Ignore optional URLs that are unavailable during install
          }
        })
      );
      try {
        const cssResp = await fetch(GOOGLE_FONTS_CSS_URL);
        if (cssResp && cssResp.ok) {
          await cache.put(GOOGLE_FONTS_CSS_URL, cssResp.clone());
          const cssText = await cssResp.text();
          const fontUrls = Array.from(new Set(cssText.match(/https:\/\/fonts\.gstatic\.com\/[^)"'\s]+/g) || []));
          await Promise.allSettled(
            fontUrls.map(async (fontUrl) => {
              const fontResp = await fetch(fontUrl);
              if (fontResp && (fontResp.ok || fontResp.type === 'opaque')) {
                await cache.put(fontUrl, fontResp);
              }
            })
          );
        }
      } catch (_) {
        // Offline or blocked font fetch during install is non-fatal
      }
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

  // Navigation requests & manifest.json: Network-first with 2.5s lie-fi timeout + offline fallback
  if (req.mode === 'navigate' || url.pathname.endsWith('/manifest.json')) {
    event.respondWith((async () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 2500);
      try {
        const networkResp = await fetch(req, { signal: controller.signal });
        clearTimeout(timeoutId);
        if (networkResp && networkResp.ok) {
          const copy = networkResp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return networkResp;
      } catch (_) {
        clearTimeout(timeoutId);
        const cache = await caches.open(CACHE_NAME);
        if (url.pathname.endsWith('/manifest.json')) {
          return (await cache.match(req)) || Response.error();
        }
        return (
          (await cache.match(req)) ||
          (await cache.match('./index.html')) ||
          (await cache.match('./')) ||
          Response.error()
        );
      }
    })());
    return;
  }

  // Static assets, SRD JSON packs & Google Fonts: Cache-first with background network update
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
        .catch(() => cachedResp || Response.error());

      return cachedResp || fetchPromise;
    })
  );
});
