"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { Button, EmptyState, LoadingState, Modal, PageHeader, Toast } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import { formatAcceptDelay, formatRemaining, remainingMs } from "@/lib/lead-clock";
import { canCreateCivilCase, canSuperviseLeads } from "@/lib/organization-features";
import { formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import type { LeadManagerOption, QuestionnaireBrief } from "@/lib/types";
import { useAuth } from "@/modules/auth/AuthProvider";
import { AcceptLeadForm } from "@/modules/questionnaires/AcceptLeadForm";
import { fieldClass } from "@/modules/questionnaires/form-ui";
import { PoolEffectiveness } from "@/modules/questionnaires/PoolEffectiveness";

const STATUS_LABEL: Record<string, string> = {
  new: "Новый",
  in_progress: "В работе",
  no_answer: "Не дозвонились",
  converted: "На сборе",
};

function personLabel(person: LeadManagerOption): string {
  return person.role === "head_manager" ? `${person.full_name} · начальник отдела` : person.full_name;
}

export default function LeadsPage() {
  const router = useRouter();
  const { user } = useAuth();
  const [items, setItems] = useState<QuestionnaireBrief[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: "success" | "error" } | null>(null);
  const [accepting, setAccepting] = useState<QuestionnaireBrief | null>(null);
  const [moving, setMoving] = useState<QuestionnaireBrief | null>(null);
  const [removing, setRemoving] = useState<QuestionnaireBrief | null>(null);
  const [managers, setManagers] = useState<LeadManagerOption[]>([]);
  const [managerId, setManagerId] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const civil = canCreateCivilCase(user);
  const supervises = canSuperviseLeads(user);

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

  async function openMove(item: QuestionnaireBrief) {
    setMoving(item);
    setManagerId("");
    try {
      setManagers(await questionnairesApi.managers());
    } catch (err) {
      setToast({
        message: err instanceof ApiRequestError ? err.message : "Не удалось загрузить менеджеров",
        tone: "error",
      });
    }
  }

  const subtitle = supervises
    ? "Все лиды колл-центра. Можно передать другому менеджеру или удалить. На принятие 20 минут, потом лид уходит следующему."
    : "На принятие 20 минут, и только с итогом звонка: дозвонились и о чём договорились, либо не дозвонились. Потом звоните со своего телефона, заполните анкету или гражданское дело и переведите человека на сбор.";

  const moveChoices = managers.filter(
    (person) =>
      (person.role === "manager" || person.role === "head_manager") &&
      person.id !== moving?.assigned_manager_id,
  );

  return (
    <div className="page-stack">
      {toast ? <Toast message={toast.message} tone={toast.tone} onClose={() => setToast(null)} /> : null}
      <Modal
        open={accepting !== null}
        title="Итог звонка"
        description={accepting ? `${accepting.full_name}. Без итога лид в работу не берётся.` : undefined}
        onClose={() => {
          if (busyId) return;
          setAccepting(null);
        }}
      >
        {accepting ? (
          <AcceptLeadForm
            key={accepting.id}
            busy={busyId === accepting.id}
            onSubmit={(payload) => {
              const lead = accepting;
              void run(lead.id, async () => {
                await questionnairesApi.acceptPool(lead.id, payload);
                setAccepting(null);
                setToast({
                  message: payload.outcome === "answered" ? "Лид в работе" : "Записали недозвон",
                  tone: "success",
                });
                await load(true);
              });
            }}
          />
        ) : null}
      </Modal>
      <Modal
        open={moving !== null}
        title="Передать лид"
        description={
          moving
            ? `${moving.full_name}. У нового менеджера снова 20 минут, и он записывает итог звонка.`
            : undefined
        }
        onClose={() => {
          if (busyId) return;
          setMoving(null);
        }}
      >
        {moving ? (
          <div className="space-y-3">
            {moveChoices.length === 0 ? (
              <p className="text-sm text-muted">Больше некому передать.</p>
            ) : (
              <select
                className={fieldClass}
                value={managerId}
                onChange={(event) => setManagerId(event.target.value)}
              >
                <option value="">Выберите менеджера</option>
                {moveChoices.map((person) => (
                  <option key={person.id} value={person.id}>
                    {personLabel(person)}
                  </option>
                ))}
              </select>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" disabled={busyId === moving.id} onClick={() => setMoving(null)}>
                Отмена
              </Button>
              <Button
                type="button"
                disabled={!managerId || busyId === moving.id}
                onClick={() => {
                  const lead = moving;
                  const nextName = moveChoices.find((person) => person.id === managerId)?.full_name;
                  void run(lead.id, async () => {
                    await questionnairesApi.reassignPool(lead.id, managerId);
                    setMoving(null);
                    setToast({ message: nextName ? `Лид у ${nextName}` : "Лид передан", tone: "success" });
                    await load(true);
                  });
                }}
              >
                {busyId === moving.id ? "Передача..." : "Передать"}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
      <Modal
        open={removing !== null}
        title="Удалить лид"
        description={removing ? `${removing.full_name} пропадёт из раздачи. Клиента это не создаёт и не трогает.` : undefined}
        onClose={() => {
          if (busyId) return;
          setRemoving(null);
        }}
      >
        {removing ? (
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={busyId === removing.id} onClick={() => setRemoving(null)}>
              Отмена
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={busyId === removing.id}
              onClick={() => {
                const lead = removing;
                void run(lead.id, async () => {
                  await questionnairesApi.deletePool(lead.id);
                  setRemoving(null);
                  setToast({ message: "Лид удалён", tone: "success" });
                  await load(true);
                });
              }}
            >
              {busyId === removing.id ? "Удаление..." : "Удалить"}
            </Button>
          </div>
        ) : null}
      </Modal>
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
                {supervises ? <th>Кому</th> : null}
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
                      {item.contact_comment ? (
                        <span className="mt-0.5 block text-[11px] font-normal text-muted">{item.contact_comment}</span>
                      ) : null}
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
                    {supervises ? (
                      <td data-label="Кому" className="text-muted">
                        {item.assigned_manager_name || "—"}
                      </td>
                    ) : null}
                    <td data-label="Действия">
                      <div className="flex flex-wrap justify-end gap-1.5">
                        {open ? (
                          <>
                            {waiting ? (
                              <Button disabled={busyId === item.id} onClick={() => setAccepting(item)}>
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
                            {supervises ? (
                              <>
                                <Button variant="secondary" disabled={busyId === item.id} onClick={() => void openMove(item)}>
                                  Передать
                                </Button>
                                <Button variant="ghost" disabled={busyId === item.id} onClick={() => setRemoving(item)}>
                                  Удалить
                                </Button>
                              </>
                            ) : (
                              <>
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
                            )}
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
