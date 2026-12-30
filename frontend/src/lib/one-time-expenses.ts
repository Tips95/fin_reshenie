import type { OneTimeExpense } from "./types";

export type ExpenseGrouping = "week" | "day" | "name";

export type ExpenseGroup = {
  key: string;
  title: string;
  rows: OneTimeExpense[];
  total: number;
};

const dateFormat = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "UTC", day: "numeric", month: "long", year: "numeric",
});
const weekday = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", weekday: "long" });

const clean = (text: string) => text.trim().replace(/\s+/g, " ");
const kopecks = (row: OneTimeExpense) => Math.round(Number(row.amount) * 100);

export function expenseTotal(rows: OneTimeExpense[]) {
  return rows.reduce((sum, row) => sum + kopecks(row), 0) / 100;
}

function bucket(row: OneTimeExpense, grouping: ExpenseGrouping) {
  if (grouping === "name") {
    const title = clean(row.name) || "Без названия";
    return { key: title.toLowerCase(), title };
  }
  // Дата оплаты хранится без времени. Не сдвигаем день в часовом поясе устройства.
  const day = new Date(row.expense_date);
  if (grouping === "day") {
    return { key: row.expense_date, title: dateFormat.format(day) + " · " + weekday.format(day) };
  }

  // Неделя с понедельника по воскресенье, с учётом границ месяца оплаты.
  const monday = day.getUTCDate() - (day.getUTCDay() + 6) % 7;
  const first = Math.max(1, monday);
  day.setUTCMonth(day.getUTCMonth() + 1, 0);
  const last = Math.min(monday + 6, day.getUTCDate());
  day.setUTCDate(last);
  return {
    key: day.toISOString().slice(0, 10),
    title: (first === last ? "" : first + "–") + dateFormat.format(day),
  };
}

export function groupExpenses(rows: OneTimeExpense[], grouping: ExpenseGrouping, search: string) {
  const filter = clean(search).toLowerCase();
  const groups = new Map<string, ExpenseGroup>();
  for (const row of rows) {
    if (filter && ![row.name, row.comment, row.created_by_name].some(
      value => value && clean(value).toLowerCase().includes(filter),
    )) continue;
    const { key, title } = bucket(row, grouping);
    let group = groups.get(key);
    if (!group) {
      group = { key, title, rows: [], total: 0 };
      groups.set(key, group);
    }
    group.rows.push(row);
  }
  const result = Array.from(groups.values());
  for (const group of result) {
    group.total = expenseTotal(group.rows);
    // Внутри дня сохраняем порядок API — последняя добавленная запись сверху.
    group.rows.sort((a, b) => b.expense_date.localeCompare(a.expense_date));
  }
  return result.sort((a, b) => grouping === "name"
    ? b.total - a.total || a.title.localeCompare(b.title, "ru")
    : b.key.localeCompare(a.key));
}
