"use client";

import { useMoscowToday } from "@/lib/useMoscowToday";

import { useQuestionnaireList } from "@/modules/questionnaires/useLeadPool";
import { OfficeAppointment } from "@/modules/questionnaires/OfficeAppointment";

import { emptyLeadFilters, groupLeadDays, matchesLead } from "@/lib/lead-days";
import { LeadDayFilters, LeadDayRow } from "@/modules/questionnaires/LeadDays";
import { Fragment, Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";

import {
  Badge,
  Button,
  EmptyState,
  Input,
  LoadingState,
  PageHeader,
  Pagination,
  Select,
} from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { formatDate, formatMoney, isLeadAppointmentDue, isLeadCallbackDue, leadStatusLabel, leadStatusTone } from "@/lib/format";
import { formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import type { LeadManagerOption, LeadStatus, QuestionnaireBrief } from "@/lib/types";
import {
  canAssignLeads,
  canOpenClientCards,
  canSuperviseLeads,
  canUseQuestionnaires,
  isCallOperator,
  isCollectionStaff,
  isRemoteAgent,
} from "@/lib/organization-features";
import { CallDeskBoard } from "@/modules/questionnaires/CallDeskBoard";
import { SalesNav } from "@/modules/questionnaires/SalesNav";
import { WorkToday } from "@/modules/workspace/WorkToday";
import { LeadAnketaModal } from "@/modules/questionnaires/LeadAnketaModal";
import { useAuth } from "@/modules/auth/AuthProvider";
import {
  consumeListRestore,
  markListRestore,
  readViewState,
  rememberListQuery,
  rememberViewState,
} from "@/lib/view-memory";

type StatusFilter = LeadStatus | "all" | "due" | "appointment";

const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "Все" },
  { value: "due", label: "Пора перезвонить" },
  { value: "appointment", label: "Приём сегодня" },
  { value: "new", label: "Новые" },
  { value: "in_progress", label: "В работе" },
  { value: "no_answer", label: "Не дозвонились" },
  { value: "unqualified", label: "Некачественные" },
  { value: "converted", label: "Клиенты" },
];

function leadTitle(item: QuestionnaireBrief): string {
  const name = item.full_name.trim();
  if (name) return name;
  const phone = formatPhoneDisplay(item.phone);
  return phone === "—" ? "Без имени" : phone;
}

function matchesStatus(item: QuestionnaireBrief, filter: StatusFilter, today: string): boolean {
  if (filter === "all") return true;
  if (filter === "due") return isLeadCallbackDue(item, today);
  if (filter === "appointment") return isLeadAppointmentDue(item, today);
  return item.lead_status === filter;
}

function formatCallbackCell(item: QuestionnaireBrief, today: string): { text: string; due: boolean } {
  const { next_call_at: nextCallAt, next_call_time: time } = item;
  if (!nextCallAt) return { text: "—", due: false };
  const day = nextCallAt.slice(0, 10);
  const due = isLeadCallbackDue(item, today);
  return { text: time ? `${formatDate(day)} · ${time} МСК` : formatDate(day), due };
}

function formatAppointmentCell(item: QuestionnaireBrief, today: string): { text: string; due: boolean } {
  if (!item.appointment_at) return { text: "—", due: false };
  return {
    text: [item.appointment_kind === "civil" ? "Гражданское дело" : "", formatDate(item.appointment_at.slice(0, 10)), item.appointment_time].filter(Boolean).join(" · "),
    due: isLeadAppointmentDue(item, today),
  };
}

