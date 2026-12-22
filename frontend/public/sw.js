// Alfred service worker. Makes the app installable as a PWA and is where Web Push
// will be handled later. It deliberately caches nothing: the app needs the backend
// to be useful, and stale cached code would be worse than a clear network error.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {
  // No respondWith: every request goes to the network as usual.
});
