/* Tezkar notifications service worker: shows a push and opens the page it points at. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("push", event => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (error) { payload = { title: "تذكار", body: event.data ? event.data.text() : "" }; }
  const title = payload.title || "تذكار";
  const options = {
    body: payload.body || "",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    data: { url: payload.url || "/notifications", type: payload.type || null },
    tag: payload.type || undefined
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/notifications";
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) {
      if ("focus" in client) { await client.focus(); if ("navigate" in client) await client.navigate(url); return; }
    }
    await self.clients.openWindow(url);
  })());
});
