"use client";

import { useState } from "react";

import { Button, LoadingState } from "@/components/ui";
import { questionnairesApi } from "@/lib/api-client";
import { LeadEffectivenessReport } from "./LeadEffectivenessReport";
import { LeadRefreshError, useLeadQuery } from "./useLeadPool";

function formatAvg(value: number | null): string {
  if (value == null) return "—";
  if (value < 1) return "< 1 мин";
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded} мин` : `${rounded.toFixed(1).replace(".", ",")} мин`;
}

export function PoolEffectiveness() {
  const [report, setReport] = useState(false);
  return (
    <section className="min-w-0 space-y-3 rounded-xl border border-border bg-surface p-3 shadow-soft sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">
          {report ? "Эффективность лидов" : "Эффективность менеджеров"}
        </h2>
        <Button size="sm" type="button" variant="secondary" onClick={() => setReport(!report)}>
          {report ? "К сводке раздачи" : "Отчёт по периодам и источникам"}
        </Button>
      </div>
      {report ? <LeadEffectivenessReport /> : <ManagerSummary />}
    </section>
  );
}

function ManagerSummary() {
  const query = useLeadQuery(questionnairesApi.poolStats, 30_000);
  const rows = query.data;
  return (
    <>
      <p className="mt-0.5 text-xs text-muted">
        В офисе — подтверждена явка при переводе на сбор. Договор — клиент уже на банкротстве.
      </p>
      <LeadRefreshError query={query} />
      {!rows ? (
        query.error ? null : <LoadingState />
      ) : rows.length === 0 ? (
        <p className="mt-3 text-sm text-muted">Менеджеров в раздаче пока нет.</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="data-table">
            <thead>
              <tr>
                <th>Менеджер</th>
                <th>Получил</th>
                <th>Принял</th>
                <th>Среднее</th>
                <th>Не успел</th>
                <th>В офисе</th>
                <th>Договор</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.manager_id}>
                  <td data-label="Менеджер" className="font-medium text-foreground">
                    {row.manager_name}
                  </td>
                  <td data-label="Получил" className="tabular-nums">
                    {row.received}
                  </td>
                  <td data-label="Принял" className="tabular-nums">
                    {row.accepted}
                  </td>
                  <td data-label="Среднее" className="whitespace-nowrap tabular-nums">
                    {formatAvg(row.avg_accept_minutes)}
                  </td>
                  <td data-label="Не успел" className="tabular-nums">
                    {row.missed}
                  </td>
                  <td data-label="В офисе" className="tabular-nums">
                    {row.office}
                  </td>
                  <td data-label="Договор" className="tabular-nums font-medium">
                    {row.contracts}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
