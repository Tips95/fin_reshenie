self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

const pushUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function leadTarget(link) {
  for (const prefix of ["/questionnaires/", "/civil-cases/"]) {
    if (typeof link === "string" && link.startsWith(prefix) && pushUuid.test(link.slice(prefix.length))) return link;
  }
  const id = typeof link === "string" && link.startsWith("/leads?lead_id=")
    ? link.slice("/leads?lead_id=".length)
    : "";
  return pushUuid.test(id) ? `/leads?lead_id=${id}` : "/leads";
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch {
    /* оставляем текст по умолчанию */
  }
  // Старые сообщения могут содержать имя и заметки. Не показываем сырой текст.
  const test = payload.title === "Проверка уведомлений";
  const link = leadTarget(payload.link);
  const visit = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(payload.appointment_time);
  event.waitUntil(
    self.registration.showNotification(test ? "Проверка уведомлений" : visit ? "Приём в офисе" : "Новый лид", {
      body: test ? "Проверка этого устройства." : visit ? "Встреча в " + payload.appointment_time + " МСК" : "Откройте раздел «Входящие».",
      icon: new URL("/brand/logo-mark.png", self.location.origin).href,
      tag: link !== "/leads" ? link : "",
      data: { link, deliveryId: payload.delivery_id },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { link, deliveryId } = event.notification.data || {};
  const target = new URL(leadTarget(link), self.location.origin);
  if (pushUuid.test(deliveryId)) target.hash = `push=${deliveryId}`;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windows) => {
      for (const client of windows) {
        if (new URL(client.url).origin === self.location.origin && "navigate" in client) {
          try {
            const opened = await client.navigate(target.href);
            if (opened) return await opened.focus();
          } catch {
            // Вкладка могла закрыться во время перехода.
          }
        }
      }
      return self.clients.openWindow(target.href);
    }),
  );
});
