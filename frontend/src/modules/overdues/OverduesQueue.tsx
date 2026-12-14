"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { Badge, Button, DatePicker, FormField, Input, LoadingState, PageHeader } from "@/components/ui";
import { ApiRequestError, overduesApi, scheduleApi } from "@/lib/api-client";
import { cn } from "@/lib/cn";
import {
  collectionCallResultLabel,
  formatDate,
  formatMoney,
  formatShortName,
  todayIsoDate,
} from "@/lib/format";
import type { CollectionCallResult, OverdueQueueItem } from "@/lib/types";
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

type QueueFilter = "all" | "no_contact" | "promised" | "due_today";

function addDaysIso(days: number): string {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + days);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function daysTone(days: number): "warning" | "danger" {
  return days >= 8 ? "danger" : "warning";
}

function matchesFilter(item: OverdueQueueItem, filter: QueueFilter, today: string): boolean {
  if (filter === "all") return true;
  if (filter === "no_contact") return !item.last_call_result && !item.promised_pay_date;
  if (filter === "promised") return Boolean(item.promised_pay_date);
  return item.promised_pay_date === today;
}

function parseQueueFilter(value: string | null): QueueFilter {
  if (value === "no_contact" || value === "promised" || value === "due_today" || value === "all") {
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
  const [activeId, setActiveId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [promiseDraft, setPromiseDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState<QueueFilter>(() =>
    parseQueueFilter(searchParams.get("filter")),
  );
  const [query, setQuery] = useState("");
  const restoreChecked = useRef(false);
  const [searchReady, setSearchReady] = useState(false);
  const today = todayIsoDate();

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
        (item) => matchesFilter(item, filter, today) && matchesQuery(item, query),
      ),
    [items, filter, query, today],
  );

  const filterCounts = useMemo(() => {
    const counts: Record<QueueFilter, number> = {
      all: items.length,
      no_contact: 0,
      promised: 0,
      due_today: 0,
    };
    for (const item of items) {
      if (!item.last_call_result && !item.promised_pay_date) counts.no_contact += 1;
      if (item.promised_pay_date) counts.promised += 1;
      if (item.promised_pay_date === today) counts.due_today += 1;
    }
    return counts;
  }, [items, today]);

  function openWork(item: OverdueQueueItem) {
    if (activeId === item.payment_schedule_id) {
      setActiveId(null);
      return;
    }
    setActiveId(item.payment_schedule_id);
    setNoteDraft(item.manager_note ?? "");
    setPromiseDraft(item.promised_pay_date ?? "");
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

  function renderWork(item: OverdueQueueItem) {
    return (
      <div className="space-y-3 border-t border-border bg-surface-muted/60 p-2.5">
        <div>
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
            Результат звонка
          </p>
          <div className="flex flex-wrap gap-1.5">
            {CALL_RESULTS.map((result) => (
              <Button
                key={result}
                size="sm"
                variant={item.last_call_result === result ? "primary" : "secondary"}
                disabled={saving}
                onClick={() =>
                  void submitCollection(
                    item.payment_schedule_id,
                    {
                      call_result: result,
                      ...(result === "promised" && promiseDraft
                        ? { promised_pay_date: promiseDraft }
                        : {}),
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
              { label: "Завтра", value: addDaysIso(1) },
              { label: "+3 дня", value: addDaysIso(3) },
            ].map((chip) => (
              <Button
                key={chip.label}
                size="sm"
                variant={promiseDraft === chip.value ? "primary" : "secondary"}
                disabled={saving}
                onClick={() => {
                  setPromiseDraft(chip.value);
                  void submitCollection(item.payment_schedule_id, {
                    call_result: "promised",
                    promised_pay_date: chip.value,
                  });
                }}
              >
                {chip.label}
              </Button>
            ))}
          </div>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="min-w-0 flex-1">
              <FormField label="Своя дата">
                <DatePicker
                  value={promiseDraft}
                  onChange={(event) => setPromiseDraft(event.target.value)}
                  placeholder="дд.мм.гггг"
                />
              </FormField>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={saving || !promiseDraft}
                onClick={() =>
                  void submitCollection(item.payment_schedule_id, {
                    call_result: "promised",
                    promised_pay_date: promiseDraft,
                  })
                }
              >
                Сохранить дату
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
                  Сбросить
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

  const activeItem = items.find((item) => item.payment_schedule_id === activeId) ?? null;

  if (loading) return <LoadingState text="Загрузка просрочек..." />;

  const filters: Array<{ id: QueueFilter; label: string }> = [
    { id: "all", label: "Все" },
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

      {error ? <p className="alert-danger">{error}</p> : null}
      {items.length === 0 ? (
        <p className="alert-success">Просроченных платежей нет.</p>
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
                    onClick={() => {
                      setFilter(item.id);
                      const nextQuery = item.id === "all" ? "" : `filter=${item.id}`;
                      rememberListQuery("/overdues", nextQuery);
                      router.replace(nextQuery ? `/overdues?${nextQuery}` : "/overdues");
                    }}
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
                      const open = activeId === item.payment_schedule_id;
                      const promisedToday = item.promised_pay_date === today;
                      const note = item.manager_note?.trim() ?? "";
                      const contact = item.last_call_result
                        ? collectionCallResultLabel(item.last_call_result)
                        : "";
                      const contactLine =
                        [
                          contact,
                          item.promised_pay_date
                            ? `обещал ${formatDate(item.promised_pay_date)}`
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" · ") || "—";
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
                            <td className="tabular-nums text-muted">{item.month_number}</td>
                            <td className="whitespace-nowrap text-right font-medium tabular-nums text-status-danger-text">
                              {formatMoney(item.overdue_amount)}
                            </td>
                            <td>
                              <Badge tone={daysTone(item.overdue_days)}>{item.overdue_days} дн.</Badge>
                            </td>
                            <td className="max-w-[220px]">
                              <span className="block truncate" title={contactLine}>
                                {contactLine}
                              </span>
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
                  const open = activeId === item.payment_schedule_id;
                  const promisedToday = item.promised_pay_date === today;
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
                            {item.phone} · мес. {item.month_number} · {formatMoney(item.overdue_amount)} ·{" "}
                            {item.overdue_days} дн.
                          </p>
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
