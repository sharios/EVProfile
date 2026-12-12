// Service worker: makes the app installable and usable offline.
// - App shell: cached at install, served cache-first. VERSION is stamped by evc/export.py from a
//   hash of the app files, so a changed app installs a new worker and the page offers a reload.
// - Data: index/chargers/network/day files network-first (fall back to the last copy offline);
//   completed-week files never change, so cache-first.
// - Map tiles (other origins) are not cached: the OpenStreetMap tile policy forbids bulk/offline caching.
'use strict';
const VERSION = 'ebdca06af881';
const SHELL_CACHE = `evc-shell-${VERSION}`;
const DATA_CACHE = 'evc-data';
const SHELL = [
  './', 'index.html', 'engine.js', 'manifest.webmanifest',
  'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png',
  'icons/apple-touch-icon.png', 'icons/favicon-32.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL_CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, {cache: 'reload'})))));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys())
      if (k.startsWith('evc-shell-') && k !== SHELL_CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => { if (e.data === 'skipWaiting') self.skipWaiting(); });

async function networkFirst(req) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const res = await fetch(req, {cache: 'no-cache'});
    if (res.ok) cache.put(req.url.split('?')[0], res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req.url.split('?')[0]);
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req, {ignoreSearch: true});
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;  // tiles etc.: browser default
  const path = url.pathname;
  if (/\/data\/w-[^/]+\.bin\.gz$/.test(path)) return e.respondWith(cacheFirst(req, DATA_CACHE));
  if (path.includes('/data/')) return e.respondWith(networkFirst(req));
  if (req.mode === 'navigate') {
    return e.respondWith(caches.match('index.html').then(hit => hit || fetch(req)));
  }
  e.respondWith(caches.open(SHELL_CACHE).then(c => c.match(req, {ignoreSearch: true})).then(hit => hit || fetch(req)));
});
