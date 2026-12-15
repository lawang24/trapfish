// Service worker that makes the page cross-origin isolated on hosts that can't send the
// headers themselves (GitHub Pages). Isolation lets onnxruntime use several threads,
// which makes Trapfish about 3x faster. Hosts that can set headers (Cloudflare Pages,
// via _headers) never install it: index.html only registers it when isolation is missing.
// Every file the site loads is same-origin, so require-corp blocks nothing.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;
  e.respondWith(fetch(req).then(res => {
    if (res.status === 0) return res;   // opaque responses can't be rewritten
    const headers = new Headers(res.headers);
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }));
});
