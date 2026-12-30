"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import { Button, EmptyState, Input, LoadingState, Pagination, Panel } from "@/components/ui";
import { RefreshError, usePollingQuery } from "@/components/usePollingQuery";
import { apiFetch } from "@/lib/api-client";
import { formatDate, formatMonthLabel, formatPayout } from "@/lib/format";

type Row = {
  id: string;
  source: string;
  employee: string;
  employee_id: string | null;
  author: string | null;
  date: string | null;
  label: string;
  amount: string;
};
const pageSize = 25;

export function PayoutHistory({ month }: { month: string }) {
  const load = useCallback(() => apiFetch<Row[]>("/finance-plan/payouts/history?month=" + month), [month]);
  const query = usePollingQuery(load, "payroll-changed", 0);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  if (!query.data) return query.error ? <RefreshError query={query} /> : <LoadingState text="Загрузка выдач…" />;
  const rows = query.data.filter(r => [r.employee, r.label, r.author].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  const total = rows.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0);
  const pages = Math.ceil(rows.length / pageSize);
  const current = Math.max(1, Math.min(page, pages));
  return (
    <Panel title={"История выплат · " + formatMonthLabel(month)}
      description="Действующие отметки за месяц начисления. Для колл-центра показана общая сумма и последняя отметка. Исправления и отмены сохраняются в журнале."
      action={<Button size="sm" variant="secondary" onClick={query.refresh}>Обновить</Button>}>
      <RefreshError query={query} />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="w-full sm:w-80"><Input type="search" value={search} placeholder="Сотрудник, назначение или автор"
          aria-label="Поиск по выдачам" onChange={event => { setSearch(event.target.value); setPage(1); }} /></div>
        <span className="text-sm">Выдано по списку <strong className="tabular-nums">{formatPayout(total / 100)}</strong></span>
      </div>
      {rows.length ? <>
        <table className="data-table table-cards text-sm">
          <thead><tr><th>Дата выдачи</th><th>Получатель</th><th>За что</th><th>Сумма</th><th>Отметил</th></tr></thead>
          <tbody>{rows.slice((current - 1) * pageSize, current * pageSize).map(row =>
            <tr key={row.id}>
              <td data-label="Дата выдачи">{row.date ? formatDate(row.date) : "Нет даты"}</td>
              <td data-label="Получатель" className="font-medium">{row.employee}</td>
              <td data-label="За что">{row.label}</td>
              <td data-label="Сумма" className="whitespace-nowrap tabular-nums font-semibold">{formatPayout(row.amount)}</td>
              <td data-label="Отметил">{row.author ?? "Нет данных"}</td>
            </tr>)}</tbody>
        </table>
        {pages > 1 && <Pagination page={current} pageSize={pageSize} total={rows.length} totalPages={pages} onPageChange={setPage} />}
      </> : <EmptyState>{search ? "Выдач по запросу нет" : "За этот месяц выдач пока нет"}</EmptyState>}
      <div className="mt-4 flex flex-wrap gap-4 text-sm">
        <Link className="link-brand" href={`/expenses?month=${month}&section=salary`}>Исправить выплату оклада</Link>
        <Link className="link-brand" href={`/expenses?month=${month}&section=payroll`}>Ведомость и комиссии</Link>
        <Link className="link-brand" href="/audit">Журнал изменений →</Link>
      </div>
    </Panel>
  );
}
