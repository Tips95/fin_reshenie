"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui";
import { ApiRequestError, pushApi } from "@/lib/api-client";
import { useAuth } from "@/modules/auth/AuthProvider";

const LATER_KEY = "rassrochka:push-later";

type ReadyPush = {
  registration: ServiceWorkerRegistration;
  publicKey: string;
  current: PushSubscription | null;
};

type Diagnostics = Awaited<ReturnType<typeof pushApi.status>>;
type Mode = "hidden" | "ios-hint" | "ask" | "on" | "denied" | "repair" | "retry" | "unsupported";

const labels: Record<string, string> = {
  queued: "в очереди",
  sending: "отправляется",
  retry: "ожидает повтора",
  failed: "ошибка отправки",
  cancelled: "отменено",
  accepted: "принято сервисом",
};

function dateLabel(value: string) {
  return new Date(value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
}

function urlBase64ToUint8Array(value: string): Uint8Array {
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

function isIos(): boolean {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return window.matchMedia("(display-mode: standalone)").matches || nav.standalone === true;
}

function errorText(err: unknown): string {
  if (err instanceof ApiRequestError) return err.message;
  return "Не удалось обновить уведомления. Попробуйте ещё раз.";
}

async function saveSubscription(subscription: PushSubscription, publicKey: string): Promise<void> {
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) {
    throw new Error("Браузер не выдал ключ уведомлений");
  }
  await pushApi.subscribe({
    endpoint: json.endpoint,
    p256dh: json.keys.p256dh,
    auth: json.keys.auth,
    vapid_key: publicKey,
    device: isIos() ? (/iphone/i.test(navigator.userAgent) ? "iPhone" : "iPad")
      : /android/i.test(navigator.userAgent) ? "Android" : "Браузер",
  });
}

export function LeadPushBanner() {
  const { user } = useAuth();
  return user ? <PushPanel key={user.id} userId={user.id} /> : null;
}

function PushPanel({ userId }: { userId: string }) {
  const laterKey = `${LATER_KEY}:${userId}`;
  const readyRef = useRef<ReadyPush | null>(null);
  const [mode, setMode] = useState<Mode>("hidden");
  const [status, setStatus] = useState<Diagnostics | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
      if ((isIos() && !isStandalone()) || !supported) {
        setMode(isIos() ? "ios-hint" : "unsupported");
        setStatus(await pushApi.status({}));
        return;
      }
      await navigator.serviceWorker.register("/sw.js");
      const registration = await navigator.serviceWorker.ready;
      const current = await registration.pushManager.getSubscription();
      const keys = current?.toJSON().keys;
      const [config, info] = await Promise.all([
        pushApi.config(),
        pushApi.status({ endpoint: current?.endpoint, p256dh: keys?.p256dh, auth: keys?.auth }),
      ]);
      const publicKey = config.public_key;
      readyRef.current = { registration, publicKey, current };
      setStatus(info);
      const device = info.devices.find((row) => row.current);
      const key = current?.options?.applicationServerKey;
      const expected = urlBase64ToUint8Array(publicKey);
      const changed = key && (key.byteLength !== expected.length ||
        new Uint8Array(key).some((byte, index) => byte !== expected[index]));
      const expired = current?.expirationTime != null && current.expirationTime <= Date.now();
      if (Notification.permission === "denied") setMode("denied");
      else if (!current) setMode("ask");
      else if (device?.can_refresh && key && !changed && !expired && Notification.permission === "granted") {
        // Only refresh browser-rotated keys for this user's existing, active endpoint.
        await saveSubscription(current, publicKey);
        const updated = await pushApi.status({ endpoint: current.endpoint, p256dh: keys?.p256dh, auth: keys?.auth });
        setStatus(updated);
        setMode(updated.devices.some(row => row.current && !row.reconnect) ? "on" : "repair");
      }
      else if (!device || device.reconnect || changed || expired || Notification.permission !== "granted") {
        setMode("repair");
      } else setMode("on");
    } catch (err) {
      setMode("retry");
      setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    function checkClick() {
      const id = /^#push=([0-9a-f-]{36})$/i.exec(window.location.hash)?.[1];
      if (id) {
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
        void pushApi.opened(id).then(refresh).catch(() => {});
      } else if (!sessionStorage.getItem(laterKey)) {
        void refresh();
      }
    }
    checkClick();
    window.addEventListener("hashchange", checkClick);
    return () => window.removeEventListener("hashchange", checkClick);
  }, [laterKey, refresh]);

  async function act(action: "enable" | "test" | "disconnect" | "refresh") {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const ready = readyRef.current;
      if (!ready || action === "refresh") return;
      if (action === "enable") {
        // iOS требует непосредственного нажатия пользователя, без предварительного запроса к API.
        const subscription = await ready.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(ready.publicKey) as BufferSource,
        });
        await saveSubscription(subscription, ready.publicKey);
      } else {
        const current = await ready.registration.pushManager.getSubscription();
        if (!current || current.endpoint !== ready.current?.endpoint) {
          setNotice("Подписка изменилась. Проверьте её состояние.");
          return;
        }
        if (action === "disconnect") {
          await Promise.all([current.unsubscribe(), pushApi.unsubscribe(current.endpoint)]);
          if (mode === "repair") setNotice("Теперь нажмите «Разрешить» для новой подписки.");
        } else {
          const result = await pushApi.test(current.endpoint);
          if (result.sent) setNotice("Сервис принял проверку. Показ на экране не подтверждён.");
          else setError(result.errors[0] || "Сервис не принял проверку.");
        }
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  function hide() {
    window.sessionStorage.setItem(laterKey, "1");
    setMode("hidden");
  }

  if (mode === "hidden") return null;

  return (
    <div className="mb-3 rounded-xl border border-border bg-surface px-3 py-2.5 shadow-soft">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <p className="min-w-0 flex-1 leading-relaxed text-foreground">
          {mode === "ios-hint" && "iOS 16.4+: Safari → Поделиться → На экран Домой. Откройте сайт с иконки."}
          {mode === "unsupported" && "Этот браузер не поддерживает уведомления."}
          {mode === "denied" && "Разрешите уведомления в настройках устройства или браузера."}
          {mode === "on" && "Уведомления о лидах и приёмах подключены на этом устройстве."}
          {mode === "ask" && "Включить уведомления о новых лидах и приёмах на этом устройстве?"}
          {mode === "repair" && "Подписка неактуальна. Заменить её на этом устройстве?"}
          {mode === "retry" && "Не удалось проверить подписку."}
        </p>
        {mode !== "ios-hint" && mode !== "unsupported" && (
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void act(
            mode === "on" ? "test" : mode === "ask" ? "enable" : mode === "repair" ? "disconnect" : "refresh"
          )}>
            {busy ? "Подождите…" : mode === "on" ? "Проверить" : mode === "ask" ? "Разрешить"
              : mode === "repair" ? "Переподключить" : "Обновить"}
          </Button>
        )}
        <button type="button" className="text-muted hover:text-foreground" disabled={busy} onClick={hide}>
          Скрыть
        </button>
      </div>
      {notice && <p role="status" className="mt-1 text-xs text-muted">{notice}</p>}
      {error && <p role="alert" className="mt-1 text-xs text-status-danger-text">{error}</p>}
      {status && (
        <details className="mt-1 space-y-1 text-[11px] text-muted">
          <summary className="cursor-pointer">Мои устройства ({status.devices.length}) · История ошибок</summary>
          {status.devices.map((row) => (
            <p key={row.id}>
              {row.name} · {row.id.slice(0, 6)} {row.current && "(это устройство)"} ·{" "}
              {row.reconnect || (row.current && mode === "repair") ? "нужна новая подписка"
                : row.opened_at ? `открыто ${dateLabel(row.opened_at)}`
                : row.accepted_at ? `принято сервисом ${dateLabel(row.accepted_at)}, открытие не подтверждено`
                : row.state ? labels[row.state] : `подключено ${dateLabel(row.created_at)}`}
            </p>
          ))}
          {!status.errors.length && <p>Ошибок за 30 дней нет.</p>}
          {status.errors.map((entry, index) => (
            <p key={index} className="text-status-danger-text">
              {dateLabel(entry.at)} · {entry.device_id.slice(0, 6)} · {entry.message}
            </p>
          ))}
          <button type="button" disabled={busy} className="mr-3 underline" onClick={() => void act("refresh")}>
            Обновить
          </button>
          {mode === "on" && (
            <button type="button" disabled={busy} className="underline" onClick={() => void act("disconnect")}>
              Отключить на этом устройстве
            </button>
          )}
        </details>
      )}
    </div>
  );
}
