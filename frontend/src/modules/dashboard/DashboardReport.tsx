import { useState, type ReactNode } from "react";

import { Modal } from "@/components/ui";

const groupTitles = {
  money: "Деньги",
  plan: "План и прибыль",
  clients: "Клиенты и дела",
};
type Group = keyof typeof groupTitles;
const groups = Object.keys(groupTitles) as Group[];

export function DashboardReports(props: Record<Group, ReactNode>) {
  const [current, setCurrent] = useState<Group>("money");
  return (
    <div className="grid gap-2 lg:grid-cols-3 lg:gap-3">
      <div
        role="group"
        aria-label="Разделы отчётов"
        className="flex rounded-lg border border-border bg-surface-muted p-1 lg:hidden"
      >
        {groups.map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={current === key}
            aria-controls={`reports-${key}`}
            onClick={() => setCurrent(key)}
            className="min-h-10 flex-auto rounded-md px-1 text-xs font-semibold text-muted aria-pressed:bg-surface aria-pressed:text-foreground aria-pressed:shadow-card"
          >
            {groupTitles[key]}
          </button>
        ))}
      </div>
      {groups.map((key) => (
        <section
          key={key}
          id={`reports-${key}`}
          aria-label={groupTitles[key]}
          className={`panel min-w-0 ${current === key ? "" : "max-lg:hidden"}`}
        >
          <h2 className="hidden border-b border-border px-4 py-3 text-[15px] font-semibold tracking-tight lg:block">
            {groupTitles[key]}
          </h2>
          <div className="divide-y divide-border">{props[key]}</div>
        </section>
      ))}
    </div>
  );
}

export function DashboardReport({
  id,
  label,
  value,
  title = label,
  description,
  action,
  footer,
  children,
}: {
  id: string;
  label: string;
  value: ReactNode;
  title?: string;
  description?: string;
  action?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div id={id}>
      <button
        type="button"
        aria-haspopup="dialog"
        className="interactive flex min-h-12 w-full items-center gap-2 px-4 py-2.5 text-left hover:bg-surface-muted"
        onClick={() => setOpen(true)}
      >
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className="text-[13px] font-medium">{label}</span>
          <span className="tabular ml-auto text-right text-[13px] font-semibold [overflow-wrap:anywhere]">
            {value}
          </span>
        </span>
        <svg aria-hidden="true" className="h-4 w-4 shrink-0 text-muted" viewBox="0 0 16 16" fill="none">
          <path
            d="m6 4 4 4-4 4"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={title} description={description} size="2xl">
        <div className="space-y-3">
          {action && <div className="flex flex-wrap gap-3">{action}</div>}
          {children}
          {footer && <div className="border-t border-border pt-3">{footer}</div>}
        </div>
      </Modal>
    </div>
  );
}
