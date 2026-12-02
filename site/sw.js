// The service worker that lets Farplay be added to a phone's home screen and opened like an app (js/pwa.js registers
// it). It caches nothing: every page and file still comes fresh from the website, so an update is never held back.
// It only answers when a page can't be loaded at all, with a short note instead of the browser's own error page.
const VERSION = 'farplay-sw-v2';
const OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Farplay: offline</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;
background:#17181b;color:#efefeb;text-align:center;padding:24px;box-sizing:border-box}a{color:#6f95ff}
h1{font-size:1.6rem;margin:0 0 6px}</style></head>
<body><main><h1>You're offline</h1><p>Farplay needs the internet to reach your Switch at home.</p>
<p><a href="">Try again</a></p></main></body></html>`;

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
