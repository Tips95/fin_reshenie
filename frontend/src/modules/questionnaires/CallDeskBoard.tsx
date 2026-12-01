"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { Button, EmptyState, Input, LoadingState, Modal, PageHeader, Toast } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { addDaysIsoDate, formatDate, formatMoney, todayIsoDate } from "@/lib/format";
import { formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import { canAssignLeads } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";
import { CallDeskCard } from "@/modules/questionnaires/CallDeskForm";
import { LeadActionModal, type LeadActionKind } from "@/modules/questionnaires/LeadActionModal";
import { LeadPanel } from "@/modules/questionnaires/LeadPanel";
import type { CallCenterPayouts, LeadManagerOption, Questionnaire, QuestionnaireBrief } from "@/lib/types";

type ColumnId = "new" | "callback" | "talk" | "booked" | "lost" | "office";
type MoveStage = Exclude<ColumnId, "office">;

type ColumnTone = {
  accent: string;
  header: string;
  body: string;
  pill: string;
  border: string;
};

const COLUMNS: Array<{ id: ColumnId; label: string; hint: string; tone: ColumnTone }> = [
  {
    id: "new",
    label: "Новые",
    hint: "Ещё без итога",
    tone: {
      accent: "bg-[#2fc6f6]",
      header: "bg-[#e5f9fe]",
      body: "bg-[#f3fcff]",
      pill: "bg-[#2fc6f6] text-white",
      border: "border-l-[#2fc6f6]",
    },
  },
  {
    id: "callback",
    label: "Перезвон",
    hint: "Не дозвонились или просили позже",
    tone: {
      accent: "bg-[#ffa900]",
      header: "bg-[#fff6e5]",
      body: "bg-[#fffaf0]",
      pill: "bg-[#ffa900] text-white",
      border: "border-l-[#ffa900]",
    },
  },
  {
    id: "talk",
    label: "Разговор",
    hint: "Поговорили, приём не назначен",
    tone: {
      accent: "bg-[#05b5a7]",
      header: "bg-[#e6f9f7]",
      body: "bg-[#f2fbfa]",
      pill: "bg-[#05b5a7] text-white",
      border: "border-l-[#05b5a7]",
    },
  },
  {
    id: "booked",
    label: "На приём",
    hint: "Ждёт подтверждения, явки или перезаписи",
    tone: {
      accent: "bg-[#7bd500]",
      header: "bg-[#f1fbe5]",
      body: "bg-[#f7fdf0]",
      pill: "bg-[#7bd500] text-white",
      border: "border-l-[#7bd500]",
    },
  },
  {
    id: "lost",
    label: "Не подошли",
    hint: "Закрыты",
    tone: {
      accent: "bg-[#a8adb4]",
      header: "bg-[#f1f2f3]",
      body: "bg-[#f7f8f9]",
      pill: "bg-[#a8adb4] text-white",
      border: "border-l-[#a8adb4]",
    },
  },
  {
    id: "office",
    label: "В офисе",
    hint: "Уже клиент",
    tone: {
      accent: "bg-brand-600",
      header: "bg-brand-50",
      body: "bg-brand-50/40",
      pill: "bg-brand-600 text-white",
      border: "border-l-brand-600",
    },
  },
];

const QUEUE_TONES: Record<string, ColumnTone> = {
  handoff: {
    accent: "bg-brand-600",
    header: "bg-brand-50",
    body: "bg-brand-50/50",
    pill: "bg-brand-600 text-white",
    border: "border-l-brand-600",
  },
  missed: {
    accent: "bg-[#ff5752]",
    header: "bg-[#ffeceb]",
    body: "bg-[#fff5f4]",
    pill: "bg-[#ff5752] text-white",
    border: "border-l-[#ff5752]",
  },
  callDue: {
    accent: "bg-[#ffa900]",
    header: "bg-[#fff6e5]",
    body: "bg-[#fffaf0]",
    pill: "bg-[#ffa900] text-white",
    border: "border-l-[#ffa900]",
  },
  confirm: {
    accent: "bg-[#05b5a7]",
    header: "bg-[#e6f9f7]",
    body: "bg-[#f2fbfa]",
    pill: "bg-[#05b5a7] text-white",
    border: "border-l-[#05b5a7]",
  },
  officeToday: {
    accent: "bg-[#7bd500]",
    header: "bg-[#f1fbe5]",
    body: "bg-[#f7fdf0]",
    pill: "bg-[#7bd500] text-white",
    border: "border-l-[#7bd500]",
  },
};

function columnOf(item: QuestionnaireBrief): ColumnId {
  if (item.lead_status === "converted") return "office";
  if (item.lead_status === "unqualified") return "lost";
  if (item.appointment_at) return "booked";
  if (item.lead_status === "no_answer" || item.next_call_at) return "callback";
  if (item.lead_status === "in_progress") return "talk";
  return "new";
}

function titleOf(item: QuestionnaireBrief): string {
  const name = item.full_name.trim();
  if (name) return name;
  const phone = formatPhoneDisplay(item.phone);
  return phone === "—" ? "Без имени" : phone;
}

function optimisticStagePatch(item: QuestionnaireBrief, stage: MoveStage): QuestionnaireBrief {
  const tomorrow = addDaysIsoDate(1);
  if (stage === "new") {
    return {
      ...item,
      lead_status: "new",
      next_call_at: null,
      appointment_at: null,
      appointment_note: null,
      appointment_confirmed_at: null,
      unqualified_reason: null,
    };
  }
  if (stage === "callback") {
    return {
      ...item,
      lead_status: "no_answer",
      next_call_at: tomorrow,
      appointment_at: null,
      appointment_note: null,
      appointment_confirmed_at: null,
      unqualified_reason: null,
    };
  }
  if (stage === "talk") {
    return {
      ...item,
      lead_status: "in_progress",
      next_call_at: null,
      appointment_at: null,
      appointment_note: null,
      appointment_confirmed_at: null,
      unqualified_reason: null,
    };
  }
  if (stage === "booked") {
    return {
      ...item,
      lead_status: "in_progress",
      appointment_at: tomorrow,
      appointment_note: null,
      appointment_confirmed_at: null,
      next_call_at: null,
      unqualified_reason: null,
    };
  }
  return {
    ...item,
    lead_status: "unqualified",
    unqualified_reason: "Перетащили с воронки",
    next_call_at: null,
    appointment_at: null,
    appointment_note: null,
    appointment_confirmed_at: null,
  };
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
  const [search, setSearch] = useState("");
  const [payouts, setPayouts] = useState<CallCenterPayouts | null>(null);
  const [dragOver, setDragOver] = useState<ColumnId | null>(null);
  const [movingId, setMovingId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: "success" | "error" | "info" } | null>(
    null,
  );

  function mergeItem(next: Questionnaire) {
    setItems((rows) => rows.map((row) => (row.id === next.id ? { ...row, ...next } : row)));
  }

  useEffect(() => {
    const handle = window.setTimeout(() => {
      void (async () => {
        setLoading(true);
        try {
          setItems(
            await questionnairesApi.list({
              search: search.trim().length >= 2 ? search.trim() : undefined,
            }),
          );
          setError(null);
          try {
            setPayouts(await questionnairesApi.payouts());
          } catch {
            setPayouts(null);
          }
        } catch (err) {
          setError(err instanceof ApiRequestError ? err.message : "Не удалось загрузить воронку");
        } finally {
          setLoading(false);
        }
      })();
    }, search.trim().length >= 2 ? 250 : 0);
    return () => window.clearTimeout(handle);
  }, [search, reloadToken]);

  const grouped = useMemo(() => {
    const buckets = Object.fromEntries(COLUMNS.map((column) => [column.id, [] as QuestionnaireBrief[]])) as Record<
      ColumnId,
      QuestionnaireBrief[]
    >;
    for (const item of items) buckets[columnOf(item)].push(item);
    for (const column of COLUMNS) {
      buckets[column.id].sort((left, right) => right.created_at.localeCompare(left.created_at));
    }
    return buckets;
  }, [items]);

  const today = todayIsoDate();
  const tomorrow = addDaysIsoDate(1);
  const dayOf = (value: string | null | undefined) => value?.slice(0, 10) ?? "";
  const needsHandoff = (item: QuestionnaireBrief) =>
    Boolean(item.followup_requested_at) && !item.showed_at && item.lead_status !== "unqualified";
  const handoff = items.filter(needsHandoff);
  const open = items.filter((item) => item.lead_status !== "converted" && item.lead_status !== "unqualified");
  const rest = open.filter((item) => !needsHandoff(item));
  const missed = rest.filter(
    (item) => dayOf(item.appointment_at) && dayOf(item.appointment_at) < today && !item.showed_at && !(item.no_show_count ?? 0),
  );
  const callDue = rest.filter(
    (item) => !item.appointment_at && (item.lead_status === "new" || (item.next_call_at && dayOf(item.next_call_at) <= today)),
  );
  const confirm = rest.filter((item) => {
    const day = dayOf(item.appointment_at);
    return day && day >= today && day <= tomorrow && !item.showed_at && !item.appointment_confirmed_at;
  });
  const officeToday = rest.filter(
    (item) => dayOf(item.appointment_at) === today && item.appointment_confirmed_at && !item.showed_at,
  );

  async function moveToStage(itemId: string, stage: ColumnId) {
    if (stage === "office") {
      setToast({ message: "В офис мышкой нельзя — клиента создают из карточки", tone: "info" });
      return;
    }
    const current = items.find((row) => row.id === itemId);
    if (!current || columnOf(current) === stage || movingId) return;

    const snapshot = items;
    setMovingId(itemId);
    setItems((rows) => rows.map((row) => (row.id === itemId ? optimisticStagePatch(row, stage) : row)));
    try {
      const next = await questionnairesApi.moveStage(itemId, stage);
      setItems((rows) => rows.map((row) => (row.id === itemId ? { ...row, ...next } : row)));
    } catch (err) {
      setItems(snapshot);
      setToast({
        message: err instanceof ApiRequestError ? err.message : "Не удалось перенести карточку",
        tone: "error",
      });
    } finally {
      setMovingId(null);
      setDragOver(null);
    }
  }

  return (
    <div className="page-stack">
      {toast ? (
        <Toast message={toast.message} tone={toast.tone} onClose={() => setToast(null)} />
      ) : null}
      <PageHeader
        title={mode === "owner" ? "Контроль явки" : "Воронка звонков"}
        subtitle={
          mode === "owner"
            ? "Очереди колл-центра. Перетаскивайте карточки или откройте двойным кликом."
            : "Сначала очередь на сегодня. Карточку можно перетащить или открыть двойным кликом."
        }
        action={
          mode === "owner" ? undefined : (
            <Button type="button" onClick={() => router.push("/questionnaires/new")}>
              Записать звонок
            </Button>
          )
        }
      />

      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
        <Stat label="Дожим" value={handoff.length} tone={QUEUE_TONES.handoff} />
        <Stat label="Не пришли" value={missed.length} tone={QUEUE_TONES.missed} />
        <Stat label="Пора звонить" value={callDue.length} tone={QUEUE_TONES.callDue} />
        <Stat label="Подтвердить" value={confirm.length} tone={QUEUE_TONES.confirm} />
        <Stat label="Сегодня в офисе" value={officeToday.length} tone={QUEUE_TONES.officeToday} />
      </div>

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

      {loading ? null : (
        <div className="grid gap-3 lg:grid-cols-2">
          <Queue
            title="Дожим"
            hint="Менеджер передал. Нужно дожать до визита."
            rows={handoff}
            tone={QUEUE_TONES.handoff}
            onOpen={setOpenId}
          />
          <Queue
            title="Не пришли"
            hint="Одна новая дата. Вторая неявка закрывает."
            rows={missed}
            tone={QUEUE_TONES.missed}
            onOpen={setOpenId}
          />
          <Queue
            title="Пора звонить"
            hint="Новые номера и перезвон на сегодня."
            rows={callDue}
            tone={QUEUE_TONES.callDue}
            onOpen={setOpenId}
          />
          <Queue
            title="Подтвердить"
            hint="Запись на сегодня и на завтра, человек ещё не сказал «иду»."
            rows={confirm}
            tone={QUEUE_TONES.confirm}
            onOpen={setOpenId}
          />
          <Queue
            title="Сегодня в офисе"
            hint="Подтвердили. Менеджер уже видит их у себя."
            rows={officeToday}
            tone={QUEUE_TONES.officeToday}
            onOpen={setOpenId}
          />
        </div>
      )}

      {payouts && payouts.items.length > 0 ? (
        <section className="rounded-xl border border-border bg-surface p-4 shadow-soft">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-sm font-semibold text-foreground">
              {mode === "owner" ? "К выплате колл-центру" : "К выплате с договоров"}
            </h2>
            <p className="text-sm font-semibold tabular-nums text-foreground">{formatMoney(payouts.total_amount)}</p>
          </div>
          <ul className="mt-2 space-y-1.5">
            {payouts.items.map((item, index) => (
              <li key={`${item.kind}-${item.title}-${index}`} className="flex items-baseline justify-between gap-3 text-xs">
                <span className="min-w-0 truncate text-foreground">
                  {item.title}
                  <span className="ml-1.5 text-muted">
                    {item.operator_name ? `${item.operator_name} · ` : ""}
                    {item.kind === "civil" ? "гражданское" : item.ready ? "банкротство" : "после перевода на банкротство"}
                    {" · "}
                    {formatDate(item.happened_on)}
                  </span>
                </span>
                <span className="shrink-0 tabular-nums text-foreground">
                  {item.ready ? formatMoney(item.amount) : "3 000 ₽ позже"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Input
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder="Поиск по имени или телефону"
      />
      {error ? <p className="alert-danger">{error}</p> : null}

      {loading ? (
        <LoadingState text="Загрузка воронки..." />
      ) : items.length === 0 ? (
        <EmptyState
          action={
            mode === "owner" ? undefined : (
              <Button type="button" onClick={() => router.push("/questionnaires/new")}>
                Записать первый звонок
              </Button>
            )
          }
        >
          {search.trim().length >= 2
            ? "По этому запросу никого нет."
            : "После звонка сохраните номер, ситуацию и итог — карточка появится здесь."}
        </EmptyState>
      ) : (
        <div className="flex gap-3 overflow-x-auto pb-2">
          {COLUMNS.map((column) => {
            const rows = grouped[column.id];
            const over = dragOver === column.id;
            return (
              <section
                key={column.id}
                className={`flex w-72 shrink-0 flex-col overflow-hidden rounded-xl border border-border shadow-soft ${column.tone.body} ${
                  over ? "ring-2 ring-brand-400" : ""
                }`}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragOver(column.id);
                }}
                onDragLeave={() => setDragOver((current) => (current === column.id ? null : current))}
                onDrop={(event) => {
                  event.preventDefault();
                  const id = event.dataTransfer.getData("text/questionnaire-id");
                  if (id) void moveToStage(id, column.id);
                  else setDragOver(null);
                }}
              >
                <div className={`h-1.5 ${column.tone.accent}`} />
                <header className={`border-b border-border/70 px-3 py-2 ${column.tone.header}`}>
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 className="text-sm font-semibold text-foreground">{column.label}</h2>
                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${column.tone.pill}`}>
                      {rows.length}
                    </span>
                  </div>
                  <p className="text-[11px] text-muted">{column.hint}</p>
                </header>
                <div className="flex max-h-[70vh] flex-col gap-2 overflow-y-auto p-2">
                  {rows.length === 0 ? (
                    <p className="px-1 py-6 text-center text-xs text-muted">
                      {column.id === "office" ? "Сюда мышкой нельзя" : "Перетащите карточку"}
                    </p>
                  ) : (
                    rows.map((item) => (
                      <FunnelCard
                        key={item.id}
                        item={item}
                        tone={column.tone}
                        disabled={movingId === item.id || item.lead_status === "converted"}
                        onOpen={() => setOpenId(item.id)}
                      />
                    ))
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone: ColumnTone }) {
  return (
    <div className={`overflow-hidden rounded-xl border border-border shadow-soft ${tone.body}`}>
      <div className={`h-1 ${tone.accent}`} />
      <div className="px-3 py-2">
        <p className="text-[11px] text-muted">{label}</p>
        <p className="text-lg font-semibold tabular-nums text-foreground">{value}</p>
      </div>
    </div>
  );
}

function Queue({
  title,
  hint,
  rows,
  tone,
  onOpen,
}: {
  title: string;
  hint: string;
  rows: QuestionnaireBrief[];
  tone: ColumnTone;
  onOpen: (id: string) => void;
}) {
  return (
    <section className={`overflow-hidden rounded-xl border border-border shadow-soft ${tone.body}`}>
      <div className={`h-1 ${tone.accent}`} />
      <div className={`border-b border-border/60 px-3 py-2 ${tone.header}`}>
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${tone.pill}`}>
            {rows.length}
          </span>
        </div>
        <p className="mt-0.5 text-[11px] text-muted">{hint}</p>
      </div>
      <div className="p-3 pt-2">
        {rows.length === 0 ? (
          <p className="px-0.5 py-3 text-xs text-muted">Пусто</p>
        ) : (
          <ul className="space-y-1.5">
            {rows.slice(0, 8).map((item) => (
              <li
                key={item.id}
                className={`cursor-pointer rounded-md border border-border bg-surface px-2.5 py-1.5 border-l-4 ${tone.border}`}
                onDoubleClick={() => onOpen(item.id)}
                title="Двойной клик — открыть"
              >
                <p className="text-sm font-medium text-foreground">{titleOf(item)}</p>
                <p className="text-[11px] text-muted">
                  {formatPhoneDisplay(item.phone)}
                  {item.appointment_at ? ` · ${formatDate(item.appointment_at.slice(0, 10))}` : ""}
                  {item.assigned_manager_name ? ` · ${item.assigned_manager_name}` : ""}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function FunnelCard({
  item,
  tone,
  disabled,
  onOpen,
}: {
  item: QuestionnaireBrief;
  tone: ColumnTone;
  disabled: boolean;
  onOpen: () => void;
}) {
  const tel = phoneToTelHref(item.phone);
  const when = item.appointment_at || item.next_call_at;
  const due = Boolean(when && when.slice(0, 10) <= todayIsoDate() && item.lead_status !== "converted");
  return (
    <article
      draggable={!disabled}
      onDragStart={(event) => {
        if (disabled) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.setData("text/questionnaire-id", item.id);
        event.dataTransfer.effectAllowed = "move";
      }}
      onDoubleClick={onOpen}
      title="Двойной клик — открыть карточку"
      className={`cursor-grab rounded-lg border border-border bg-surface p-2.5 shadow-card active:cursor-grabbing border-l-4 ${tone.border} ${
        disabled ? "cursor-pointer opacity-80" : ""
      }`}
    >
      <p className="font-medium text-foreground">{titleOf(item)}</p>
      <p className="mt-0.5 text-xs tabular-nums text-muted">
        {tel ? (
          <a href={tel} draggable={false} className="hover:text-foreground" onClick={(event) => event.stopPropagation()}>
            {formatPhoneDisplay(item.phone)}
          </a>
        ) : (
          formatPhoneDisplay(item.phone)
        )}
      </p>
      {item.notes ? (
        <p className="mt-1 line-clamp-3 text-xs leading-snug text-foreground">{item.notes}</p>
      ) : null}
      <div className="mt-1.5 flex flex-wrap gap-1">
        {item.followup_requested_at && !item.showed_at && item.lead_status !== "unqualified" ? (
          <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide bg-brand-100 text-brand-800">
            Дожим
          </span>
        ) : null}
        {item.showed_at ? (
          <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide bg-[#e6f9f7] text-[#04756c]">
            Пришёл
          </span>
        ) : null}
        {!item.showed_at &&
        item.appointment_at &&
        item.appointment_at.slice(0, 10) < todayIsoDate() &&
        item.lead_status !== "unqualified" ? (
          <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide bg-[#ffeceb] text-[#c23430]">
            Не пришёл
          </span>
        ) : null}
        {item.appointment_confirmed_at && !item.showed_at ? (
          <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide bg-[#f1fbe5] text-[#4d8a00]">
            Подтверждён
          </span>
        ) : null}
      </div>
      <p className="mt-1 text-[11px] text-muted">
        {when ? (
          <span className={due ? "font-semibold text-status-danger-text" : undefined}>
            {item.appointment_at ? "Приём" : "Перезвон"} {formatDate(when.slice(0, 10))}
            {due ? " · сегодня" : ""}
          </span>
        ) : (
          "Без даты"
        )}
        {item.assigned_manager_name ? ` · ${item.assigned_manager_name}` : ""}
      </p>
    </article>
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

  const title = item ? titleOf(item) : "Карточка лида";

  return (
    <>
      <Modal
        open
        size="xl"
        onClose={panelForm ? () => undefined : onClose}
        title={title}
        description="Двойной клик по карточке воронки. Сохранения сразу попадают на доску."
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
