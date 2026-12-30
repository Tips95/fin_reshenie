"use client";

import { useMemo, useState } from "react";

import { Button, EmptyState, Input, Pagination } from "@/components/ui";
import { formatDate, formatPayout, pluralRu } from "@/lib/format";
import { groupExpenses, type ExpenseGrouping } from "@/lib/one-time-expenses";
import type { OneTimeExpense } from "@/lib/types";

const modes = [
  ["week", "По неделям"],
  ["day", "По дням"],
  ["name", "По названию"],
] as const;
const pageSize = 10;
const countLabel = (n: number) => pluralRu(n, ["расход", "расхода", "расходов"]);
type DeleteExpense = (id: string, name: string) => void;

function ExpenseRows({ rows, onDelete, onEdit }: { rows: OneTimeExpense[]; onDelete: DeleteExpense; onEdit: (item: OneTimeExpense) => void }) {
  const [page, setPage] = useState(1);
  const pages = Math.ceil(rows.length / pageSize);
  const current = Math.min(page, pages);
  return (
    <div className="border-t border-border px-3">
      <ul className="divide-y divide-border">
        {rows.slice((current - 1) * pageSize, current * pageSize).map(item => (
          <li key={item.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2 text-[13px] sm:grid-cols-[6rem_minmax(0,1fr)_auto_auto]">
            <div className="min-w-0 break-words sm:col-start-2">
              <p className="font-medium">{item.name}</p>
              {item.comment && <p className="mt-0.5 text-muted">{item.comment}</p>}
            </div>
            <span className="whitespace-nowrap text-right font-semibold tabular-nums">{formatPayout(item.amount)}</span>
            <div className="type-hint min-w-0 break-words sm:col-start-1 sm:row-start-1">
              <time className="tabular-nums" dateTime={item.expense_date}>{formatDate(item.expense_date)}</time>
              {item.created_by_name && <span className="ml-1 sm:ml-0 sm:block">{item.created_by_name}</span>}
            </div>
            <div className="flex flex-wrap justify-end">
            <Button type="button" size="sm" variant="ghost" aria-label={"Изменить «" + item.name + "»"}
              onClick={() => onEdit(item)}>Изменить</Button>
            <Button type="button" size="sm" variant="ghost" className="justify-self-end"
              aria-label={"Удалить «" + item.name + "» за " + formatDate(item.expense_date)}
              onClick={() => onDelete(item.id, item.name)}>
              Удалить
            </Button>
            </div>
          </li>
        ))}
      </ul>
      {pages > 1 && <div className="pb-2">
        <Pagination page={current} pageSize={pageSize} total={rows.length} totalPages={pages} onPageChange={setPage} />
      </div>}
    </div>
  );
}

export function OneTimeExpenseList({ rows, onDelete, onEdit }: { rows: OneTimeExpense[]; onDelete: DeleteExpense; onEdit: (item: OneTimeExpense) => void }) {
  const [mode, setMode] = useState<ExpenseGrouping>("week");
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const groups = useMemo(() => groupExpenses(rows, mode, search), [rows, mode, search]);
  const pages = Math.ceil(groups.length / pageSize);
  const current = Math.min(page, pages);
  const active = expanded ?? (search.trim() && groups.length === 1 ? groups[0].key : null);

  function changePage(next: number) {
    setPage(next);
    setExpanded(null);
  }

  function filter(value: string) {
    setSearch(value);
    changePage(1);
  }

  if (!rows.length) return <EmptyState>Разовых расходов за этот месяц пока нет</EmptyState>;

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="Группировка разовых расходов" className="flex flex-wrap gap-1">
          {modes.map(([id, title]) => (
            <button type="button" key={id} aria-pressed={mode === id}
              className={mode === id ? "tab-pill-active" : "tab-pill-inactive"}
              onClick={() => { setMode(id); changePage(1); }}>
              {title}
            </button>
          ))}
        </div>
        <div className="w-full sm:w-80">
          <Input type="search" aria-label="Поиск по разовым расходам"
            placeholder="Название, комментарий или сотрудник" value={search} onChange={event => filter(event.target.value)} />
        </div>
      </div>
      {search.trim() && (
        <div className="flex flex-wrap items-center justify-between gap-1">
          <p role="status" className="type-hint">
            {groups.length
              ? "Найдено · " + countLabel(groups.reduce((sum, group) => sum + group.rows.length, 0)) +
                " · " + formatPayout(groups.reduce((sum, group) => sum + Math.round(group.total * 100), 0) / 100)
              : "По вашему запросу расходов нет"}
          </p>
          <Button type="button" size="sm" variant="ghost" onClick={() => filter("")}>Сбросить поиск</Button>
        </div>
      )}
      {groups.slice((current - 1) * pageSize, current * pageSize).map(group => {
        const open = active === group.key;
        return (
          <div key={group.key} className="payee-row" data-open={open}>
            <button type="button" className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-surface-muted"
              aria-expanded={open} onClick={() => setExpanded(open ? "" : group.key)}>
              <span className={"collapsible-chevron " + (open ? "rotate-180" : "")} aria-hidden>▼</span>
              <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-0.5">
                <span className="min-w-0 break-words text-sm font-medium">{group.title}</span>
                <span className="type-hint">{countLabel(group.rows.length)}</span>
              </span>
              <span className="whitespace-nowrap text-sm font-semibold tabular-nums">{formatPayout(group.total)}</span>
            </button>
            {open && <ExpenseRows key={search} rows={group.rows} onDelete={onDelete} onEdit={onEdit} />}
          </div>
        );
      })}
      <Pagination page={current} pageSize={pageSize} total={groups.length} totalPages={pages} onPageChange={changePage} />
    </div>
  );
}
