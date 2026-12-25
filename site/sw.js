// The service worker that lets Farplay be added to a phone's home screen and opened like an app (js/pwa.js registers
// it). It caches nothing: every page and file still comes fresh from the website, so an update is never held back.
// It only answers when a page can't be loaded at all, with a short note instead of the browser's own error page.
const VERSION = 'farplay-sw-v2';
const OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Farplay: offline</title>
<style>html{background:#111215;color:#efefeb;font:1.05rem/1.55 system-ui,sans-serif}
main{max-width:24em;margin:18vh auto 0;padding:26px;border:2px solid #efefeb;border-radius:8px;box-shadow:5px 5px 0 #e1403a}
small{font-family:ui-monospace,monospace;color:#ff8a84}h1{margin:.3em 0;line-height:1.1}a{color:#8eabff}</style></head>
<body><main><small>NO SIGNAL</small><h1>Can't get online</h1><p>Your Switch is fine. It's this device that has lost its
connection, so there's no way to call home yet.</p><a href="">Check again</a></main></body></html>`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  // Nothing is cached on purpose; clear anything an older version might have left behind.
  for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() =>
    new Response(OFFLINE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
