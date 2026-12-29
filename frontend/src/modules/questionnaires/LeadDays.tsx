"use client";

import { useMemo } from "react";
import { Button, Input, Select } from "@/components/ui";
import { addDaysIsoDate, formatDate } from "@/lib/format";
import { countLead, emptyLeadFilters, leadDay, matchesLead, zeroCounts, type DayCounts, type LeadFilters } from "@/lib/lead-days";
import type { QuestionnaireBrief } from "@/lib/types";

function DayTotals({ counts }: { counts: DayCounts }) {
  return (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-medium tabular-nums">
      <span>Поступило лидов <b>{counts.total}</b></span>
      <span className="text-status-success-text">Обработано <b>{counts.accepted}</b></span>
      <span className={counts.waiting ? "text-status-warning-text" : "text-muted"}>Не обработано <b>{counts.waiting}</b></span>
      {counts.manual > 0 && <span className="text-muted">Отдельно анкет <b>{counts.manual}</b></span>}
    </span>
  );
}

export function LeadDayRow({ day, today, counts, columns }: {
  day: string; today: string; counts: DayCounts; columns: number;
}) {
  return (
    <tr className="lead-day">
      <th colSpan={columns} scope="rowgroup">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-left">
          <span className="text-sm">{day === today ? "Сегодня · " : day === addDaysIsoDate(-1, today) ? "Вчера · " : ""}{formatDate(day)}</span>
          <DayTotals counts={counts} />
        </div>
      </th>
    </tr>
  );
}

export function LeadDayFilters({
  leads, today, value, onChange, fixedDay, showManager, ready, pool,
}: {
  leads: QuestionnaireBrief[];
  today: string;
  value: LeadFilters;
  onChange: (value: LeadFilters) => void;
  fixedDay?: string;
  showManager?: boolean;
  ready: boolean;
  pool?: boolean;
}) {
  const summaryDay = fixedDay || today;
  const { sources, managers, counts } = useMemo(() => {
    const names = new Map<string, string>();
    const origins = new Set<string>();
    const counts = { ...zeroCounts };
    const scope = { ...emptyLeadFilters, manager: value.manager, source: value.source };
    for (const lead of leads) {
      origins.add(lead.lead_source?.trim() || "Без источника");
      names.set(lead.assigned_manager_id || "none", lead.assigned_manager_name || "Без менеджера");
      if (matchesLead(lead, scope) && leadDay(lead) === summaryDay) {
        countLead(counts, lead);
      }
    }
    return {
      sources: Array.from(origins).sort((a, b) => a.localeCompare(b, "ru")),
      managers: Array.from(names).sort((a, b) => a[1].localeCompare(b[1], "ru")),
      counts,
    };
  }, [leads, summaryDay, value.manager, value.source]);

  const patch = (change: Partial<LeadFilters>) => onChange({ ...value, ...change });
  const yesterday = addDaysIsoDate(-1, today);
  return (
    <section aria-label="Лиды по дням" className="space-y-2 rounded-xl border border-border bg-surface p-3 shadow-soft">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
        <strong className="text-sm">{summaryDay === today ? "Сегодня · " : ""}{formatDate(summaryDay)} МСК</strong>
        {ready ? <DayTotals counts={counts} /> : <span className="type-hint">Нет полной сводки</span>}
      </div>
      <p className="type-hint">
        По дате поступления{pool ? ", включая архив" : ""}. Лид обработан, когда менеджер принял его в работу.
        {!pool && " Анкеты вне очереди считаются отдельно."}
        {" Итоги в таблице учитывают выбранные фильтры."}
      </p>
      {!fixedDay && (
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            ["Все дни", "", ""], ["Сегодня", today, today], ["Вчера", yesterday, yesterday],
            ["7 дней", addDaysIsoDate(-6, today), today],
          ].map(([label, from, to]) => {
            const active = value.from === from && value.to === to;
            return (
              <Button key={label} type="button" size="sm" variant={active ? "primary" : "secondary"}
                aria-pressed={active} onClick={() => patch({ from, to })}>{label}</Button>
            );
          })}
          <div className="flex w-full min-w-0 items-center gap-2 sm:ml-auto sm:w-auto">
            <span className="text-xs text-muted">С</span>
            <Input type="date" aria-label="Поступили с" className="min-w-0 flex-1 sm:w-36" value={value.from}
              max={value.to || today} onChange={event => patch({ from: event.target.value })} />
            <span className="text-xs text-muted">по</span>
            <Input type="date" aria-label="Поступили по" className="min-w-0 flex-1 sm:w-36" value={value.to}
              min={value.from} max={today} onChange={event => patch({ to: event.target.value })} />
          </div>
        </div>
      )}
      {value.from && value.to && value.from > value.to && <p className="text-xs text-danger">Начало периода позже его окончания.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Select className="sm:max-w-52" aria-label="Обработка лида" value={value.processing}
          onChange={event => patch({ processing: event.target.value as LeadFilters["processing"] })}>
          <option value="">Любая обработка</option>
          <option value="accepted">Обработаны</option>
          <option value="waiting">Не обработаны</option>
          {!pool && <option value="manual">Анкеты вне очереди</option>}
        </Select>
        <Select className="sm:max-w-52" aria-label="Источник лида" value={value.source}
          onChange={event => patch({ source: event.target.value })}>
          <option value="">Все источники</option>
          {value.source && !sources.includes(value.source) && <option>{value.source}</option>}
          {sources.map(source => <option key={source}>{source}</option>)}
        </Select>
        {showManager && (
          <Select className="sm:max-w-52" aria-label="Ответственный менеджер" value={value.manager}
            onChange={event => patch({ manager: event.target.value })}>
            <option value="">Все менеджеры</option>
            {value.manager && !managers.some(([id]) => id === value.manager) && <option value={value.manager}>Выбранный менеджер</option>}
            {managers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </Select>
        )}
        {Object.values(value).some(Boolean) && (
          <Button type="button" size="sm" variant="ghost" onClick={() => onChange(emptyLeadFilters)}>Сбросить фильтры</Button>
        )}
      </div>
    </section>
  );
}
