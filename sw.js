// Denver Christmas service worker: network first for the page so updates show
// as soon as there's a connection; cached copy when offline.
const CACHE = "denver-christmas-v9";
const CORE = ["./", "index.html", "manifest.webmanifest", "icons/icon-192.png?v=5", "icons/apple-touch-icon.png?v=5"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === location.origin;
  const isFont = /fonts\.(googleapis|gstatic)\.com$/.test(url.hostname);
  if (!sameOrigin && !isFont) return;

  const appPage = sameOrigin && [new URL("./", self.registration.scope).pathname, new URL("index.html", self.registration.scope).pathname].includes(url.pathname);
  if ((req.mode === "navigate" || (sameOrigin && url.pathname.endsWith(".html"))) && !appPage) {
    // other pages (Studio): network, never stored as the app's offline copy
    e.respondWith(fetch(req, { cache: "no-store" }).catch(() => caches.match(req)));
    return;
  }
  if (req.mode === "navigate" || appPage) {
    // page: always try the network first
    e.respondWith(
      fetch(req, { cache: "no-store" })
        .then(res => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put("index.html", copy)); return res; } return caches.match("index.html").then(r => r || res); })   // an error page (say, mid-deploy) never replaces the saved app
        .catch(() => caches.match("index.html").then(r => r || caches.match("./")))
    );
    return;
  }

  // design.json (colors and styles set in Studio): same as live.json, one stored copy
  if (sameOrigin && url.pathname.endsWith("design.json")) {
    e.respondWith(
      fetch(req, { cache: "no-store" })
        .then(res => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put("design.json", copy)); } return res; })
        .catch(() => caches.match("design.json"))
    );
    return;
  }

  // live flight status: always the network, the last copy only when offline
  if (sameOrigin && url.pathname.endsWith("live.json")) {
    e.respondWith(
      fetch(req, { cache: "no-store" })
        .then(res => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put("live.json", copy)); } return res; })
        .catch(() => caches.match("live.json"))
    );
    return;
  }

  // icons, manifest, fonts: cache first, refresh in the background
  e.respondWith(
    caches.match(req).then(hit => {
      const net = fetch(req).then(res => {
        if (res.ok || res.type === "opaque") { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});

// notifications sent by the Cloudflare Worker: {title, body, tag, url}
self.addEventListener("push", e => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch (err) { m = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(typeof m.title === "string" ? m.title : "Denver Christmas", {
    body: m.body || "", tag: m.tag || undefined, icon: "icons/icon-192.png?v=5",
    data: { url: m.url || "./#today" }
  }));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "./#today", self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => {
    for (const c of cs) if ("focus" in c) { if ("navigate" in c) c.navigate(url).catch(() => {}); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
