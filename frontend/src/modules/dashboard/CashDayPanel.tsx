"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { AmountInput, Button, Input, Panel } from "@/components/ui";
import { ApiRequestError, dashboardApi } from "@/lib/api-client";
import { formatAmountInput, formatDate, formatMoney, todayIsoDate } from "@/lib/format";
import type { CashDayReport } from "@/lib/types";

function parseAmount(value: string): number | null {
  const cleaned = value.replace(/\s/g, "").replace(",", ".");
  if (!cleaned) return null;
  const amount = Number(cleaned);
  return Number.isFinite(amount) ? amount : null;
}

function lineHref(line: CashDayReport["lines"][number]): string | null {
  if (line.civil_case_id) return `/civil-cases/${line.civil_case_id}`;
  if (line.client_id) return `/clients/${line.client_id}`;
  return null;
}

export function CashDayPanel() {
  const [day, setDay] = useState(todayIsoDate);
  const [report, setReport] = useState<CashDayReport | null>(null);
  const [counted, setCounted] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (value: string) => {
    setLoading(true);
    setError(null);
    try {
      const data = await dashboardApi.cashDay(value);
      setReport(data);
      setCounted(data.counted_amount != null ? formatAmountInput(data.counted_amount) : "");
    } catch (err) {
      setReport(null);
      setError(err instanceof ApiRequestError ? err.message : "Не удалось загрузить сверку");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    void load(day);
  }, [day, load]);

  async function save() {
    const amount = counted.replace(/\s/g, "").replace(",", ".");
    if (!amount) return;
    setSaving(true);
    setError(null);
    try {
      const data = await dashboardApi.saveCashDay({ day, counted_amount: amount });
      setReport(data);
      setCounted(data.counted_amount != null ? formatAmountInput(data.counted_amount) : counted);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось записать сверку");
    } finally {
      setSaving(false);
    }
  }

  const system = report ? Number(report.system_total) : 0;
  const draft = parseAmount(counted);
  const difference = draft == null || !report ? null : Math.round((draft - system) * 100) / 100;
  const matched = difference === 0;

  return (
    <Panel
      id="dash-cash-day"
      title="Сверка за день"
      description="Платежи, которые система записала в кассу. Пересчитайте деньги за этот день и сравните с итогом."
      action={
        <Input
          type="date"
          aria-label="День сверки"
          value={day}
          onChange={(event) => setDay(event.target.value)}
          className="w-40"
        />
      }
    >
      {error ? <p className="alert-danger mb-3">{error}</p> : null}
      {loading && !report ? <p className="type-hint">Загрузка…</p> : null}
      {report ? (
        <div className="space-y-3">
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Кто</th>
                  <th>Откуда</th>
                  <th>Комментарий</th>
                  <th className="text-right">Сумма</th>
                </tr>
              </thead>
              <tbody>
                {report.lines.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="type-hint">
                      За {formatDate(report.day)} платежей в кассу нет.
                    </td>
                  </tr>
                ) : (
                  report.lines.map((line) => {
                    const href = lineHref(line);
                    const negative = Number(line.amount) < 0;
                    return (
                      <tr key={line.id}>
                        <td>
                          {href ? (
                            <Link href={href} className="font-medium text-foreground hover:text-brand-700">
                              {line.title}
                            </Link>
                          ) : (
                            line.title
                          )}
                        </td>
                        <td className="text-muted">{line.kind_label}</td>
                        <td className="text-muted">{line.comment || "—"}</td>
                        <td className={`text-right tabular-nums ${negative ? "text-status-danger-text" : ""}`}>
                          {formatMoney(line.amount)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[12rem]">
              <p className="type-hint">Приход по системе</p>
              <p className="text-lg font-semibold tabular-nums">{formatMoney(report.system_total)}</p>
            </div>
            <label className="min-w-[12rem]">
              <span className="type-hint">Пересчитали</span>
              <AmountInput
                aria-label="Пересчитанная сумма"
                value={counted}
                onValueChange={setCounted}
                placeholder="0"
              />
            </label>
            <Button type="button" onClick={() => void save()} disabled={saving || draft == null}>
              {saving ? "Запись…" : "Записать сверку"}
            </Button>
            {difference != null ? (
              <p className={`text-sm font-semibold ${matched ? "text-status-success-text" : "text-status-danger-text"}`}>
                {matched
                  ? "Суммы сходятся"
                  : difference > 0
                    ? `В пересчёте больше на ${formatMoney(difference)}`
                    : `В пересчёте меньше на ${formatMoney(Math.abs(difference))}`}
              </p>
            ) : null}
          </div>
          {report.checked_by_name ? (
            <p className="type-hint">Последняя сверка: {report.checked_by_name}</p>
          ) : null}
        </div>
      ) : null}
    </Panel>
  );
}
