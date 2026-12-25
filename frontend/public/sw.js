const CACHE = "handlepay-shell-v5";
const SHELL = [
  "/",
  "/manifest.webmanifest",
  "/favicon.ico?v=2",
  "/favicon-32x32.png?v=2",
  "/favicon-16x16.png?v=2",
  "/apple-touch-icon.png?v=2",
  "/icon-192.png?v=2",
  "/icon-512.png?v=2",
  "/icon-maskable-192.png?v=2",
  "/icon-maskable-512.png?v=2",
  "/handlepay-logo.png?v=2",
];
const SHELL_PATHS = new Set(SHELL.map((entry) => entry.split("?")[0]));

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)),
        ),
      ),
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;

  const isAppShell = request.mode === "navigate";
  const isStaticAsset =
    url.pathname.startsWith("/assets/") || SHELL_PATHS.has(url.pathname);
  if (!isAppShell && !isStaticAsset) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          void caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        if (isAppShell) {
          const shell = await caches.match("/");
          if (shell) return shell;
        }
        return Response.error();
      }),
  );
});
