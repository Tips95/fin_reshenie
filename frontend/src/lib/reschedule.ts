import type { PaymentScheduleItem } from "./types";

export type RescheduleRequest = {
  start_id: string;
  first_month: string;
  day: number;
  include_overdue: boolean;
  replace_deferrals?: boolean;
  rows: (Pick<PaymentScheduleItem, "id" | "month_number" | "due_date" | "deferred_until" |
    "planned_amount" | "paid_amount" | "status"> & { agreed_day: number | null; new_due_date: string })[];
};

export function canMovePayment(row: PaymentScheduleItem) {
  return row.status !== "paid" && !row.overdue_waived && Number(row.planned_amount) > Number(row.paid_amount);
}

// Always use the chosen day, including after a shorter month.
function dueInMonth(month: string, offset: number, day: number) {
  const [year, part] = month.split("-").map(Number);
  const end = new Date(Date.UTC(year, part + offset, 0));
  end.setUTCDate(Math.min(day, end.getUTCDate()));
  return end.toISOString().slice(0, 10);
}

export function previewReschedule(
  schedule: PaymentScheduleItem[], today: string, contractDate: string,
  day: number, firstMonth: string, startId: string, includeOverdue: boolean,
) {
  const pending = schedule.filter(canMovePayment).sort((a, b) => a.month_number - b.month_number);
  const overdue = pending.filter(row => row.status === "overdue");
  const eligible = includeOverdue ? pending : pending.filter(row => row.status !== "overdue");
  const index = Math.max(0, eligible.findIndex(row => row.id === startId));
  const start = eligible[index];
  const minimum = today > contractDate ? today : contractDate;
  const previous = eligible.slice(0, index).reduce((max, row) => {
    const due = row.deferred_until || row.due_date;
    return due > max ? due : max;
  }, "");
  const validDay = Number.isInteger(day) && day >= 1 && day <= 31;
  const autoStart = [minimum, previous, start?.deferred_until || start?.due_date || ""].sort().at(-1)!;
  let month = autoStart.slice(0, 7);
  const first = dueInMonth(month, 0, validDay ? day : 1);
  if (first < minimum || first <= previous) month = dueInMonth(month, 1, 1).slice(0, 7);
  if (firstMonth) month = firstMonth;
  const base = { eligible, overdue, month, start, request: null, error: "" };
  if (!start) return { ...base, error: overdue.length ? "Остались только просроченные платежи. Чтобы перенести их, включите просрочку." : "Нет платежей для переноса." };
  if (!validDay) return { ...base, error: "Выберите число от 1 до 31." };
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) || yearTooLarge(month, eligible.length - index)) {
    return { ...base, error: "Проверьте месяц начала." };
  }
  const due = dueInMonth(month, 0, day);
  if (due < minimum || due <= previous) return { ...base, error: "Выберите более поздний месяц начала." };
  const request: RescheduleRequest = {
    start_id: start.id, first_month: month + "-01", day, include_overdue: includeOverdue,
    rows: eligible.slice(index).map((row, i) => ({
      id: row.id, month_number: row.month_number, due_date: row.due_date,
      deferred_until: row.deferred_until, agreed_day: row.agreed_day ?? null,
      planned_amount: row.planned_amount, paid_amount: row.paid_amount, status: row.status,
      new_due_date: dueInMonth(month, i, day),
    })),
  };
  return { ...base, request };
}

function yearTooLarge(month: string, length: number) {
  const [year, part] = month.split("-").map(Number);
  return year * 12 + part + length - 1 > 10000 * 12;
}
