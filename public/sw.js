// Saves only the offline page. Never a status, so an old "all good" can't look current.
const CACHE = "skyvault-nas-1", SHELL = ["/offline.html", "/app.css"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.mode === "navigate") e.respondWith(fetch(e.request).catch(() => caches.match("/offline.html")));
});
self.addEventListener("push", (e) => {
  let d = {}; try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(String(d.t || "Skyvault").slice(0, 60), { body: String(d.b || "").slice(0, 200), icon: "/icon-192.png", tag: String(d.a || "skyvault") }));
});
self.addEventListener("notificationclick", (e) => { e.notification.close(); e.waitUntil(self.clients.openWindow("/#/alerts")); });
