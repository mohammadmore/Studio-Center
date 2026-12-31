/* Shows notifications while the site is closed, and a clear page when there is no connection.
   Pages and data are never kept here: what is shown always comes from the server. */
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });

var OFFLINE = '<!DOCTYPE html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>بدون اتصال</title>' +
  '<body style="font-family:Tahoma,sans-serif;display:flex;min-height:90vh;align-items:center;justify-content:center;text-align:center;background:#0f172a;color:#e2e8f0"><div><h2>به اینترنت وصل نیستید</h2><p>اتصال را بررسی کنید و دوباره امتحان کنید.</p><a href="" style="color:#a5b4fc">تلاش دوباره</a></div></body></html>';

self.addEventListener("fetch", function (e) {
  if (e.request.mode !== "navigate" || e.request.method !== "GET") return;
  e.respondWith(fetch(e.request).catch(function () {
    return new Response(OFFLINE, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }));
});

self.addEventListener("push", function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "استودیو", {
    body: d.body || "",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    dir: "rtl",
    lang: "fa",
    icon: new URL("assets/icons/icon-192.png", self.registration.scope).href,
    badge: new URL("assets/icons/badge-96.png", self.registration.scope).href,
    data: { url: d.url || self.registration.scope },
  }));
});

self.addEventListener("notificationclick", function (e) {
  e.notification.close();
  var url = new URL((e.notification.data && e.notification.data.url) || self.registration.scope, self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
    var open = list.find(function (c) { return c.url.split("?")[0] === url.split("?")[0]; });
    if (open) return open.focus();
    return self.clients.openWindow(url);
  }));
});
