"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";

import { Button, EmptyState, FormField, Input, LoadingState, Modal, PageHeader, PhoneInput, Toast } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { addDaysIsoDate, formatDate, formatMoney, todayIsoDate } from "@/lib/format";
import { appointmentQueues, isLeadAppointmentDue } from "@/lib/lead-appointments";
import { useMoscowToday } from "@/lib/useMoscowToday";
import { PHONE_PREFIX, formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import { validateFullName, validatePhone } from "@/lib/validation";
import { canAssignLeads } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";
import { PoolEffectiveness } from "@/modules/questionnaires/PoolEffectiveness";
import { LeadPoolQueue } from "./LeadPoolQueue";
import { LeadRefreshError, notifyLeadChange, useLeadQuery, useQuestionnaireList } from "./useLeadPool";
import { DeskMoveDialog, type DeskStage } from "./DeskMoveDialog";
import { WorkToday } from "../workspace/WorkToday";
import { CallHistoryTimeline } from "./CallHistoryTimeline";
import { DeskHistory, Earnings, FollowupDialog } from "./DeskResults";
import { CallDeskCard, DeskDuplicate, deskMatch, type DeskMatch } from "@/modules/questionnaires/CallDeskForm";
import { LeadActionModal, type LeadActionKind } from "@/modules/questionnaires/LeadActionModal";
import { LeadPanel } from "@/modules/questionnaires/LeadPanel";
import type { CallCenterPayouts, LeadManagerOption, Questionnaire, QuestionnaireBrief } from "@/lib/types";

type TabId = "board" | "dozhim" | "mine" | "missed" | "today" | "visit" | "history" | "pay";

const lanes = [
  ["late", "Просрочено", "bg-rose-100 text-rose-900"],
  ["new", "К звонку", "bg-amber-100 text-amber-900"],
  ["working", "В работе", "bg-sky-100 text-sky-900"],
  ["visit", "Записаны", "bg-emerald-100 text-emerald-900"],
] as const;

const moscowDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow" });
const moscowTime = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" });

function waitingForManager(item: QuestionnaireBrief) {
  return item.pool_intake && !item.pool_accepted_at && isOpenLead(item);
}

function laneOf(item: QuestionnaireBrief, today: string, time: string) {
  if (item.appointment_at) return item.appointment_at < today ? "late" : "visit";
  if (item.next_call_at) {
    return item.next_call_at < today || (item.next_call_at === today && item.next_call_time && item.next_call_time < time)
      ? "late" : "working";
  }
  return item.followup_requested_at && moscowDay.format(new Date(item.followup_requested_at)) < today ? "late" : "new";
}

const TABS: Array<{ id: TabId; label: string; hint: string }> = [
  {
    id: "dozhim",
    label: "Дожим",
    hint: "После разговора нажмите «Итог звонка». Здесь же появится последняя договорённость.",
  },
  {
    id: "board",
    label: "Воронка",
    hint: "Перетащите карточку в «В работе» для звонка или в «Записаны» для визита. Просрочка определяется автоматически.",
  },
  {
    id: "today",
    label: "Приём сегодня",
    hint: "Все ожидаемые сегодня клиенты по времени приёма (МСК), включая тех, кто ещё не подтвердил визит.",
  },
  {
    id: "mine",
    label: "Мои лиды",
    hint: "Здесь ваши заявки и повторные обращения, которые вы взяли на сопровождение.",
  },
  {
    id: "missed",
    label: "Не пришли",
    hint: "Верните клиента в работу или договоритесь о новой дате визита",
  },
  {
    id: "visit",
    label: "Все записи",
    hint: "Сегодняшние и будущие приёмы по времени встречи (МСК)",
  },
  { id: "history", label: "История", hint: "Звонки по клиентам за выбранный месяц. Нажмите на строку, чтобы открыть карточку." },
  {
    id: "pay",
    label: "Выплаты",
    hint: "Бонусы за визиты и договоры. Оклад и другие выплаты здесь не учитываются.",
  },
];

function titleOf(item: QuestionnaireBrief): string {
  const name = item.full_name.trim();
  if (name) return name;
  const phone = formatPhoneDisplay(item.phone);
  return phone === "—" ? "Без имени" : phone;
}

function dayOf(value: string | null | undefined): string {
  return value?.slice(0, 10) ?? "";
}

function isOpenLead(item: QuestionnaireBrief): boolean {
  return item.lead_status !== "converted" && item.lead_status !== "unqualified";
}

function isMissed(item: QuestionnaireBrief, today: string): boolean {
  const day = dayOf(item.appointment_at);
  return Boolean(day) && day < today && !item.showed_at && !item.client_id &&
    (isOpenLead(item) || (item.lead_status === "unqualified" && item.unqualified_reason === "Вторая неявка"));
}

function needsConfirm(item: QuestionnaireBrief, today: string, tomorrow: string): boolean {
  const day = dayOf(item.appointment_at);
  return (
    Boolean(day) &&
    day >= today &&
    day <= tomorrow &&
    !item.showed_at &&
    !item.appointment_confirmed_at &&
    isOpenLead(item)
  );
}

function isOfficeToday(item: QuestionnaireBrief, today: string): boolean {
  return isLeadAppointmentDue(item, today) && Boolean(item.appointment_confirmed_at);
}

function isMine(item: QuestionnaireBrief, userId: string | undefined, mode: "operator" | "owner"): boolean {
  if (!isOpenLead(item) || item.showed_at) return false;
  if (mode === "owner") {
    // У руководителя — все лиды, которые колл-центр уже «забрал» на себя.
    return Boolean(item.desk_owner_id || item.followup_by_id || item.pool_intake);
  }
  if (!userId) return false;
  return item.desk_owner_id === userId || item.created_by_id === userId || item.followup_by_id === userId;
}

const EMPTY_INTAKE = { full_name: "", phone: PHONE_PREFIX, note: "", lead_source: "" };

function sortByCreated(rows: QuestionnaireBrief[]): QuestionnaireBrief[] {
  return [...rows].sort((left, right) => right.created_at.localeCompare(left.created_at));
}

export function CallDeskBoard({
  mode = "operator",
  reloadToken = 0,
}: {
  mode?: "operator" | "owner";
  reloadToken?: number;
}) {
  const router = useRouter();
  const { user } = useAuth();
  const [search, setSearch] = useState("");
  const params = useSearchParams();
  const targetTab = params.get("tab");
  const initialTab = mode === "owner" && (targetTab === "today" || targetTab === "missed") ? targetTab : "dozhim";
  const [tab, setTab] = useState<TabId>(initialTab);
  useEffect(() => { setTab(initialTab); }, [initialTab]);
  const [resultItem, setResultItem] = useState<QuestionnaireBrief | null>(null);
  const today = useMoscowToday();
  const funnel = tab === "today" || tab === "board" || tab === "mine" || tab === "missed" || tab === "visit";
  const visits = useLeadQuery(questionnairesApi.visitCounts, 30000);
  const followups = useLeadQuery(questionnairesApi.followups, 10000);
  const refreshFollowups = followups.refresh;
  const followupId = params.get("followup");
  const leadId = params.get("lead");
  const poolId = params.get("pool");
  const [move, setMove] = useState<{ item: QuestionnaireBrief; stage: DeskStage } | null>(null);
  const [drag, setDrag] = useState<QuestionnaireBrief | null>(null);
  const [hover, setHover] = useState<DeskStage | null>(null);
  const [clock, setClock] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 30000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);
  const [intakeOpen, setIntakeOpen] = useState(false);
  const payments = useLeadQuery(questionnairesApi.payouts, 120000);
  const payouts = payments.data;
  const list = useQuestionnaireList(funnel && !intakeOpen, search);
  const { items, loading, error, refresh } = list;
  const [openId, setOpenId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: "success" | "error" | "info" } | null>(
    null,
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [intake, setIntake] = useState(EMPTY_INTAKE);
  const [duplicate, setDuplicate] = useState<DeskMatch | null>(null);
  const [intakeError, setIntakeError] = useState<string | null>(null);
  const [intakeBusy, setIntakeBusy] = useState(false);

  useEffect(() => {
    const target = followupId || leadId || poolId;
    if (mode !== "operator" || !target || !/^[a-f0-9-]{36}$/i.test(target)) return;
    setIntakeOpen(Boolean(poolId));
    setSearch("");
    setTab(followupId ? "dozhim" : "board");
    setOpenId(poolId ? null : target);
    refreshFollowups();
  }, [mode, followupId, leadId, poolId, refreshFollowups]);

  function mergeItem(next: Questionnaire) {
    refreshFollowups();
    list.patch((rows) => rows.map((row) => (row.id === next.id ? { ...row, ...next } : row)));
  }

  useEffect(() => {
    if (reloadToken) refresh();
  }, [reloadToken, refresh]);

  const time = moscowTime.format(clock);
  const tomorrow = addDaysIsoDate(1, today);

  const queues = useMemo(() => {
    const term = search.trim().toLowerCase();
    const dozhim = (followups.data ?? []).filter(item =>
      term.length < 2 || item.full_name.toLowerCase().includes(term) || item.phone.includes(term));
    const mine = sortByCreated(items.filter((item) => isMine(item, user?.id, mode)));
    const missed = sortByCreated(items.filter((item) => isMissed(item, today)));
    const appointments = appointmentQueues(items, today);
    return { dozhim, mine, missed, visit: appointments.upcoming, today: appointments.today };
  }, [items, followups.data, search, today, user?.id, mode]);

  const board = useMemo(() => {
    const rows = new Map([...queues.mine, ...queues.missed].map(item => [item.id, item]));
    for (const item of queues.dozhim) {
      if (isOpenLead(item) && !item.showed_at) rows.set(item.id, item);
    }
    // A follow-up snapshot can predate a booking, cancellation or recorded arrival.
    for (const item of items) {
      if (item.showed_at || !isOpenLead(item)) {
        if (!isMissed(item, today)) rows.delete(item.id);
      } else if (item.appointment_at || rows.has(item.id)) {
        rows.set(item.id, item);
      }
    }
    const result: Record<typeof lanes[number][0], QuestionnaireBrief[]> = {
      late: [], new: [], working: [], visit: queues.visit,
    };
    for (const item of sortByCreated(Array.from(rows.values()))) {
      const lane = laneOf(item, today, time);
      if (lane !== "visit" && !item.client_id) result[lane].push(item);
    }
    return result;
  }, [queues, items, today, time]);

  const counts: Record<TabId, number> = {
    board: Object.values(board).reduce((total, rows) => total + rows.length, 0),
    dozhim: queues.dozhim.length,
    mine: queues.mine.length,
    missed: queues.missed.length,
    today: queues.today.length,
    visit: queues.visit.length,
    history: 0,
    pay: payouts?.items.length ?? 0,
  };

  const activeRows = tab === "board" || tab === "history" || tab === "pay" ? [] : queues[tab];

  async function confirmComing(item: QuestionnaireBrief) {
    if (busyId) return;
    setBusyId(item.id);
    try {
      const next = await questionnairesApi.confirmVisit(item.id);
      mergeItem(next);
      setToast({ message: "Клиент подтвердил визит. Менеджер уже видит его у себя.", tone: "success" });
    } catch (err) {
      setToast({
        message: err instanceof ApiRequestError ? err.message : "Не удалось подтвердить визит",
        tone: "error",
      });
    } finally {
      setBusyId(null);
    }
  }

  const activeTab = TABS.find((row) => row.id === tab) ?? TABS[0];

  function card(item: QuestionnaireBrief) {
    return <WorkCard key={item.id} item={item} today={today} tomorrow={tomorrow}
      busy={busyId === item.id} onOpen={() => setOpenId(item.id)}
      onResult={mode === "operator" && item.followup_requested_at && !waitingForManager(item) && item.lead_status !== "unqualified"
        ? () => setResultItem(item) : undefined}
      onConfirm={() => void confirmComing(item)}
      onMove={(stage) => setMove({ item, stage })}
      onDrag={tab === "board" ? (value) => { setDrag(value); setHover(null); } : undefined} />;
  }

  return (
    <div className="page-stack">
      {toast ? (
        <Toast message={toast.message} tone={toast.tone} onClose={() => setToast(null)} />
      ) : null}

      <PageHeader
        title={mode === "owner" ? "Контроль колл-центра" : "Колл-центр"}
        action={
          mode === "owner" ? undefined : (
            <div className="flex flex-wrap gap-2">
              {intakeOpen && (
                <Button type="button" variant="secondary" onClick={() => router.push("/questionnaires/new")}>
                  Записать самостоятельно
                </Button>
              )}
              <Button type="button" onClick={() => {
                if (poolId) router.replace("/questionnaires", { scroll: false });
                setIntakeOpen(!intakeOpen);
              }}>
                {intakeOpen ? "Вернуться к звонкам" : "+ Заявка и раздача"}
              </Button>
            </div>
          )
        }
      />

      {resultItem && <FollowupDialog item={resultItem} close={() => setResultItem(null)} saved={() => {
        setResultItem(null);
        setToast({ tone: "success", message: "Итог сохранён в истории звонков" });
      }} />}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        {(["today", "month"] as const).map(period => (
          <section key={period} className="rounded-xl border border-border bg-surface p-3 shadow-soft sm:px-5">
            <h2 className="text-sm font-medium">{period === "today" ? "Пришли сегодня" : "Пришли за месяц"}</h2>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-3">
              <strong className="text-3xl tabular-nums text-brand-700">{visits.data?.[period] ?? "—"}</strong>
              <span className="text-xs text-muted">{mode === "owner" ? "Из них от колл-центра" : "Из них ваши"} · {visits.data?.[period === "today" ? "own_today" : "own_month"] ?? "—"}</span>
            </div>
            <p className="mt-1 text-xs text-muted">{period === "today" ? formatDate(today) : `С ${formatDate(today.slice(0, 8) + "01")}`} · МСК</p>
          </section>
        ))}
        <button type="button" className="col-span-2 rounded-xl border border-brand-200 bg-brand-50 p-3 text-left shadow-soft hover:border-brand-500 sm:px-5 lg:col-span-1"
          onClick={() => { setIntakeOpen(false); setTab("pay"); payments.refresh(); }}>
          <span className="mb-1 block text-xs text-muted">Бонусы за текущий месяц →</span>
          {payouts ? <Earnings payouts={payouts} month={today.slice(0, 7)} /> : "Начисления · —"}
        </button>
      </div>
      <LeadRefreshError query={payments} />
      <LeadRefreshError query={visits} />
      {mode === "operator" && !intakeOpen && <details className="rounded-xl border border-border bg-surface px-3 py-2">
        <summary className="cursor-pointer text-sm font-medium">Ближайшие дела и просрочки</summary>
        <WorkToday />
      </details>}
      {move && <DeskMoveDialog item={move.item} initial={move.stage} onClose={() => setMove(null)} />}

      {mode === "operator" ? (
        <div hidden={!intakeOpen}>
          <form
            className="rounded-xl border border-border bg-surface p-3 shadow-soft sm:p-4"
            onSubmit={(event) => {
              event.preventDefault();
              const nameError = validateFullName(intake.full_name);
              const phoneError = validatePhone(intake.phone);
              const note = intake.note.trim();
              if (nameError || phoneError || !note) {
                setIntakeError(nameError || phoneError || "Напишите короткую информацию");
                return;
              }
              setDuplicate(null);
              setIntakeError(null);
              setIntakeBusy(true);
              void (async () => {
                try {
                  const created = await questionnairesApi.createPool({
                    full_name: intake.full_name.trim().replace(/\s+/g, " "),
                    phone: intake.phone.trim(),
                    lead_source: intake.lead_source.trim() || null,
                    note,
                  });
                  setIntake(EMPTY_INTAKE);
                  notifyLeadChange();
                  setToast({
                    message: created.assigned_manager_name
                      ? `Лид у ${created.assigned_manager_name}`
                      : created.pool_needs_attention ? "Лид сохранён. Нужен ответственный" : "Лид отдан в раздачу",
                    tone: "success",
                  });
                } catch (err) {
                  const match = deskMatch(err, intake.phone.trim());
                  if (match) setDuplicate(match);
                  else setIntakeError(err instanceof ApiRequestError ? err.message : "Не удалось отдать лид");
                } finally {
                  setIntakeBusy(false);
                }
              })();
            }}
          >
          <h2 className="text-sm font-semibold text-foreground">Новая заявка</h2>
            <p className="mt-0.5 text-xs text-muted">
              Менеджера выбирает система. У него 20 минут на принятие лида.
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 sm:items-end xl:grid-cols-[1fr_170px_1fr_1.3fr_auto]">
              <FormField label="Фамилия и имя">
                <Input
                  value={intake.full_name}
                  autoComplete="off"
                  onChange={(event) => setIntake((row) => ({ ...row, full_name: event.target.value }))}
                />
              </FormField>
              <FormField label="Телефон">
                <PhoneInput
                  value={intake.phone}
                  onValueChange={(phone) => { setDuplicate(null); setIntake((row) => ({ ...row, phone })); }}
                />
              </FormField>
              <FormField label="Источник">
                <Input
                  value={intake.lead_source}
                  maxLength={100}
                  placeholder="Например, сайт"
                  onChange={(event) => setIntake((row) => ({ ...row, lead_source: event.target.value }))}
                />
              </FormField>
              <FormField label="Коротко">
                <Input
                  value={intake.note}
                  maxLength={2000}
                  placeholder="Суть обращения"
                  onChange={(event) => setIntake((row) => ({ ...row, note: event.target.value }))}
                />
              </FormField>
              <Button type="submit" disabled={intakeBusy}>
                {intakeBusy ? "Отдаём..." : "Отдать в раздачу"}
              </Button>
            </div>
            {intakeError ? <p className="mt-2 text-xs text-danger">{intakeError}</p> : null}
          </form>
          {duplicate && duplicate.phone === intake.phone.trim() &&
            <DeskDuplicate match={duplicate} note={intake.note} />}
          {intakeOpen && (
            <section className="mt-4 min-w-0 space-y-2">
              <h2 className="text-sm font-semibold text-foreground">Раздача менеджерам</h2>
              <LeadPoolQueue />
              <details className="rounded-xl border border-border bg-surface p-3">
                <summary className="cursor-pointer text-sm font-medium">Эффективность раздачи</summary>
                <PoolEffectiveness />
              </details>
            </section>
          )}
          </div>
      ) : null}

      <div hidden={intakeOpen} className="space-y-3">

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex flex-wrap gap-1.5">
            {TABS.filter(row => ["dozhim", "board", "history", "pay"].includes(row.id)).map((row) => {
              const active = tab === row.id || (row.id === "board" && funnel);
              const count = counts[row.id];
              return (
                <button
                  key={row.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    if (row.id === "dozhim") refreshFollowups();
                    if (row.id === "pay") payments.refresh();
                    setSearch("");
                    setTab(row.id);
                  }}
                  className={`rounded-lg px-3 py-2 text-sm font-medium transition ${
                    active
                      ? "bg-brand-600 text-white shadow-soft"
                      : "border border-border bg-surface text-foreground hover:bg-surface-muted/60"
                  }`}
                >
                  {row.label}
                  {(row.id === "dozhim" || (row.id === "board" && funnel && !loading)) && (
                    <span
                      className={`ml-2 tabular-nums ${active ? "text-white/90" : "text-muted"}`}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {(funnel || tab === "dozhim") && (
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Найти по имени или телефону"
              className="sm:ml-auto sm:max-w-xs"
            />
          )}
        </div>

        {funnel && <div className="flex flex-wrap gap-2">
          {TABS.filter(row => ["board", "today", "mine", "missed", "visit"].includes(row.id)).map(row =>
            <button type="button" key={row.id} aria-pressed={tab === row.id} onClick={() => { setTab(row.id); refresh(); }}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium ${tab === row.id ? "bg-brand-100 text-brand-800" : "bg-surface-muted text-muted"}`}>
              {row.id === "board" ? "Все" : row.id === "mine" && mode === "owner" ? "У оператора" : row.label} · {counts[row.id]}
            </button>)}
        </div>}
        <p className="text-sm text-muted">{mode === "owner" && tab === "mine" ? "Активные заявки из раздачи и лиды в работе у оператора" : activeTab.hint}</p>

        {funnel && <LeadRefreshError query={list} />}
        {(tab === "dozhim" || tab === "board") && <LeadRefreshError query={followups} />}

        {openId ? (
          <LeadQuickModal
            key={openId}
            id={openId}
            mode={mode}
            canAssign={canAssignLeads(user)}
            onClose={() => {
              setOpenId(null);
              if (followupId || leadId) router.replace("/questionnaires", { scroll: false });
            }}
            onResult={setResultItem}
            onChanged={mergeItem}
            onError={(message) => setToast({ message, tone: "error" })}
          />
        ) : null}

        {tab === "history" ? (
          <DeskHistory open={setOpenId} />
        ) : tab === "pay" ? (
          payouts ? <PayoutPanel payouts={payouts} mode={mode} /> : payments.error ? null : <LoadingState text="Загрузка выплат…" />
        ) : (tab === "dozhim" ? !followups.data && !followups.error : loading) ? (
          <LoadingState text="Загрузка очереди..." />
        ) : (tab === "dozhim" ? followups.error && !followups.data : error && !counts[tab]) ? null : tab === "board" ? (
          <ScrollableFunnel dragging={Boolean(drag)}>
            {lanes.map(([key, label, color]) => {
              const target = key === "visit" || key === "working" ? key : null;
              return (
                <section key={key} className={`flex h-[clamp(280px,48dvh,480px)] min-w-0 flex-col overflow-hidden rounded-xl border ${hover === key ? "border-brand-500 bg-brand-100" : "border-border bg-surface-muted"}`}
                  onDragOver={event => {
                    if (!drag || !target) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    setHover(target);
                  }}
                  onDragLeave={event => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHover(null);
                  }}
                  onDrop={event => {
                    event.preventDefault();
                    if (drag && target) setMove({ item: drag, stage: target });
                    setDrag(null);
                    setHover(null);
                  }}>
                  <h3 className={`flex shrink-0 items-center justify-between px-3 py-2 text-sm font-semibold ${color}`}>
                    {label}<span className="rounded-full bg-white/75 px-2 text-xs leading-5 tabular-nums">{board[key].length}</span>
                  </h3>
                  {board[key].length ? <ul aria-label={label} tabIndex={0}
                    className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-y-contain p-2 [scrollbar-width:thin]">{board[key].map(card)}</ul>
                  : <p className="m-2 rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted">
                    {target ? "Перетащите карточку сюда" : "Нет заявок"}
                  </p>}
                </section>
              );
            })}
          </ScrollableFunnel>
        ) : activeRows.length === 0 ? (
          <EmptyState>
            {search.trim().length >= 2
              ? "По этому запросу в этой вкладке никого нет."
              : tab === "dozhim"
                ? "Пока нет дожима. Как только менеджер нажмёт «Дожим», клиент появится здесь."
                : tab === "mine"
                  ? "Пока нет ваших клиентов. Когда заведёте номер сами и передадите менеджеру — он останется здесь."
                  : tab === "missed"
                    ? "Неявок нет — хорошо."
                    : tab === "today" ? "На сегодня нет ожидаемых клиентов." : "Нет предстоящих приёмов."}
          </EmptyState>
        ) : (
          <ul aria-label={activeTab.label} tabIndex={0} className="grid max-h-[58dvh] items-start gap-3 overflow-y-auto overscroll-y-contain p-1 lg:grid-cols-2">
            {activeRows.map(card)}
          </ul>
        )}
      </div>
    </div>
  );
}

function ScrollableFunnel({ children, dragging }: { children: ReactNode; dragging: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  useEffect(() => {
    const board = ref.current!;
    const update = () => {
      const left = board.scrollLeft > 1;
      const right = board.scrollLeft + board.clientWidth < board.scrollWidth - 1;
      setEdges(old => old.left === left && old.right === right ? old : { left, right });
    };
    const observer = new ResizeObserver(update);
    observer.observe(board);
    board.addEventListener("scroll", update);
    update();
    return () => {
      observer.disconnect();
      board.removeEventListener("scroll", update);
    };
  }, []);

  function step(direction: number) {
    const board = ref.current!;
    const width = board.children[1].getBoundingClientRect().left - board.children[0].getBoundingClientRect().left;
    board.scrollBy({ left: direction * width, behavior: "smooth" });
  }

  return (
    <div className="min-w-0">
      {(edges.left || edges.right) && (
        <div className="mb-2 flex justify-end gap-2">
          {[-1, 1].map(direction => (
            <button key={direction} type="button" onClick={() => step(direction)}
              disabled={direction < 0 ? !edges.left : !edges.right}
              aria-label={direction < 0 ? "Предыдущая колонка" : "Следующая колонка"}
              className="rounded-lg border border-border bg-surface px-4 py-1 text-lg text-brand-700 hover:bg-brand-100 disabled:opacity-40">
              {direction < 0 ? "←" : "→"}
            </button>
          ))}
        </div>
      )}
      <div ref={ref} role="region" aria-label="Воронка клиентов" tabIndex={0}
        className="grid w-full grid-cols-[repeat(4,minmax(245px,1fr))] gap-3 overflow-x-auto pb-3"
        onDragOver={event => {
          if (!dragging) return;
          const board = event.currentTarget;
          const { left, right } = board.getBoundingClientRect();
          if (event.clientX < left + 44) board.scrollLeft -= 24;
          else if (event.clientX > right - 44) board.scrollLeft += 24;
        }}>
        {children}
      </div>
    </div>
  );
}

function WorkCard({
  item,
  today,
  tomorrow,
  busy,
  onOpen,
  onConfirm,
  onMove,
  onResult,
  onDrag,
}: {
  item: QuestionnaireBrief;
  today: string;
  tomorrow: string;
  busy: boolean;
  onOpen: () => void;
  onConfirm: () => void;
  onMove: (stage: DeskStage) => void;
  onResult?: () => void;
  onDrag?: (item: QuestionnaireBrief | null) => void;
}) {
  const tel = phoneToTelHref(item.phone);
  const appointmentDay = dayOf(item.appointment_at);
  const showConfirm = needsConfirm(item, today, tomorrow);
  const missed = isMissed(item, today);
  const officeToday = isOfficeToday(item, today);
  const compact = Boolean(onDrag);
  const summary = (item.followup_requested_at && item.contact_comment) || item.appointment_note || item.notes;

  let statusLabel = item.followup_requested_at ? (item.contact_outcome ? "В работе" : "Новый дожим")
    : item.assigned_manager_name ? "У менеджера" : "В работе";
  let statusClass = "bg-brand-100 text-brand-800";
  if (missed) {
    statusLabel = item.lead_status === "unqualified" ? "Вторая неявка" : "Не пришёл";
    statusClass = "bg-status-danger-bg text-status-danger-text";
  } else if (officeToday) {
    statusLabel = "Сегодня · подтверждено";
    statusClass = "bg-[#f1fbe5] text-[#4d8a00]";
  } else if (showConfirm) {
    statusLabel = appointmentDay === today ? "Приём сегодня — подтвердить" : "Приём завтра — подтвердить";
    statusClass = "bg-[#e6f9f7] text-[#04756c]";
  } else if (item.appointment_confirmed_at) {
    statusLabel = `Визит подтверждён · ${formatDate(appointmentDay)}`;
    statusClass = "bg-[#f1fbe5] text-[#4d8a00]";
  } else if (appointmentDay) {
    statusLabel = `Приём ${formatDate(appointmentDay)}`;
    statusClass = "bg-surface-muted text-foreground";
  } else if (item.next_call_at) {
    statusLabel = `Звонок ${formatDate(item.next_call_at)} ${item.next_call_time ?? ""}`;
  } else if (waitingForManager(item)) {
    statusLabel = "Ждём принятия менеджером";
  }

  return (
    <li draggable={Boolean(onDrag && !item.client_id && !waitingForManager(item))}
      onDragStart={event => {
        if (!onDrag || item.client_id || waitingForManager(item)) return event.preventDefault();
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", item.id);
        onDrag(item);
      }}
      onDragEnd={() => onDrag?.(null)}
      onDoubleClick={event => { if (!(event.target as Element).closest("a,button")) onOpen(); }}
      className={`min-w-0 break-words border border-border bg-surface shadow-soft ${compact ? "rounded-lg p-2.5 hover:border-brand-300" : "rounded-xl p-3"} ${onDrag && !item.client_id && !waitingForManager(item) ? "cursor-grab active:cursor-grabbing" : ""}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <button
            type="button"
            title={titleOf(item)}
            className={`text-left font-semibold text-foreground hover:text-brand-700 ${compact ? "line-clamp-2 text-sm" : "text-base"}`}
            onClick={onOpen}
          >
            {titleOf(item)}
          </button>
          <p className={`mt-0.5 tabular-nums text-muted ${compact ? "text-xs" : "text-sm"}`}>
            {tel ? (
              <a href={tel} className="text-brand-700 hover:text-brand-600">
                {formatPhoneDisplay(item.phone)}
              </a>
            ) : (
              formatPhoneDisplay(item.phone)
            )}
            {item.assigned_manager_name ? ` · ${item.assigned_manager_name}` : ""}
          </p>
        </div>
        <span className={`rounded-md px-2 py-1 text-[11px] font-semibold ${statusClass}`}>{statusLabel}{appointmentDay && item.appointment_time ? " · " + item.appointment_time : ""}</span>
      </div>

      {compact ? (
        summary && <p title={summary} className="mt-1.5 line-clamp-2 text-xs leading-4 text-muted">{summary}</p>
      ) : <>{item.notes ? (
        <p className="mt-3 rounded-lg bg-surface-muted/70 px-3 py-2 text-sm leading-snug text-foreground">
          {item.notes}
        </p>
      ) : (
        <p className="mt-3 text-xs text-muted">Примечания менеджера пока нет — уточните при звонке.</p>
      )}

      {item.appointment_note ? (
        <p className="mt-2 text-xs text-muted">К визиту: {item.appointment_note}</p>
      ) : null}</>}

      {appointmentDay && item.next_call_at && <p className="mt-2 text-sm font-medium">
        Перезвонить {formatDate(item.next_call_at)} {item.next_call_time}
      </p>}
      {!compact && item.followup_requested_at && item.contact_comment && (
        <p className="mt-2 break-words text-sm text-brand-800">Последний звонок · {item.contact_comment}</p>
      )}
      <div className={compact ? "mt-1.5 flex flex-wrap gap-1" : "mt-3 flex flex-wrap gap-2"}>
        {!compact && tel ? (
          <Button
            type="button"
            size="sm"
            onClick={() => {
              window.location.href = tel;
            }}
          >
            Позвонить
          </Button>
        ) : null}
        {onResult && <Button type="button" size="sm" disabled={busy} onClick={onResult}>Итог звонка</Button>}
        {!onResult && showConfirm ? (
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onConfirm}>
            {busy ? "…" : "Подтвердил «иду»"}
          </Button>
        ) : null}
        {!onResult && !waitingForManager(item) && !item.client_id && <>
          <Button type="button" size="sm" disabled={busy} onClick={() => onMove("working")}>
            {laneOf(item, today, moscowTime.format(new Date())) === "working" ? "Перенести звонок" : "В работу"}
          </Button>
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => onMove("visit")}>
            {appointmentDay ? "Новая дата" : "Записать"}
          </Button>
        </>}
        {!compact && <Button type="button" size="sm" variant="secondary" onClick={onOpen}>
          Открыть карточку
        </Button>}
      </div>
    </li>
  );
}

function PayoutPanel({
  payouts,
  mode,
}: {
  payouts: CallCenterPayouts | null;
  mode: "operator" | "owner";
}) {
  const [month, setMonth] = useState(todayIsoDate().slice(0, 7));
  if (!payouts || payouts.items.length === 0) {
    return (
      <EmptyState>
        Пока нет начислений. Визит учитывается после отметки о явке, договор — отдельно.
      </EmptyState>
    );
  }

  const rows = payouts.items.filter(row => !month || row.happened_on.startsWith(month))
    .sort((a, b) => b.happened_on.localeCompare(a.happened_on));
  const accrued = rows.filter(row => row.ready);
  const sum = (list: typeof rows) => list.reduce((total, row) => total + Math.round(Number(row.amount) * 100), 0) / 100;
  const groups = [
    { label: "Визиты", entries: accrued.filter(row => row.kind === "pool_client") },
    { label: "Банкротство", entries: accrued.filter(row => ["pool_contract", "bankruptcy"].includes(row.kind)) },
    { label: "Гражданские дела", entries: accrued.filter(row => row.kind === "civil") },
  ];

  return (
    <section className="rounded-xl border border-border bg-surface p-4 shadow-soft">
      <h2 className="mb-2 text-sm font-semibold text-foreground">
        {mode === "owner" ? "Бонусы колл-центра" : "Ваши бонусы"}
      </h2>
      <Earnings payouts={payouts} month={month} />
      <div className="my-3 flex flex-wrap items-center gap-2">
        <input aria-label="Месяц начисления" type="month" className="rounded-lg border border-border bg-surface p-2 text-sm"
          value={month} onChange={event => setMonth(event.target.value)} />
        <button type="button" className="link-brand text-xs" onClick={() => setMonth("")}>За всё время</button>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {groups.map(group => (
          <div key={group.label} className="rounded-lg bg-surface-muted p-3">
            <p className="text-xs text-muted">{group.label} · {group.entries.length}</p>
            <p className="text-sm font-semibold tabular-nums">{formatMoney(sum(group.entries))}</p>
          </div>
        ))}
      </div>
      {!rows.length && <p className="mt-3 text-sm text-muted">За этот месяц начислений нет</p>}
      <ul className="mt-3 divide-y divide-border">
        {rows.map((item, index) => (
          <li key={`${item.kind}-${item.title}-${index}`} className="flex items-baseline justify-between gap-3 py-2.5 text-sm">
            <div className="min-w-0">
              <p className="truncate font-medium text-foreground">{item.title}</p>
              <p className="text-xs text-muted">
                {item.operator_name ? `${item.operator_name} · ` : ""}
                {item.kind === "civil"
                  ? "гражданское"
                  : item.kind === "pool_client"
                    ? "явка в офис"
                    : item.kind === "pool_contract"
                      ? "договор"
                      : item.ready
                        ? "банкротство"
                        : "после перевода на банкротство"}
                {" · "}
                {formatDate(item.happened_on)}
              </p>
            </div>
            <span className="shrink-0 tabular-nums font-medium text-foreground">
              {item.ready ? formatMoney(item.amount) : "Ожидается договор"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function LeadQuickModal({
  onResult,
  id,
  mode,
  canAssign,
  onClose,
  onChanged,
  onError,
}: {
  id: string;
  mode: "operator" | "owner";
  canAssign: boolean;
  onClose: () => void;
  onResult: (item: QuestionnaireBrief) => void;
  onChanged: (next: Questionnaire) => void;
  onError: (message: string) => void;
}) {
  const [item, setItem] = useState<Questionnaire | null>(null);
  const [managers, setManagers] = useState<LeadManagerOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [panelForm, setPanelForm] = useState<LeadActionKind>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void (async () => {
      try {
        const [detail, managerRows] = await Promise.all([
          questionnairesApi.get(id),
          canAssign ? questionnairesApi.managers().catch(() => [] as LeadManagerOption[]) : Promise.resolve([]),
        ]);
        if (cancelled) return;
        setItem(detail);
        setManagers(managerRows);
      } catch (err) {
        if (cancelled) return;
        setLoadError(err instanceof ApiRequestError ? err.message : "Не удалось открыть карточку");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, canAssign]);

  function apply(next: Questionnaire) {
    setItem(next);
    onChanged(next);
  }

  const title = item ? titleOf(item) : "Карточка клиента";

  return (
    <>
      <Modal
        open
        size="xl"
        onClose={panelForm ? () => undefined : onClose}
        title={title}
        description="Позвоните, подтвердите визит или дайте новую дату. Полная анкета — по ссылке ниже."
      >
        {loading ? (
          <LoadingState text="Загрузка карточки..." />
        ) : loadError || !item ? (
          <EmptyState
            action={
              <Button type="button" variant="secondary" onClick={onClose}>
                Закрыть
              </Button>
            }
          >
            {loadError || "Карточка не найдена"}
          </EmptyState>
        ) : (
          <div className="space-y-4">
            {mode === "operator" && item.followup_requested_at && !item.showed_at && item.lead_status !== "unqualified" && !waitingForManager(item) &&
              <Button type="button" onClick={() => { onClose(); onResult(item); }}>Итог звонка</Button>}
            {item.calls.length > 0 && <details>
              <summary className="cursor-pointer text-sm font-semibold">История звонков · {item.calls.length}</summary>
              <CallHistoryTimeline calls={item.calls} />
            </details>}
            <CallDeskCard item={item} onUpdated={apply} onError={onError} />
            <LeadPanel
              item={item}
              visitRole={mode === "owner" ? "owner" : "operator"}
              managers={managers}
              canAssign={canAssign}
              onOpenAction={setPanelForm}
              onUpdated={apply}
              onError={onError}
            />
            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
              <Link href={`/questionnaires/${item.id}`} className="link-brand text-sm">
                Открыть полную страницу
              </Link>
              <Button type="button" size="sm" variant="secondary" className="ml-auto" onClick={onClose}>
                Закрыть
              </Button>
            </div>
          </div>
        )}
      </Modal>
      {item && panelForm ? (
        <LeadActionModal
          item={item}
          kind={panelForm}
          onClose={() => setPanelForm(null)}
          onUpdated={(next) => {
            apply(next);
            setPanelForm(null);
          }}
          onError={onError}
        />
      ) : null}
    </>
  );
}
