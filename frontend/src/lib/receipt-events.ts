const eventName = "rassrochka:receipts-changed";

// Вызывается только после успешного ответа. Между вкладками передаём сигнал без данных клиента.
export function receiptChanged<T>(result: T): T {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(eventName));
    try {
      window.localStorage.setItem(eventName, String(Date.now()) + "-" + Math.random());
    } catch {
      // При запрете хранилища остаются обновления при возврате в окно и по таймеру.
    }
  }
  return result;
}

export function watchReceipts(refresh: () => void) {
  let timer: number | undefined;
  function schedule() {
    if (document.visibilityState !== "visible") return;
    // При возврате в окно focus и visibilitychange часто приходят подряд.
    window.clearTimeout(timer);
    timer = window.setTimeout(refresh, 60);
  }
  function storage(event: StorageEvent) {
    if (event.key === eventName) schedule();
  }
  function restored(event: PageTransitionEvent) {
    if (event.persisted) schedule();
  }
  window.addEventListener(eventName, schedule);
  window.addEventListener("storage", storage);
  window.addEventListener("focus", schedule);
  window.addEventListener("pageshow", restored);
  document.addEventListener("visibilitychange", schedule);
  return () => {
    window.clearTimeout(timer);
    window.removeEventListener(eventName, schedule);
    window.removeEventListener("storage", storage);
    window.removeEventListener("focus", schedule);
    window.removeEventListener("pageshow", restored);
    document.removeEventListener("visibilitychange", schedule);
  };
}
