"use client";

import { AmountInput, Button, FormField, Input, Modal } from "@/components/ui";
import { formatDate, formatMoney } from "@/lib/format";
import { addOneMonth } from "@/lib/phone";
import type { PaymentScheduleItem } from "@/lib/types";

export type ScheduleEditorState = {
  mode: "edit" | "create";
  itemId: string | null;
  monthNumber: number;
  paidAmount: number;
  amount: string;
  dueDate: string;
  redistribute: boolean;
};

type SchedulePreviewRow = {
  id: string;
  monthNumber: number;
  dueDate: string;
  amountCents: number;
  dateChanged: boolean;
  amountChanged: boolean;
};

function toCents(value: string | number): number {
  const amount = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 100);
}

function sumCents(values: Map<string, number>): number {
  let total = 0;
  values.forEach((value) => {
    total += value;
  });
  return total;
}

function formatPreviewMoney(cents: number): string {
  if (cents % 100 === 0) return formatMoney(cents / 100);
  return new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency: "RUB",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

function previewScheduleEdit(
  schedule: PaymentScheduleItem[],
  item: PaymentScheduleItem,
  nextAmount: string,
  nextDate: string,
  redistribute: boolean,
): { rows: SchedulePreviewRow[]; error: string | null; totalCents: number; nextTotalCents: number } {
  const ordered = [...schedule].sort((a, b) => a.month_number - b.month_number);
  const original = new Map(ordered.map((row) => [row.id, toCents(row.planned_amount)]));
  const totalCents = sumCents(original);
  const amountCents = toCents(nextAmount);
  if (!nextAmount.trim() || amountCents <= 0) {
    return { rows: [], error: "Укажите сумму больше нуля", totalCents, nextTotalCents: totalCents };
  }
  if (amountCents < toCents(item.paid_amount)) {
    return {
      rows: [],
      error: "Сумма не может быть меньше уже оплаченного",
      totalCents,
      nextTotalCents: totalCents,
    };
  }
  if (!nextDate) {
    return { rows: [], error: "Укажите дату платежа", totalCents, nextTotalCents: totalCents };
  }

  const amounts = new Map(original);
  const dates = new Map(ordered.map((row) => [row.id, row.due_date]));
  amounts.set(item.id, amountCents);
  if (nextDate !== item.due_date) {
    dates.set(item.id, nextDate);
    let cursor = nextDate;
    for (const row of ordered) {
      if (row.month_number <= item.month_number) continue;
      cursor = row.agreed_day ? row.due_date : addOneMonth(cursor);
      dates.set(row.id, cursor);
    }
  }

  if (redistribute) {
    const following = ordered.filter((row) => row.month_number > item.month_number);
    const lockedIds = new Set(
      following
        .filter(
          (row) => toCents(row.paid_amount) >= toCents(row.planned_amount) && toCents(row.planned_amount) > 0,
        )
        .map((row) => row.id),
    );
    const adjustable = following.filter((row) => !lockedIds.has(row.id));
    if (adjustable.length === 0) {
      return {
        rows: [],
        error: "Нет следующих платежей, которые можно пересчитать",
        totalCents,
        nextTotalCents: totalCents,
      };
    }
    let fixed = amountCents;
    for (const row of ordered) {
      if (row.id === item.id) continue;
      if (row.month_number < item.month_number || lockedIds.has(row.id)) {
        fixed += original.get(row.id) ?? 0;
      }
    }
    const pool = totalCents - fixed;
    const floors = adjustable.map((row) => toCents(row.paid_amount));
    const floorSum = floors.reduce((sum, value) => sum + value, 0);
    if (pool < floorSum) {
      return {
        rows: [],
        error: "Сумма слишком большая: на следующие платежи уже оплачено больше, чем останется",
        totalCents,
        nextTotalCents: totalCents,
      };
    }
    const extra = pool - floorSum;
    const each = Math.floor(extra / adjustable.length);
    const leftover = extra - each * adjustable.length;
    for (let index = 0; index < adjustable.length; index += 1) {
      const row = adjustable[index];
      const share = each + (index === adjustable.length - 1 ? leftover : 0);
      const next = floors[index] + share;
      if (next <= 0) {
        return {
          rows: [],
          error: "Нельзя перераспределить: на следующий платёж не остаётся суммы",
          totalCents,
          nextTotalCents: totalCents,
        };
      }
      amounts.set(row.id, next);
    }
  }

  const rows: SchedulePreviewRow[] = [];
  for (const row of ordered) {
    if (row.month_number < item.month_number) continue;
    const dueDate = dates.get(row.id) ?? row.due_date;
    const amount = amounts.get(row.id) ?? 0;
    const dateChanged = dueDate !== row.due_date;
    const amountChanged = amount !== (original.get(row.id) ?? amount);
    if (row.id === item.id || dateChanged || amountChanged) {
      rows.push({
        id: row.id,
        monthNumber: row.month_number,
        dueDate,
        amountCents: amount,
        dateChanged,
        amountChanged,
      });
    }
  }
  const nextTotalCents = sumCents(amounts);
  return { rows, error: null, totalCents, nextTotalCents };
}

export function SchedulePaymentModal({
  editor,
  schedule,
  saving,
  error,
  onChange,
  onClose,
  onSubmit,
}: {
  editor: ScheduleEditorState;
  schedule: PaymentScheduleItem[];
  saving: boolean;
  error: string | null;
  onChange: (next: ScheduleEditorState) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const edited = editor.itemId ? (schedule.find((row) => row.id === editor.itemId) ?? null) : null;
  const laterAdjustable =
    editor.mode === "edit" &&
    schedule.some(
      (row) =>
        row.month_number > editor.monthNumber &&
        toCents(row.paid_amount) < toCents(row.planned_amount),
    );
  const preview =
    editor.mode === "edit" && edited
      ? previewScheduleEdit(
          schedule,
          edited,
          editor.amount,
          editor.dueDate,
          editor.redistribute && laterAdjustable,
        )
      : null;

  return (
    <Modal
      open
      onClose={onClose}
      title={editor.mode === "create" ? "Новый платёж" : `Платёж · ${editor.monthNumber} месяц`}
      description={
        editor.mode === "create"
          ? "Платёж добавится следующим в графике"
          : "Для смены числа во всём графике выберите «Перенести график»."
      }
    >
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!preview?.error) onSubmit();
        }}
      >
        <FormField label="Сумма, ₽">
          <AmountInput
            autoFocus
            value={editor.amount}
            onValueChange={(amount) => onChange({ ...editor, amount })}
          />
        </FormField>
        {editor.mode === "edit" && editor.paidAmount > 0 ? (
          <p className="text-xs text-muted">
            Уже оплачено {formatMoney(editor.paidAmount)}. Новая сумма не может быть меньше.
          </p>
        ) : null}
        <FormField label="Плановая дата оплаты">
          <Input
            type="date"
            value={editor.dueDate}
            onChange={(event) => onChange({ ...editor, dueDate: event.target.value })}
          />
        </FormField>
        {edited && editor.dueDate && editor.dueDate !== edited.due_date ? (
          <p className="text-xs text-muted">
            Следующие платежи без согласованного числа сдвинутся на 30-е или последний день февраля.
          </p>
        ) : null}
        {laterAdjustable ? (
          <label className="flex items-start gap-2 rounded-md border border-border bg-surface-muted px-3 py-2 text-sm text-foreground">
            <input
              type="checkbox"
              className="mt-1"
              checked={editor.redistribute}
              onChange={(event) => onChange({ ...editor, redistribute: event.target.checked })}
            />
            <span>
              Перераспределить равномерно оставшиеся суммы
              <span className="mt-0.5 block text-xs text-muted">
                При изменении платежа оставшиеся суммы пересчитаются поровну, сумма договора сохранится.
              </span>
            </span>
          </label>
        ) : null}
        {preview?.error ? <p className="alert-danger">{preview.error}</p> : null}
        {preview && !preview.error && preview.rows.some((row) => row.dateChanged || row.amountChanged) ? (
          <div className="overflow-hidden rounded-md border border-border">
            <p className="border-b border-border px-3 py-2 text-xs text-muted">
              Как станет график
              {editor.redistribute
                ? ` · договор ${formatPreviewMoney(preview.totalCents)}`
                : preview.nextTotalCents !== preview.totalCents
                  ? ` · договор станет ${formatPreviewMoney(preview.nextTotalCents)}`
                  : ""}
            </p>
            <ul>
              {preview.rows.map((row) => (
                <li
                  key={row.id}
                  className="flex items-center justify-between gap-3 border-b border-border px-3 py-1.5 text-sm last:border-b-0"
                >
                  <span className="w-14 text-muted">{row.monthNumber} мес.</span>
                  <span className={row.dateChanged ? "font-medium text-foreground" : "text-muted"}>
                    {formatDate(row.dueDate)}
                  </span>
                  <span
                    className={
                      row.amountChanged
                        ? "font-medium tabular-nums text-foreground"
                        : "tabular-nums text-muted"
                    }
                  >
                    {formatPreviewMoney(row.amountCents)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {error ? <p className="alert-danger">{error}</p> : null}
        <div className="flex flex-wrap gap-2 pt-1">
          <Button type="submit" disabled={saving || Boolean(preview?.error)}>
            {saving ? "Сохранение..." : "Сохранить"}
          </Button>
          <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>
            Отмена
          </Button>
        </div>
      </form>
    </Modal>
  );
}
