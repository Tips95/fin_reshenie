"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLeadQuery } from "@/modules/questionnaires/useLeadPool";

import { LineIcon, type IconName } from "@/components/LineIcon";
import { apiFetch } from "@/lib/api-client";
import { formatMonthLabel, formatPayout, todayIsoDate } from "@/lib/format";
import type { DashboardSummary } from "@/lib/types";

type Overview = {
  month: string;
  previous_month: string;
  daily: string[];
  previous: string[];
  previous_contracts: number;
  leads: number;
  booked: number;
  arrived: number;
  signed: number;
  pending: number;
  missed: number;
  late_tasks: number;
  visits: { id: string; name: string; manager: string | null; confirmed: boolean; arrived: boolean }[];
};

function sum(values: string[]) {
  return values.reduce((cents, value) => cents + Math.round(Number(value) * 100), 0) / 100;
}

function MetricCard({ label, icon, value, hint, previous, money = true, danger = false }: {
  label: string; icon: IconName; value: number; hint: string;
  previous?: number; money?: boolean; danger?: boolean;
}) {
  const change = previous && previous > 0 ? Math.round((value / previous - 1) * 1000) / 10 : null;
  return (
    <div className="min-w-0 rounded-xl border border-border bg-surface p-3 shadow-soft xl:p-5">
      <div className="flex flex-wrap items-center justify-between gap-1 text-xs font-medium sm:text-sm">
        <span className="flex items-center gap-2">
          <LineIcon name={icon} className={danger ? "h-5 w-5 text-status-danger-solid" : "h-5 w-5 text-muted"} />
          {label}
        </span>
        {change !== null && change !== 0 && (
          <span className={change > 0 ? "text-status-success-text" : "text-status-danger-text"}
            title="Сравнение с предыдущим календарным месяцем">
            {change > 0 ? "↗ +" : "↘ "}{change.toLocaleString("ru-RU")}%
          </span>
        )}
      </div>
      <p className="mt-3 break-words text-[clamp(1rem,2vw,2rem)] font-bold leading-tight tracking-tight tabular-nums">
        {money ? formatPayout(value) : value}
      </p>
      <p className="mt-1.5 text-xs text-muted">{hint}</p>
    </div>
  );
}

