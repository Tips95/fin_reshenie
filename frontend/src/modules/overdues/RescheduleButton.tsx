"use client";

import { useState } from "react";
import { Button, FormField, Input, Modal, Select } from "@/components/ui";
import { ApiRequestError, clientsApi, scheduleApi } from "@/lib/api-client";
import { addDaysIsoDate, effectiveDueDate, formatDate, formatPayout, formatShortName, pluralRu, todayIsoDate } from "@/lib/format";
import { canMovePayment, previewReschedule } from "@/lib/reschedule";
import { isCollector } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";
import type { ClientDetail, PaymentScheduleItem } from "@/lib/types";

function cents(row: Pick<PaymentScheduleItem, "planned_amount" | "paid_amount">) {
  return Math.round(Number(row.planned_amount) * 100) - Math.round(Number(row.paid_amount) * 100);
}

export function RescheduleButton({ clientId, client, disabled, onSaved }: {
  clientId: string;
  client?: ClientDetail;
  disabled: boolean;
  onSaved: (message: string) => void;
}) {
  const { user } = useAuth();
  const [detail, setDetail] = useState<ClientDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function open() {
    setError("");
    setLoading(true);
    try {
      setDetail(client ?? await clientsApi.getDetail(clientId));
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось загрузить график");
    } finally {
      setLoading(false);
    }
  }

  if (!isCollector(user) || (client && !client.payment_schedule.some(canMovePayment))) return null;
  return (
    <>
      <Button type="button" disabled={disabled || loading} onClick={open}>
        {loading ? "Загрузка…" : "Перенести график"}
      </Button>
      {error && <p className="alert-danger" role="alert">{error}</p>}
      {detail && (
        <RescheduleDialog client={detail} close={() => setDetail(null)}
          saved={message => { setDetail(null); onSaved(message); }} />
      )}
    </>
  );
}

function ScheduleHelp() {
  return (
    <details className="mb-3 rounded-lg bg-surface-muted px-3 py-2 text-sm">
      <summary className="cursor-pointer font-medium">Как перенести график</summary>
      <ol className="mt-2 list-decimal space-y-1 pl-5">
        <li>Выберите «3-го», «5-го», «10-го» или любое другое число в поле «Число оплаты».</li>
        <li>В поле «С какого платежа» укажите первый взнос для переноса. Более ранние взносы сохранят свои даты.</li>
        <li>Проверьте «Месяц первой оплаты». Например, если выбрать январь и «5-го», новые даты будут 5 января, 5 февраля и так далее.</li>
        <li>Сравните «Было» и «Станет». Кнопка «Сохранить график» применит новые сроки только к строкам из таблицы.
          «Отмена» закроет окно без изменений.</li>
      </ol>
    </details>
  );
}

