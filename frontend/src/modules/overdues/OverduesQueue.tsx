"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { Badge, Button, DatePicker, FormField, Input, LoadingState, PageHeader } from "@/components/ui";
import { ApiRequestError, overduesApi, scheduleApi } from "@/lib/api-client";
import { cn } from "@/lib/cn";
import {
  addDaysIsoDate,
  collectionCallResultLabel,
  formatDate,
  formatMoney,
  formatShortName,
  todayIsoDate,
} from "@/lib/format";
import type { CollectionCallResult, OverdueInstallment, OverdueQueueItem } from "@/lib/types";
import { CollectionEffectiveness } from "./CollectionEffectiveness";
import { RescheduleButton } from "./RescheduleButton";
import { clientDetailHref } from "@/lib/client-list-filters";
import {
  consumeListRestore,
  markListRestore,
  readViewState,
  rememberListQuery,
  rememberViewState,
} from "@/lib/view-memory";

const CALL_RESULTS: CollectionCallResult[] = [
  "reached",
  "promised",
  "no_answer",
  "refused",
  "other",
];

type QueueFilter = "all" | "no_contact" | "promised" | "due_today" | "broken";
const AGE_GROUPS = ["1–7", "8–15", "16–30", "31–60", "61+"];

function PromiseLines({ item }: { item: OverdueQueueItem }) {
  return (
    <div className="text-xs">
      {item.installments.map((row) => row.promised_pay_date && (
        <p key={row.payment_schedule_id} className={row.promise_broken ? "text-status-danger-text" : "text-muted"}>
          {row.promise_broken ? "Нарушено · звонок" : "Проверить оплату"} {formatDate(row.promised_pay_date)}
          {row.promised_amount && ` · ${formatMoney(row.promised_amount)}`}
          {Number(row.promise_received) > 0 && ` · поступило ${formatMoney(row.promise_received!)}`}
          {item.installments.length > 1 && ` · мес. ${row.month_number}`}
        </p>
      ))}
    </div>
  );
}

function daysTone(days: number): "warning" | "danger" {
  return days >= 8 ? "danger" : "warning";
}

function matchesFilter(item: OverdueQueueItem, filter: QueueFilter, today: string): boolean {
  if (filter === "all") return true;
  if (filter === "no_contact") return !item.last_call_result && !item.promised_pay_date;
  if (filter === "promised") return Boolean(item.promised_pay_date);
  if (filter === "broken") return item.promise_broken;
  return item.installments.some((row) => row.promised_pay_date === today);
}

function parseQueueFilter(value: string | null): QueueFilter {
  if (value === "no_contact" || value === "promised" || value === "due_today" || value === "broken" || value === "all") {
    return value;
  }
  return "all";
}

function matchesQuery(item: OverdueQueueItem, query: string): boolean {
  if (!query) return true;
  const haystack = `${item.full_name} ${item.phone}`.toLowerCase();
  return haystack.includes(query.trim().toLowerCase());
}

