import assert from "node:assert/strict";
import test from "node:test";
import { groupOutflowDays } from "../src/lib/mandatory-outflows.ts";

const payment = (payment_date, amount, payment_type = "deposit", client_id = "1") => ({
  payment_date, amount, payment_type, client_id, client_name: "Клиент " + client_id,
});

test("По дням суммируются обе статьи и сохраняются одинаковые части оплаты одного клиента", () => {
  const first = payment("2026-12-01", "12000.00");
  const part = payment("2026-12-19", "6500.10");
  const finance = payment("2026-12-19", "15000.05", "financial_management", "2");
  const other = payment("2026-12-19", "1500.25", "financial_management");
  const rows = [first, part, finance, { ...part }, other];
  assert.deepEqual(groupOutflowDays(rows), [
    { date: "2026-12-19", deposit: 13000.2, financial_management: 16500.3, total: 29500.5,
      items: [part, finance, part, other] },
    { date: "2026-12-01", deposit: 12000, financial_management: 0, total: 12000, items: [first] },
  ]);
  assert.equal(rows[0], first);
});

test("Копейки складываются точно, перенос и удаление выплаты меняют итоги нужных дней", () => {
  const a = payment("2026-12-31", "0.10");
  const b = payment("2026-12-31", "0.20", "financial_management");
  assert.equal(groupOutflowDays([a, b])[0].total, 0.3);
  const moved = { ...b, payment_date: "2026-12-02", amount: "25000.00" };
  assert.deepEqual(groupOutflowDays([a, moved]).map(day => day.total), [0.1, 25000]);
  assert.deepEqual(groupOutflowDays([moved]), [
    { date: "2026-12-02", deposit: 0, financial_management: 25000, total: 25000, items: [moved] },
  ]);
  assert.deepEqual(groupOutflowDays([]), []);
});
