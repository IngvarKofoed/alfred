// Alfred service worker. Makes the app installable as a PWA and shows Web Push
// notifications. It deliberately caches nothing: the app needs the backend to be
// useful, and stale cached code would be worse than a clear network error.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {
  // No respondWith: every request goes to the network as usual.
});

const windows = () => self.clients.matchAll({ type: 'window', includeUncontrolled: true });

// The home-screen icon number; a push without a count leaves it alone.
async function setBadge(count) {
  if (typeof count !== 'number' || !self.navigator.setAppBadge) return;
  try {
    await (count > 0 ? self.navigator.setAppBadge(count) : self.navigator.clearAppBadge());
  } catch {
    // Badging refused (e.g. no notification permission): the notification still shows.
  }
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data?.json() ?? {};
  } catch {
    data = { body: event.data?.text() };
  }
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(data.title || 'Alfred', {
        body: data.body,
        icon: '/icon-192.png',
        badge: '/badge.png',
        data: { url: data.url || '/' },
      }),
      windows().then((list) => list.forEach((client) => client.postMessage({ type: 'refresh' }))),
      setBadge(data.badgeCount),
    ]),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || '/';
  event.waitUntil(
    windows().then(async ([client]) => {
      if (!client) {
        // Marks the window as opened for a push, so the page doesn't reset it to the top agent.
        const target = new URL(url, self.location.origin);
        target.searchParams.set('push', '');
        return self.clients.openWindow(target.href);
      }
      // The page navigates itself (see main.tsx): client.navigate() would reload it, and
      // fails for windows this worker doesn't control.
      client.postMessage({ type: 'navigate', url });
      await client.focus();
    }),
  );
});
