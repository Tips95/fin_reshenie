import test from "node:test";
import assert from "node:assert/strict";
import { previewReschedule } from "../src/lib/reschedule.ts";

const row = (n, date, status = "pending", overrides = {}) => ({
  id: String(n), month_number: n, due_date: date, status,
  planned_amount: "15000.00", paid_amount: "0.00", deferred_until: null, ...overrides,
});
const rows = [
  row(1, "2027-10-10", "paid", { paid_amount: "15000.00" }),
  row(2, "2027-11-30", "overdue"),
  row(3, "2027-12-30", "partial", { paid_amount: "11500.25" }),
  row(4, "2028-01-30"), row(5, "2028-02-29"),
];
function preview(day, month = "", start = "", include = false) {
  return previewReschedule(rows, "2027-12-09", "2027-10-10", day, month, start, include);
}

test("Выбор 5-го переносит остаток на ближайший доступный месяц, не трогая просрочки и оплаты", () => {
  const request = preview(5).request;
  assert.deepEqual(request.rows.map(r => [r.id, r.new_due_date]), [
    ["3","2028-01-05"], ["4","2028-02-05"], ["5","2028-03-05"],
  ]);
  assert.equal(request.rows[0].paid_amount, "11500.25");
  assert.equal(request.include_overdue, false);
  assert.equal(rows[2].due_date, "2027-12-30");
  assert.equal(preview(10).request.rows[0].new_due_date, "2027-12-10");
});

test("Просрочка включается явно, короткий февраль не сдвигает март", () => {
  assert.deepEqual(preview(31, "", "", true).request.rows.map(r => r.new_due_date),
    ["2027-12-31", "2028-01-31", "2028-02-29", "2028-03-31"]);
  assert.equal(preview(3, "2028-02", "4").request.rows[0].id, "4");
  assert.equal(preview(3, "2027-12", "4").request, null);
  assert.equal(preview(32).request, null);
  assert.equal(preview(0).request, null);
  assert.equal(preview(5, "2028-13").request, null);
});

test("Снятая просрочка, закрытые платежи и пустой план не включаются в перенос", () => {
  for (const items of [[], [rows[0]], [{ ...rows[1], overdue_waived: true }]]) {
    assert.equal(previewReschedule(items, "2027-12-09", "2027-10-10", 5, "", "", true).request, null);
  }
  assert.equal(previewReschedule([rows[1]], "2027-12-09", "2027-10-10", 5, "", "", false).request, null);
});
