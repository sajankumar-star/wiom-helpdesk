// OM App service worker: the app opens even with no internet.
// The page shell and icons are cached; data (/api/omapp) is never cached here
// (the page keeps the last data itself and clears it on logout).
const CACHE = 'om-shell-v1';
const SHELL = ['/om/', '/om/om-logo.png', '/om/om-icon-180.png', '/om/manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  if (e.request.mode === 'navigate') {
    // the page: always the newest when online, the saved copy when offline
    e.respondWith(fetch(e.request)
      .then(r => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put('/om/', copy)); } return r; })
      .catch(() => caches.match('/om/')));
    return;
  }
  if (SHELL.includes(url.pathname)) {
    e.respondWith(caches.match(url.pathname).then(hit => hit || fetch(e.request)));
  }
});
