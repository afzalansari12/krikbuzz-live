// Keeps the app itself available offline. The scorecard it shows comes from the copy each page saves.
const CACHE = "krikbuzz-v1";

async function saveShell() {
  const cache = await caches.open(CACHE);
  const page = await fetch("/", { cache: "no-cache" });
  if (!page.ok) return;
  const html = await page.clone().text();
  await cache.put("/", page);
  // addAll() refuses a list with repeats, and the icon is linked twice.
  const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css|png|webmanifest))"/g)].map((m) => m[1]))];
  await cache.addAll(assets);
  for (const url of assets.filter((a) => a.endsWith(".css"))) {
    const css = await (await cache.match(url)).text();
    await cache.addAll([...css.matchAll(/url\((\/assets\/[^)]+\.woff2)\)/g)].map((m) => m[1]));
  }
  // Drop files from older builds.
  const keep = new Set(assets);
  for (const req of await cache.keys()) {
    const { pathname } = new URL(req.url);
    if (/^\/assets\/.*\.(js|css)$/.test(pathname) && !keep.has(pathname)) await cache.delete(req);
  }
}

self.addEventListener("install", (e) => e.waitUntil(saveShell().then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api")) return;
  if (e.request.mode === "navigate") {
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          if (res.ok) e.waitUntil(saveShell().catch(() => {}));
          return res;
        })
        .catch(() => caches.match("/")),
    );
  } else {
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
  }
});

self.addEventListener("push", (e) => {
  const d = e.data.json();
  e.waitUntil(self.registration.showNotification(d.title, { body: d.body, tag: d.tag, renotify: true, icon: "/icon-192.png", data: d.url }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: "window" }).then((open) => (open[0] ? open[0].focus() : self.clients.openWindow(e.notification.data))),
  );
});