function RescheduleDialog({ client, close, saved }: {
  client: ClientDetail;
  close: () => void;
  saved: (message: string) => void;
}) {
  const [day, setDay] = useState(0);
  const [month, setMonth] = useState("");
  const [start, setStart] = useState("");
  const [include, setInclude] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const preview = previewReschedule(client.payment_schedule, todayIsoDate(), client.contract_date,
    day, month, start, include);
  const { request, eligible, overdue } = preview;
  const rows = request?.rows ?? [];
  const total = rows.reduce((sum, row) => sum + cents(row), 0);
  const hasDeferrals = rows.some(row => row.deferred_until);
  const movesOverdue = rows.some(row => row.status === "overdue");
  const changed = rows.some(row => row.agreed_day !== day || row.new_due_date !== row.due_date || row.deferred_until);
  const movingIds = new Set(rows.map(row => row.id));
  const remainingOverdue = overdue.reduce((sum, row) => movingIds.has(row.id) ? sum : sum + cents(row), 0);
  const hasPromises = client.payment_schedule.some(row => movingIds.has(row.id) && row.promised_pay_date);
  const conflict = client.status === "completed" || client.status === "cancelled";

  async function apply() {
    if (!request || !client.installment_plan || busy || stale || !changed || (hasDeferrals && !confirmed)) return;
    setBusy(true);
    setError("");
    try {
      const result = await scheduleApi.reschedule(client.id, client.installment_plan.id, {
        ...request, replace_deferrals: hasDeferrals && confirmed,
      });
      saved("График обновлён · " + pluralRu(result.changed, ["платёж", "платежа", "платежей"]));
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось подтвердить перенос. Проверьте график.");
      setStale(err instanceof ApiRequestError && err.status === 409);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={() => { if (!busy) close(); }} title="Перенести график"
      description={formatShortName(client.full_name) + " · Оплаченные взносы и сумма договора сохранятся."}
      size="xl">
      <ScheduleHelp />
      <fieldset disabled={busy || stale} className="min-w-0 space-y-3"
        onChange={() => { setError(""); setConfirmed(false); }}>
        {overdue.length > 0 && (
          <label className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm">
            <input type="checkbox" checked={include} onChange={event => {
              setInclude(event.target.checked); setStart(""); setMonth("");
            }} />
            <span>
              Включить просроченные платежи · <strong>{formatPayout(overdue.reduce((sum, row) => sum + cents(row), 0) / 100)}</strong>
              <span className="block text-xs text-muted">
                {include ? "Новые сроки получат только взносы из таблицы. Сумма долга сохранится."
                  : "По умолчанию просрочка сохраняется. Поставьте галочку, чтобы перенести и эти взносы."}
              </span>
            </span>
          </label>
        )}
        {eligible.length > 0 && (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-0 flex-1">
                <p className="mb-1.5 text-xs font-medium text-muted">Каждый месяц</p>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Быстрый выбор числа">
                  {[3, 5, 10].map(n => (
                    <button type="button" key={n} aria-pressed={day === n}
                      className={day === n ? "tab-pill-active" : "tab-pill-inactive"}
                      onClick={() => { setDay(n); setError(""); setConfirmed(false); }}>
                      {n}-го
                    </button>
                  ))}
                </div>
              </div>
              <div className="w-32">
                <FormField label="Число оплаты">
                  <Select aria-label="Число оплаты" value={day || ""} onChange={event => setDay(Number(event.target.value))}>
                    <option value="" disabled>Выбрать</option>
                    {Array.from({ length: 31 }, (_, i) => <option value={i + 1} key={i}>{i + 1}</option>)}
                  </Select>
                </FormField>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <FormField label="С какого платежа">
                <Select aria-label="С какого платежа" value={preview.start.id}
                  onChange={event => { setStart(event.target.value); setMonth(""); }}>
                  {eligible.map(row => (
                    <option value={row.id} key={row.id}>
                      №{row.month_number} · {formatDate(effectiveDueDate(row))} · {formatPayout(cents(row) / 100)}
                    </option>
                  ))}
                </Select>
              </FormField>
              <FormField label="Месяц первой оплаты">
                <Input type="month" value={preview.month}
                  onChange={event => { setMonth(event.target.value); setConfirmed(false); setError(""); }} />
              </FormField>
            </div>
          </>
        )}
        {request && (
          <>
            <div className="flex flex-wrap items-baseline justify-between gap-1 text-sm">
              <strong>{pluralRu(rows.length, ["платёж", "платежа", "платежей"])} · {formatPayout(total / 100)}</strong>
              <span className="type-hint">
                Просрочка со следующего дня{rows[0].new_due_date !== "9999-12-31" &&
                  ` · по первому взносу с ${formatDate(addDaysIsoDate(1, rows[0].new_due_date))}`}
              </span>
            </div>
            <div className="max-h-56 overflow-auto rounded-lg border border-border">
              <table className="w-full text-left text-xs tabular-nums">
                <thead className="sticky top-0 bg-surface-muted text-muted">
                  <tr><th className="p-2">№</th><th>Было</th><th>Станет</th><th className="p-2 text-right">Остаток</th></tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {rows.map(row => (
                    <tr key={row.id}>
                      <td className="p-2 text-muted">{row.month_number}</td>
                      <td className={row.status === "overdue" ? "text-status-danger-text" : "text-muted"}>
                        {formatDate(effectiveDueDate(row))}
                      </td>
                      <td className="font-semibold">{formatDate(row.new_due_date)}</td>
                      <td className="p-2 text-right">{formatPayout(cents(row) / 100)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {day >= 29 && <p className="type-hint">В коротком месяце срок сдвинется на его последний день. Дальше снова {day}-го.</p>}
            {include && !movesOverdue && <p className="text-xs text-status-warning-text">Вы выбрали более поздний взнос. Чтобы перенести просрочку, выберите её в поле «С какого платежа».</p>}
            {include && movesOverdue && remainingOverdue > 0 && (
              <p className="text-xs text-status-warning-text">Вне переноса останется просрочка на {formatPayout(remainingOverdue / 100)}.</p>
            )}
            {hasPromises &&
              <p className="type-hint">Обещания об оплате по звонкам хранятся отдельно. Их даты сохранятся.</p>}
          </>
        )}
      </fieldset>
      {hasDeferrals && (
        <label className="mt-3 flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={confirmed} disabled={busy || stale}
            onChange={event => setConfirmed(event.target.checked)} />
          Заменить прежние отсрочки новыми сроками. История останется в журнале.
        </label>
      )}
      <p className="mt-2 text-xs text-muted" role="status">
        {conflict ? "Нельзя переносить платежи закрытого договора." : preview.error ||
          (changed ? "" : "Этот график уже действует.")}
      </p>
      {error && <p className="alert-danger mt-2" role="alert">{error}</p>}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button type="button" variant="secondary" disabled={busy} onClick={close}>Отмена</Button>
        <Button type="button" disabled={!changed || busy || stale || conflict || (hasDeferrals && !confirmed)}
          onClick={apply}>{busy ? "Сохранение…" : "Сохранить график"}</Button>
      </div>
    </Modal>
  );
}