function ReceiptChart({ data }: { data: Overview }) {
  const [hover, setHover] = useState<number | null>(null);
  const today = todayIsoDate();
  const selected = data.month === today.slice(0, 7)
    ? data.daily.slice(0, Number(today.slice(8))) : data.daily;
  const daily = selected.map(Number);
  const previous = data.previous.map(Number);
  const days = Math.max(data.daily.length, previous.length);
  const low = Math.min(0, ...daily, ...previous);
  const high = Math.max(0, ...daily, ...previous);
  const rawStep = Math.max(1, (high - low) / 4);
  const unit = 10 ** Math.floor(Math.log10(rawStep));
  const step = Math.ceil(rawStep / unit) * unit;
  const min = Math.floor(low / step) * step;
  const max = Math.max(min + step, Math.ceil(high / step) * step);
  const ticks = Array.from({ length: Math.round((max - min) / step) + 1 }, (_, i) => max - i * step);
  const x = (i: number) => i * 600 / (days - 1);
  const y = (n: number) => (max - n) * 180 / (max - min);
  const path = (values: number[]) => values.map((v, i) => `${i ? "L" : "M"}${x(i)},${y(v)}`).join(" ");
  const day = hover ?? daily.length - 1;
  const tickFormat = new Intl.NumberFormat("ru-RU", { notation: "compact", maximumFractionDigits: 1 });

  return (
    <section className="min-w-0 rounded-xl bg-gradient-to-br from-[#102e59] to-[#091a34] p-4 text-white shadow-card sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold">Поступления</h2>
        <div className="flex flex-wrap gap-4 text-xs text-blue-100">
          <span className="flex items-center gap-2"><i className="h-0.5 w-5 bg-sky-400" />{formatMonthLabel(data.month)}</span>
          <span className="flex items-center gap-2"><i className="w-5 border-t-2 border-dashed border-blue-200" />{formatMonthLabel(data.previous_month)}</span>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-3 text-xs tabular-nums">
        <span className="text-blue-200">{day + 1} число</span>
        <span className="font-semibold text-sky-300">{daily[day] == null ? "—" : formatPayout(daily[day])}</span>
        <span className="text-blue-100">Ранее · {previous[day] == null ? "—" : formatPayout(previous[day])}</span>
      </div>
      <div className="relative mb-6 ml-16 mr-2 mt-5 h-40 focus-within:ring-2 focus-within:ring-sky-300 sm:h-48">
        {ticks.map(t => (
          <div key={t} className="absolute w-full border-t border-white/15" style={{ top: `${y(t) / 1.8}%` }}>
            <span className="absolute right-full top-0 mr-2 -translate-y-1/2 whitespace-nowrap text-[10px] text-blue-100">
              {tickFormat.format(t)} ₽
            </span>
          </div>
        ))}
        {[0, 5, 10, 15, 20, 25, days - 1].map(i => (
          <span key={i} className="absolute top-full mt-2 -translate-x-1/2 text-[11px] text-blue-100" style={{ left: `${x(i) / 6}%` }}>{i + 1}</span>
        ))}
        <svg viewBox="0 0 600 180" preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible" aria-hidden="true">
          <defs>
            <linearGradient id="daily-receipts" x1="0" x2="0" y1="0" y2="1">
              <stop stopColor="#1982ff" stopOpacity=".72" />
              <stop offset="1" stopColor="#155dfc" stopOpacity=".03" />
            </linearGradient>
          </defs>
          <path d={`${path(daily)} L${x(daily.length - 1)},${y(0)} L0,${y(0)} Z`} fill="url(#daily-receipts)" />
          <path d={path(previous)} stroke="#bdcfee" strokeDasharray="3 5" strokeWidth="1.8" fill="none" vectorEffect="non-scaling-stroke" />
          <path d={path(daily)} stroke="#42caff" strokeWidth="2.5" strokeLinejoin="round" fill="none" vectorEffect="non-scaling-stroke" />
        </svg>
        <div className="absolute inset-y-0 border-l border-white/35" style={{ left: `${x(day) / 6}%` }}>
          {daily[day] != null && <span className="absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-sky-500" style={{ top: `${y(daily[day]) / 1.8}%` }} />}
        </div>
        <input aria-label="День месяца для сравнения поступлений" type="range" min={1} max={days} value={day + 1}
          aria-valuetext={`${day + 1} число, ${daily[day] == null ? "нет данных" : formatPayout(daily[day])}`}
          className="absolute inset-0 h-full w-full cursor-crosshair opacity-0"
          onChange={e => setHover(Number(e.target.value) - 1)}
          onPointerMove={e => {
            const box = e.currentTarget.getBoundingClientRect();
            setHover(Math.max(0, Math.min(days - 1, Math.round((e.clientX - box.left) / box.width * (days - 1)))));
          }}
          onPointerLeave={() => setHover(null)} />
      </div>
    </section>
  );
}

function SalesFunnel({ data }: { data: Overview }) {
  const steps = [
    ["Заявки", data.leads, "#144cbf"], ["Записаны", data.booked, "#2371f5"],
    ["Пришли", data.arrived, "#559bff"], ["Договоры", data.signed, "#93c5fd"],
  ] as const;
  return (
    <section className="flex flex-col rounded-xl border border-border bg-surface p-4 shadow-soft sm:p-5">
      <Link className="flex items-center justify-between text-lg font-bold hover:text-brand-700" href="/questionnaires/stats">
        Воронка продаж <LineIcon name="arrow" className="h-4 w-4 text-muted" />
      </Link>
      <p className="mt-1 text-xs text-muted">Заявки выбранного месяца · договоры после визита</p>
      <div className="mt-4 grid flex-1 grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-3 text-sm">
        {steps.map(([label, count, color]) => (
          <div className="contents" key={label}>
            <span>{label}</span>
            <span className="h-6 rounded bg-surface-muted">
              <span className="block h-full rounded" style={{ background: color, width: `${data.leads ? count / data.leads * 100 : 0}%` }} />
            </span>
            <strong className="text-right tabular-nums">{count}</strong>
          </div>
        ))}
      </div>
    </section>
  );
}

