import Link from "next/link";

const sections = [
  { id: "overview", label: "Обзор", area: "Обзор" },
  { id: "one-time", label: "Разовые", area: "Расходы" },
  { id: "production", label: "Производственные", area: "Расходы" },
  { id: "add-expense", label: "Новая статья", area: "Расходы" },
  { id: "salary", label: "Оклады", area: "Выплаты" },
  { id: "manager-payouts", label: "Менеджеры", area: "Выплаты" },
  { id: "agent-payouts", label: "Удалённые", area: "Выплаты" },
  { id: "civil-shares", label: "Гражданские дела", area: "Выплаты" },
  { id: "history", label: "История выплат", area: "Выплаты" },
  { id: "deposit-fin", label: "Обязательные платежи", area: "Обязательные платежи" },
] as const;

export type ExpenseSection = (typeof sections)[number]["id"];

export function readSection(hash: string): ExpenseSection {
  return sections.find(item => item.id === hash.slice(1))?.id ?? "overview";
}

export function FinanceNav({ section, onSelect, busy }: {
  section: ExpenseSection | "overdues";
  onSelect?: (section: ExpenseSection) => void;
  busy?: boolean;
}) {
  const current = sections.find(item => item.id === section)?.area;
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
            <Link key={area} className={style} href={`/expenses#${id}`}>{area}</Link>
          );
        })}
        <Link className={section === "overdues" ? "tab-pill-active" : "tab-pill-inactive"}
          href="/overdues" aria-current={section === "overdues" ? "page" : undefined}>Просрочки</Link>
      </div>
      {siblings.length > 1 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-border px-1">
          {siblings.map(({ id, label }) => (
            <button key={id} type="button" disabled={busy} aria-pressed={section === id}
              className={`border-b-2 py-2 text-[13px] font-medium ${section === id
                ? "border-brand-600 text-brand-700" : "border-transparent text-muted hover:text-foreground"}`}
              onClick={() => onSelect?.(id)}>
              {label}
            </button>
          ))}
        </div>
      )}
    </nav>
  );
}
