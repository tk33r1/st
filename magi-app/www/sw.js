/* MAGI PWA service worker — cache the app shell only.
 * API calls (/magi2/*) are always network: never cache streamed responses. */
var CACHE = 'magi-shell-v191';
// Shell files, icons included (they are committed in www/).
var CORE = [
  './', './index.html', './app.js?v=20261219_11', './web-history.js?v=20261210_1', './native-location.js?v=20261025_2', './native-widget.js?v=20261022_1', './native-background.js?v=20261025_4', './native-history.js?v=20261025_2', './native-input.js?v=20261022_1', './share-image.js?v=20261102_2', './vendor/Readability.js?v=0.6.0', './app-theme.js?v=20261022_1', './manifest.webmanifest',
  './icon-192.png', './icon-512.png', './icon-maskable-512.png'
];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    // Bypass the HTTP cache (the site sends max-age=14400): otherwise a new
    // version can re-cache stale copies, such as the HTML the host returned
    // for icons before they existed.
    return c.addAll(CORE.map(function (u) { return new Request(u, { cache: 'reload' }); }));
  }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.map(function (k) { return k.startsWith('magi-shell-') && k !== CACHE ? caches.delete(k) : null; }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;                      // never intercept POSTs (chat/react)
  var url = new URL(req.url);
  if (/\/data\/magi-emoji-[^/]+\.json$/.test(url.pathname)) return; // 絵文字の検査済みキャッシュは画面が管理する
  if (url.origin !== location.origin) return;            // only handle our own origin (never the API)
  if (url.pathname.indexOf('/magi2/') !== -1) return;    // belt-and-suspenders: never cache the API
  // Cache-first for the shell, network fallback otherwise.
  e.respondWith(caches.match(req).then(function (hit) {
    return hit || fetch(req).then(function (res) {
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(req, copy); });
      }
      return res;
    }).catch(function () { return hit; });
  }));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clients) {
    var page = new URL('./', self.location.href);
    var client = clients.find(function (item) { var url = new URL(item.url); return url.origin === page.origin && url.pathname.startsWith(page.pathname); });
    return client ? client.focus() : self.clients.openWindow(page.href);
  }));
});
