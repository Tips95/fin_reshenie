"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Fragment, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { Button, EmptyState, Input, LoadingState, Modal } from "@/components/ui";
import { formatDate, formatDateTime, leadStatusLabel } from "@/lib/format";
import { hasOpenAppointment, isLeadAppointmentDue } from "@/lib/lead-appointments";
import { useMoscowToday } from "@/lib/useMoscowToday";
import { formatAcceptDelay, formatRemaining, remainingMs } from "@/lib/lead-clock";
import { canOpenClientCards, canUseCivilCases } from "@/lib/organization-features";
import { formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import type { QuestionnaireBrief } from "@/lib/types";
import { apiFetch, questionnairesApi } from "@/lib/api-client";
import { useAuth } from "@/modules/auth/AuthProvider";
import { emptyLeadFilters, groupLeadDays, matchesLead } from "@/lib/lead-days";
import { LeadDayFilters, LeadDayRow } from "./LeadDays";
import { LeadRefreshError, useLeadPool, useLeadQuery } from "./useLeadPool";

type Lead = QuestionnaireBrief;
type Assignment = {
  full_name: string;
  assigned_at: string;
  accepted_at: string | null;
  released_at: string | null;
  release_reason: string | null;
};
const releaseLabels: Record<string, string> = {
  timeout: "Истекли 20 минут",
  transfer: "Ручная передача",
  client: "На сбор",
  civil_case: "Гражданское дело",
  unqualified: "Лид закрыт",
  archived: "В архиве",
};

function AssignmentHistory({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const [items, setItems] = useState<Assignment[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    apiFetch<Assignment[]>(`/lead-report/${lead.id}/assignments`, { signal: controller.signal })
      .then(rows => { if (!controller.signal.aborted) setItems(rows); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [lead.id]);

  return (
    <Modal open onClose={onClose} title="История назначений" description={lead.full_name}>
      {failed ? <p className="alert-danger">Не удалось загрузить историю</p> : !items ? <LoadingState /> :
        !items.length ? <p className="type-hint">Нет сохранённых назначений</p> :
        items.map((item, i) => (
          <div className="border-b border-border py-2 text-sm" key={`${item.assigned_at}-${i}`}>
            <strong>{item.full_name}</strong> · {formatDateTime(item.assigned_at)}
            {item.accepted_at && <p className="type-hint">Принято {formatDateTime(item.accepted_at)}</p>}
            {item.released_at && <p className="type-hint">{releaseLabels[item.release_reason ?? ""] ?? "Завершено"} · {formatDateTime(item.released_at)}</p>}
          </div>
        ))}
    </Modal>
  );
}
const FILTERS = {
  active: "В работе",
  today: "Перезвонить сегодня",
  overdue: "Срок прошёл",
  attention: "Нужен ответственный",
  archive: "Архив",
  all: "Все лиды",
};
type Filter = keyof typeof FILTERS;
const PAGE_SIZE = 25;

function callbackAt(lead: Lead) {
  if (!lead.next_call_at) return Infinity;
  return Date.parse(`${lead.next_call_at}T${lead.next_call_time || "23:59"}:00+03:00`);
}

function dueAt(lead: Lead) {
  if (!lead.pool_accepted_at && lead.pool_accept_deadline) return Date.parse(lead.pool_accept_deadline);
  return callbackAt(lead);
}

function isClosed(lead: Lead) {
  return lead.lead_status === "converted" || lead.lead_status === "unqualified" || Boolean(lead.client_id || lead.civil_case_id);
}

function LeadTimer({ lead }: { lead: Lead }) {
  const [now, setNow] = useState(() => Date.now());
  const deadline = !lead.pool_accepted_at ? lead.pool_accept_deadline : null;
  useEffect(() => {
    if (!deadline) return;
    const tick = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(tick);
  }, [deadline]);
  if (!deadline) {
    return formatAcceptDelay(lead.pool_assigned_at, lead.pool_accepted_at) || (lead.pool_accepted_at ? "Закреплён" : "Без таймера");
  }
  return (
    <span className={(remainingMs(deadline, now) ?? 0) < 300_000 ? "text-danger" : "text-foreground"}>
      {formatRemaining(deadline, now)}
    </span>
  );
}

function resultLabel(item: Lead) {
  if (item.civil_case_id) return "Гражданское дело";
  if (item.visit_kind === "remote") return "Дистанционно";
  if (item.showed_at) return "В офисе";
  return leadStatusLabel(item.lead_status);
}

export function LeadPoolQueue({ actions }: { actions?: (lead: Lead) => ReactNode }) {
  return <Suspense fallback={<LoadingState />}><Queue actions={actions} /></Suspense>;
}

function Queue({ actions }: { actions?: (lead: Lead) => ReactNode }) {
  const params = useSearchParams();
  const target = params.get("lead_id") || params.get("pool");
  const [historyLead, setHistoryLead] = useState<Lead | null>(null);
  const { user } = useAuth();
  const [filter, setFilter] = useState<Filter>("active");
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [dayFilters, setDayFilters] = useState(emptyLeadFilters);
  const today = useMoscowToday();
  const archiveOnly = filter === "archive";
  const historyDay = archiveOnly || filter === "all" ? undefined : today;
  const pool = useLeadPool();
  const loadArchive = useCallback(() => questionnairesApi.closedPool(historyDay), [historyDay]);
  const history = useLeadQuery(loadArchive, historyDay ? 30_000 : 0);
  // Active and closed requests can straddle the same conversion.
  const combined = useMemo(() => {
    const rows = new Map((pool.data ?? []).map(lead => [lead.id, lead]));
    for (const lead of history.data ?? []) rows.set(lead.id, lead);
    return Array.from(rows.values());
  }, [pool.data, history.data]);
  const rows = archiveOnly ? history.data : filter === "all"
    ? pool.data && history.data && combined : pool.data;
  const found = !!target && !!pool.data?.some(lead => lead.id === target);
  useEffect(() => {
    if (!target) return;
    setFilter("active");
    setDayFilters(emptyLeadFilters);
    setSearch("");
    setLimit(PAGE_SIZE);
  }, [target]);
  useEffect(() => {
    if (!found) return;
    const frame = requestAnimationFrame(() =>
      document.getElementById(`lead-${target}`)?.scrollIntoView({ block: "center" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [target, found]);
  const now = Date.now();
  const text = search.trim().toLocaleLowerCase("ru");
  const digits = text.replace(/\D/g, "");
  const matches = (rows ?? []).filter((lead) => {
    if (!matchesLead(lead, dayFilters)) return false;
    if (filter === "today" && lead.next_call_at !== today) return false;
    if (filter === "overdue" && dueAt(lead) >= now) return false;
    if (filter === "attention" && !lead.pool_needs_attention && lead.assigned_manager_id) return false;
    return !text || (digits && lead.phone.replace(/\D/g, "").includes(digits)) ||
      [lead.full_name, lead.assigned_manager_name, lead.lead_source].some((value) =>
        value?.toLocaleLowerCase("ru").includes(text),
      );
  });
  if (!archiveOnly) {
    matches.sort((a, b) =>
      Number(b.id === target) - Number(a.id === target) ||
      Number(isClosed(a)) - Number(isClosed(b)) ||
      Number(Boolean(a.pool_accepted_at)) - Number(Boolean(b.pool_accepted_at)) ||
      dueAt(a) - dueAt(b) || b.created_at.localeCompare(a.created_at),
    );
  }

  const grouped = groupLeadDays(matches, target);

  return (
    <section className="min-w-0 space-y-3">
      <LeadDayFilters pool leads={combined} today={today} ready={Boolean(pool.data && history.data)}
        value={dayFilters} showManager={user?.role !== "manager"}
        onChange={next => { setDayFilters(next); setLimit(PAGE_SIZE); }} />
      <div className="flex flex-wrap items-center gap-1.5">
        {(Object.keys(FILTERS) as Filter[]).map((id) => (
          <Button
            key={id}
            type="button"
            size="sm"
            variant={filter === id ? "primary" : "secondary"}
            aria-pressed={filter === id}
            onClick={() => { setFilter(id); setLimit(PAGE_SIZE); }}
          >
            {FILTERS[id]}
            {id === filter && rows ? ` · ${matches.length}` : ""}
          </Button>
        ))}
        <Input
          type="search"
          className="sm:ml-auto sm:max-w-xs"
          aria-label="Поиск в лидах"
          placeholder="Имя, телефон, менеджер, источник"
          value={search}
          onChange={(event) => { setSearch(event.target.value); setLimit(PAGE_SIZE); }}
        />
      </div>
      {!historyDay ? (
        <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted">
          {archiveOnly ? "Переведённые и закрытые лиды" : "Активные и закрытые лиды"}
          <Button type="button" size="sm" variant="ghost" onClick={() => void history.refresh()}>Обновить</Button>
        </div>
      ) : null}
      {historyLead && <AssignmentHistory lead={historyLead} onClose={() => setHistoryLead(null)} />}
      <LeadRefreshError query={pool} />
      <LeadRefreshError query={history} />
      {target && filter === "active" && pool.data && !pool.error && !found && (
        <p className="alert-warning">Лид из уведомления больше не в вашей активной очереди.</p>
      )}
      {!rows ? (
        pool.error || history.error ? null : <LoadingState />
      ) : !matches.length ? (
        <EmptyState>{text || Object.values(dayFilters).some(Boolean) ? "По этим фильтрам лидов нет." : "В этой очереди нет лидов."}</EmptyState>
      ) : (
        <div className="lg:overflow-x-auto lg:rounded-xl lg:border lg:border-border lg:bg-surface lg:shadow-soft">
          <table className="data-table max-lg:block">
            <thead className="max-lg:hidden">
              <tr>
                <th>Клиент / источник</th>
                <th>Телефон</th>
                <th>Заметка и итог</th>
                <th>Менеджер / {archiveOnly ? "создан" : "назначен"}</th>
                <th>{archiveOnly ? "Результат" : "Статус / перезвон"}</th>
                {!archiveOnly ? <th>20 минут</th> : null}
                <th>Действия</th>
              </tr>
            </thead>
            <tbody className="max-lg:grid max-lg:gap-2">
              {grouped.slice(0, limit).map(({ lead, day, first, counts }) => {
                const archived = isClosed(lead);
                const tel = phoneToTelHref(lead.phone);
                const overdue = !archived && dueAt(lead) < now;
                const needsOwner = !archived && (lead.pool_needs_attention || !lead.assigned_manager_id);
                const phone = formatPhoneDisplay(lead.phone);
                return (
                  <Fragment key={lead.id}>
                  {first && <LeadDayRow day={day} today={today} counts={counts} columns={archiveOnly ? 6 : 7} />}
                  <tr
                    id={`lead-${lead.id}`}
                    aria-current={lead.id === target ? "true" : undefined}
                    style={lead.id === target ? { outline: "2px solid currentColor", outlineOffset: -2 } : undefined}
                    className={`max-lg:grid max-lg:grid-cols-[minmax(0,1fr)_auto] max-lg:rounded-xl max-lg:border max-lg:border-border max-lg:bg-surface max-lg:p-1.5 ${
                      overdue ? "is-overdue" : !archived && lead.next_call_at === today ? "is-callback-due" : ""
                    }`}
                  >
                    <td className="min-w-0 break-words font-semibold text-foreground">
                      <Link className="hover:underline" href={`/questionnaires/${lead.id}`}>{lead.full_name}</Link>
                      <span className="block text-[11px] font-normal text-muted">{lead.lead_source || "Без источника"}</span>
                    </td>
                    <td className="tabular-nums max-lg:col-start-1 max-lg:row-start-2">
                      {tel ? <a href={tel} className="text-brand-700 hover:underline">{phone}</a> : phone}
                    </td>
                    <td className="break-words text-muted max-lg:col-span-2 max-lg:row-start-4 lg:max-w-[230px]">
                      {lead.notes ? <span className="line-clamp-2">{lead.notes}</span> : null}
                      {lead.contact_comment ? <span className="line-clamp-2 text-foreground">{lead.contact_comment}</span> : null}
                      {lead.unqualified_reason ? <span>{lead.unqualified_reason}</span> : null}
                    </td>
                    <td className="text-muted max-lg:col-span-2 max-lg:row-start-3">
                      <span className={needsOwner ? "font-semibold text-danger" : ""}>
                        {needsOwner ? "Нужен ответственный" : lead.assigned_manager_name || "—"}
                      </span>
                      <span className="text-[11px] max-lg:ml-2 lg:block">
                        {formatDateTime((!archived && lead.pool_assigned_at) || lead.created_at)}
                        {" · "}
                        <button className="link-brand" type="button" onClick={() => setHistoryLead(lead)}>
                          История{lead.pool_pass_count ? ` · передач: ${lead.pool_pass_count}` : ""}
                        </button>
                      </span>
                    </td>
                    <td className="max-lg:col-start-2 max-lg:row-start-2 max-lg:text-right">
                      {archived ? resultLabel(lead) : leadStatusLabel(lead.lead_status)}
                      {!archived && hasOpenAppointment(lead) && lead.appointment_at && (
                        <span className="block font-medium text-brand-700">
                          Приём {isLeadAppointmentDue(lead, today) ? "сегодня" : formatDate(lead.appointment_at)} {lead.appointment_time}
                        </span>
                      )}
                      {!archived && lead.next_call_at ? (
                        <span className={`block font-medium ${overdue ? "text-danger" : ""}`}>
                          {formatDate(lead.next_call_at)} {lead.next_call_time ? `${lead.next_call_time} МСК` : ""}
                        </span>
                      ) : null}
                    </td>
                    {!archiveOnly ? (
                      <td className="font-medium tabular-nums max-lg:col-start-2 max-lg:row-start-1 max-lg:text-right">
                        {archived ? "Закрыт" : <LeadTimer lead={lead} />}
                      </td>
                    ) : null}
                    <td className="max-lg:col-span-2 max-lg:row-start-5">
                      <div className="flex flex-wrap items-center gap-1.5 lg:justify-end">
                        {tel && !archived ? (
                          <a className="rounded-lg border border-border px-2.5 py-2 font-semibold text-brand-700 lg:hidden" href={tel}>
                            Позвонить
                          </a>
                        ) : null}
                        {archived || !actions ? (
                          <>
                            <Link href={`/questionnaires/${lead.id}`} className="link-brand">Анкета</Link>
                            {lead.client_id && canOpenClientCards(user) ? (
                              <Link href={`/clients/${lead.client_id}`} className="link-brand">Карточка клиента</Link>
                            ) : null}
                            {lead.civil_case_id && canUseCivilCases(user) ? (
                              <Link href={`/civil-cases/${lead.civil_case_id}`} className="link-brand">Открыть дело</Link>
                            ) : null}
                          </>
                        ) : actions(lead)}
                      </div>
                    </td>
                  </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          {matches.length > limit ? (
            <Button type="button" variant="secondary" className="my-2" onClick={() => setLimit(limit + PAGE_SIZE)}>
              Показать ещё · {matches.length - limit}
            </Button>
          ) : null}
        </div>
      )}
    </section>
  );
}
