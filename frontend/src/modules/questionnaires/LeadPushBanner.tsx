"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui";
import { ApiRequestError, pushApi } from "@/lib/api-client";

const LATER_KEY = "rassrochka:push-later";

type ReadyPush = {
  registration: ServiceWorkerRegistration;
  publicKey: string;
};

function urlBase64ToUint8Array(value: string): Uint8Array {
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

function isIos(): boolean {
  return /iphone|ipad|ipod/i.test(window.navigator.userAgent);
}

function isStandalone(): boolean {
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return window.matchMedia("(display-mode: standalone)").matches || nav.standalone === true;
}

function hiddenForThisVisit(): boolean {
  return window.sessionStorage.getItem(LATER_KEY) === "1";
}

function errorText(err: unknown): string {
  if (err instanceof ApiRequestError) return err.message;
  if (err instanceof Error) return err.message;
  return "Не удалось включить";
}

async function saveSubscription(subscription: PushSubscription): Promise<void> {
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) {
    throw new Error("Браузер не выдал ключ уведомлений");
  }
  await pushApi.subscribe({
    endpoint: json.endpoint,
    p256dh: json.keys.p256dh,
    auth: json.keys.auth,
  });
}

export function LeadPushBanner() {
  const readyRef = useRef<ReadyPush | null>(null);
  const [mode, setMode] = useState<"hidden" | "ios-hint" | "ask" | "on" | "denied">("hidden");
  const [prepared, setPrepared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const ios = isIos();
    const standalone = isStandalone();
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      if (ios) setMode("ios-hint");
      return;
    }
    if (ios && !standalone) {
      setMode("ios-hint");
      return;
    }
    if (hiddenForThisVisit()) return;

    void navigator.serviceWorker
      .register("/sw.js")
      .then(async (registration) => {
        await navigator.serviceWorker.ready;
        const config = await pushApi.config();
        readyRef.current = { registration, publicKey: config.public_key };
        setPrepared(true);
        const existing = await registration.pushManager.getSubscription();
        if (!existing) {
          setMode("ask");
          return;
        }
        await saveSubscription(existing);
        setMode("on");
      })
      .catch((err: unknown) => {
        setError(errorText(err));
        setMode("ask");
      });
  }, []);

  function enable() {
    const ready = readyRef.current;
    if (!ready) {
      setError("Подождите секунду и нажмите ещё раз");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    ready.registration.pushManager
      .subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(ready.publicKey) as unknown as BufferSource,
      })
      .then(async (subscription) => {
        await saveSubscription(subscription);
        setMode("on");
      })
      .catch((err: unknown) => {
        const name = err instanceof DOMException ? err.name : "";
        if (name === "NotAllowedError") {
          setMode("denied");
          return;
        }
        setError(errorText(err));
      })
      .finally(() => setBusy(false));
  }

  async function sendTest() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await pushApi.test();
      if (result.sent > 0) {
        setNotice("Проверка отправлена. Текст должен появиться на экране.");
        return;
      }
      setError(result.errors[0] || "Не доставлено");
      setMode("ask");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function hide() {
    window.sessionStorage.setItem(LATER_KEY, "1");
    setMode("hidden");
  }

  if (mode === "hidden") return null;

  return (
    <div className="mb-3 rounded-xl border border-border bg-surface px-3 py-2.5 shadow-soft">
      {mode === "ios-hint" ? (
        <p className="text-xs leading-relaxed text-foreground">
          На айфоне уведомление приходит только из иконки на экране, не из Safari. Удалите старую
          иконку, откройте сайт в Safari и добавьте заново: «Поделиться» → «На экран Домой». Затем
          откройте сайт с иконки и нажмите «Разрешить». Нужен iOS 16.4 или новее.
        </p>
      ) : mode === "denied" ? (
        <p className="text-xs leading-relaxed text-foreground">
          Уведомления запрещены. На айфоне: Настройки → Уведомления → Решение Финансы → разрешить.
          Если приложения в списке нет, удалите иконку и добавьте сайт на экран заново.
        </p>
      ) : mode === "on" ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-foreground">
            Уведомления включены. Новый лид придёт текстом на экран, даже если страница закрыта.
          </p>
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void sendTest()}>
            {busy ? "Отправляем..." : "Проверить"}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-foreground">
            Нажмите «Разрешить», и новый лид придёт текстом на экран, даже если страница закрыта.
          </p>
          <Button type="button" size="sm" disabled={busy || !prepared} onClick={enable}>
            {busy ? "Включаем..." : prepared ? "Разрешить" : "Готовим..."}
          </Button>
        </div>
      )}
      {notice ? <p className="mt-1 text-[11px] text-muted">{notice}</p> : null}
      {error ? <p className="mt-1 text-[11px] text-status-danger-text">{error}</p> : null}
      <button type="button" className="mt-1 text-[11px] text-muted hover:text-foreground" onClick={hide}>
        Скрыть
      </button>
    </div>
  );
}
