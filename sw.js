const CACHE_NAME = "tung-chu-offline-v1";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./icon.svg",
  "./manifest.webmanifest",
  "./src/manifest.json"
];

// Install: cache app shell immediately
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

// Activate: clean old caches & take control immediately
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

// Handle HTTP Range requests (required for iOS Safari <audio> playback from Cache Storage)
async function createRangeResponse(cachedResponse, rangeHeader) {
  const buffer = await cachedResponse.arrayBuffer();
  const total = buffer.byteLength;
  const match = /bytes=(\d*)-(\d*)/i.exec(rangeHeader);
  if (!match) return cachedResponse;

  let start = match[1] === "" ? 0 : parseInt(match[1], 10);
  let end = match[2] === "" ? total - 1 : parseInt(match[2], 10);

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
    return new Response(null, {
      status: 416,
      statusText: "Range Not Satisfiable",
      headers: { "Content-Range": `bytes */${total}` }
    });
  }

  end = Math.min(end, total - 1);
  const sliced = buffer.slice(start, end + 1);
  const headers = new Headers(cachedResponse.headers);
  headers.set("Content-Range", `bytes ${start}-${end}/${total}`);
  headers.set("Content-Length", String(sliced.byteLength));
  headers.set("Accept-Ranges", "bytes");
  if (!headers.get("Content-Type")) {
    headers.set("Content-Type", "audio/mpeg");
  }

  return new Response(sliced, {
    status: 206,
    statusText: "Partial Content",
    headers
  });
}

// Fetch: Cache-first for offline reliability (with Range support for iPhone Safari)
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // src/manifest.json: try network first when online so new chants are discovered, fallback to cache offline
  if (url.pathname.endsWith("/src/manifest.json") || url.pathname === "/src/manifest.json") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const fresh = await fetch(req);
          if (fresh && fresh.ok) {
            cache.put("./src/manifest.json", fresh.clone());
            return fresh;
          }
        } catch {
          // Offline
        }
        return (await cache.match(req, { ignoreSearch: true })) || (await cache.match("./src/manifest.json"));
      })
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const rangeHeader = req.headers.get("range");

      if (cached) {
        return rangeHeader ? createRangeResponse(cached, rangeHeader) : cached;
      }

      // Not cached yet -> fetch from network and save full response into Cache Storage
      try {
        const netReq = rangeHeader ? new Request(req.url, { method: "GET" }) : req;
        const fresh = await fetch(netReq);
        if (fresh && fresh.ok && fresh.status === 200) {
          cache.put(netReq.url, fresh.clone());
          return rangeHeader ? createRangeResponse(fresh, rangeHeader) : fresh;
        }
        return fresh;
      } catch {
        // Navigation fallback offline
        if (req.mode === "navigate") {
          return (await cache.match("./index.html")) || Response.error();
        }
        return Response.error();
      }
    })
  );
});

// Background precaching of all txt and mp3 files from src/manifest.json
async function notifyClients(msg) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true });
  for (const client of clients) {
    client.postMessage(msg);
  }
}

async function precacheAllAssets(assetUrls) {
  if (!Array.isArray(assetUrls) || !assetUrls.length) return;
  const cache = await caches.open(CACHE_NAME);

  const missing = [];
  for (const url of assetUrls) {
    const hit = await cache.match(url, { ignoreSearch: true });
    if (!hit) missing.push(url);
  }

  const total = assetUrls.length;
  let done = total - missing.length;

  if (!missing.length) {
    await notifyClients({ type: "PRECACHE_DONE", total, done: total });
    return;
  }

  await notifyClients({ type: "PRECACHE_PROGRESS", total, done });

  const CONCURRENCY = 6;
  let cursor = 0;

  async function worker() {
    while (cursor < missing.length) {
      const idx = cursor++;
      const url = missing[idx];
      try {
        const res = await fetch(url, { method: "GET" });
        if (res && res.ok && res.status === 200) {
          await cache.put(url, res);
        }
      } catch {
        // Skip failed file; will retry next time online
      }
      done += 1;
      await notifyClients({ type: "PRECACHE_PROGRESS", total, done });
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(CONCURRENCY, missing.length); i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  await notifyClients({ type: "PRECACHE_DONE", total, done });
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data && data.type === "PRECACHE_ALL") {
    event.waitUntil(precacheAllAssets(data.urls));
  }
});
