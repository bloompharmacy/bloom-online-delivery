/* Bloom Online Delivery — driver app service worker.
 *
 * Scope: ./delivery.html only (registered from delivery.html), so the admin,
 * handover and portal pages are never controlled by it.
 *
 * - Cross-origin requests (Firebase / Firestore / Auth / Functions, gstatic SDK,
 *   fonts, CDNs) are NOT touched: no respondWith, the browser handles them as usual.
 * - Same-origin GETs are network-first (HTML revalidated every time), so a new
 *   deploy is picked up on the next load; the cached copy is used only offline.
 * - Bump VERSION to drop old caches; skipWaiting + clients.claim apply it at once.
 */
const VERSION = 'v1';
const CACHE = 'bloom-os-driver-' + VERSION;
const SHELL = ['./delivery.html', './manifest-driver.json', './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL))
      .catch(() => {})            // offline install still succeeds; cache fills on use
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => k.startsWith('bloom-os-driver-') && k !== CACHE)
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;     // Firebase & CDNs: untouched

  const isPage = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
  event.respondWith((async () => {
    try {
      const res = await fetch(req, isPage ? {cache: 'no-cache'} : undefined);
      if (res && res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(isPage ? './delivery.html' : req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const hit = await caches.match(isPage ? './delivery.html' : req, {ignoreSearch: isPage});
      if (hit) return hit;
      throw err;
    }
  })());
});
