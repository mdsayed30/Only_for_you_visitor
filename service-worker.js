/* GiftBox Visitor service worker – versioned, safe automatic updates.
   * VERSION is stamped by Deploy-Tools/make-release.py on every release, so this file changes whenever the site changes and the browser
     notices a new deploy by itself.
   * A new version is downloaded in the background into its OWN cache (only files whose hash changed are fetched; unchanged ones are copied
     from the current cache). Every file is size-checked. If anything fails the new version is thrown away and the current one keeps working.
   * An update never switches on its own while the app is open: the page shows "New update available", and only "Update now" (or the next
     time the app is opened from scratch) activates it. Only caches that start with this app's PREFIX are ever touched (Owner and Visitor are separate).
   * Supabase and every other origin are never intercepted. localStorage / IndexedDB (voice queue, notebook, session) are never touched. */
const VERSION = 'FINALISM-2027-VISITOR-PWA4';
const APP_ID = 'visitor';
const PREFIX = 'giftbox-visitor-';
const CACHE_NAME = PREFIX + VERSION;
const CORE_RE = /^\.\/(index\.html|manifest\.json|icons\/icon-(192|512|512-maskable)\.png)$/;
const FALLBACK = ['./index.html', './manifest.json', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-512-maskable.png'];
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];


async function reportProgress(payload) {
  try {
    const cs = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
    const msg = Object.assign({ type: 'UPDATE_PROGRESS', app: APP_ID, version: VERSION }, payload);
    for (const c of cs) { try { c.postMessage(msg); } catch (e) {} }
  } catch (e) {}
}

async function loadManifest() {
  try {
    const r = await fetch(new Request('./version.json?t=' + Date.now(), { cache: 'no-store' }));
    if (r.ok) { const j = await r.json(); if (j && j.files && j.version && (!j.app || j.app === APP_ID)) return j; }
  } catch (e) {}
  return null;
}
async function fetchVerified(path, meta) {
  const res = await fetch(new Request(path, { cache: 'reload' }));
  if (!res.ok) throw new Error(path + ' -> ' + res.status);
  const blob = await res.blob();
  if (meta && meta.s && blob.size !== meta.s) throw new Error(path + ' incomplete (' + blob.size + ' of ' + meta.s + ' bytes)');
  return new Response(blob, { status: 200, headers: res.headers });
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const hadActive = !!self.registration.active;                         // false = very first install, true = this is an update
    const man = await loadManifest();
    if (man && man.app && man.app !== APP_ID) throw new Error('manifest app mismatch: ' + man.app + ' != ' + APP_ID);
    if (hadActive && man && man.version !== VERSION) throw new Error('version.json (' + man.version + ') does not match this worker (' + VERSION + ') - deploy still propagating, will retry');
    const others = (await caches.keys()).filter(k => k.startsWith(PREFIX) && k !== CACHE_NAME);
    const legacy = others.some(k => /-v\d+$/.test(k));                      // installed by an older build without the update banner
    let oldCache = null, oldFiles = null;
    for (const k of others.sort().reverse()) {
      const c = await caches.open(k), r = await c.match('./version.json');
      if (r) { try { oldFiles = (await r.json()).files; oldCache = c; break; } catch (e) {} }
    }
    const list = man ? Object.keys(man.files) : FALLBACK;
    const cache = await caches.open(CACHE_NAME);
    const fetched = [], reused = [];
    let processed = 0;
    const totalFiles = list.length || 1;
    if (hadActive) await reportProgress({ stage: 'downloading', done: 0, total: totalFiles });
    try {
      for (const p of list) {
        const core = CORE_RE.test(p);
        if (!hadActive && !core) continue;                                   // first install: only the essentials now, the rest in the background
        const meta = man && man.files[p];
        try {
          if (oldCache && oldFiles && oldFiles[p] && meta && oldFiles[p].h === meta.h) {
            const r = await oldCache.match(p);
            if (r) { await cache.put(p, r); reused.push(p); continue; }
          }
          await cache.put(p, await fetchVerified(p, meta)); fetched.push(p);
        } catch (e) { if (hadActive) throw e; }
        processed++;
        if (hadActive && (processed === totalFiles || processed % 4 === 0)) {
          await reportProgress({ stage: 'downloading', done: processed, total: totalFiles });
        }                       // an update must be complete; a first install may fill the rest later
      }
      const idx = await cache.match('./index.html'); if (idx) await cache.put('./', idx.clone());
      if (man) await cache.put('./version.json', new Response(JSON.stringify(man), { headers: { 'Content-Type': 'application/json' } }));
      if (hadActive) await reportProgress({ stage: 'verifying', done: totalFiles, total: totalFiles });
      await cache.put('./__install.json', new Response(JSON.stringify({ version: VERSION, fetched, reused, at: Date.now() }), { headers: { 'Content-Type': 'application/json' } }));
      if (hadActive) await reportProgress({ stage: 'complete', done: totalFiles, total: totalFiles });
    } catch (e) {
      await caches.delete(CACHE_NAME);                                       // never leave a half-downloaded version behind
      if (hadActive) await reportProgress({ stage: 'error', message: String(e && e.message || 'Download failed') });
      throw e;                                                               // install fails -> the current version keeps running untouched
    }
    if (!hadActive || legacy) await self.skipWaiting();                      // first install, or the one-time hop from a build that has no banner
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith(PREFIX) && k !== CACHE_NAME).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