export function OverduesQueue() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [items, setItems] = useState<OverdueQueueItem[]>([]);
  const [totalOverdueAmount, setTotalOverdueAmount] = useState("0");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scheduleMessage, setScheduleMessage] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [promiseDraft, setPromiseDraft] = useState("");
  const [amountDraft, setAmountDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState<QueueFilter>(() =>
    parseQueueFilter(searchParams.get("filter")),
  );
  const [query, setQuery] = useState("");
  const restoreChecked = useRef(false);
  const [searchReady, setSearchReady] = useState(false);
  const today = todayIsoDate();
  const age = searchParams.get("age") ?? "";

  const openClient = useCallback(
    (clientId: string) => {
      const queryString = searchParams.toString();
      rememberListQuery("/overdues", queryString);
      markListRestore("/overdues");
      const returnTo = queryString ? `/overdues?${queryString}` : "/overdues";
      router.push(`${clientDetailHref(clientId, returnTo)}&tab=payments`);
    },
    [router, searchParams],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await overduesApi.list();
      setItems(data.items);
      setTotalOverdueAmount(data.total_overdue_amount ?? "0");
      setError(null);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось загрузить просрочки");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    setFilter(parseQueueFilter(searchParams.get("filter")));
  }, [searchParams]);

  useEffect(() => {
    const queryString = searchParams.toString();
    return () => {
      rememberListQuery("/overdues", queryString);
      markListRestore("/overdues");
    };
  }, [searchParams]);

  useEffect(() => {
    if (restoreChecked.current) return;
    restoreChecked.current = true;
    const savedSearch = readViewState<string>("overdues-search");
    if (typeof savedSearch === "string" && savedSearch) setQuery(savedSearch);
    const current = window.location.search.replace(/^\?/, "");
    const restore = consumeListRestore("/overdues");
    if (restore !== null && restore !== current) {
      router.replace(restore ? `/overdues?${restore}` : "/overdues");
    }
    setSearchReady(true);
  }, [router]);

  useEffect(() => {
    if (!searchReady) return;
    rememberViewState("overdues-search", query);
  }, [searchReady, query]);

  const visible = useMemo(
    () =>
      items.filter(
        (item) => (!age || item.age_group === age) && matchesFilter(item, filter, today) && matchesQuery(item, query),
      ),
    [items, age, filter, query, today],
  );

  const filterCounts = useMemo(() => {
    const counts: Record<QueueFilter, number> = {
      all: 0,
      no_contact: 0,
      promised: 0,
      due_today: 0,
      broken: 0,
    };
    for (const item of items) {
      if ((age && item.age_group !== age) || !matchesQuery(item, query)) continue;
      counts.all += 1;
      if (!item.last_call_result && !item.promised_pay_date) counts.no_contact += 1;
      if (item.promised_pay_date) counts.promised += 1;
      if (matchesFilter(item, "due_today", today)) counts.due_today += 1;
      if (item.promise_broken) counts.broken += 1;
    }
    return counts;
  }, [items, age, query, today]);

  function changeFilters(nextFilter: QueueFilter, nextAge: string) {
    const params = new URLSearchParams();
    if (nextFilter !== "all") params.set("filter", nextFilter);
    if (nextAge) params.set("age", nextAge);
    setFilter(nextFilter);
    setActiveId(null);
    rememberListQuery("/overdues", params.toString());
    router.replace(params.size ? `/overdues?${params}` : "/overdues");
  }

  function selectMonth(row: OverdueInstallment) {
    setActiveId(row.payment_schedule_id);
    setNoteDraft(row.manager_note ?? "");
    setPromiseDraft(row.promised_pay_date ?? "");
    setAmountDraft(row.promised_amount ?? "");
  }

  function openWork(item: OverdueQueueItem) {
    if (activeItem === item) {
      setActiveId(null);
      return;
    }
    const row = item.installments.find((entry) => filter === "due_today"
      ? entry.promised_pay_date === today
      : entry.payment_schedule_id === item.payment_schedule_id);
    selectMonth(row ?? item.installments[0]);
  }

  function closeWork() {
    setActiveId(null);
  }

  async function submitCollection(
    scheduleId: string,
    data: Parameters<typeof scheduleApi.collection>[1],
    options?: { keepOpen?: boolean },
  ) {
    const keepOpen = Boolean(options?.keepOpen);
    setSaving(true);
    setError(null);
    try {
      await scheduleApi.collection(scheduleId, data);
      if (!keepOpen) closeWork();
      await load();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
    }
  }

  function renderWork(client: OverdueQueueItem) {
    const item = client.installments.find((row) => row.payment_schedule_id === activeId);
    if (!item) return null;
    const promiseData = {
      promised_pay_date: promiseDraft,
      promised_amount: amountDraft.trim().replace(",", ".") || null,
    };
    return (
      <div className="space-y-3 border-t border-border bg-surface-muted/60 p-2.5">
        <div className="flex flex-wrap gap-1">
          {client.installments.map((row) => (
            <Button key={row.payment_schedule_id} size="sm" variant={row === item ? "primary" : "secondary"}
              disabled={saving} onClick={() => selectMonth(row)}>
              Мес. {row.month_number} · {formatMoney(row.remainder)}
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted">
          Оплачено {formatMoney(item.paid_amount)} из {formatMoney(item.planned_amount)}
        </p>
        <RescheduleButton key={client.client_id} clientId={client.client_id} disabled={saving}
          onSaved={message => {
            setScheduleMessage(formatShortName(client.full_name) + " · " + message);
            void load();
          }} />
        <div>
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
            Результат звонка
          </p>
          <div className="flex flex-wrap gap-1.5">
            {CALL_RESULTS.map((result) => (
              <Button
                key={result}
                size="sm"
                variant={client.last_call_result === result ? "primary" : "secondary"}
                disabled={saving || (result === "promised" && !promiseDraft)}
                onClick={() =>
                  void submitCollection(
                    item.payment_schedule_id,
                    {
                      call_result: result,
                      ...(result === "promised" ? promiseData : {}),
                    },
                    { keepOpen: true },
                  )
                }
              >
                {collectionCallResultLabel(result)}
              </Button>
            ))}
          </div>
        </div>

        <div>
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
            Обещал оплатить
          </p>
          <div className="flex flex-wrap gap-1.5">
            {[
              { label: "Сегодня", value: today },
              { label: "Завтра", value: addDaysIsoDate(1) },
              { label: "+3 дня", value: addDaysIsoDate(3) },
            ].map((chip) => (
              <Button
                key={chip.label}
                size="sm"
                variant={promiseDraft === chip.value ? "primary" : "secondary"}
                disabled={saving}
                onClick={() => setPromiseDraft(chip.value)}
              >
                {chip.label}
              </Button>
            ))}
          </div>
          <div className="mt-2 flex flex-col gap-2">
            <div className="min-w-0 flex-1">
              <FormField label="Своя дата">
                <DatePicker
                  value={promiseDraft}
                  onChange={(event) => setPromiseDraft(event.target.value)}
                  placeholder="дд.мм.гггг"
                />
              </FormField>
            </div>
            <FormField label="Сумма обещания, ₽">
              <Input inputMode="decimal" placeholder="Не указана" value={amountDraft}
                onChange={(event) => setAmountDraft(event.target.value)} />
            </FormField>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={saving || !promiseDraft}
                onClick={() =>
                  void submitCollection(item.payment_schedule_id, {
                    call_result: "promised",
                    ...promiseData,
                  })
                }
              >
                Сохранить обещание
              </Button>
              {item.promised_pay_date ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() =>
                    void submitCollection(item.payment_schedule_id, {
                      clear_promised_pay_date: true,
                    })
                  }
                >
                  Снять
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        <div>
          <FormField label="Заметка">
            <textarea
              className="interactive min-h-[64px] w-full rounded-md border border-border bg-surface px-2.5 py-1.5 text-sm shadow-soft outline-none placeholder:text-muted focus:border-brand-600 focus:ring-2 focus:ring-brand-600/20"
              rows={2}
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              placeholder="Договорились, перезвонить, причина…"
            />
          </FormField>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={saving || !noteDraft.trim()}
              onClick={() =>
                void submitCollection(item.payment_schedule_id, {
                  manager_note: noteDraft.trim(),
                })
              }
            >
              Сохранить заметку
            </Button>
            {item.manager_note ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() =>
                  void submitCollection(item.payment_schedule_id, {
                    clear_manager_note: true,
                  })
                }
              >
                Очистить
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={closeWork}>
              Закрыть
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const activeItem = visible.find((item) => item.installments.some((row) => row.payment_schedule_id === activeId)) ?? null;

  if (loading) return <LoadingState text="Загрузка просрочек..." />;

  const filters: Array<{ id: QueueFilter; label: string }> = [
    { id: "all", label: "Все" },
    { id: "broken", label: "Обещание нарушено" },
    { id: "due_today", label: "Обещал сегодня" },
    { id: "promised", label: "С обещанием" },
    { id: "no_contact", label: "Без контакта" },
  ];

  return (
    <div className="page-stack">
      <PageHeader
        title="Просрочки"
        subtitle={
          items.length > 0
            ? `${items.length} в очереди · ${formatMoney(totalOverdueAmount)}`
            : "Очередь звонков по долгам"
        }
        action={
          <Button variant="secondary" onClick={() => void load()} disabled={saving}>
            Обновить
          </Button>
        }
      />

      <CollectionEffectiveness />
      {error ? <p className="alert-danger">{error}</p> : null}
      {scheduleMessage && <p className="alert-success" role="status">{scheduleMessage}</p>}
      {items.length === 0 ? (
        !error && <p className="alert-success">Просроченных платежей нет.</p>
      ) : (
        <>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap gap-1.5">
              {filters.map((item) => {
                const active = filter === item.id;
                const count = filterCounts[item.id];
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => changeFilters(item.id, age)}
                    className={cn(
                      "interactive rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors",
                      active
                        ? "border-brand-600 bg-brand-50 text-brand-800 ring-1 ring-brand-200"
                        : "border-border bg-surface text-muted hover:bg-surface-muted hover:text-foreground",
                    )}
                  >
                    {item.label}
                    <span className="ml-1 tabular text-muted">{count}</span>
                  </button>
                );
              })}
            </div>
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Поиск: ФИО или телефон"
              className="sm:max-w-xs"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted">Дней просрочки</span>
            {["", ...AGE_GROUPS].map((group) => (
              <Button size="sm" key={group} variant={age === group ? "primary" : "secondary"}
                onClick={() => changeFilters(filter, group)}>
                {group || "Все"}
              </Button>
            ))}
          </div>
          {visible.length === 0 ? (
            <p className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-muted">
              По фильтру ничего нет.
            </p>
          ) : (
            <>
              <div className="hidden items-start gap-3 lg:flex">
              <div className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-surface">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>ФИО</th>
                      <th>Телефон</th>
                      <th>Мес.</th>
                      <th className="text-right">Долг</th>
                      <th>Дни</th>
                      <th>Контакт</th>
                      <th>Примечание</th>
                      <th className="text-right">Действия</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((item) => {
                      const open = activeItem === item;
                      const promisedToday = matchesFilter(item, "due_today", today);
                      const note = item.manager_note?.trim() ?? "";
                      const contact = item.last_call_result
                        ? collectionCallResultLabel(item.last_call_result)
                        : "";
                      return (
                          <tr
                            key={item.payment_schedule_id}
                            className={cn(promisedToday && "is-overdue", open && "bg-surface-muted")}
                          >
                            <td>
                              <button
                                type="button"
                                className="whitespace-nowrap text-left font-medium text-foreground hover:text-brand-700"
                                onClick={() => openClient(item.client_id)}
                              >
                                {formatShortName(item.full_name)}
                              </button>
                            </td>
                            <td className="whitespace-nowrap">
                              <a href={`tel:${item.phone}`} className="hover:text-brand-700">
                                {item.phone}
                              </a>
                            </td>
                            <td className="tabular-nums text-muted">{item.installments.map((row) => row.month_number).join(", ")}</td>
                            <td className="whitespace-nowrap text-right font-medium tabular-nums text-status-danger-text">
                              {formatMoney(item.overdue_amount)}
                              {Number(item.paid_amount) > 0 && (
                                <p className="text-xs font-normal text-muted">Внесено {formatMoney(item.paid_amount)}</p>
                              )}
                            </td>
                            <td>
                              <Badge tone={daysTone(item.overdue_days)}>{item.overdue_days} дн.</Badge>
                            </td>
                            <td className="max-w-[220px]">
                              {contact || (!item.promised_pay_date ? "—" : null)}
                              <PromiseLines item={item} />
                            </td>
                            <td className="max-w-[180px]">
                              <span className="block truncate text-muted" title={note || undefined}>
                                {note || "—"}
                              </span>
                            </td>
                            <td>
                              <div className="flex flex-nowrap items-center justify-end gap-1">
                                <Button
                                  size="sm"
                                  variant={open ? "primary" : "ghost"}
                                  className="px-2"
                                  onClick={() => openWork(item)}
                                >
                                  {open ? "Свернуть" : "Отметить"}
                                </Button>
                                <Link
                                  href={`/clients/${item.client_id}?tab=payments`}
                                  className="inline-flex items-center rounded-md px-2 py-1 text-xs font-medium text-muted hover:bg-surface-muted hover:text-foreground"
                                >
                                  Карточка
                                </Link>
                              </div>
                            </td>
                          </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {activeItem ? (
                <aside className="sticky top-3 max-h-[calc(100vh-5.5rem)] w-80 shrink-0 self-start overflow-y-auto rounded-lg border border-border bg-surface">
                  <div className="flex items-start justify-between gap-2 border-b border-border px-3 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-foreground">
                        {formatShortName(activeItem.full_name)}
                      </p>
                      <a href={`tel:${activeItem.phone}`} className="text-xs hover:text-brand-700">
                        {activeItem.phone}
                      </a>
                      <p className="text-xs text-status-danger-text">
                        {formatMoney(activeItem.overdue_amount)} · {activeItem.overdue_days} дн.
                      </p>
                    </div>
                    <Button size="sm" variant="ghost" onClick={closeWork}>
                      Закрыть
                    </Button>
                  </div>
                  {renderWork(activeItem)}
                </aside>
              ) : null}
              </div>

              <div className="mobile-only space-y-1.5">
                {visible.map((item) => {
                  const open = activeItem === item;
                  const promisedToday = matchesFilter(item, "due_today", today);
                  return (
                    <article
                      key={item.payment_schedule_id}
                      className={cn("row-card", promisedToday && "row-card-overdue")}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <button
                            type="button"
                            className="text-sm font-semibold text-foreground"
                            onClick={() =>
                              openClient(item.client_id)
                            }
                          >
                            {formatShortName(item.full_name)}
                          </button>
                          <p className="truncate text-xs text-muted">
                            {item.phone} · долг {formatMoney(item.overdue_amount)}
                          </p>
                          {Number(item.paid_amount) > 0 && (
                            <p className="text-xs text-muted">Внесено {formatMoney(item.paid_amount)}</p>
                          )}
                          <PromiseLines item={item} />
                        </div>
                        <Badge tone={daysTone(item.overdue_days)}>{item.overdue_days} дн.</Badge>
                      </div>
                      <div className="mt-1.5 flex gap-1.5">
                        <Button
                          size="sm"
                          variant={open ? "primary" : "secondary"}
                          className="flex-1"
                          onClick={() => openWork(item)}
                        >
                          {open ? "Свернуть" : "Отметить"}
                        </Button>
                        <Link
                          href={`/clients/${item.client_id}?tab=payments`}
                          className="inline-flex flex-1 items-center justify-center rounded-md border border-border px-2 py-1 text-xs font-medium"
                        >
                          Карточка
                        </Link>
                      </div>
                      {open ? <div className="mt-2">{renderWork(item)}</div> : null}
                    </article>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
