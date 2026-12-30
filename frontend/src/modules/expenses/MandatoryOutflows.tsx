"use client";

import { useState } from "react";
import Link from "next/link";

import { Badge, EmptyState, Metric, MetricStrip } from "@/components/ui";
import { cn } from "@/lib/cn";
import { formatDate, formatMonthLabel, formatPayout, formatShortName, pluralRu } from "@/lib/format";
import { groupOutflowDays } from "@/lib/mandatory-outflows";
import type { MandatoryOutflowItem, MandatoryOutflowsOverview } from "@/lib/types";

const views = [
  ["days", "По дням"],
  ["payments", "Все выплаты"],
  ["months", "По месяцам"],
] as const;

const dayLabel = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric", month: "long", timeZone: "UTC",
});

function PaymentRows({ items, showDate = false }: { items: MandatoryOutflowItem[]; showDate?: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="data-table table-cards text-xs">
        <thead>
          <tr>
            {showDate && <th>Дата</th>}
            <th>Клиент</th>
            <th>Статья</th>
            <th className="text-right">Сумма</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => (
            <tr key={index}>
              {showDate && <td data-label="Дата" className="tabular text-muted">{formatDate(item.payment_date)}</td>}
              <td data-label="Клиент">
                <Link href={"/clients/" + item.client_id} className="link-brand">
                  {formatShortName(item.client_name)}
                </Link>
              </td>
              <td data-label="Статья">
                <Badge tone={item.payment_type === "deposit" ? "warning" : "default"}>
                  {item.payment_type === "deposit" ? "Депозит" : "Фин. управление"}
                </Badge>
              </td>
              <td data-label="Сумма" className="tabular text-right font-medium">{formatPayout(item.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DailyOutflows({ items }: { items: MandatoryOutflowItem[] }) {
  const days = groupOutflowDays(items);
  const columns = "items-center gap-x-3 px-3 sm:grid-cols-[1.2fr_1fr_1fr_1fr]";
  return (
    <div className="space-y-2">
      <p className="type-hint">Нажмите на дату, чтобы увидеть клиентов и каждую выплату за день.</p>
      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
        <div className={cn(columns, "hidden bg-surface-muted py-2 text-right text-xs text-muted sm:grid")}>
          <span className="text-left">Дата выплаты</span>
          <span>Депозит</span>
          <span>Фин. управление</span>
          <span>Итого за день</span>
        </div>
        {days.map(day => (
          <details key={day.date} className="group">
            <summary className={cn(columns,
              "grid cursor-pointer list-none grid-cols-2 gap-y-2 py-3 text-right text-sm hover:bg-surface-muted group-open:bg-surface-muted [&::-webkit-details-marker]:hidden")}>
              <span className="flex items-center gap-2 text-left">
                <span aria-hidden className="text-xs text-muted transition-transform group-open:rotate-90">▶</span>
                <span>
                  <time className="font-semibold" dateTime={day.date}>{dayLabel.format(new Date(day.date))}</time>
                  <span className="type-hint block">{pluralRu(day.items.length, ["выплата", "выплаты", "выплат"])}</span>
                </span>
              </span>
              <span className="tabular text-left sm:text-right">
                <span className="type-hint block sm:hidden">Депозит</span>
                {formatPayout(day.deposit)}
              </span>
              <span className="tabular">
                <span className="type-hint block sm:hidden">Фин. управление</span>
                {formatPayout(day.financial_management)}
              </span>
              <span className="tabular col-start-2 row-start-1 font-semibold sm:col-auto sm:row-auto">
                <span className="type-hint block sm:hidden">Итого за день</span>
                {formatPayout(day.total)}
              </span>
            </summary>
            <PaymentRows items={day.items} />
          </details>
        ))}
      </div>
    </div>
  );
}

function MonthlyOutflows({ data, onCurrentMonth }: { data: MandatoryOutflowsOverview; onCurrentMonth: () => void }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="data-table table-cards text-xs">
        <thead>
          <tr>
            <th>Месяц</th>
            <th className="text-right">Депозит</th>
            <th className="text-right">Фин. управление</th>
            <th className="text-right">Итого</th>
          </tr>
        </thead>
        <tbody>
          {data.history.slice().reverse().map(row => (
            <tr key={row.month} className={cn(row.month === data.month && "bg-surface-muted font-semibold")}>
              <td data-label="Месяц" className="first-letter:uppercase">
                {row.month === data.month ? (
                  <button type="button" className="link-brand" onClick={onCurrentMonth}>
                    {formatMonthLabel(row.month)}
                  </button>
                ) : (
                  <Link href={"/expenses?month=" + row.month + "&section=deposit-fin"} className="link-brand">
                    {formatMonthLabel(row.month)}
                  </Link>
                )}
              </td>
              <td data-label="Депозит" className="tabular text-right">{formatPayout(row.deposit)}</td>
              <td data-label="Фин. управление" className="tabular text-right">{formatPayout(row.financial_management)}</td>
              <td data-label="Итого" className="tabular text-right font-semibold">{formatPayout(row.total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MandatoryOutflows({ data }: { data: MandatoryOutflowsOverview }) {
  const [view, setView] = useState<(typeof views)[number][0]>("days");
  return (
    <>
      <MetricStrip columns={3}>
        <Metric label="Депозит" value={formatPayout(data.deposit)} tone="warning" />
        <Metric label="Фин. управление" value={formatPayout(data.financial_management)} tone="warning" />
        <Metric label="Всего за месяц" value={formatPayout(data.total)} />
      </MetricStrip>
      <div role="group" aria-label="Группировка выплат" className="flex flex-wrap gap-1">
        {views.map(([id, title]) => (
          <button type="button" key={id} aria-pressed={view === id}
            className={view === id ? "tab-pill-active" : "tab-pill-inactive"}
            onClick={() => setView(id)}>
            {title}
          </button>
        ))}
      </div>
      {view === "months" ? (
        <MonthlyOutflows data={data} onCurrentMonth={() => setView("days")} />
      ) : !data.items.length ? (
        <EmptyState>За этот месяц выплат на депозит и фин. управление нет</EmptyState>
      ) : view === "days" ? (
        <DailyOutflows items={data.items} />
      ) : (
        <PaymentRows items={data.items} showDate />
      )}
    </>
  );
}
