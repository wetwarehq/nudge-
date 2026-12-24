export {};
declare const self: ServiceWorkerGlobalScope;

const CACHE = "nudge-shell-v1";
const SHELL = ["/nudge/app.js", "/nudge/icon.svg"];
const serviceWorker = self;

serviceWorker.addEventListener("install", (event: ExtendableEvent) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => serviceWorker.skipWaiting()));
});

serviceWorker.addEventListener("activate", (event: ExtendableEvent) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => serviceWorker.clients.claim()),
  );
});

serviceWorker.addEventListener("fetch", (event: FetchEvent) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== serviceWorker.location.origin) return;
  if (request.mode === "navigate" && url.pathname.startsWith("/nudge/r/")) {
    event.respondWith(fetch(request).then(async (response) => {
      if (response.ok) {
        const cache = await caches.open(CACHE);
        await cache.put(request, response.clone());
      }
      return response;
    }).catch(async () => (await caches.match(request)) ?? Response.error()));
    return;
  }
  if (SHELL.includes(url.pathname)) {
    event.respondWith(caches.match(request).then((cached) => cached ?? fetch(request)));
  }
});

serviceWorker.addEventListener("push", (event: PushEvent) => {
  let value: { title?: string; body?: string; url?: string } = {};
  try {
    value = event.data?.json() as typeof value ?? {};
  } catch {
    value = { body: event.data?.text() };
  }
  const nudge = {
    id: crypto.randomUUID(),
    type: "nudge",
    text: value.body ?? "You have a new reminder.",
    url: value.url,
    ts: Date.now(),
  };
  event.waitUntil(
    Promise.all([
      serviceWorker.registration.showNotification(value.title ?? "nudge", {
        body: nudge.text,
        icon: "/nudge/icon.svg",
        badge: "/nudge/icon.svg",
        data: { url: nudge.url ?? "/nudge" },
        tag: nudge.id,
      }),
      serviceWorker.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
        for (const client of clients) client.postMessage({ type: "push", nudge });
      }),
    ]),
  );
});

serviceWorker.addEventListener("message", (event: ExtendableMessageEvent) => {
  if (event.data?.type !== "show" || !event.data.nudge) return;
  const nudge = event.data.nudge as { id: string; text: string; url?: string };
  event.waitUntil(
    serviceWorker.registration.showNotification("nudge", {
      body: nudge.text,
      icon: "/nudge/icon.svg",
      badge: "/nudge/icon.svg",
      data: { url: nudge.url ?? "/nudge" },
      tag: nudge.id,
    }),
  );
});

serviceWorker.addEventListener("notificationclick", (event: NotificationEvent) => {
  event.notification.close();
  const destination = new URL(String(event.notification.data?.url ?? "/nudge"), serviceWorker.location.origin);
  if (destination.protocol !== "https:") return;
  event.waitUntil(
    serviceWorker.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      const existing = destination.origin === serviceWorker.location.origin
        ? clients.find((client) => "focus" in client)
        : undefined;
      if (existing) {
        void existing.navigate(destination.toString());
        return existing.focus();
      }
      return serviceWorker.clients.openWindow(destination.toString());
    }),
  );
});
