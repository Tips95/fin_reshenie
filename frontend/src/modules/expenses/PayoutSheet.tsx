"use client";

import { useCallback, useState } from "react";

import { Badge, Button, EmptyState, Input, LoadingState, Metric, MetricStrip, Modal, Panel, Select } from "@/components/ui";
import { RefreshError, usePollingQuery } from "@/components/usePollingQuery";
import Link from "next/link";
import { apiFetch, ApiRequestError, agentsApi, clientsApi, civilCasesApi } from "@/lib/api-client";
import { formatDate, formatMonthLabel, formatPayout as money, statusLabel } from "@/lib/format";

type Staff = { id: string; name: string; role: string; active: boolean };
type Totals = { accrued: string; paid: string; outstanding: string };
type Part = {
  source: "salary" | "manager" | "agent" | "award" | "civil" | "operator" | "manual";
  name: string;
  label: string;
  employee_id: string | null;
  expense_id: string | null;
  entry_id: string | null;
  accrued: string;
  paid: string;
  details: {
    reference_id: string;
    share_role: "manager" | "executor" | "both" | null;
    date: string;
    name: string;
    reason: string;
    amount: string;
    collected: boolean | null;
  }[];
};
type Employee = Staff & Totals & { parts: Part[]; revision: string };
type Sheet = Totals & { overlap: string; overlap_limit: string; confirmed: boolean; employees: Employee[]; staff: Staff[]; unassigned: Part[] };
type Dialog = { kind: "pay"; row: Employee } | { kind: "link"; part: Part; target: string };

const balance = (p: Part) => (Math.round(Number(p.accrued) * 100) - Math.round(Number(p.paid) * 100)) / 100;
const partKey = (p: Part) => p.expense_id ?? p.entry_id ?? p.source;
const salaryName = (p: Part) => p.employee_id ? p.label : p.name;
const partName = (p: Part) => p.source === "salary" ? salaryName(p) : p.label;

function OperatorSummary({ part }: { part: Part }) {
  const groups = new Map<string, { count: number; kopecks: number }>();
  for (const event of part.details) {
    const group = groups.get(event.reason) ?? { count: 0, kopecks: 0 };
    group.count += 1;
    group.kopecks += Math.round(Number(event.amount) * 100);
    groups.set(event.reason, group);
  }
  return (
    <div className="px-3 py-2">
      <div className="flex flex-wrap gap-x-5 gap-y-1">
        {Array.from(groups, ([reason, group]) => (
          <span key={reason}>{reason} × {group.count} · <b>{money(group.kopecks / 100)}</b></span>
        ))}
      </div>
      <p className="type-hint mt-1">Оплата учитывается общей суммой за месяц. Новые начисления увеличат остаток.</p>
    </div>
  );
}

type Item = Part["details"][number];
type Action = (path: string, method: "PUT" | "POST" | "DELETE", fields?: Record<string, unknown>) => Promise<boolean>;
type Mark = (part: Part, item?: Item, cancel?: boolean) => void;

function Adjustments({ sheet, label, save }: {
  sheet: Sheet;
  label: (person: Staff) => string;
  save: Action;
}) {
  return (
    <>
      {Number(sheet.overlap_limit) > 0 && (
        <details className={sheet.confirmed ? "rounded-lg border border-border p-3 text-sm" : "alert-warning"}>
          <summary className="cursor-pointer font-medium">
            {sheet.confirmed ? "Сверка окладов" : "Сверьте оклады без получателя"} · {money(sheet.overlap)}
          </summary>
          <p className="mt-2 text-sm">Укажите, сколько комиссий уже включено в статьи зарплаты без получателя. Если таких комиссий нет, укажите 0. Привязанные оклады всегда складываются с комиссиями.</p>
          <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={event => {
            event.preventDefault();
            void save("/coverage", "PUT", { amount: new FormData(event.currentTarget).get("amount") });
          }}>
            <label className="type-hint">Уже учтено, до {money(sheet.overlap_limit)}
              <Input key={sheet.overlap} required type="number" step="0.01" min="0" max={sheet.overlap_limit}
                name="amount" defaultValue={sheet.overlap} />
            </label>
            <Button type="submit" variant="secondary">Подтвердить сумму</Button>
          </form>
        </details>
      )}
      <details className="rounded-lg border border-border bg-surface px-3 py-2 text-sm">
        <summary className="cursor-pointer font-medium">Начислить доплату</summary>
        <p className="type-hint my-2">Добавляйте только суммы, которых ещё нет среди расходов и комиссий. Отметка выдачи доплаты закрывает долг без повторного списания из кассы.</p>
        <form className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4" onSubmit={async event => {
          event.preventDefault();
          const form = event.currentTarget;
          if (await save("/entries", "POST", Object.fromEntries(new FormData(form)))) form.reset();
        }}>
          <Select required name="employee_id" aria-label="Сотрудник для доплаты" defaultValue="">
            <option value="" disabled>Сотрудник</option>
            {sheet.staff.filter(u => u.active).map(u => <option key={u.id} value={u.id}>{label(u)} · {statusLabel(u.role)}</option>)}
          </Select>
          <Input required name="label" maxLength={120} placeholder="За что" aria-label="За что" />
          <Input required name="amount" type="number" min="0.01" step="0.01" placeholder="Сумма, ₽" aria-label="Сумма доплаты" />
          <Button type="submit">Начислить</Button>
        </form>
      </details>
    </>
  );
}

