"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import {
  Badge,
  Card,
  EmptyState,
  Input,
  LoadingState,
  PageHeader,
  Pagination,
  SectionTitle,
  Select,
} from "@/components/ui";
import { apiFetch } from "@/lib/api-client";
import { auditFieldLabel, formatDateTime, statusLabel } from "@/lib/format";
import type { AuditLogEntry } from "@/lib/types";
import { useAuth } from "@/modules/auth/AuthProvider";

const AUDIT_PAGE_SIZE = 20;
type Events = {
  items: (AuditLogEntry & { details: AuditLogEntry[] })[];
  total: number;
  types: string[];
  actions: string[];
};
const titles: Record<string, string> = {
  client: "Клиенты", user: "Команда", civil_case: "Гражданские дела", civil_case_payment: "Оплаты гражданских дел",
  payment: "Платежи", payment_schedule: "График", payroll: "Выплаты", bankruptcy: "Банкротство",
  operating_expense: "Статьи расходов", one_time_expense: "Разовые расходы", expense_payment: "Оплата статьи",
  installment_plan: "Договор", document_collection: "Сбор документов",
};

function actionTone(action: string): "default" | "success" | "warning" | "danger" {
  if (action === "create") return "success";
  if (action === "delete") return "danger";
  return "warning";
}

function formatEntry(entry: AuditLogEntry): string {
  if (entry.entity_type === "bankruptcy") {
    return [auditFieldLabel(entry.field_name), entry.new_value].join(" · ");
  }
  if (entry.entity_type === "user" && entry.field_name === "role") {
    const roleName = (role: string) => statusLabel(role.replace(/^UserRole\./, "").toLowerCase());
    return [entry.old_value && roleName(entry.old_value), entry.new_value && roleName(entry.new_value)]
      .filter(Boolean).join(" → ");
  }
  if (entry.field_name) {
    const oldVal = entry.old_value ?? "—";
    const newVal = entry.new_value ?? "—";
    return `${auditFieldLabel(entry.field_name)}: ${oldVal} → ${newVal}`;
  }
  return entry.new_value || entry.old_value || statusLabel(entry.action);
}

export default function AuditPage() {
  const { user } = useAuth();
  const router = useRouter();
  const [events, setEvents] = useState<Events>({ items: [], total: 0, types: [], actions: [] });
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [entityFilter, setEntityFilter] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);

  useEffect(() => {
    if (user && user.role !== "owner") {
      router.replace("/");
    }
  }, [user, router]);

  const invalidDates = Boolean(from && to && from > to);
  useEffect(() => {
    if (user?.role !== "owner" || invalidDates) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ page: String(page), page_size: String(AUDIT_PAGE_SIZE) });
    if (entityFilter) params.set("entity_type", entityFilter);
    if (actionFilter) params.set("action", actionFilter);
    if (search.trim()) params.set("q", search.trim());
    if (from) params.set("date_from", from);
    if (to) params.set("date_to", to);
    setLoading(true);
    setFailed(false);
    const timer = setTimeout(() => {
      apiFetch<Events>("/audit-logs/events?" + params, { signal: controller.signal })
        .then(result => { if (!controller.signal.aborted) setEvents(result); })
        .catch(() => { if (!controller.signal.aborted) setFailed(true); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 200);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [entityFilter, actionFilter, from, to, page, search, user?.role, invalidDates, retry]);

  const totalPages = Math.max(1, Math.ceil(events.total / AUDIT_PAGE_SIZE));

  if (user?.role !== "owner") {
    return <LoadingState text="Доступ только для руководителя" />;
  }

  return (
    <div className="page-stack">
      <PageHeader
        title="Журнал изменений"
        subtitle="Кто и когда менял клиентов, платежи, тарифы и расходы"
      />

      <Card>
        <SectionTitle
          title="История действий"
          description="Поиск по всему журналу. Даты указаны по московскому времени."
        />

        <div className="mb-3 grid gap-2 sm:grid-cols-3" onChange={() => setPage(1)}>
          <label className="type-hint">С даты<Input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label className="type-hint">По дату<Input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
          <button type="button" className="link-brand text-sm" onClick={() => {
            setFrom(""); setTo(""); setActionFilter(""); setEntityFilter(""); setSearch(""); setPage(1);
          }}>Сбросить фильтры</button>
          <Select value={entityFilter} onChange={(e) => setEntityFilter(e.target.value)}>
            <option value="">Все объекты</option>
            {events.types.map((option) => (
              <option key={option} value={option}>
                {titles[option] ?? option}
              </option>
            ))}
          </Select>
          <Select value={actionFilter} onChange={(e) => setActionFilter(e.target.value)}>
            <option value="">Все действия</option>
            {events.actions.map((option) => (
              <option key={option} value={option}>
                {statusLabel(option)}
              </option>
            ))}
          </Select>
          <Input
            maxLength={200} placeholder="Поиск по автору или тексту"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        {invalidDates ? <p className="alert-warning">Конечная дата раньше начальной</p> : failed ? (
          <p className="alert-danger">Не удалось загрузить журнал. <button onClick={() => setRetry(n => n + 1)}>Повторить</button></p>
        ) : loading ? (
          <LoadingState text="Загрузка журнала..." />
        ) : !events.items.length ? (
          <EmptyState>Событий за выбранный период с такими условиями нет</EmptyState>
        ) : (
          <>
            <div className="space-y-2">
              {events.items.map((entry) => (
                <div key={entry.id} className="history-item">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={actionTone(entry.action)}>{statusLabel(entry.action)}</Badge>
                      <span className="text-sm font-semibold text-foreground">
                        {entry.entity_label || titles[entry.entity_type] || entry.entity_type}
                      </span>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted">{formatEntry(entry)}</p>
                    {entry.details.length > 0 && <details className="mt-1 text-xs">
                      <summary className="cursor-pointer link-brand">Детали операции</summary>
                      {entry.details.map(detail => <p key={detail.id} className="break-words">
                        {detail.entity_label} · {formatEntry(detail)} · № {detail.entity_id}
                      </p>)}
                    </details>}
                    <p className="mt-1 type-hint">
                      {entry.changed_by_name ?? "Пользователь"} ·{" "}
                      {formatDateTime(entry.changed_at)} МСК
                    </p>
                  </div>
                </div>
              ))}
            </div>

            <Pagination
              page={page}
              pageSize={AUDIT_PAGE_SIZE}
              total={events.total}
              totalPages={totalPages}
              onPageChange={setPage}
            />
          </>
        )}
      </Card>
    </div>
  );
}
