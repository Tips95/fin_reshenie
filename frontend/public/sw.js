self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = { title: "Новый лид", body: "На принятие 20 минут.", link: "/leads" };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch {
    /* оставляем текст по умолчанию */
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || "Новый лид", {
      body: payload.body || "На принятие 20 минут.",
      icon: new URL("/brand/logo-mark.png", self.location.origin).href,
      data: { link: payload.link || "/leads" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const link = event.notification.data?.link || "/leads";
  const target = new URL(link, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windows) => {
      for (const client of windows) {
        if (client.url.startsWith(self.location.origin) && "focus" in client) {
          if ("navigate" in client) await client.navigate(target);
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