function ItemName({ source, item }: { source: Part["source"]; item: Item }) {
  const base = source === "civil" ? "/civil-cases/" : ["manager", "agent"].includes(source) ? "/clients/" : null;
  return base ? <Link className="link-brand" href={base + item.reference_id}>{item.name}</Link> : <>{item.name}</>;
}

function Breakdown({ parts, mark }: { parts: Part[]; mark?: Mark }) {
  return (
    <div className="space-y-3 text-[13px] tabular-nums">
      {parts.map(part => (
        <div key={partKey(part)}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 rounded-md bg-surface-muted px-3 py-2">
            <span className="font-semibold">{partName(part)}{part.details.length > 0 && " · " + part.details.length}</span>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              <span>Начислено {money(part.accrued)}</span>
              <span className="text-muted">Выдано {money(part.paid)}</span>
              <strong>Осталось {money(balance(part))}</strong>
            </div>
          </div>
          {part.source === "operator" && <OperatorSummary part={part} />}
          {mark && (part.source === "manual" || part.source === "operator") && (
            <div className="mt-1 flex flex-wrap gap-2">
              <Button size="sm" type="button" variant="secondary" onClick={() => mark(part)}>
                {balance(part) > 0 ? (part.source === "manual" ? "Выдать доплату" : "Выдать бонусы") : "Снять отметку"}
              </Button>
              {part.source === "manual" && !Number(part.paid) &&
                <Button size="sm" type="button" variant="ghost" onClick={() => mark(part, undefined, true)}>Отменить начисление</Button>}
            </div>
          )}
          <ul className="divide-y divide-border">
            {part.details.map(item => (
              <li key={item.reference_id + item.reason}
                className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 px-3 py-2 sm:grid-cols-[6rem_1fr_1fr_auto]">
                <span className="type-hint">{formatDate(item.date)}</span>
                <span className="col-start-1 break-words font-medium sm:col-auto"><ItemName source={part.source} item={item} /></span>
                <span className="col-start-1 text-muted sm:col-auto">{item.reason}</span>
                <span className="col-start-2 row-start-1 row-span-3 text-right sm:col-auto sm:row-auto">
                  {money(item.amount)}
                  {item.collected !== null && (
                    <span className={"block text-xs " + (item.collected ? "text-status-success-text" : "text-muted")}>
                      {item.collected ? "Выдано" : "К выдаче"}
                      {mark && <button type="button" className="link-brand ml-2 min-h-8 font-medium"
                        onClick={() => mark(part, item)}>{item.collected ? "Снять отметку" : part.source === "award" ? "Выдать премию" : "Выдать по клиенту"}</button>}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function EmployeeRow({ row, name, onPay, mark }: { row: Employee; name: string; onPay: () => void; mark: Mark }) {
  const [open, setOpen] = useState(false);
  const settled = Number(row.outstanding) === 0;
  const due = row.parts.filter(p => balance(p) > 0);
  const singleSalary = row.parts.filter(p => p.source === "salary").length === 1;
  return (
    <article className="payee-row" data-open={open}>
      <div className="flex flex-wrap items-center justify-between gap-3 p-3.5">
        <button type="button" className="min-w-[min(100%,16rem)] flex-1 text-left"
          aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span aria-hidden className={"collapsible-chevron text-xs " + (open ? "rotate-180" : "")}>▼</span>
            <span className="break-words text-sm font-semibold">{name}</span>
            <span className="type-hint">{statusLabel(row.role)}{!row.active && " · Неактивен"}</span>
          </span>
          <span className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[13px] tabular-nums">
            {due.map(p => (
              <span key={partKey(p)}>
                <span className="text-muted">{p.source === "salary" && singleSalary ? "Оклад" : p.label} </span>
                <span className="font-medium">{money(balance(p))}</span>
              </span>
            ))}
            {!due.length && <span className="text-muted">Посмотреть начисления</span>}
          </span>
        </button>
        <div className="flex w-full flex-wrap items-center justify-between gap-3 sm:w-auto sm:gap-5">
          <div className="type-hint tabular-nums sm:text-right">
            <p>Начислено {money(row.accrued)}</p>
            <p>Выдано {money(row.paid)}</p>
          </div>
          {settled ? <Badge tone="success">Всё выдано</Badge> : (
            <>
              <div className="text-right">
                <p className="type-caption">К выдаче</p>
                <p className="text-lg font-semibold tabular-nums">{money(row.outstanding)}</p>
              </div>
              <Button size="sm" variant="secondary" onClick={onPay}>Отметить выдачу</Button>
            </>
          )}
        </div>
      </div>
      {open && <div className="border-t border-border p-3"><Breakdown parts={row.parts} mark={mark} /></div>}
    </article>
  );
}

function SalaryLinks({ sheet, label, onLink }: {
  sheet: Sheet;
  label: (person: Staff) => string;
  onLink: (part: Part, target: string) => void;
}) {
  const missing = sheet.unassigned.filter(p => p.source === "salary");
  const linked = sheet.employees.flatMap(e => e.parts.filter(p => p.source === "salary"));
  const parts = [...missing, ...linked];
  const pending = missing.reduce((sum, p) => sum + balance(p), 0);
  if (!parts.length) return <p className="type-hint">Окладов за месяц нет. Откройте «Оклады» и нажмите «Добавить оклад».</p>
  return (
    <details className={missing.length ? "alert-warning" : "rounded-lg border border-border bg-surface px-3 py-2 text-sm"}>
      <summary className="cursor-pointer font-medium">
        {missing.length
          ? "Привязать оклады (" + missing.length + ") · в итог не включено " + money(pending)
          : "Привязка окладов · " + linked.length}
      </summary>
      <p className="mb-2 mt-3 text-[13px]">
        Выберите сотрудника для каждой статьи. Оклад прибавится к его комиссиям с выбранного месяца до смены получателя.
        Если оклад уже выдавали, сменить получателя можно с первого неоплаченного месяца.
      </p>
      <div className="divide-y divide-border">
        {parts.map(p => (
          <label key={partKey(p)} className="grid items-center gap-2 py-2 sm:grid-cols-[1fr_1fr]">
            <span className="text-sm">{salaryName(p)} · <b>{money(p.accrued)}</b>
              {Number(p.paid) > 0 && <span className="block text-xs">Выдано {money(p.paid)}</span>}
            </span>
            <Select value={p.employee_id ?? ""} className="min-w-0 text-foreground"
              disabled={Boolean(p.employee_id) && Number(p.paid) > 0}
              onChange={event => onLink(p, event.target.value)}>
              <option value="">Без сотрудника</option>
              {sheet.staff.filter(u => u.active || u.id === p.employee_id).map(u => (
                <option key={u.id} value={u.id}>{label(u)} · {statusLabel(u.role)}</option>
              ))}
            </Select>
          </label>
        ))}
      </div>
    </details>
  );
}

export default function PayoutSheet({ month, onBusy }: { month: string; onBusy: (busy: boolean) => void }) {
  const load = useCallback(() => apiFetch<Sheet>("/finance-plan/payouts?month=" + month), [month]);
  const query = usePollingQuery(load, "payroll-changed", 0);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const sheet = query.data;
  if (!sheet) return query.error ? <RefreshError query={query} /> : <LoadingState text="Загрузка ведомости…" />;

  const label = (person: Staff) => sheet.staff.some(u => u.id !== person.id && u.name === person.name)
    ? person.name + " · " + person.id.slice(0, 6) : person.name;
  const unpaid = sheet.employees.filter(e => Number(e.outstanding) > 0).length;
  const visible = sheet.employees.filter(e => {
    const matches = (label(e) + " " + statusLabel(e.role)).toLowerCase().includes(search.trim().toLowerCase());
    return matches && (filter === "all" || (filter === "due" ? Number(e.outstanding) > 0 : Number(e.outstanding) === 0));
  });
  const unassigned = sheet.unassigned.filter(p => p.source !== "salary");
  const recipient = dialog?.kind === "link" && sheet.staff.find(u => u.id === dialog.target);
  const monthLabel = formatMonthLabel(month);

  async function mutate(request: () => Promise<unknown>) {
    if (saving) return false;
    setSaving(true);
    onBusy(true);
    setMessage(null);
    try {
      await request();
      setMessage({ text: "Изменения сохранены", error: false });
      return true;
    } catch (error) {
      setMessage({ text: error instanceof ApiRequestError ? error.message : "Не удалось подтвердить сохранение. Обновите ведомость.", error: true });
      return false;
    } finally {
      query.refresh();
      setSaving(false);
      onBusy(false);
    }
  }

  const adjust: Action = (path, method, fields) => mutate(() => apiFetch<void>(
    "/finance-plan" + path + (method === "DELETE" ? "?month=" + month : ""),
    { method, body: method === "DELETE" ? undefined : JSON.stringify({ month, ...fields }) },
  ));

  const mark: Mark = (part, item, cancel) => {
    const paid = item ? !item.collected : balance(part) > 0;
    const value = item?.amount ?? (paid ? balance(part) : part.paid);
    const action = cancel ? "Отменить начисление" : paid ? "Отметить выдачу" : "Снять отметку о выдаче";
    const subject = [part.name, part.label, item?.name, item?.reason].filter(Boolean).join(" · ");
    if (!window.confirm(action + " на " + money(value) + "?\n" + subject + "\n" + monthLabel)) return;
    if (part.source === "manual") {
      void adjust("/entries/" + part.entry_id, cancel ? "DELETE" : "PUT", { paid });
    } else if (part.source === "operator") {
      void adjust("/operator", "PUT", { employee_id: part.employee_id, amount: part.accrued, paid });
    } else if (item) {
      const id = item.reference_id;
      if (part.source === "manager") void mutate(() => clientsApi.setManagerFirstCommission(id, paid));
      if (part.source === "agent") void mutate(() => agentsApi.markCommissions([id], paid));
      if (part.source === "award") void mutate(() => agentsApi.setAwardPaid(id, paid));
      if (part.source === "civil" && item.share_role) {
        const role = item.share_role;
        void mutate(() => civilCasesApi.markShares([{ case_id: id, role }], paid));
      }
    }
  };

  async function save(change: Dialog) {
    if (saving) return;
    setSaving(true);
    onBusy(true);
    setMessage(null);
    try {
      if (change.kind === "link") {
        await apiFetch<void>("/finance-plan/salaries/" + change.part.expense_id, {
          method: "PUT", body: JSON.stringify({
            month, employee_id: change.target || null, previous_employee_id: change.part.employee_id,
          }),
        });
        setMessage({ text: change.target ? "Получатель оклада сохранён." : "Привязка снята.", error: false });
      } else {
        const { id, revision, outstanding, name } = change.row;
        await apiFetch<void>("/finance-plan/payouts/confirm", {
          method: "POST", body: JSON.stringify({ month, employee_id: id, amount: outstanding, revision }),
        });
        setMessage({ text: "Выдача отмечена · " + name + " · " + money(outstanding), error: false });
      }
    } catch (error) {
      setMessage({ error: true, text: error instanceof ApiRequestError
        ? error.message : "Не удалось подтвердить сохранение. Проверьте обновлённую ведомость." });
    } finally {
      query.refresh();
      setDialog(null);
      setSaving(false);
      onBusy(false);
    }
  }

  return (
    <Panel title={"Ведомость за " + monthLabel}
      description="В итогах учтены суммы по сотрудникам. Комиссия за сбор документов выдаётся сразу и сюда не входит."
      action={<Button variant="secondary" size="sm" disabled={saving} onClick={query.refresh}>Обновить</Button>}>
      <RefreshError query={query} />
      {message && <p role="status" className={message.error ? "alert-danger" : "text-sm text-status-success-text"}>{message.text}</p>}
      <MetricStrip>
        <Metric label="К выдаче" value={money(sheet.outstanding)} tone={unpaid ? "warning" : "success"} />
        <Metric label="Уже выдано" value={money(sheet.paid)} tone="success" />
        <Metric label="Начислено" value={money(sheet.accrued)} />
        <Metric label="Ожидают выдачи" value={unpaid + " из " + sheet.employees.length} />
      </MetricStrip>
      <fieldset disabled={saving || Boolean(query.error)} className="min-w-0 space-y-3">
        <Adjustments sheet={sheet} label={label} save={adjust} />
        <SalaryLinks sheet={sheet} label={label} onLink={(part, target) => setDialog({ kind: "link", part, target })} />
        {unassigned.length > 0 && (
          <details className="alert-warning">
            <summary className="cursor-pointer">Без получателя · в итог не включено {money(unassigned.reduce((sum, p) => sum + balance(p), 0))}</summary>
            <p className="my-2">Проверьте назначение сотрудника в карточках клиентов.</p>
            <Breakdown parts={unassigned} />
          </details>
        )}
        {sheet.employees.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1">
              {([["all", "Все"], ["due", "К выдаче"], ["paid", "Всё выдано"]] as const).map(([id, title]) => (
                <button key={id} type="button" className={filter === id ? "tab-pill-active" : "tab-pill-inactive"}
                  aria-pressed={filter === id} onClick={() => setFilter(id)}>{title}</button>
              ))}
            </div>
            <div className="w-full sm:w-64">
              <Input type="search" value={search} onChange={event => setSearch(event.target.value)}
                placeholder="Сотрудник или роль" aria-label="Поиск по сотруднику или роли" />
            </div>
          </div>
        )}
        {visible.length > 0 ? (
          <div className="space-y-2">
            <p className="type-hint">Под именем указан остаток по каждому виду выплаты. Нажмите на имя, чтобы увидеть клиентов и начисления.</p>
            {visible.map(row => (
              <EmployeeRow key={row.id} row={row} mark={mark} name={label(row)} onPay={() => setDialog({ kind: "pay", row })} />
            ))}
          </div>
        ) : (
          <EmptyState>{!sheet.employees.length ? "За этот месяц нет начислений по сотрудникам"
            : !search && filter === "due" ? "Всё выдано" : "Нет сотрудников по выбранным условиям"}</EmptyState>
        )}
      </fieldset>
      {dialog && (
        <Modal open onClose={() => { if (!saving) setDialog(null); }}
          title={dialog.kind === "pay" ? "Подтвердить выдачу" : "Получатель оклада"} description={monthLabel}>
          {dialog.kind === "pay" ? (
            <div className="space-y-3 text-sm">
              <p className="text-base font-semibold">{label(dialog.row)} · {money(dialog.row.outstanding)}</p>
              {dialog.row.parts.filter(p => balance(p) > 0).map(p => (
                <p key={partKey(p)} className="flex justify-between gap-3">
                  <span>{partName(p)}</span><b className="whitespace-nowrap tabular-nums">{money(balance(p))}</b>
                </p>
              ))}
              <p className="type-hint">
                Подтвердите, только если уже выдали деньги. {dialog.row.parts.some(p => p.source === "salary" && balance(p) > 0)
                  && "Остаток оклада запишется в расходы сегодняшним числом. "}
                Все перечисленные начисления будут отмечены как выданные. Банковского перевода не будет.
              </p>
            </div>
          ) : (
            <div className="space-y-3 text-sm">
              <p className="font-semibold">{salaryName(dialog.part)} · {money(dialog.part.accrued)}</p>
              <p>{recipient ? "Получатель — " + label(recipient) : "Снять привязку к сотруднику."}</p>
              <p>Изменение действует с выбранного месяца до следующей смены получателя. Предыдущие месяцы сохранятся.</p>
              {Number(dialog.part.paid) > 0 && <p className="alert-warning">
                Уже выданные {money(dialog.part.paid)} зачтутся этому сотруднику. Проверьте получателя.
              </p>}
            </div>
          )}
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button disabled={saving} variant="secondary" onClick={() => setDialog(null)}>Отмена</Button>
            <Button disabled={saving || Boolean(query.error)} onClick={() => void save(dialog)}>
              {saving ? "Сохранение…" : dialog.kind === "pay" ? "Деньги выданы" : "Сохранить"}
            </Button>
          </div>
        </Modal>
      )}
    </Panel>
  );
}
