/* Amp Room Go offline copy: keeps the Bluetooth page and its tables on the phone, so it opens
   without the PC. Only these files are handled; everything else (the PC version's /api) passes through. */
const CACHE = "ampgo-v1";
// paths next to this file: on the PC the page is /go, on GitHub Pages it's the folder's index
const BASE = new URL("./", location).pathname;
const PAGE = BASE === "/" ? "/go" : BASE;
const FILES = [PAGE, ...["bt.js", "mk2_tables.json", "factory.syx.txt", "icon.png", "icon.svg", "go-manifest.json"].map(f => BASE + f)];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("ampgo-") && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// network first (2.5 s), so a newer version from the PC is picked up at home; the saved copy otherwise
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  const key = url.pathname === PAGE + "index.html" ? PAGE : (url.pathname === "/go/" ? "/go" : url.pathname);
  if (!FILES.includes(key)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 2500);
      const r = await fetch(key, { cache: "no-store", signal: ctl.signal });
      clearTimeout(t);
      if (r.ok) { cache.put(key, r.clone()); return r; }
      throw new Error(r.status);
    } catch (err) {
      const hit = await cache.match(key);
      if (hit) return hit;
      throw err;
    }
  })());
});
