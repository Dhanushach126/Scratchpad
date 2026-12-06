/**
 * Scratchpad Service Worker
 * Enables PWA installability and basic shell caching.
 */
const CACHE_NAME = 'scratchpad-v3';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE);
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Skip non-GET, API routes, Supabase, and Backblaze B2 transfers
  if (
    event.request.method !== 'GET' ||
    url.pathname.startsWith('/api/') ||
    event.request.url.includes('supabase.co') ||
    event.request.url.includes('backblazeb2.com')
  ) {
    return;
  }

  event.respondWith(
    fetch(event.request).catch(() => {
      return caches.match(event.request);
    })
  );
});
