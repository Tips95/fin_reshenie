import assert from "node:assert/strict";
import test from "node:test";
import { expenseTotal, groupExpenses } from "../src/lib/one-time-expenses.ts";

const item = (id, day, amount, name = "Такси") => ({
  id, expense_date: day, period_month: "2026-12-01", amount, name, comment: null,
  created_at: "2026-12-30T00:00:00Z", created_by_name: "Анна Орлова",
});

test("Недели учитывают понедельник, воскресенье и границы месяца оплаты", () => {
  const rows = [
    item(1, "2026-12-06", "1.20"), item(2, "2026-12-07", "2.40"),
    item(3, "2026-12-01", "3.30"), item(4, "2026-12-31", "4.00"),
    item(5, "2027-01-01", "5.00"),
  ];
  const groups = groupExpenses(rows, "week", "");
  assert.deepEqual(groups.map(g => g.key), ["2027-01-03", "2026-12-31", "2026-12-13", "2026-12-06"]);
  assert.deepEqual(groups.map(g => g.total), [5, 4, 2.4, 4.5]);
  assert.match(groups[3].title, /^1–6 /);
  assert.match(groups[1].title, /^28–31 /);
  assert.equal(expenseTotal(rows), 15.90);
  assert.equal(groupExpenses([item(8, "2024-02-29", "7")], "week", "")[0].key, "2024-02-29");
});

test("Названия группируются без учёта регистра и лишних пробелов, суммы сохраняют копейки", () => {
  const rows = [
    item(1, "2026-12-05", "0.10", "Курьер  в офис"), item(2, "2026-12-06", "0.20", "  КУРЬЕР в офис "),
    item(3, "2026-12-05", "9000"), item(4, "2026-12-05", "5.07"),
  ];
  const names = groupExpenses(rows, "name", "");
  assert.deepEqual(names.map(g => g.total), [9005.07, 0.30]);
  assert.deepEqual(names[1].rows.map(r => r.id), [2, 1]);
  assert.deepEqual(groupExpenses(rows, "day", "").map(g => g.rows.map(r => r.id)), [[2], [1, 3, 4]]);
  assert.deepEqual(rows.map(r => r.id), [1, 2, 3, 4]);
  assert.equal(rows[1].name, "  КУРЬЕР в офис ");
});

test("Поиск по названию, комментарию и автору охватывает все страницы и пересчитывает суммы", () => {
  const rows = Array.from({ length: 60 }, (_, i) => item(i, "2026-12-15", "1.05"));
  rows[53] = { ...rows[53], name: "Печать", comment: "Для  суда", created_by_name: "Иван" };
  assert.equal(groupExpenses(rows, "week", "")[0].total, 63);
  for (const word of [" ПЕЧАТЬ ", "для суда", "иван"]) {
    const groups = groupExpenses(rows, "week", word);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].rows, [rows[53]]);
    assert.equal(groups[0].total, 1.05);
  }
  assert.deepEqual(groupExpenses(rows, "week", "нет совпадений"), []);
  assert.deepEqual(groupExpenses([], "week", ""), []);
});
