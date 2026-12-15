"use client";

import { useEffect, useState } from "react";

import { questionnairesApi } from "@/lib/api-client";
import type { PoolManagerStat } from "@/lib/types";

function formatAvg(value: number | null): string {
  if (value == null) return "—";
  if (value < 1) return "< 1 мин";
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded} мин` : `${rounded.toFixed(1).replace(".", ",")} мин`;
}

export function PoolEffectiveness() {
  const [rows, setRows] = useState<PoolManagerStat[] | null>(null);

  useEffect(() => {
    let alive = true;
    async function load() {
      try {
        const stats = await questionnairesApi.poolStats();
        if (alive) setRows(stats);
      } catch {
        if (alive) setRows([]);
      }
    }
    void load();
    const poll = window.setInterval(() => void load(), 30000);
    return () => {
      alive = false;
      window.clearInterval(poll);
    };
  }, []);

  if (rows === null) return null;
  return (
    <section className="rounded-xl border border-border bg-surface p-3 shadow-soft sm:p-4">
      <h2 className="text-sm font-semibold text-foreground">Эффективность менеджеров</h2>
      <p className="mt-0.5 text-xs text-muted">
        В офисе — лид переведён на сбор. Договор — клиент уже на банкротстве.
      </p>
      {rows.length === 0 ? (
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
    </section>
  );
}
