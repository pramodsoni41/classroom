/* Keeps a copy of the portal's own pages on the device, so that a refresh without a
   network still opens the portal and a running quiz continues.
   The network always comes first; the copy is used only when it fails or is very slow.
   Calls to the web app and Google login never pass through here. */
const CACHE = "classroom-v1";
const PAGES = ["index.html", "dashboard.html", "quiz.html", "style.css", "script.js", "quiz.js"];
const FIXED = /^https:\/\/(cdn\.jsdelivr\.net\/npm\/mathjax@|fonts\.gstatic\.com\/|fonts\.googleapis\.com\/)/;   // these never change

self.addEventListener("install", e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(PAGES)));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith("classroom-") && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET") return;
  const own = url.origin === location.origin && url.pathname.startsWith(new URL("./", location).pathname);
  if (FIXED.test(req.url)) e.respondWith(copyFirst(req));
  else if (own || req.destination === "image") e.respondWith(networkFirst(req, e));
});

async function keep(key, res) {
  if (!res.ok && res.type !== "opaque") return;
  try { await (await caches.open(CACHE)).put(key, res); } catch (_) {}      // no space: carry on without a copy
}

async function copyFirst(req) {
  const hit = await caches.match(req.url);
  if (hit && (hit.type !== "opaque" || req.mode === "no-cors")) return hit;
  const res = await fetch(req);
  keep(req.url, res.clone());
  return res;
}

async function networkFirst(req, event) {
  const key = req.mode === "navigate" ? req.url.split(/[?#]/)[0] : req.url;    // quiz.html?quiz=… is one page
  const live = fetch(req).then(res => { event.waitUntil(keep(key, res.clone())); return res; });
  const copy = async () => await caches.match(key) || await caches.match(key, { ignoreSearch: true });
  let timer;
  const slow = new Promise(ok => { timer = setTimeout(ok, 5000, null); });
  try {
    const res = await Promise.race([live, slow]);
    if (res) return res;
    return await copy() || await live;
  } catch (err) {
    const hit = await copy();
    if (hit) return hit;
    throw err;
  } finally {
    clearTimeout(timer);
    live.catch(() => {});
  }
}

/* Finished quizzes that the page could not send (see outbox() in quiz.js). Throwing makes
   the browser try again later by itself. */
self.addEventListener("sync", e => { if (e.tag === "quiz-outbox") e.waitUntil(sendOutbox()); });

async function sendOutbox() {
  const box = await caches.open("quiz-outbox");
  let waiting = 0;
  for (const key of await box.keys()) {
    try {
      const item = await (await box.match(key)).json();
      const res = await fetch(item.url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(item.body) });
      const out = await res.json();
      if (out.status === "submitted" || out.status === "unauthorized") await box.delete(key); else waiting++;
    } catch (_) { waiting++; }
  }
  if (waiting) throw new Error("not sent yet");
}
