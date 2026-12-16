"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { Button, EmptyState, FormField, Input, LoadingState, Modal, PageHeader, PhoneInput, Toast } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { addDaysIsoDate, formatDate, formatMoney, todayIsoDate } from "@/lib/format";
import { PHONE_PREFIX, formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import { validateFullName, validatePhone } from "@/lib/validation";
import { canAssignLeads } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";
import { PoolEffectiveness } from "@/modules/questionnaires/PoolEffectiveness";
import { LeadPoolQueue } from "./LeadPoolQueue";
import { LeadRefreshError, notifyLeadChange } from "./useLeadPool";
import { CallDeskCard } from "@/modules/questionnaires/CallDeskForm";
import { LeadActionModal, type LeadActionKind } from "@/modules/questionnaires/LeadActionModal";
import { LeadPanel } from "@/modules/questionnaires/LeadPanel";
import type { CallCenterPayouts, LeadManagerOption, Questionnaire, QuestionnaireBrief } from "@/lib/types";

type TabId = "dozhim" | "mine" | "missed" | "visit" | "pay";

const TABS: Array<{ id: TabId; label: string; hint: string }> = [
  {
    id: "dozhim",
    label: "Дожим",
    hint: "Менеджер передал клиента — позвоните и пригласите в офис",
  },
  {
    id: "mine",
    label: "Мои лиды",
    hint: "Кого вы завели сами и передали менеджеру — остаются у вас, пока человек не пришёл",
  },
  {
    id: "missed",
    label: "Не пришли",
    hint: "Запись была, человека нет. Можно дать одну новую дату",
  },
  {
    id: "visit",
    label: "Визиты",
    hint: "Подтвердите «иду» или проверьте, кто сегодня в офисе",
  },
  {
    id: "pay",
    label: "Начисления",
    hint: "С 16.12.2026 за визит в офис — 500 ₽, за договор по банкротству — 1 000 ₽, за гражданское дело — 5%.",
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

function isDozhim(item: QuestionnaireBrief): boolean {
  return Boolean(item.followup_requested_at) && !item.showed_at && isOpenLead(item);
}

function isMissed(item: QuestionnaireBrief, today: string): boolean {
  const day = dayOf(item.appointment_at);
  return Boolean(day) && day < today && !item.showed_at && !(item.no_show_count ?? 0) && isOpenLead(item);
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
  return (
    dayOf(item.appointment_at) === today &&
    Boolean(item.appointment_confirmed_at) &&
    !item.showed_at &&
    isOpenLead(item)
  );
}

function isMine(item: QuestionnaireBrief, userId: string | undefined, mode: "operator" | "owner"): boolean {
  if (!isOpenLead(item) || item.showed_at) return false;
  if (mode === "owner") {
    // У руководителя — все лиды, которые колл-центр уже «забрал» на себя.
    return Boolean(item.followup_by_id || item.pool_intake);
  }
  if (!userId) return false;
  return item.created_by_id === userId || item.followup_by_id === userId;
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
  const [items, setItems] = useState<QuestionnaireBrief[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState<TabId>("dozhim");
  const [tabReady, setTabReady] = useState(false);
  const [intakeOpen, setIntakeOpen] = useState(false);
  const showPayouts = tab === "pay" && !intakeOpen;
  const [payouts, setPayouts] = useState<CallCenterPayouts | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: "success" | "error" | "info" } | null>(
    null,
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [intake, setIntake] = useState(EMPTY_INTAKE);
  const [intakeError, setIntakeError] = useState<string | null>(null);
  const [intakeBusy, setIntakeBusy] = useState(false);

  function mergeItem(next: Questionnaire) {
    setItems((rows) => rows.map((row) => (row.id === next.id ? { ...row, ...next } : row)));
  }

  useEffect(() => {
    if (intakeOpen) return;
    let alive = true;
    const handle = window.setTimeout(() => {
      void (async () => {
        setLoading(true);
        try {
          if (showPayouts) {
            const payments = await questionnairesApi.payouts();
            if (!alive) return;
            setPayouts(payments);
          } else {
            const next = await questionnairesApi.list({
              search: search.trim().length >= 2 ? search.trim() : undefined,
            });
            if (!alive) return;
            setItems(next);
          }
          setError(null);
          setUpdatedAt(new Date().toISOString());
        } catch (err) {
          if (alive) setError(err instanceof ApiRequestError ? err.message :
            showPayouts ? "Не удалось обновить начисления" : "Не удалось загрузить очередь");
        } finally {
          if (alive) setLoading(false);
        }
      })();
    }, search.trim().length >= 2 ? 250 : 0);
    return () => {
      alive = false;
      window.clearTimeout(handle);
    };
  }, [search, reloadToken, retry, showPayouts, intakeOpen]);

  const today = todayIsoDate();
  const tomorrow = addDaysIsoDate(1);

  const queues = useMemo(() => {
    const dozhim = sortByCreated(items.filter(isDozhim));
    const mine = sortByCreated(items.filter((item) => isMine(item, user?.id, mode)));
    const missed = sortByCreated(items.filter((item) => isMissed(item, today)));
    const confirm = sortByCreated(items.filter((item) => needsConfirm(item, today, tomorrow)));
    const officeToday = sortByCreated(items.filter((item) => isOfficeToday(item, today)));
    const visit = sortByCreated([
      ...confirm,
      ...officeToday.filter((item) => !confirm.some((row) => row.id === item.id)),
    ]);
    return { dozhim, mine, missed, visit, confirm, officeToday };
  }, [items, today, tomorrow, user?.id, mode]);

  useEffect(() => {
    if (loading || tabReady) return;
    const preferred: TabId[] = ["missed", "visit", "dozhim", "mine"];
    const next = preferred.find((id) => {
      if (id === "dozhim") return queues.dozhim.length > 0;
      if (id === "mine") return queues.mine.length > 0;
      if (id === "visit") return queues.visit.length > 0;
      return queues.missed.length > 0;
    });
    if (next) setTab(next);
    setTabReady(true);
  }, [loading, tabReady, queues.dozhim.length, queues.mine.length, queues.visit.length, queues.missed.length]);

  const counts: Record<TabId, number> = {
    dozhim: queues.dozhim.length,
    mine: queues.mine.length,
    missed: queues.missed.length,
    visit: queues.visit.length,
    pay: payouts?.items.length ?? 0,
  };

  const activeRows =
    tab === "dozhim"
      ? queues.dozhim
      : tab === "mine"
        ? queues.mine
        : tab === "missed"
          ? queues.missed
          : tab === "visit"
            ? queues.visit
            : [];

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
              <Button type="button" onClick={() => setIntakeOpen(!intakeOpen)}>
                {intakeOpen ? "Вернуться к звонкам" : "+ Заявка и раздача"}
              </Button>
            </div>
          )
        }
      />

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
                  setIntakeError(err instanceof ApiRequestError ? err.message : "Не удалось отдать лид");
                } finally {
                  setIntakeBusy(false);
                }
              })();
            }}
          >
          <h2 className="text-sm font-semibold text-foreground">Новая заявка</h2>
            <p className="mt-0.5 text-xs text-muted">
              Менеджера выбирает система. У него 20 минут на первый звонок.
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
                  onValueChange={(phone) => setIntake((row) => ({ ...row, phone }))}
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
            {TABS.map((row) => {
              const active = tab === row.id;
              const count = counts[row.id];
              return (
                <button
                  key={row.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => { setTabReady(true); setTab(row.id); }}
                  className={`rounded-lg px-3 py-2 text-sm font-medium transition ${
                    active
                      ? "bg-brand-600 text-white shadow-soft"
                      : "border border-border bg-surface text-foreground hover:bg-surface-muted/60"
                  }`}
                >
                  {mode === "owner" && row.id === "mine" ? "У оператора" : row.label}
                  {row.id !== "pay" && (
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
          {!showPayouts && (
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Найти по имени или телефону"
              className="sm:ml-auto sm:max-w-xs"
            />
          )}
        </div>

        <p className="text-sm text-muted">{mode === "owner" && tab === "mine" ? "Активные заявки из раздачи и лиды в работе у оператора" : activeTab.hint}</p>

        <LeadRefreshError query={{ error, updatedAt, refresh: () => setRetry((value) => value + 1) }} />

        {openId ? (
          <LeadQuickModal
            id={openId}
            mode={mode}
            canAssign={canAssignLeads(user)}
            onClose={() => setOpenId(null)}
            onChanged={mergeItem}
            onError={(message) => setToast({ message, tone: "error" })}
          />
        ) : null}

        {loading ? (
          <LoadingState text="Загрузка очереди..." />
        ) : error && (tab === "pay" ? !payouts : !activeRows.length) ? null : tab === "pay" ? (
          <PayoutPanel payouts={payouts} mode={mode} />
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
                    : "Нет записей на сегодня и завтра, которые нужно подтвердить."}
          </EmptyState>
        ) : (
          <ul className="grid gap-3 lg:grid-cols-2">
            {activeRows.map((item) => (
              <WorkCard
                key={item.id}
                item={item}
                today={today}
                tomorrow={tomorrow}
                busy={busyId === item.id}
                onOpen={() => setOpenId(item.id)}
                onConfirm={() => void confirmComing(item)}
              />
            ))}
          </ul>
        )}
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
}: {
  item: QuestionnaireBrief;
  today: string;
  tomorrow: string;
  busy: boolean;
  onOpen: () => void;
  onConfirm: () => void;
}) {
  const tel = phoneToTelHref(item.phone);
  const appointmentDay = dayOf(item.appointment_at);
  const showConfirm = needsConfirm(item, today, tomorrow);
  const missed = isMissed(item, today);
  const officeToday = isOfficeToday(item, today);

  let statusLabel = item.followup_requested_at ? "Нужен дожим"
    : item.assigned_manager_name ? "У менеджера" : "В работе";
  let statusClass = "bg-brand-100 text-brand-800";
  if (missed) {
    statusLabel = "Не пришёл";
    statusClass = "bg-status-danger-bg text-status-danger-text";
  } else if (officeToday) {
    statusLabel = "Сегодня в офисе";
    statusClass = "bg-[#f1fbe5] text-[#4d8a00]";
  } else if (showConfirm) {
    statusLabel = appointmentDay === today ? "Приём сегодня — подтвердить" : "Приём завтра — подтвердить";
    statusClass = "bg-[#e6f9f7] text-[#04756c]";
  } else if (item.appointment_confirmed_at) {
    statusLabel = "Подтверждён";
    statusClass = "bg-[#f1fbe5] text-[#4d8a00]";
  } else if (appointmentDay) {
    statusLabel = `Приём ${formatDate(appointmentDay)}`;
    statusClass = "bg-surface-muted text-foreground";
  }

  return (
    <li className="rounded-xl border border-border bg-surface p-4 shadow-soft">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <button
            type="button"
            className="text-left text-base font-semibold text-foreground hover:text-brand-700"
            onClick={onOpen}
          >
            {titleOf(item)}
          </button>
          <p className="mt-0.5 text-sm tabular-nums text-muted">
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
        <span className={`rounded-md px-2 py-1 text-[11px] font-semibold ${statusClass}`}>{statusLabel}</span>
      </div>

      {item.notes ? (
        <p className="mt-3 rounded-lg bg-surface-muted/70 px-3 py-2 text-sm leading-snug text-foreground">
          {item.notes}
        </p>
      ) : (
        <p className="mt-3 text-xs text-muted">Примечания менеджера пока нет — уточните при звонке.</p>
      )}

      {item.appointment_note ? (
        <p className="mt-2 text-xs text-muted">К визиту: {item.appointment_note}</p>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-2">
        {tel ? (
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
        {showConfirm ? (
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onConfirm}>
            {busy ? "…" : "Подтвердил «иду»"}
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="secondary" onClick={onOpen}>
          {missed ? "Дать новую дату" : "Открыть карточку"}
        </Button>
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
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-semibold text-foreground">
          {mode === "owner" ? "Начислено колл-центру" : "Ваши начисления"}
        </h2>
        <p className="text-base font-semibold tabular-nums text-foreground">{formatMoney(sum(accrued))}</p>
      </div>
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
