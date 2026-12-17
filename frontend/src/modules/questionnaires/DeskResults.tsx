"use client";

import { useCallback, useState } from "react";
import { Button, FormField, Input, Modal, Select } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { addDaysIsoDate, formatDateTime, formatMoney, todayIsoDate } from "@/lib/format";
import type { CallCenterPayouts, FollowupOutcome, QuestionnaireBrief } from "@/lib/types";
import { LeadRefreshError, notifyLeadChange, useLeadQuery } from "./useLeadPool";

const outcomes: Record<FollowupOutcome, string> = {
  answered: "Дозвонилась",
  no_answer: "Не ответил",
  callback: "Перезвонить",
  visit: "Дожала до визита",
  done: "Завершить дожим",
};

export function FollowupDialog({ item, close, saved }: {
  item: QuestionnaireBrief;
  close: () => void;
  saved: () => void;
}) {
  const [result, setResult] = useState<FollowupOutcome>("answered");
  const [comment, setComment] = useState("");
  const [time, setTime] = useState("10:00");
  const [callbackDay, setCallbackDay] = useState(addDaysIsoDate(1));
  const [visitDay, setVisitDay] = useState(item.appointment_at && item.appointment_at >= todayIsoDate() ? item.appointment_at : todayIsoDate());
  const [manager, setManager] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const callback = result === "callback" || result === "no_answer";
  const visit = result === "visit";
  const needsManager = visit && !item.assigned_manager_id;
  const managers = useLeadQuery(questionnairesApi.managers, 0, needsManager);
  const required = result === "answered" || result === "done";

  return <Modal open onClose={() => { if (!busy) close(); }} title="Итог звонка" description={item.full_name || item.phone}>
    <form className="space-y-4" onSubmit={async event => {
      event.preventDefault();
      if (busy || !item.followup_requested_at) return;
      setBusy(true);
      try {
        await questionnairesApi.followupResult(item.id, {
          result, comment, requested_at: item.followup_requested_at,
          day: callback ? callbackDay : visit ? visitDay : undefined,
          time: callback || visit ? time : undefined, manager_id: needsManager ? manager : undefined,
        });
        notifyLeadChange();
        saved();
      } catch (err) {
        setError(err instanceof ApiRequestError ? err.message : "Не удалось записать результат");
        setBusy(false);
      }
    }}>
      <div className="flex flex-wrap gap-2">
        {(Object.keys(outcomes) as FollowupOutcome[]).map(key =>
          key === "visit" && (item.client_id || item.civil_case_id || item.lead_status === "converted") ? null :
          <button type="button" key={key} aria-pressed={key === result} disabled={busy}
            onClick={() => { setResult(key); setError(""); }}
            className={`rounded-lg border px-3 py-2 text-sm font-medium ${key === result ? "border-brand-600 bg-brand-600 text-white" : "border-border bg-surface"}`}>
            {outcomes[key]}
          </button>)}
      </div>
      {callback && <div className="grid grid-cols-2 gap-3">
        <FormField label="Следующий звонок"><Input type="date" min={todayIsoDate()} required value={callbackDay} onChange={e => setCallbackDay(e.target.value)} /></FormField>
        <FormField label="Время по Москве"><Input type="time" required value={time} onChange={e => setTime(e.target.value)} /></FormField>
      </div>}
      {visit && <>
        <FormField label="Время встречи (МСК)"><Input type="time" required value={time} onChange={e => setTime(e.target.value)} /></FormField>
        <FormField label="Клиент подтвердил дату визита">
          <Input type="date" min={todayIsoDate()} required value={visitDay} onChange={e => setVisitDay(e.target.value)} />
        </FormField>
        {needsManager && <>
          <LeadRefreshError query={managers} />
          <FormField label="Менеджер">
            <Select value={manager} required onChange={e => setManager(e.target.value)}>
              <option value="">Выберите менеджера</option>
              {managers.data?.map(m => <option key={m.id} value={m.id}>{m.full_name}</option>)}
            </Select>
          </FormField>
        </>}
        <p className="text-sm text-muted">Менеджер получит уведомление. 500 ₽ за первую явку начислятся после отметки «Пришёл».</p>
      </>}
      {result === "done" && <p className="text-sm text-muted">Клиент уйдёт из «Дожима». Следующий звонок будет снят, запись на приём сохранится.</p>}
      <FormField label={required ? "Итог разговора (обязательно)" : "Комментарий"}>
        <textarea value={comment} onChange={e => setComment(e.target.value)} required={required} maxLength={1500}
          className="w-full rounded-lg border border-border bg-surface p-3 text-sm" rows={3} placeholder="О чём договорились с клиентом?" />
      </FormField>
      {error && <p role="alert" className="alert-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" disabled={busy} onClick={close} variant="secondary">Отмена</Button>
        <Button type="submit" disabled={busy || (required && !comment.trim())}>{busy ? "Сохраняем…" : "Сохранить итог"}</Button>
      </div>
    </form>
  </Modal>;
}

export function DeskHistory({ open }: { open: (id: string) => void }) {
  const [month, setMonth] = useState(todayIsoDate().slice(0, 7));
  const [term, setTerm] = useState("");
  const load = useCallback(() => questionnairesApi.deskHistory(month), [month]);
  const history = useLeadQuery(load, 60000);
  const rows = history.data?.filter(row => [row.full_name, row.phone, row.operator_name, row.comment]
    .join(" ").toLowerCase().includes(term.trim().toLowerCase()));
  return <section className="rounded-xl border border-border bg-surface p-4">
    <div className="flex flex-wrap items-center gap-2">
      <input aria-label="Месяц звонков" type="month" value={month} className="rounded-lg border border-border bg-surface p-2 text-sm"
        onChange={e => setMonth(e.target.value || todayIsoDate().slice(0, 7))} />
      <Input value={term} className="max-w-xs" placeholder="Клиент, телефон или комментарий" onChange={e => setTerm(e.target.value)} />
      {rows && <span className="text-sm text-muted">Звонки · {rows.length}　Клиенты · {new Set(rows.map(r => r.questionnaire_id)).size}</span>}
    </div>
    <LeadRefreshError query={history} />
    {!history.error && !rows?.length && <p className="mt-4 text-sm text-muted">{rows ? "Звонков не найдено" : "Загружаем историю…"}</p>}
    <ul className="mt-3 divide-y divide-border">
      {rows?.map(row => <li key={row.id}>
        <button type="button" onClick={() => open(row.questionnaire_id)} className="grid w-full gap-1 py-3 text-left text-sm hover:bg-surface-muted sm:grid-cols-[11rem_1fr_2fr]">
          <span className="text-xs text-muted">{formatDateTime(row.created_at)}<br />{row.operator_name}</span>
          <strong>{row.full_name || row.phone}</strong>
          <span className="break-words">{row.comment || (row.outcome === "answered" ? "Дозвонилась" : "Не ответил")}</span>
        </button>
      </li>)}
    </ul>
  </section>;
}

export function Earnings({ payouts, month }: { payouts: CallCenterPayouts; month: string }) {
  const earned = payouts.items.reduce((sum, row) => sum + (row.ready && row.happened_on.startsWith(month)
    ? Math.round(Number(row.amount) * 100) : 0), 0);
  const paid = Object.entries(payouts.paid_by_month ?? {}).reduce((sum, [period, value]) =>
    sum + (!month || month === period ? Math.round(Number(value) * 100) : 0), 0);
  return <div className="space-y-1">
    <span className="text-sm font-medium">Осталось получить</span>
    <strong className="block text-2xl tabular-nums text-brand-700">{formatMoney((earned - paid) / 100)}</strong>
    <span className="block text-xs text-muted">Начислено {formatMoney(earned / 100)} · Выплачено {formatMoney(paid / 100)}</span>
  </div>;
}
