import Link from "next/link";

const sections = [
  { id: "overview", label: "Обзор", area: "Обзор" },
  { id: "one-time", label: "Разовые", area: "Расходы" },
  { id: "production", label: "Производственные", area: "Расходы" },
  { id: "payroll", label: "Ведомость", area: "Выплаты" },
  { id: "salary", label: "Оклады", area: "Выплаты" },
  { id: "history", label: "История", area: "Выплаты" },
  { id: "deposit-fin", label: "Обязательные платежи", area: "Обязательные платежи" },
] as const;

const breakdowns = [
  { id: "payroll", label: "Все сотрудники" },
  { id: "manager-payouts", label: "Менеджеры · договоры" },
  { id: "agent-payouts", label: "Удалённые · комиссии и премии" },
  { id: "civil-shares", label: "Гражданские дела · доли" },
] as const;
export type ExpenseSection = (typeof sections)[number]["id"] | (typeof breakdowns)[number]["id"];

export function readSection(hash: string): ExpenseSection {
  if (hash === "#add-expense") return "production";
  return [...sections, ...breakdowns].find(item => item.id === hash.slice(1))?.id ?? "overview";
}

export function FinanceNav({ section, onSelect, busy }: {
  section: ExpenseSection | "overdues";
  onSelect?: (section: ExpenseSection) => void;
  busy?: boolean;
}) {
  const payroll = breakdowns.some(row => row.id === section);
  const selected = payroll ? "payroll" : section;
  const current = sections.find(item => item.id === selected)?.area;
  const siblings = sections.filter(item => item.area === current);
  const areas = sections.filter((item, i) => sections.findIndex(row => row.area === item.area) === i);
  return (
    <nav className="space-y-2" aria-label="Финансы">
      <div className="flex flex-wrap gap-1.5">
        {areas.map(({ area, id }) => {
          const style = current === area ? "tab-pill-active" : "tab-pill-inactive";
          return onSelect ? (
            <button key={area} type="button" className={style} disabled={busy}
              aria-pressed={current === area} onClick={() => { if (area !== current) onSelect(id); }}>
              {area}
            </button>
          ) : (
            <Link key={area} className={style} href={`/expenses?section=${id}`}>{area}</Link>
          );
        })}
        <Link className={section === "overdues" ? "tab-pill-active" : "tab-pill-inactive"}
          href="/overdues" aria-current={section === "overdues" ? "page" : undefined}>Просрочки</Link>
      </div>
      {siblings.length > 1 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-border px-1">
          {siblings.map(({ id, label }) => (
            <button key={id} type="button" disabled={busy} aria-pressed={selected === id}
              className={`border-b-2 py-2 text-[13px] font-medium ${selected === id
                ? "border-brand-600 text-brand-700" : "border-transparent text-muted hover:text-foreground"}`}
              onClick={() => onSelect?.(id)}>
              {label}
            </button>
          ))}
        </div>
      )}
      {payroll && <label className="flex flex-wrap items-center gap-2 text-sm text-muted">
        Вид ведомости
        <select value={section} disabled={busy} onChange={event => onSelect?.(event.target.value as ExpenseSection)}
          className="max-w-full rounded-lg border border-border bg-surface px-3 py-2 text-foreground">
          {breakdowns.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
        </select>
      </label>}
    </nav>
  );
}