async function precacheMissing() {
  const man = await loadManifest();
  if (!man || man.version !== VERSION) return;
  const cache = await caches.open(CACHE_NAME);
  for (const p of Object.keys(man.files)) {
    try { if (await cache.match(p)) continue; await cache.put(p, await fetchVerified(p, man.files[p])); } catch (e) {}
  }
}
async function precacheUrls(urls) {
  const cache = await caches.open(CACHE_NAME);
  for (const u of urls) { try { if (await cache.match(u)) continue; const res = await fetch(new Request(u, { cache: 'reload' })); if (res && res.ok) await cache.put(u, res); } catch (e) {} }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  try {
    const res = await fetch(request);
    if (res && (res.ok || res.type === 'opaque')) { try { await cache.put(request, res.clone()); } catch (e) {} }
    return res;
  } catch (e) { return Response.error(); }
}
async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const hit = await cache.match(request, { ignoreSearch: true });
  const refresh = fetch(request, { cache: 'no-cache' }).then(res => { if (res && res.ok) cache.put(request, res.clone()).catch(() => {}); return res; }).catch(() => null);
  if (hit) return hit;
  return (await refresh) || Response.error();
}
/* Opening the app: the newest page from the network. If the network is slow and this version's saved page exists, use the saved page after 4 s.
   With no saved page it waits for the network. The saved page is only ever written by the installer above, so page and files always match. */
async function networkFirstNav(request) {
  const cache = await caches.open(CACHE_NAME);
  const saved = (await cache.match('./index.html', { ignoreSearch: true })) || (await cache.match('./', { ignoreSearch: true }));
  const net = fetch(request, { cache: 'no-cache' });
  if (!saved) {
    try { return await net; } catch (e) {
      return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title><body style="font:16px system-ui;background:#1F1030;color:#FBF4EF;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center"><p>You are offline.<br>Open this app once while online, then it works without internet.</p>',
        { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
  }
  try {
    const res = await Promise.race([net, new Promise((_, no) => setTimeout(() => no(new Error('slow')), 4000))]);
    if (res && res.ok) return res;
    return saved;
  } catch (e) { net.catch(() => {}); return saved; }
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) { if (FONT_HOSTS.includes(url.hostname)) event.respondWith(cacheFirst(req)); return; }
  if (/\/(?:version\.json|service-worker\.js)$/.test(url.pathname)) return;      // always straight from the network
  const isNav = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
  if (isNav) { event.respondWith(networkFirstNav(req)); return; }
  if (/manifest\.(?:webmanifest|json)$/.test(url.pathname)) { event.respondWith(staleWhileRevalidate(req)); return; }
  if (/\.(?:png|jpg|jpeg|gif|webp|svg|mp3|m4a|aac|wav|ogg|json|ico|woff2?|css|js)$/i.test(url.pathname)) { event.respondWith(cacheFirst(req)); return; }
  event.respondWith(staleWhileRevalidate(req));
});

self.addEventListener('message', event => {
  const d = event.data || {};
  if (d.type === 'SKIP_WAITING') self.skipWaiting();
  else if (d.type === 'PRECACHE_ALL') event.waitUntil(precacheMissing());
  else if (d.type === 'PRECACHE' && Array.isArray(d.urls)) event.waitUntil(precacheUrls(d.urls));
  else if (d.type === 'GET_VERSION' && event.ports && event.ports[0]) event.ports[0].postMessage({ version: VERSION });
});
