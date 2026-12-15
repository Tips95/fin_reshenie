"use client";

import { useEffect, useState } from "react";

import { Button } from "@/components/ui";
import { ApiRequestError, pushApi } from "@/lib/api-client";

const DISMISS_KEY = "rassrochka:push-dismiss";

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

function dismissedRecently(): boolean {
  const raw = window.localStorage.getItem(DISMISS_KEY);
  if (!raw) return false;
  const until = Number(raw);
  return Number.isFinite(until) && until > Date.now();
}

export function LeadPushBanner() {
  const [mode, setMode] = useState<"hidden" | "ios-hint" | "ask" | "on" | "denied">("hidden");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || dismissedRecently()) return;
    const ios = isIos();
    const standalone = isStandalone();
    if (ios && !standalone) {
      setMode("ios-hint");
      return;
    }
    void navigator.serviceWorker.register("/sw.js").then(async (registration) => {
      const existing = await registration.pushManager.getSubscription();
      setMode(existing ? "on" : "ask");
    }).catch(() => setMode("hidden"));
  }, []);

  async function enable() {
    setBusy(true);
    setError(null);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setMode("denied");
        return;
      }
      const config = await pushApi.config();
      const registration = await navigator.serviceWorker.register("/sw.js");
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(config.public_key) as unknown as BufferSource,
      });
      const json = subscription.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) {
        throw new Error("Браузер не выдал ключ уведомлений");
      }
      await pushApi.subscribe({
        endpoint: json.endpoint,
        p256dh: json.keys.p256dh,
        auth: json.keys.auth,
      });
      setMode("on");
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : err instanceof Error ? err.message : "Не удалось включить");
    } finally {
      setBusy(false);
    }
  }

  function dismiss() {
    window.localStorage.setItem(DISMISS_KEY, String(Date.now() + 7 * 24 * 60 * 60 * 1000));
    setMode("hidden");
  }

  if (mode === "hidden" || mode === "on") return null;

  return (
    <div className="mb-3 rounded-xl border border-border bg-surface px-3 py-2.5 shadow-soft">
      {mode === "ios-hint" ? (
        <p className="text-xs leading-relaxed text-foreground">
          Чтобы новый лид приходил на экран айфона, удалите старую иконку и добавьте страницу заново:
          «Поделиться» → «На экран Домой». Откройте сайт с иконки и нажмите «Разрешить».
        </p>
      ) : mode === "denied" ? (
        <p className="text-xs leading-relaxed text-foreground">
          Уведомления запрещены. Разрешите их в настройках браузера или иконки на экране, иначе лид на экран не придёт.
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-foreground">
            Включите уведомления, и новый лид придёт текстом на экран, даже если страница закрыта.
          </p>
          <Button type="button" size="sm" disabled={busy} onClick={() => void enable()}>
            {busy ? "Включаем..." : "Разрешить"}
          </Button>
        </div>
      )}
      {error ? <p className="mt-1 text-[11px] text-status-danger-text">{error}</p> : null}
      <button type="button" className="mt-1 text-[11px] text-muted hover:text-foreground" onClick={dismiss}>
        Позже
      </button>
    </div>
  );
}