function QuestionnairesPageContent() {
  const { user } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const today = useMoscowToday();
  const [managers, setManagers] = useState<LeadManagerOption[]>([]);
  const [actionError, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [listPage, setListPage] = useState(1);
  const [dayFilters, setDayFilters] = useState(emptyLeadFilters);
  const [handoffId, setHandoffId] = useState<string | null>(null);
  const [openLeadId, setOpenLeadId] = useState<string | null>(null);
  const LIST_PAGE_SIZE = 50;
  const canEdit = canUseQuestionnaires(user);
  const hideAmounts = isCollectionStaff(user);
  const supervises = canSuperviseLeads(user);
  const canAssign = canAssignLeads(user);
  const callOperator = isCallOperator(user);
  const showClientLinks = canOpenClientCards(user);
  const agentMode = isRemoteAgent(user);

  async function handoff(id: string) {
    const current = items.find((item) => item.id === id);
    const active = Boolean(current?.followup_requested_at);
    setError(null);
    setHandoffId(id);
    try {
      const next = active
        ? await questionnairesApi.cancelFollowup(id)
        : await questionnairesApi.requestFollowup(id);
      setItems((rows) => rows.map((item) => (item.id === id ? { ...item, ...next } : item)));
    } catch (err) {
      setError(
        err instanceof ApiRequestError
          ? err.message
          : active
            ? "Не удалось снять дожим"
            : "Не удалось передать на дожим",
      );
    } finally {
      setHandoffId(null);
    }
  }

  const createdOn = searchParams.get("created_on") || "";
  const createdBy = searchParams.get("created_by") || "";
  const assignedManager = searchParams.get("manager_id") || "";
  const list = useQuestionnaireList(canEdit, search, createdOn, createdBy, assignedManager);
  const { items, loading, patch: setItems } = list;
  const error = actionError || list.error;
  // При просмотре «за день» менеджер = кто завёл; иначе — закреплённый.
  const managerFilter = createdOn ? createdBy : assignedManager;

  function patchQuery(next: { created_on?: string; created_by?: string; manager_id?: string }) {
    const params = new URLSearchParams(searchParams.toString());
    for (const [key, value] of Object.entries(next)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    const query = params.toString();
    rememberListQuery("/questionnaires", query);
    router.replace(query ? `/questionnaires?${query}` : "/questionnaires");
  }

  const restoreChecked = useRef(false);
  const [uiReady, setUiReady] = useState(false);
  useEffect(() => {
    const query = searchParams.toString();
    return () => {
      rememberListQuery("/questionnaires", query);
      markListRestore("/questionnaires");
    };
  }, [searchParams]);

  useEffect(() => {
    if (restoreChecked.current) return;
    restoreChecked.current = true;
    const saved = readViewState<{ status?: StatusFilter; search?: string; page?: number }>(
      "questionnaires-ui",
    );
    if (saved && !callOperator) {
      if (saved.status) setStatusFilter(saved.status);
      if (typeof saved.search === "string") setSearch(saved.search);
      if (saved.page && saved.page > 0) setListPage(saved.page);
    }
    const current = window.location.search.replace(/^\?/, "");
    const restore = consumeListRestore("/questionnaires");
    if (restore !== null && restore !== current) {
      router.replace(restore ? `/questionnaires?${restore}` : "/questionnaires");
    }
    setUiReady(true);
  }, [callOperator, router]);

  useEffect(() => {
    if (!uiReady) return;
    rememberViewState("questionnaires-ui", {
      status: statusFilter,
      search,
      page: listPage,
    });
  }, [uiReady, statusFilter, search, listPage]);

  useEffect(() => {
    if (!canEdit && user) {
      router.replace("/");
    }
  }, [canEdit, user, router]);

  useEffect(() => {
    if (callOperator) setStatusFilter("appointment");
  }, [callOperator]);

  useEffect(() => {
    if (!canAssign) return;
    void (async () => {
      try {
        setManagers(await questionnairesApi.managers());
      } catch {
        setManagers([]);
      }
    })();
  }, [canAssign]);

  const matchingDays = useMemo(
    () => items.filter(item => matchesLead(item, dayFilters)),
    [items, dayFilters],
  );
  const counts = useMemo(() => {
    const next: Record<StatusFilter, number> = {
      all: matchingDays.length,
      due: 0,
      appointment: 0,
      new: 0,
      in_progress: 0,
      no_answer: 0,
      unqualified: 0,
      converted: 0,
    };
    for (const item of matchingDays) {
      next[item.lead_status] += 1;
      if (isLeadCallbackDue(item, today)) next.due += 1;
      if (isLeadAppointmentDue(item, today)) next.appointment += 1;
    }
    return next;
  }, [matchingDays, today]);

  const filteredItems = useMemo(
    () => groupLeadDays(matchingDays
      .filter(item => matchesStatus(item, statusFilter, today))
      .sort((left, right) => right.created_at.localeCompare(left.created_at))),
    [matchingDays, statusFilter, today],
  );

  const listTotalPages = Math.max(1, Math.ceil(filteredItems.length / LIST_PAGE_SIZE));
  const safeListPage = Math.min(listPage, listTotalPages);
  const visibleItems = useMemo(() => {
    const start = (safeListPage - 1) * LIST_PAGE_SIZE;
    return filteredItems.slice(start, start + LIST_PAGE_SIZE);
  }, [filteredItems, safeListPage, LIST_PAGE_SIZE]);

  useEffect(() => {
    setListPage(1);
  }, [statusFilter, search, createdOn, createdBy, assignedManager]);

  const creatorName = managers.find((manager) => manager.id === createdBy)?.full_name;

  if (!canEdit) {
    return <LoadingState text="Загрузка..." />;
  }

  return (
    <div className="page-stack">
      <PageHeader
        title={agentMode ? "Мои клиенты" : "Анкеты и визиты"}
        subtitle={
          agentMode
            ? "Клиенты, которых вы привели. Статус и вознаграждение — в кабинете."
            : callOperator
              ? "Записывайте на приём и закрепляйте за менеджером. Кто придёт сегодня — в уведомлениях."
              : hideAmounts
                ? "Все лиды компании. Если клиент ещё не создан — можно начать сбор документов."
                : "Заводите каждого, кому звоните. Анкета сохраняется в любой момент — обязателен только телефон."
        }
        action={
          <div className="flex flex-wrap items-center gap-2">
          {user && ["manager", "head_manager", "owner"].includes(user.role) &&
            <OfficeAppointment onCreated={lead => setItems(rows => [lead, ...rows.filter(row => row.id !== lead.id)])} />}
          <Button type="button" variant="secondary" data-tour="new-lead" onClick={() => router.push("/questionnaires/new")}>
            Новый лид
          </Button>
          </div>
        }
      />


      {openLeadId ? (
        <LeadAnketaModal
          id={openLeadId}
          onClose={() => setOpenLeadId(null)}
          onChanged={(next) =>
            setItems((current) => current.map((item) => (item.id === next.id ? { ...item, ...next } : item)))
          }
        />
      ) : null}

      {createdOn ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-xs shadow-soft">
          <span>
            Анкеты за <span className="font-semibold">{formatDate(createdOn)}</span>
            {creatorName ? (
              <>
                {" "}
                · завёл <span className="font-semibold">{creatorName}</span>
              </>
            ) : null}
          </span>
          <button
            type="button"
            className="interactive text-brand-700 hover:text-brand-600"
            onClick={() => patchQuery({ created_on: "", created_by: "" })}
          >
            Сбросить дату
          </button>
          <Link id="link-back-stats" href="/questionnaires/stats" className="link-brand">
            К статистике
          </Link>
        </div>
      ) : null}

      <LeadDayFilters leads={items} today={today} value={dayFilters} fixedDay={createdOn}
        ready={Boolean(list.data)} onChange={next => { setDayFilters(next); setListPage(1); }} />

      <div className="flex flex-wrap items-center gap-2">
        {STATUS_FILTERS.slice(0, 3).map((filter) => {
          const active = statusFilter === filter.value;
          const count = counts[filter.value];
          const dueIdle =
            (filter.value === "due" || filter.value === "appointment") && !active && count > 0;
          return (
            <button
              key={filter.value}
              type="button"
              onClick={() => {
                if (filter.value === "appointment") list.refresh();
                setStatusFilter(filter.value);
                setListPage(1);
              }}
              className={
                active
                  ? "interactive rounded-full bg-brand-600 px-3 py-1 text-[11px] font-semibold text-white shadow-soft"
                  : dueIdle
                    ? "interactive rounded-full border border-status-warning-border bg-status-warning-bg px-3 py-1 text-[11px] font-semibold text-status-warning-text"
                    : "interactive rounded-full border border-border bg-surface px-3 py-1 text-[11px] text-muted hover:text-foreground"
              }
            >
              {filter.label}
              <span className="ml-1 tabular-nums opacity-80">{count}</span>
            </button>
          );
        })}
        <select
          aria-label="Статус лида"
          value={STATUS_FILTERS.slice(3).some(filter => filter.value === statusFilter) ? statusFilter : "all"}
          onChange={event => { setStatusFilter(event.target.value as StatusFilter); setListPage(1); }}
          className="rounded-lg border border-border bg-surface px-2 py-1.5 text-xs text-foreground"
        >
          <option value="all">Все статусы</option>
          {STATUS_FILTERS.slice(3).map(filter => (
            <option key={filter.value} value={filter.value}>{filter.label} · {counts[filter.value]}</option>
          ))}
        </select>
      </div>

      <div
        className={
          supervises
            ? "grid gap-2 sm:grid-cols-[1fr_160px_220px]"
            : canAssign
              ? "grid gap-2 sm:grid-cols-[1fr_220px]"
              : "grid gap-2 sm:grid-cols-[1fr]"
        }
      >
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Поиск по ФИО или телефону"
        />
        {supervises ? (
          <Input
            type="date"
            value={createdOn}
            max={today}
            onChange={(event) => {
              const value = event.target.value;
              setDayFilters(prev => ({ ...prev, from: "", to: "" }));
              patchQuery({
                created_on: value,
                created_by: value ? createdBy : "",
                manager_id: value ? "" : assignedManager,
              });
            }}
            placeholder="Дата по автору"
            title="Дата заведения для фильтра по автору"
          />
        ) : null}
        {canAssign ? (
          <Select
            value={managerFilter}
            onChange={(event) => {
              const value = event.target.value;
              if (createdOn) {
                patchQuery({ created_by: value });
              } else {
                patchQuery({ manager_id: value });
              }
            }}
          >
            <option value="">{createdOn ? "Все, кто завёл" : "Все менеджеры"}</option>
            {managers.map((manager) => (
              <option key={manager.id} value={manager.id}>
                {manager.full_name}
              </option>
            ))}
          </Select>
        ) : null}
      </div>

      {error ? <p className="alert-danger">{error}</p> : null}

      {loading ? (
        <LoadingState text="Загрузка лидов..." />
      ) : items.length === 0 ? (
        <EmptyState
          action={
            createdOn ? (
              <Button type="button" onClick={() => patchQuery({ created_on: "", created_by: "" })}>
                Показать все лиды
              </Button>
            ) : (
              <Button type="button" onClick={() => router.push("/questionnaires/new")}>
                Добавить лид
              </Button>
            )
          }
        >
          {createdOn
            ? "За эту дату анкет нет."
            : "Здесь пусто. Заводите лид сразу, как набрали номер — даже если разговор не состоялся."}
        </EmptyState>
      ) : filteredItems.length === 0 ? (
        <EmptyState>По этим фильтрам лидов нет.</EmptyState>
      ) : (
        <div className="overflow-x-auto lg:rounded-lg lg:border lg:border-border lg:bg-surface lg:shadow-soft">
          <table className="data-table table-cards text-xs">
            <thead>
              <tr>
                <th>Клиент</th>
                <th>Телефон</th>
                <th>Статус</th>
                <th>Звонки</th>
                <th>Перезвон</th>
                <th>Приём</th>
                <th>Менеджер</th>
                {hideAmounts ? null : <th>Стоимость</th>}
                <th>Клиент заведён</th>
              </tr>
            </thead>
            <tbody>
              {visibleItems.map(({ lead: item, day, counts, first }, index) => {
                const callback = formatCallbackCell(item, today);
                const due = callback.due || isLeadAppointmentDue(item, today);
                const appointment = formatAppointmentCell(item, today);
                const tel = phoneToTelHref(item.phone);
                const phoneLabel = formatPhoneDisplay(item.phone);
                return (
                  <Fragment key={item.id}>
                  {(first || index === 0) && <LeadDayRow day={day} today={today} counts={counts} columns={hideAmounts ? 8 : 9} />}
                  <tr
                    className={due ? "is-callback-due cursor-pointer" : "cursor-pointer"}
                    onDoubleClick={() => setOpenLeadId(item.id)}
                    title="Клик по имени или двойной клик — анкета"
                  >
                    <td data-label="Клиент">
                      <div className="flex min-w-0 flex-col items-end gap-1.5 lg:items-start">
                        <button
                          type="button"
                          className="max-w-full break-words text-left font-medium text-brand-700 hover:text-brand-600"
                          onClick={() => setOpenLeadId(item.id)}
                        >
                          {leadTitle(item)}
                        </button>
                        {item.lead_status === "unqualified" && item.unqualified_reason ? (
                          <p className="max-w-full text-[11px] leading-tight text-muted">
                            {item.unqualified_reason}
                          </p>
                        ) : null}
                        {!agentMode && item.lead_status !== "unqualified" && !item.showed_at ? (
                          <Button
                            type="button"
                            size="sm"
                            variant={item.followup_requested_at ? "danger" : "primary"}
                            className={
                              item.followup_requested_at
                                ? "shrink-0"
                                : "shrink-0 border-status-warning-solid bg-status-warning-solid text-white hover:opacity-90"
                            }
                            disabled={handoffId === item.id}
                            onClick={(event) => {
                              event.stopPropagation();
                              void handoff(item.id);
                            }}
                          >
                            {handoffId === item.id
                              ? "…"
                              : item.followup_requested_at
                                ? "Снять дожим"
                                : "Дожим"}
                          </Button>
                        ) : null}
                      </div>
                    </td>
                    <td data-label="Телефон" className="whitespace-nowrap">
                      {tel ? (
                        <a
                          id={`tel-${item.id}`}
                          href={tel}
                          className="inline-block whitespace-nowrap tabular-nums text-foreground"
                        >
                          {phoneLabel}
                        </a>
                      ) : (
                        <span className="inline-block whitespace-nowrap tabular-nums">{phoneLabel}</span>
                      )}
                    </td>
                    <td data-label="Статус">
                      <Badge tone={leadStatusTone(item.lead_status)}>
                        {leadStatusLabel(item.lead_status)}
                      </Badge>
                    </td>
                    <td data-label="Звонки">{item.call_attempts || "—"}</td>
                    <td data-label="Перезвон">
                      <span className={callback.due ? "font-semibold text-status-warning-text" : undefined}>
                        {callback.text}
                      </span>
                    </td>
                    <td data-label="Приём">
                      <span className={appointment.due ? "font-semibold text-status-danger-text" : undefined}>
                        {appointment.text}
                      </span>
                    </td>
                    <td data-label="Менеджер">
                      {item.assigned_manager_name || item.created_by_name || "—"}
                    </td>
                    {hideAmounts ? null : (
                      <td data-label="Стоимость">
                        {item.service_cost ? formatMoney(item.service_cost) : "—"}
                      </td>
                    )}
                    <td data-label="Клиент заведён">
                      {item.client_id ? (
                        showClientLinks ? (
                          <Link href={`/clients/${item.client_id}`} className="link-brand">
                            Карточка
                          </Link>
                        ) : (
                          "заведён"
                        )
                      ) : hideAmounts ? (
                        <span className="font-semibold text-status-warning-text">нужен сбор</span>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          <div className="px-3 pb-3">
            <Pagination
              page={safeListPage}
              pageSize={LIST_PAGE_SIZE}
              total={filteredItems.length}
              totalPages={listTotalPages}
              onPageChange={setListPage}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function QuestionnairesGate() {
  const params = useSearchParams();
  const { user, loading } = useAuth();
  if (loading || !user) return <LoadingState text="Загрузка..." />;
  if (isCallOperator(user)) return <CallDeskBoard />;
  if (user.role === "call_center") return <div className="page-stack"><WorkToday /><QuestionnairesPageContent /></div>;
  const desk = user.role === "owner" && params.get("view") === "desk";
  return (
    <div className="page-stack">
      <SalesNav active={desk ? "desk" : "leads"} />
      {desk ? <CallDeskBoard mode="owner" /> : <QuestionnairesPageContent />}
    </div>
  );
}

export default function QuestionnairesPage() {
  return (
    <Suspense fallback={<LoadingState text="Загрузка..." />}>
      <QuestionnairesGate />
    </Suspense>
  );
}
