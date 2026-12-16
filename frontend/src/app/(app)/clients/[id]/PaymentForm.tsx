"use client";

import { useRef, useState } from "react";
import { Button, FormField, Input, Select } from "@/components/ui";
import { ApiRequestError, paymentsApi } from "@/lib/api-client";
import { formatDate, formatMoney, paymentMethods, todayIsoDate } from "@/lib/format";
import type { ClientDetail, PaymentCreate, PaymentMethod, PaymentScheduleItem } from "@/lib/types";
import { filterDecimalInput, validatePositiveAmount, validateRequiredDate } from "@/lib/validation";

type Draft = Omit<PaymentCreate, "operation_id">;

export function usePaymentSubmission() {
  const pending = useRef(false);
  const attempts = useRef(new Map<string, string>());
  const [saving, setSaving] = useState(false);

  async function submit(data: Draft, onSuccess: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    try {
      // Preserve the operation across retries, even after closing the modal.
      const key = JSON.stringify(data);
      const operationId = attempts.current.get(key) ?? crypto.randomUUID();
      attempts.current.set(key, operationId);
      await paymentsApi.create({ ...data, operation_id: operationId });
      attempts.current.delete(key);
      await onSuccess();
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  return { saving, submit };
}

function remaining(row: PaymentScheduleItem) {
  return Math.max(0, Math.round(Number(row.planned_amount) * 100) - Math.round(Number(row.paid_amount) * 100));
}

export function PaymentForm({
  client, refund = false, initialRow, disabled, onSave, onCancel,
}: {
  client: ClientDetail;
  refund?: boolean;
  initialRow?: PaymentScheduleItem;
  disabled: boolean;
  onSave: (data: Draft) => Promise<void>;
  onCancel?: () => void;
}) {
  const schedule = client.payment_schedule;
  const first = initialRow ?? schedule.find((row) => remaining(row) > 0);
  const [rowId, setRowId] = useState(refund ? "" : first?.id ?? "");
  const [sourceId, setSourceId] = useState("");
  const [amount, setAmount] = useState(!refund && first ? String(remaining(first) / 100) : "");
  const [date, setDate] = useState(todayIsoDate);
  const [method, setMethod] = useState<PaymentMethod>("unknown");
  const [comment, setComment] = useState("");
  const [error, setError] = useState("");
  const refunded = new Map<string, number>();
  for (const p of client.payments) {
    if (p.refund_of_payment_id && !p.is_deleted) {
      const id = p.refund_of_payment_id;
      refunded.set(id, (refunded.get(id) ?? 0) + Math.round(Number(p.amount) * 100));
    }
  }
  const sources = client.payments
    .filter((p) => !p.is_refund && !p.is_deleted)
    .map((p) => ({ ...p, available: Math.round(Number(p.amount) * 100) - (refunded.get(p.id) ?? 0) }))
    .filter((p) => p.available > 0);
  const source = sources.find((p) => p.id === sourceId);
  const available = refund
    ? source?.available ?? 0
    : schedule.slice(rowId ? schedule.findIndex((row) => row.id === rowId) : 0)
        .reduce((total, row) => total + remaining(row), 0);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (disabled) return;
    const invalid = validatePositiveAmount(amount) || validateRequiredDate(date);
    if (invalid) return setError(invalid);
    if (refund && !source) return setError("Выберите исходный платёж");
    if (source && date < source.payment_date) return setError("Дата возврата раньше оплаты");
    if (Math.round(Number(amount) * 100) > available) {
      return setError(`Доступно не более ${formatMoney(available / 100)}`);
    }
    setError("");
    try {
      await onSave({
        client_id: client.id,
        payment_schedule_id: rowId || null,
        payment_date: date,
        payment_method: method,
        amount: Number(amount).toFixed(2),
        comment: comment.trim() || null,
        ...(refund ? { is_refund: true, refund_of_payment_id: sourceId } : {}),
      });
      setSourceId("");
      setAmount("");
      setComment("");
      setMethod("unknown");
      setDate(todayIsoDate());
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось подтвердить операцию. Повторите с теми же данными.");
    }
  }

  return (
    <form onSubmit={save}>
      <fieldset disabled={disabled} className="grid min-w-0 gap-2 md:grid-cols-2">
        {refund ? (
          <FormField label="Исходный платёж">
            <Select required value={sourceId} onChange={(event) => {
              const payment = sources.find((p) => p.id === event.target.value);
              setSourceId(payment?.id ?? "");
              setAmount(payment ? String(payment.available / 100) : "");
              setMethod(payment?.payment_method ?? "unknown");
              setError("");
            }}>
              <option value="">{sources.length ? "Выберите платёж" : "Нет доступных платежей"}</option>
              {sources.map((p) => (
                <option key={p.id} value={p.id}>
                  {formatDate(p.payment_date)} · {formatMoney(p.amount)} · №{p.id.slice(0, 8)} · доступно {formatMoney(p.available / 100)}
                </option>
              ))}
            </Select>
          </FormField>
        ) : (
          <FormField label="Месяц графика">
            <Select value={rowId} onChange={(event) => {
              const row = schedule.find((item) => item.id === event.target.value);
              setRowId(event.target.value);
              setAmount(row ? String(remaining(row) / 100) : "");
              setError("");
            }}>
              <option value="">Старейший неоплаченный месяц</option>
              {schedule.filter((row) => remaining(row) > 0).map((row) => (
                <option key={row.id} value={row.id}>
                  {row.month_number} — {formatDate(row.due_date)} · остаток {formatMoney(remaining(row) / 100)}
                </option>
              ))}
            </Select>
          </FormField>
        )}
        <FormField label={refund ? "Дата возврата" : "Дата поступления в кассу"}>
          <Input type="date" required min={source?.payment_date} value={date} onChange={(e) => setDate(e.target.value)} />
        </FormField>
        <FormField label={refund ? "Сумма возврата" : "Сумма"}>
          <Input inputMode="decimal" required value={amount} onChange={(e) => setAmount(filterDecimalInput(e.target.value))} />
        </FormField>
        <FormField label={refund ? "Способ возврата" : "Способ оплаты"}>
          <Select value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>
            {Object.entries(paymentMethods).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
        </FormField>
        <Input className="md:col-span-2" placeholder={refund ? "Причина возврата" : "Комментарий"} required={refund}
          value={comment} onChange={(e) => setComment(e.target.value)} />
        {error && <p role="alert" className="text-sm text-status-danger-text md:col-span-2">{error}</p>}
        {!refund && !available && <p className="text-sm text-muted md:col-span-2">В графике нет неоплаченных сумм.</p>}
        <div className="flex flex-wrap gap-2 md:col-span-2">
          <Button type="submit" disabled={disabled || !available} variant={refund ? "danger" : "primary"}>
            {disabled ? "Сохранение..." : refund ? "Оформить возврат" : "Сохранить платёж"}
          </Button>
          {onCancel && <Button type="button" variant="secondary" onClick={onCancel}>Отмена</Button>}
        </div>
      </fieldset>
    </form>
  );
}
