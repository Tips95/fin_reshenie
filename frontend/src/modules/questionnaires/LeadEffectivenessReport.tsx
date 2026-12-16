"use client";

import { useCallback, useRef, useState } from "react";

import { Button, EmptyState, FormField, Input, LoadingState, Select } from "@/components/ui";
import { questionnairesApi } from "@/lib/api-client";
import { addDaysIsoDate, formatDate, formatMoney, todayIsoDate } from "@/lib/format";
import type { LeadReportMetrics } from "@/lib/types";
import { LeadRefreshError, useLeadQuery } from "./useLeadPool";

function percentage(value: number | null) {
  return value === null ? "—" : `${value.toLocaleString("ru-RU")} %`;
}

function minutes(value: number | null) {
  if (value === null) return "—";
  return value < 1 ? "< 1 мин" : `${value.toLocaleString("ru-RU")} мин`;
}

const METRICS: [string, (row: LeadReportMetrics) => string | number][] = [
  ["Обращения", (row) => row.leads],
  ["Назначения", (row) => row.assignments],
  ["Принято за 20 мин", (row) => row.accepted_in_time],
  ["С попыткой", (row) => row.attempted],
  ["Звонок за 20 мин", (row) => row.attempted_within_20m],
  ["До звонка", (row) => minutes(row.avg_first_call_minutes)],
  ["Дозвоны", (row) => row.answered],
  ["Недозвоны", (row) => row.missed_calls],
  ["Назначен визит", (row) => row.appointments],
  ["Визиты", (row) => row.visits],
  ["На сбор", (row) => row.collections],
  ["Отказы и потери", (row) => row.lost],
  ["Договоры", (row) => row.contracts],
  ["В договор", (row) => percentage(row.contract_conversion_pct)],
  ["Первые оплаты", (row) => row.first_payments],
  ["В оплату", (row) => percentage(row.payment_conversion_pct)],
  ["Получено", (row) => formatMoney(row.net_revenue)],
];

function Breakdown({
  title,
  rows,
}: {
  title: string;
  rows: { id: string; name: string; metrics: LeadReportMetrics }[];
}) {
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="data-table text-right tabular-nums">
        <thead>
          <tr>
            <th className="sticky left-0 bg-surface-muted">{title}</th>
            {METRICS.map(([label]) => <th key={label} className="text-right">{label}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ id, name, metrics }) => (
            <tr key={id}>
              <td className="sticky left-0 min-w-[110px] max-w-[150px] break-words bg-surface text-left font-medium">
                {name}
              </td>
              {METRICS.map(([label, value]) => (
                <td key={label} data-label={label} className="whitespace-nowrap">{value(metrics)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function LeadEffectivenessReport() {
  const [draft, setDraft] = useState(() => ({
    date_from: addDaysIsoDate(-29),
    date_to: todayIsoDate(),
    source: "all",
  }));
  const applied = useRef(draft);
  const load = useCallback(() => {
    const { date_from, date_to, source } = applied.current;
    return questionnairesApi.leadReport({
      date_from,
      date_to,
      ...(source === "all" ? {} : { source: source.slice(1) }),
    });
  }, []);
  const query = useLeadQuery(load);
  const report = query.data;
  const sources = new Set(report?.available_sources);
  if (draft.source.startsWith(":") && draft.source.length > 1) sources.add(draft.source.slice(1));

  return (
    <>
      <form
        className="grid grid-cols-2 items-end gap-2 lg:grid-cols-[160px_160px_minmax(0,1fr)_auto]"
        onSubmit={(event) => {
          event.preventDefault();
          applied.current = draft;
          query.refresh();
        }}
      >
        <FormField label="Созданы с">
          <Input
            type="date"
            required
            value={draft.date_from}
            max={draft.date_to}
            onChange={(e) => setDraft({ ...draft, date_from: e.target.value })}
          />
        </FormField>
        <FormField label="По включительно">
          <Input
            type="date"
            required
            value={draft.date_to}
            min={draft.date_from}
            onChange={(e) => setDraft({ ...draft, date_to: e.target.value })}
          />
        </FormField>
        <FormField label="Источник">
          <Select value={draft.source} onChange={(e) => setDraft({ ...draft, source: e.target.value })}>
            <option value="all">Все источники</option>
            <option value=":">Без источника</option>
            {Array.from(sources).map((source) => (
              <option key={source} value={`:${source}`}>{source}</option>
            ))}
          </Select>
        </FormField>
        <Button type="submit">Показать</Button>
      </form>
      <LeadRefreshError query={query} />
      {!report ? (
        query.error ? null : <LoadingState />
      ) : (
        <>
          <p className="text-sm font-medium">
            {formatDate(report.date_from)} — {formatDate(report.date_to)} ·{" "}
            {report.source === null ? "Все источники" : report.source || "Без источника"}
          </p>
          {report.totals.leads === 0 ? (
            <EmptyState>За этот период обращений не было.</EmptyState>
          ) : (
            <>
              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-6">
                {METRICS.map(([label, value]) => (
                  <div key={label} className="rounded-lg bg-surface-muted px-3 py-2">
                    <dt className="text-xs text-muted">{label}</dt>
                    <dd className="font-semibold tabular-nums">{value(report.totals)}</dd>
                  </div>
                ))}
              </dl>
              <p className="text-xs text-muted">
                Каждое обращение считается один раз, включая закрытые лиды. Период — по дате создания (МСК),
                результаты — на сегодня. До звонка — среднее время до первой попытки. Конверсии — от всех
                обращений. Договоры включают банкротство и гражданские дела, деньги — за вычетом возвратов.
              </p>
              {report.totals.lost > 0 && (
                <details>
                  <summary className="cursor-pointer text-sm font-medium">Причины отказов и потерь · {report.totals.lost}</summary>
                  {Object.entries(report.loss_reasons).map(([reason, count]) => (
                    <p className="break-words py-1 text-xs" key={reason}>{count} · {reason}</p>
                  ))}
                </details>
              )}
              <Breakdown
                title="Источник"
                rows={report.by_source.map((row) => ({
                  id: row.source ?? "", name: row.source || "Без источника", metrics: row,
                }))}
              />
              <p className="text-xs text-muted">
                При передаче лид учитывается у каждого менеджера один раз. Время считается с его первого назначения,
                звонки — только его собственные. Визит, договор и деньги относятся к последнему ответственному.
              </p>
              <Breakdown
                title="Менеджер"
                rows={report.by_manager.map((row) => ({
                  id: row.manager_id ?? "", name: row.manager_name, metrics: row,
                }))}
              />
            </>
          )}
        </>
      )}
    </>
  );
}
