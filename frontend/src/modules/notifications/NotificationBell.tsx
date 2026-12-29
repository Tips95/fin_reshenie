"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";

import { notificationsApi } from "@/lib/api-client";
import { CONTACTS_CHANGED } from "@/modules/bankruptcy/requests";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/format";
import { formatPhoneDisplay } from "@/lib/phone";
import type { AppNotification, TodayAppointment } from "@/lib/types";

const POLL_MS = 20_000;

export function NotificationBell() {
  const router = useRouter();
  const pathname = usePathname();
  const [count, setCount] = useState(0);
  const [todayCount, setTodayCount] = useState(0);
  const [today, setToday] = useState<TodayAppointment[]>([]);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AppNotification[] | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [alert, setAlert] = useState<AppNotification | null>(null);
  const [failed, setFailed] = useState(false);
  const lastSeen = useRef<string | null>(null);
  const sequence = useRef(0);
  const lastPayment = useRef<string | null>(null);

  const refreshPaidClients = useCallback((item?: AppNotification) => {
    if (item?.kind !== "contract_first_payment" || item.read_at || lastPayment.current === item.id) return;
    lastPayment.current = item.id;
    window.dispatchEvent(new Event("contract-first-payment"));
  }, []);

  const refreshCount = useCallback(async () => {
    const request = ++sequence.current;
    try {
      if (open) {
        const data = await notificationsApi.list();
        if (sequence.current !== request) return;
        setItems(data.items);
        refreshPaidClients(data.items.find(item => item.kind === "contract_first_payment" && !item.read_at));
        setToday(data.today_appointments ?? []);
        setCount(data.unread_count);
        setTodayCount(data.today_appointments?.length ?? 0);
        setFailed(false);
        lastSeen.current = "opened";
        return;
      }
      const data = await notificationsApi.unreadCount();
      if (sequence.current !== request) return;
      setCount(data.count);
      setTodayCount(data.today_count ?? 0);
      const latest = data.latest;
      const key = latest ? `${latest.id}/${latest.created_at}` : "";
      // Recognition has its own persistent window, independent of the bell's read state.
      if (latest && latest.kind !== "bankruptcy_recognized" && !latest.read_at &&
        key !== lastSeen.current && lastSeen.current !== "opened" &&
        (lastSeen.current !== null || latest.kind === "bankruptcy_reversed")) {
        setAlert(latest);
        refreshPaidClients(latest);
      }
      lastSeen.current = key;
    } catch {
      if (open && sequence.current === request) setFailed(true);
    }
  }, [open, refreshPaidClients]);

  useEffect(() => {
    if (!alert) return;
    const timer = window.setTimeout(() => setAlert(null), 9000);
    return () => window.clearTimeout(timer);
  }, [alert]);

  useEffect(() => {
    void refreshCount();
  }, [refreshCount, pathname]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshCount();
    }, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshCount();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(CONTACTS_CHANGED, onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(CONTACTS_CHANGED, onVisible);
    };
  }, [refreshCount]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function toggle() {
    setAlert(null);
    setOpen(value => !value);
  }

  async function openItem(item: AppNotification) {
    setAlert(null);
    setOpen(false);
    if (item.link) router.push(item.link);
    if (!item.read_at) {
      setItems(
        (prev) =>
          prev?.map((row) => (row.id === item.id ? { ...row, read_at: new Date().toISOString() } : row)) ?? null,
      );
      try {
        const result = await notificationsApi.markRead([item.id]);
        sequence.current++;
        setCount(result.count);
      } catch {
        /* отметка догонит при следующем открытии */
      }
    }
  }

  async function readAll() {
    try {
      const data = await notificationsApi.markRead();
      sequence.current++;
      setCount(data.count);
      setTodayCount(data.today_count ?? todayCount);
      const now = new Date().toISOString();
      setItems((prev) => prev?.map((row) => ({ ...row, read_at: row.read_at ?? now })) ?? null);
    } catch {
      /* повторит пользователь */
    }
  }

  const badge = count + todayCount;
  const badgeLabel = [
    count ? `${count} новых` : "",
    todayCount ? `${todayCount} на приём сегодня` : "",
  ]
    .filter(Boolean)
    .join(", ");

  function openAppointment(item: TodayAppointment) {
    setOpen(false);
    router.push(item.link);
  }

  return (
    <div ref={rootRef} className="relative" data-tour="notifications">
      <button
        type="button"
        aria-label={badgeLabel ? `Уведомления: ${badgeLabel}` : "Уведомления"}
        aria-expanded={open}
        onClick={() => void toggle()}
        className="interactive relative flex h-9 w-9 items-center justify-center rounded-lg text-foreground hover:bg-brand-100 hover:text-brand-700"
      >
        <svg viewBox="0 0 24 24" className="h-[22px] w-[22px]" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
          <path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {badge > 0 ? (
          <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-status-danger-solid px-1 text-[10px] font-bold leading-none text-white">
            {badge > 99 ? "99+" : badge}
          </span>
        ) : null}
      </button>

      {alert && !open && (
        <div role="status" className="fixed right-3 top-16 z-50 flex w-[min(24rem,calc(100vw-1.5rem))] items-start gap-2 rounded-xl border border-border border-l-4 border-l-brand-600 bg-surface p-3 shadow-card">
          <button type="button" className="min-w-0 flex-1 text-left" onClick={() => void openItem(alert)}>
            <span className="block break-words text-sm font-semibold text-foreground">{alert.title}</span>
            {alert.body && <span className={cn("mt-1 break-words text-xs text-muted",
              alert.kind.startsWith("bankruptcy_") ? "block" : "line-clamp-2")}>{alert.body}</span>}
            <span className="mt-1 block text-xs font-medium text-brand-700">Открыть</span>
          </button>
          <button type="button" aria-label="Скрыть уведомление" className="px-2 text-lg text-muted" onClick={() => setAlert(null)}>×</button>
        </div>
      )}
      {open ? (
        <>
          {/* На телефоне выпадашка не должна уезжать за край — фиксируем в пределах экрана. */}
          <button
            type="button"
            className="fixed inset-0 z-40 bg-black/30 lg:hidden"
            aria-label="Закрыть уведомления"
            onClick={() => setOpen(false)}
          />
          <div
            className={cn(
              "z-50 flex flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-card",
              "fixed inset-x-3 top-[4.25rem] max-h-[min(70dvh,calc(100dvh-var(--mobile-nav-height)-var(--safe-area-bottom)-5rem))]",
              "lg:absolute lg:inset-x-auto lg:right-0 lg:top-full lg:mt-2 lg:w-[24rem] lg:max-h-[60vh]",
            )}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
              <p className="text-sm font-semibold text-foreground">Уведомления</p>
              <div className="flex items-center gap-3">
                {count > 0 ? (
                  <button
                    type="button"
                    onClick={() => void readAll()}
                    className="text-xs font-medium text-brand-700 hover:underline"
                  >
                    Прочитать все
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="text-xs font-medium text-muted hover:text-foreground lg:hidden"
                >
                  Закрыть
                </button>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              {failed && <button type="button" className="p-3 text-xs text-status-danger-text" onClick={() => void refreshCount()}>
                Не удалось обновить уведомления. Повторить
              </button>}
              {failed && !items ? null : items === null ? (
                <p className="px-3 py-6 text-center text-xs text-muted">Загрузка...</p>
              ) : (
                <>
                  {today.length > 0 ? (
                    <details className="border-b border-border bg-brand-50/70">
                      <summary className="cursor-pointer px-3 py-2 text-xs font-semibold text-brand-700">
                        Сегодня на приём · {today.length}
                      </summary>
                      {today.map((item) => (
                        <button
                          key={item.link}
                          type="button"
                          onClick={() => openAppointment(item)}
                          className="block w-full border-t border-brand-100 px-3 py-2.5 text-left hover:bg-brand-50"
                        >
                          <p className="break-words text-[13px] font-medium leading-snug text-foreground">
                            {item.appointment_time && <strong>{item.appointment_time} · </strong>}{item.full_name}
                            {item.needs_confirm ? " · подтвердить" : ""}
                          </p>
                          <p className="mt-0.5 break-words text-xs leading-snug text-muted">
                            {formatPhoneDisplay(item.phone)}
                            {item.assigned_manager_name ? ` · ${item.assigned_manager_name}` : " · менеджер не закреплён"}
                          </p>
                          {item.appointment_note ? (
                            <p className="mt-0.5 break-words text-xs leading-snug text-muted">
                              {item.appointment_note}
                            </p>
                          ) : null}
                        </button>
                      ))}
                    </details>
                  ) : null}
                  {items.length === 0 && today.length === 0 ? (
                    <p className="px-3 py-6 text-center text-xs text-muted">Пока ничего нового</p>
                  ) : null}
                  {items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => void openItem(item)}
                      className={cn(
                        "block w-full border-b border-border px-3 py-2.5 text-left last:border-b-0 hover:bg-surface-muted",
                        !item.read_at && "bg-brand-50",
                      )}
                    >
                      <div className="flex items-start gap-2">
                        <span
                          aria-hidden
                          className={cn(
                            "mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full",
                            item.read_at ? "bg-transparent" : "bg-brand-600",
                          )}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="break-words text-[13px] font-medium leading-snug text-foreground">
                            {item.title}
                          </p>
                          {item.body ? (
                            <p className="mt-0.5 break-words text-xs leading-snug text-muted">{item.body}</p>
                          ) : null}
                          <p className="mt-1 text-[11px] text-muted">{formatDateTime(item.created_at)}</p>
                        </div>
                      </div>
                    </button>
                  ))}
                </>
              )}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