function Today({ data, tasks }: { data: Overview; tasks: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const items: [IconName, string, number, string][] = [
    ["inbox", "Не приняты менеджерами", data.pending, "/leads"],
    ["calendar", "Не пришли на приём", data.missed, "/questionnaires?view=desk&tab=missed"],
  ];
  if (tasks) items.push(["check", "Просроченные задачи", data.late_tasks, "/tasks"]);
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <section className="min-w-0 rounded-xl border border-border bg-surface px-4 py-3 shadow-soft sm:px-5">
        <div className="flex items-center justify-between gap-2 pb-3 pt-1">
          <h2 className="text-lg font-bold">Приёмы сегодня · {data.visits.length}</h2>
          <Link href="/questionnaires?view=desk&tab=today" className="link-brand text-xs">Ожидаем · {data.visits.filter(row => !row.arrived).length}</Link>
        </div>
        {!data.visits.length && <p className="border-t border-border py-5 text-sm text-muted">На сегодня записей нет</p>}
        {data.visits.slice(0, expanded ? undefined : 3).map(visit => (
          <Link key={visit.id} href={`/questionnaires/${visit.id}`}
            className="flex items-center gap-3 border-t border-border py-2.5 text-sm hover:text-brand-700">
            <LineIcon name="calendar" className="h-5 w-5 text-brand-600" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-semibold">{visit.name}</p>
              <p className="truncate text-xs text-muted">{visit.manager || "Менеджер не назначен"}</p>
            </div>
            <span className={`rounded-md px-2 py-1 text-xs font-medium ${visit.arrived ? "bg-status-success-bg text-status-success-text"
              : visit.confirmed ? "bg-brand-50 text-brand-700" : "bg-status-warning-bg text-status-warning-text"}`}>
              {visit.arrived ? "Визит состоялся" : visit.confirmed ? "Подтверждено" : "Подтвердить"}
            </span>
          </Link>
        ))}
        {data.visits.length > 3 && <button type="button" className="link-brand text-xs" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Свернуть" : "Все записи"}
        </button>}
      </section>
      <section className="rounded-xl border border-border bg-surface px-4 py-3 shadow-soft sm:px-5">
        <h2 className="pb-3 pt-1 text-lg font-bold">Требуют внимания</h2>
        {items.map(([icon, text, count, href]) => (
          <Link key={href} href={href} className="flex min-h-[57px] items-center gap-3 border-t border-border py-3 text-sm hover:text-brand-700">
            <LineIcon name={icon} className={`h-5 w-5 ${count ? "text-status-danger-solid" : "text-muted"}`} />
            <span className="flex-1">{text}</span>
            <strong className="tabular-nums">{count}</strong>
            <LineIcon name="arrow" className="h-4 w-4 text-muted" />
          </Link>
        ))}
      </section>
    </div>
  );
}

export function OwnerOverview({ summary, tasks, onReceiptsMismatch }: {
  summary: DashboardSummary;
  tasks: boolean;
  onReceiptsMismatch: () => void;
}) {
  const month = summary.period_month;
  const load = useCallback(() => apiFetch<Overview>(
    `/dashboard/overview?month=${encodeURIComponent(month)}`,
  ), [month]);
  const { data, error, refresh } = useLeadQuery(load, 60000);
  const view = data?.month === month ? data : null;
  const receipts = Number(summary.cash_in_this_month);
  const lastView = useRef<Overview | null>(null);
  useEffect(() => {
    if (!view) return;
    // График обновляется раз в минуту, в том числе после оплат с другого устройства.
    // При расхождении перечитываем тот из двух отчётов, который пришёл раньше.
    const newGraph = view !== lastView.current;
    lastView.current = view;
    if (sum(view.daily) === receipts) return;
    if (newGraph) onReceiptsMismatch();
    else refresh();
  }, [view, receipts, onReceiptsMismatch, refresh]);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <MetricCard label="Поступления" icon="wallet" value={receipts}
          previous={view ? sum(view.previous) : undefined} hint="С учётом возвратов" />
        <MetricCard label="Прибыль" icon="trend" value={Number(summary.net_profit_this_month)} hint="По банкротству" />
        <MetricCard label="Договоры" icon="file" value={summary.contracts_signed_this_month}
          previous={view?.previous_contracts} money={false} hint="По банкротству" />
        <Link href="/overdues" className="grid">
          <MetricCard label="Просрочка" icon="alert" danger value={Number(summary.overdue_amount)}
            hint={`На сегодня · клиентов ${summary.clients_overdue}`} />
        </Link>
      </div>
      {error ? (
        <p className="alert-danger">Не удалось загрузить график и события.{" "}
          <button type="button" className="underline" onClick={refresh}>Повторить</button>
        </p>
      ) : view ? (
        <>
          <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.8fr)_minmax(300px,1fr)]">
            <ReceiptChart key={month} data={view} />
            <SalesFunnel data={view} />
          </div>
          <Today data={view} tasks={tasks} />
        </>
      ) : <div role="status" className="rounded-xl bg-surface p-5 text-sm text-muted">Загрузка графика и событий…</div>}
    </div>
  );
}
