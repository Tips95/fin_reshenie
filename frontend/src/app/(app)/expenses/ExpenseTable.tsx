"use client";

import { Badge, Button, EmptyState, Input, Select } from "@/components/ui";
import { cn } from "@/lib/cn";
import { formatDate, formatMoney, formatPayout, statusLabel } from "@/lib/format";
import type { ExpenseCategory, ExpenseGroup, ExpensePayment, OperatingExpense } from "@/lib/types";

export type EditForm = {
  name: string;
  category: ExpenseCategory;
  expense_group: ExpenseGroup;
  amount: string;
  pay_day: string;
  sort_order: string;
};

export type PaymentEditForm = {
  amount: string;
  payment_date: string;
};

export type ExpensePayments = { last: ExpensePayment; total: number; count: number };

function categoryTone(category: ExpenseCategory): "default" | "success" | "warning" | "danger" {
  if (category === "salary") return "warning";
  if (category === "rent") return "danger";
  if (category === "utilities") return "default";
  return "success";
}

export default function ExpenseTable({
  items,
  editingId,
  editForm,
  savingId,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onDelete,
  onRecordPayment,
  recordingId,
  showPayDay,
  trackMonthlyPayments,
  periodMonth,
  paymentByExpenseId,
  editingPaymentId,
  paymentEditForm,
  savingPaymentId,
  onStartPaymentEdit,
  onCancelPaymentEdit,
  onSavePaymentEdit,
  setEditForm,
  setPaymentEditForm,
}: {
  items: OperatingExpense[];
  editingId: string | null;
  editForm: EditForm | null;
  savingId: string | null;
  onStartEdit: (item: OperatingExpense) => void;
  onCancelEdit: () => void;
  onSaveEdit: (id: string) => void;
  onDelete: (id: string, name: string) => void;
  onRecordPayment: (item: OperatingExpense) => void;
  recordingId: string | null;
  showPayDay: boolean;
  trackMonthlyPayments?: boolean;
  periodMonth?: string;
  paymentByExpenseId?: Map<string, ExpensePayments>;
  editingPaymentId?: string | null;
  paymentEditForm?: PaymentEditForm | null;
  savingPaymentId?: string | null;
  onStartPaymentEdit?: (payment: ExpensePayment) => void;
  onCancelPaymentEdit?: () => void;
  onSavePaymentEdit?: (paymentId: string) => void;
  setEditForm: React.Dispatch<React.SetStateAction<EditForm | null>>;
  setPaymentEditForm?: React.Dispatch<React.SetStateAction<PaymentEditForm | null>>;
}) {
  if (items.length === 0) return <EmptyState>Статьи не добавлены</EmptyState>;

  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="data-table table-cards text-xs">
        <thead>
          <tr>
            <th>Название</th>
            <th>Категория</th>
            {showPayDay && <th>День</th>}
            <th className="text-right">План / мес.</th>
            {trackMonthlyPayments && periodMonth && (
              <>
                <th className="text-right">Выплачено</th>
                <th>Статус</th>
              </>
            )}
            <th className="text-right">Действия</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const payments = paymentByExpenseId?.get(item.id);
            const payment = payments?.last;
            const difference = Math.round((payments?.total ?? 0) * 100) - Math.round(Number(item.amount) * 100);
            const isPaid = Boolean(payments && difference >= 0);
            const isEditing = editingId === item.id && editForm !== null;
            const isEditingPayment =
              payment &&
              editingPaymentId === payment.id &&
              paymentEditForm &&
              setPaymentEditForm;

            if (isEditing) {
              return (
                <tr key={item.id} className="is-editing">
                  <td>
                    <Input
                      value={editForm.name}
                      onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                    />
                  </td>
                  <td>
                    <Select
                      value={editForm.category}
                      onChange={(e) =>
                        setEditForm({
                          ...editForm,
                          category: e.target.value as ExpenseCategory,
                        })
                      }
                    >
                      {showPayDay ? <option value={item.category}>{statusLabel(item.category)}</option> : <>
                      {item.category === "salary" && <option value="salary">Зарплата</option>}
                      <option value="rent">Аренда</option>
                      <option value="utilities">Коммунальные</option>
                      <option value="marketing">Маркетинг</option>
                      <option value="other">Прочее</option>
                      </>}
                    </Select>
                  </td>
                  {showPayDay && (
                    <td>
                      <Input
                        type="number"
                        min={1}
                        max={31}
                        value={editForm.pay_day}
                        onChange={(e) => setEditForm({ ...editForm, pay_day: e.target.value })}
                      />
                    </td>
                  )}
                  <td>
                    <Input
                      type="number"
                      min={0.01}
                      step={0.01}
                      className="text-right"
                      value={editForm.amount}
                      onChange={(e) => setEditForm({ ...editForm, amount: e.target.value })}
                    />
                  </td>
                  {trackMonthlyPayments && periodMonth && <td colSpan={2} />}
                  <td>
                    <div className="flex flex-wrap gap-1">
                      <Button
                        type="button"
                        disabled={savingId === item.id}
                        onClick={() => onSaveEdit(item.id)}
                      >
                        {savingId === item.id ? "…" : "Сохранить"}
                      </Button>
                      <Button type="button" variant="secondary" onClick={onCancelEdit}>
                        Отмена
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            }

            return (
              <tr
                key={item.id}
                className={cn(
                  trackMonthlyPayments && isPaid && "bg-status-success-bg hover:bg-status-success-bg",
                )}
              >
                <td data-label="Название" className="font-medium text-foreground">{item.name}</td>
                <td data-label="Категория">
                  <Badge tone={categoryTone(item.category)}>{statusLabel(item.category)}</Badge>
                </td>
                {showPayDay && (
                  <td data-label="День">{item.pay_day ? `${item.pay_day}-е` : "—"}</td>
                )}
                <td data-label="План / мес." className="text-right tabular-nums">
                  {formatMoney(item.amount)}
                </td>
                {trackMonthlyPayments && periodMonth && (
                  <>
                    <td data-label="Выплачено" className="text-right">
                      {isEditingPayment ? (
                        <div className="flex flex-col gap-1">
                          <Input
                            type="number"
                            min={0.01}
                            step={0.01}
                            className="w-24 py-0.5 text-right"
                            value={paymentEditForm.amount}
                            onChange={(e) =>
                              setPaymentEditForm({ ...paymentEditForm, amount: e.target.value })
                            }
                          />
                          <Input
                            type="date"
                            className="w-32 py-0.5"
                            value={paymentEditForm.payment_date}
                            onChange={(e) =>
                              setPaymentEditForm({
                                ...paymentEditForm,
                                payment_date: e.target.value,
                              })
                            }
                          />
                        </div>
                      ) : payments ? (
                        <div className="leading-tight">
                          <p className="whitespace-nowrap font-semibold text-status-success-text">
                            {formatPayout(payments.total)}
                          </p>
                          <p className="text-[11px] text-muted">
                            {payments.count > 1 && "Выплат " + payments.count + " · последняя "}
                            {formatDate(payments.last.payment_date)}
                          </p>
                        </div>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                    <td data-label="Статус">
                      {difference > 0 ? (
                        <Badge tone="warning">Переплата {formatPayout(difference / 100)}</Badge>
                      ) : isPaid ? (
                        <Badge tone="success">Выплачено</Badge>
                      ) : (
                        <Badge tone="warning">{payments ? "Частично" : "Ожидает"}</Badge>
                      )}
                    </td>
                  </>
                )}
                <td data-label="Действия">
                  <div className="flex flex-nowrap items-center justify-end gap-1">
                    {trackMonthlyPayments && periodMonth && isEditingPayment && payment && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          disabled={savingPaymentId === payment.id}
                          onClick={() => onSavePaymentEdit?.(payment.id)}
                        >
                          {savingPaymentId === payment.id ? "…" : "Сохранить"}
                        </Button>
                        <Button type="button" size="sm" variant="secondary" onClick={onCancelPaymentEdit}>
                          Отмена
                        </Button>
                      </>
                    )}
                    {trackMonthlyPayments &&
                      periodMonth &&
                      !isEditingPayment &&
                      payment && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => onStartPaymentEdit?.(payment)}
                        >
                          {payments && payments.count > 1 ? "Последняя выплата" : "Сумма"}
                        </Button>
                      )}
                    {trackMonthlyPayments && periodMonth && !payment && (
                      <Button
                        type="button"
                        size="sm"
                        disabled={recordingId === item.id}
                        onClick={() => onRecordPayment(item)}
                      >
                        {recordingId === item.id ? "…" : "Выплатить"}
                      </Button>
                    )}
                    {!isEditingPayment && (
                      <>
                        <Button type="button" size="sm" variant="ghost" onClick={() => onStartEdit(item)}>
                          Изменить
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={`Удалить ${item.name}`}
                          title="Удалить статью"
                          onClick={() => onDelete(item.id, item.name)}
                        >
                          ×
                        </Button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
