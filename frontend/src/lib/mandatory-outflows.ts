import type { MandatoryOutflowItem } from "./types";

export function groupOutflowDays(items: readonly MandatoryOutflowItem[]) {
  // Дата выплаты уже приходит в формате YYYY-MM-DD. Каждая запись — отдельная часть оплаты.
  const days = new Map<string, MandatoryOutflowItem[]>();
  for (const item of items) {
    const rows = days.get(item.payment_date);
    if (rows) rows.push(item);
    else days.set(item.payment_date, [item]);
  }

  return Array.from(days, ([date, rows]) => {
    let deposit = 0;
    let finance = 0;
    for (const row of rows) {
      const kopecks = Math.round(Number(row.amount) * 100);
      if (row.payment_type === "deposit") deposit += kopecks;
      else finance += kopecks;
    }
    return {
      date,
      deposit: deposit / 100,
      financial_management: finance / 100,
      total: (deposit + finance) / 100,
      items: rows,
    };
  }).sort((a, b) => b.date.localeCompare(a.date));
}
