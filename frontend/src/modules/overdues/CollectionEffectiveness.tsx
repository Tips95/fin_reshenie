"use client";

import { useState } from "react";

import { Button, FormField, Input } from "@/components/ui";
import { ApiRequestError, overduesApi } from "@/lib/api-client";
import { formatMoney, todayIsoDate } from "@/lib/format";
import type { CollectionMetrics, CollectionReport } from "@/lib/types";

function Metrics({ label, row }: { label: string; row: CollectionMetrics }) {
  return (
    <tr>
      <td data-label="Ответственный">{label}</td>
      <td data-label="На начало">{formatMoney(row.opening_debt)}</td>
      <td data-label="Взыскано">{formatMoney(row.recovered_amount)}</td>
      <td data-label="Доля">{row.recovery_percent === null ? "—" : `${row.recovery_percent.replace(".", ",")}%`}</td>
      <td data-label="Добавилось">{formatMoney(row.added_debt)}</td>
      <td data-label="На конец">{formatMoney(row.closing_debt)}</td>
      <td data-label="Изменение">{Number(row.debt_change) > 0 ? "+" : ""}{formatMoney(row.debt_change)}</td>
    </tr>
  );
}

export function CollectionEffectiveness() {
  const today = todayIsoDate();
  const [start, setStart] = useState(`${today.slice(0, 7)}-01`);
  const [end, setEnd] = useState(today);
  const [report, setReport] = useState<CollectionReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function load() {
    setLoading(true);
    setReport(null);
    setError("");
    try {
      setReport(await overduesApi.effectiveness(start, end));
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось получить отчёт");
    } finally {
      setLoading(false);
    }
  }

  return (
    <details className="rounded-lg border border-border bg-surface p-3">
      <summary className="cursor-pointer text-sm font-semibold">Эффективность взыскания</summary>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <FormField label="С">
          <Input type="date" value={start} disabled={loading} max={end || today}
            onChange={(e) => { setStart(e.target.value); setReport(null); }} />
        </FormField>
        <FormField label="По включительно">
          <Input type="date" value={end} disabled={loading} min={start} max={today}
            onChange={(e) => { setEnd(e.target.value); setReport(null); }} />
        </FormField>
        <Button onClick={() => void load()} disabled={loading || !start || !end || start > end || end > today}>
          {loading ? "Считаем…" : "Рассчитать"}
        </Button>
      </div>
      <p className="my-2 text-xs text-muted">
        По всем доступным клиентам, без фильтров очереди. Взыскано — погашенная часть долга на начало
        периода за вычетом возвратов. Доля считается от начального долга. Добавилось — новые и
        восстановленные долги. Ответственный — текущий менеджер договора.
      </p>
      {error && <p className="alert-danger">{error}</p>}
      {report && report.excluded_clients > 0 && (
        <p className="mb-2 text-sm text-status-danger-text">
          Вне расчёта: {report.excluded_clients} клиент(ов). Менялся график или не удалось сверить историю платежей.
        </p>
      )}
      {report && !report.totals && <p className="text-sm">Недостаточно данных для расчёта.</p>}
      {report?.totals && (
        <div className="overflow-x-auto">
          <table className="data-table table-cards tabular-nums">
            <thead>
              <tr>
                <th>Ответственный</th><th>На начало</th><th>Взыскано</th><th>Доля</th>
                <th>Добавилось</th><th>На конец</th><th>Изменение</th>
              </tr>
            </thead>
            <tbody>
              <Metrics label="Итого" row={report.totals} />
              {report.by_manager.map((row) => (
                <Metrics key={row.manager_id ?? "none"} label={row.manager_name ?? "Без ответственного"} row={row} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}
