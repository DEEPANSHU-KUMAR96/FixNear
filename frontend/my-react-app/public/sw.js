const CACHE_VERSION = "fixnear-pwa-v1";
const SHELL_ASSETS = [
    "/",
    "/index.html",
    "/offline.html",
    "/manifest.webmanifest",
    "/favicon.ico",
    "/favicon-16x16.png",
    "/favicon-32x32.png",
    "/apple-touch-icon.png",
    "/pwa-192x192.png",
    "/pwa-512x512.png",
];

self.addEventListener("install", (event) => {
    event.waitUntil(
        caches
            .open(CACHE_VERSION)
            .then((cache) => cache.addAll(SHELL_ASSETS))
            .catch(() => undefined)
            .then(() => self.skipWaiting())
    );
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches
            .keys()
            .then((keys) =>
                Promise.all(
                    keys
                        .filter((key) => key.startsWith("fixnear-pwa-") && key !== CACHE_VERSION)
                        .map((key) => caches.delete(key))
                )
            )
            .then(() => self.clients.claim())
    );
});

const isCacheableResponse = (response) =>
    Boolean(response && response.ok && response.type === "basic");

self.addEventListener("fetch", (event) => {
    const { request } = event;
    if (request.method !== "GET") {
        return;
    }

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) {
        return;
    }

    // Never intercept backend API routes or the service worker script itself
    if (url.pathname.startsWith("/api/") || url.pathname === "/sw.js") {
        return;
    }

    // Network-first for SPA HTML navigations so fresh deployments take effect immediately
    if (request.mode === "navigate") {
        event.respondWith(
            fetch(request)
                .then((networkResponse) => {
                    if (isCacheableResponse(networkResponse)) {
                        const copy = networkResponse.clone();
                        caches.open(CACHE_VERSION).then((cache) => cache.put("/index.html", copy));
                    }
                    return networkResponse;
                })
                .catch(async () => {
                    const cachedApp = await caches.match("/index.html");
                    if (cachedApp) {
                        return cachedApp;
                    }
                    return (await caches.match("/offline.html")) || Response.error();
                })
        );
        return;
    }

    // Cache-first for Vite content-hashed bundles under /assets/
    if (url.pathname.startsWith("/assets/")) {
        event.respondWith(
            caches.match(request).then((cached) => {
                if (cached) {
                    return cached;
                }
                return fetch(request).then((networkResponse) => {
                    if (isCacheableResponse(networkResponse)) {
                        const copy = networkResponse.clone();
                        caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
                    }
                    return networkResponse;
                });
            })
        );
        return;
    }

    // Stale-while-revalidate for local icons, manifest, and static public files
    event.respondWith(
        caches.match(request).then((cached) => {
            const networkFetch = fetch(request)
                .then((networkResponse) => {
                    if (isCacheableResponse(networkResponse)) {
                        const copy = networkResponse.clone();
                        caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
                    }
                    return networkResponse;
                })
                .catch(() => cached || Response.error());

            return cached || networkFetch;
        })
    );
});
