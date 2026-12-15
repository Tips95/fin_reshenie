"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { Button, EmptyState, LoadingState, PageHeader, Toast } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import { formatAcceptDelay, formatRemaining, remainingMs } from "@/lib/lead-clock";
import { canCreateCivilCase } from "@/lib/organization-features";
import { formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import type { QuestionnaireBrief } from "@/lib/types";
import { useAuth } from "@/modules/auth/AuthProvider";
import { PoolEffectiveness } from "@/modules/questionnaires/PoolEffectiveness";

const STATUS_LABEL: Record<string, string> = {
  new: "Новый",
  in_progress: "В работе",
  no_answer: "Не дозвонились",
  converted: "На сборе",
};

export default function LeadsPage() {
  const router = useRouter();
  const { user } = useAuth();
  const [items, setItems] = useState<QuestionnaireBrief[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: "success" | "error" } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const civil = canCreateCivilCase(user);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      setItems(await questionnairesApi.pool());
      setError(null);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось загрузить лиды");
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const poll = window.setInterval(() => void load(true), 10000);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(tick);
    };
  }, [load]);

  async function run(id: string, action: () => Promise<void>) {
    setBusyId(id);
    try {
      await action();
    } catch (err) {
      setToast({
        message: err instanceof ApiRequestError ? err.message : "Не удалось выполнить действие",
        tone: "error",
      });
    } finally {
      setBusyId(null);
    }
  }

  const subtitle =
    user?.role === "owner"
      ? "Все лиды колл-центра. На принятие 20 минут, потом лид уходит следующему. Кого убрать из очереди — кнопка «В раздаче» в разделе «Команда»."
      : "На принятие 20 минут. Потом звоните со своего телефона, заполните анкету или гражданское дело и переведите человека на сбор.";

  return (
    <div className="page-stack">
      {toast ? <Toast message={toast.message} tone={toast.tone} onClose={() => setToast(null)} /> : null}
      <PageHeader title="Лиды" subtitle={subtitle} />
      {user?.role === "owner" || user?.role === "head_manager" ? <PoolEffectiveness /> : null}
      {loading ? (
        <LoadingState />
      ) : error ? (
        <EmptyState>{error}</EmptyState>
      ) : items.length === 0 ? (
        <EmptyState>Новых лидов нет. Колл-центр заводит их сам, система отдаёт по очереди.</EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-surface shadow-soft">
          <table className="data-table">
            <thead>
              <tr>
                <th>Клиент</th>
                <th>Телефон</th>
                <th>Заметка</th>
                <th>Пришёл</th>
                <th>20 минут</th>
                <th>Статус</th>
                {user?.role === "owner" ? <th>Кому</th> : null}
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const open = item.lead_status !== "converted";
                const tel = phoneToTelHref(item.phone);
                const taken = formatAcceptDelay(item.pool_assigned_at, item.pool_accepted_at);
                const leftMs = remainingMs(item.pool_accept_deadline, now);
                const waiting = open && !item.pool_accepted_at && item.assigned_manager_id === user?.id;
                const civilHref = `/civil-cases/new?full_name=${encodeURIComponent(item.full_name)}&phone=${encodeURIComponent(item.phone)}`;
                return (
                  <tr key={item.id}>
                    <td data-label="Клиент" className="font-medium text-foreground">
                      {item.full_name}
                    </td>
                    <td data-label="Телефон" className="tabular-nums">
                      {tel ? (
                        <a href={tel} className="text-brand-700 hover:underline">
                          {formatPhoneDisplay(item.phone)}
                        </a>
                      ) : (
                        formatPhoneDisplay(item.phone)
                      )}
                    </td>
                    <td data-label="Заметка" className="max-w-[280px] text-muted">
                      <span className="line-clamp-2">{item.notes || "—"}</span>
                    </td>
                    <td data-label="Пришёл" className="whitespace-nowrap text-muted">
                      {formatDateTime(item.pool_assigned_at || item.created_at)}
                      {(item.pool_pass_count ?? 0) > 0 ? (
                        <span className="mt-0.5 block text-[11px]">передавали {item.pool_pass_count}</span>
                      ) : null}
                    </td>
                    <td
                      data-label="20 минут"
                      className={`whitespace-nowrap font-medium tabular-nums ${
                        !taken && leftMs !== null && leftMs < 5 * 60 * 1000 ? "text-danger" : "text-foreground"
                      }`}
                    >
                      {taken ||
                        (item.pool_accept_deadline
                          ? formatRemaining(item.pool_accept_deadline, now)
                          : "без автопередачи")}
                    </td>
                    <td data-label="Статус">{STATUS_LABEL[item.lead_status] || item.lead_status}</td>
                    {user?.role === "owner" ? (
                      <td data-label="Кому" className="text-muted">
                        {item.assigned_manager_name || "—"}
                      </td>
                    ) : null}
                    <td data-label="Действия">
                      <div className="flex flex-wrap justify-end gap-1.5">
                        {open ? (
                          <>
                            {waiting ? (
                              <Button
                                disabled={busyId === item.id}
                                onClick={() =>
                                  void run(item.id, async () => {
                                    await questionnairesApi.acceptPool(item.id);
                                    setToast({ message: "Лид в работе", tone: "success" });
                                    await load(true);
                                  })
                                }
                              >
                                Принять
                              </Button>
                            ) : null}
                            <Button variant="secondary" onClick={() => router.push(`/questionnaires/${item.id}`)}>
                              Анкета
                            </Button>
                            {civil ? (
                              <Button variant="secondary" onClick={() => router.push(civilHref)}>
                                Гражданское
                              </Button>
                            ) : null}
                            <Button
                              disabled={busyId === item.id}
                              onClick={() =>
                                void run(item.id, async () => {
                                  const next = await questionnairesApi.createClient(item.id);
                                  if (next.client_id) {
                                    router.push(`/clients/${next.client_id}`);
                                    return;
                                  }
                                  await load();
                                })
                              }
                            >
                              На сбор
                            </Button>
                            <Button
                              variant="ghost"
                              disabled={busyId === item.id}
                              onClick={() =>
                                void run(item.id, async () => {
                                  await questionnairesApi.transferPool(item.id, "owner");
                                  setToast({ message: "Лид у руководителя", tone: "success" });
                                  await load();
                                })
                              }
                            >
                              Руководителю
                            </Button>
                            <Button
                              variant="ghost"
                              disabled={busyId === item.id}
                              onClick={() =>
                                void run(item.id, async () => {
                                  await questionnairesApi.transferPool(item.id, "head_manager");
                                  setToast({ message: "Лид у начальника отдела", tone: "success" });
                                  await load();
                                })
                              }
                            >
                              Начальнику отдела
                            </Button>
                          </>
                        ) : item.client_id ? (
                          <Link href={`/clients/${item.client_id}`} className="text-sm text-brand-700 hover:underline">
                            Карточка клиента
                          </Link>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
