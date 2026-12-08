// ═══════════════════════════════════
//  Cecilia Bakery — Service Worker
//  Network-first + Offline Fallback + Push Notifications
// ═══════════════════════════════════

const CACHE_VERSION = 'v100';                      // bump on each release
const CACHE_NAME = `cecilia-cache-${CACHE_VERSION}`;
const OFFLINE_URL = '/offline.html';

// ── WHAT GETS SAVED: the site's own files and the libraries and fonts it loads ──
// Everything else goes straight to the network and is never saved: sign-in (Clerk, Google), the
// database on any address (matched by path), Toisko's systems, the site's own live answers and the visit
// counter's /ingest (it goes on to PostHog).
// Saved sign-in replies were handed back when the connection dropped, so sign-in could stall.
const LIBRARY_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com', 'cdn.jsdelivr.net', 'unpkg.com'];
const DATABASE_PATH = /^\/(rest|auth|storage|realtime|functions|graphql)\/v1\//;

function keepsCopy(url) {
  if (DATABASE_PATH.test(url.pathname)) return false;
  if (url.origin === self.location.origin) {
    return !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/ingest/') && url.pathname !== '/version.json';
  }
  return LIBRARY_HOSTS.includes(url.hostname);
}

// ── INSTALL: pre-cache offline page + immediately activate ──
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.add(OFFLINE_URL))
  );
  self.skipWaiting();
});

// ── MESSAGE: allow banner button to trigger skipWaiting ──
self.addEventListener('message', e => {
  if (e.data === 'skipWaiting') {
    self.skipWaiting();
  }
});

// ── ACTIVATE: delete old caches (keeping this version's, with the offline page) + claim clients ──
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// ── FETCH: network-first with offline fallback ──
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Intercept PWA Share Target POST requests
  if (event.request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const file = formData.get('media');
          if (file) {
            const cache = await caches.open('shared-images');
            await cache.put('/shared-image.jpg', new Response(file));
          }
          return Response.redirect('/admin-dashboard.html?shared-image=true', 303);
        } catch (e) {
          console.error('Share target error:', e);
          return Response.redirect('/admin-dashboard.html?shared-image-error=true', 303);
        }
      })()
    );
    return;
  }

  if (event.request.method !== 'GET') return;
  if (!url.protocol.startsWith('http')) return;
  if (!keepsCopy(url)) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() =>
        caches.match(event.request).then((cached) => {
          if (cached) return cached;
          // Only serve offline page for navigation requests (HTML pages)
          if (event.request.mode === 'navigate') {
            return caches.match(OFFLINE_URL);
          }
          // If not in cache and not navigate, we MUST return a valid Response
          return new Response('', { status: 404, statusText: 'Offline or not cached' });
        })
      )
  );
});

// ── PUSH: receive background push notifications ──
self.addEventListener('push', (event) => {
  let data = { title: 'Cecilia Bakery', body: 'You have a new notification' };

  try {
    if (event.data) data = event.data.json();
  } catch (e) {
    if (event.data) data.body = event.data.text();
  }

  const options = {
    body: data.body || '',
    icon: '/assets/logo.png',
    badge: '/assets/logo.png',
    tag: data.tag || 'cecilia-push-' + Date.now(),
    data: {
      url: data.url || '/',
      section: data.section || null
    },
    vibrate: [200, 100, 200],
    requireInteraction: true
  };

  event.waitUntil(
    self.registration.showNotification(data.title || 'Cecilia Bakery', options)
  );
});

// ── NOTIFICATION CLICK: focus app window ──
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.includes(targetUrl) && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
