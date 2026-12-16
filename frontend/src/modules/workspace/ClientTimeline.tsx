"use client";

import { useEffect, useState } from "react";

import { Button, Card, Input } from "@/components/ui";
import { apiFetch } from "@/lib/api-client";
import {
  auditFieldLabel,
  collectionCallResultLabel,
  formatDate,
  formatDateTime,
  formatMoney,
  statusLabel,
} from "@/lib/format";
import { canOpenClientCards } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";

const kinds = {
  client: "Клиент", lead: "Лиды", call: "Звонки", visit: "Визиты", documents: "Документы",
  payment: "Платежи", deferral: "Переносы", comment: "Комментарии", audit: "Журнал",
};
type Event = {
  kind: keyof typeof kinds;
  at: string;
  title: string;
  text: string | null;
  actor: string | null;
  field?: string;
  action?: string;
  amount?: string | number | null;
  result?: string;
  promise?: string;
  previous?: string;
  target?: string;
};
type Timeline = { contract_number: string | null; can_edit: boolean; events: Event[] };

const fields: Record<string, string> = {
  contract_number: "Номер договора", assigned_manager_id: "Менеджер", full_name: "ФИО",
  procedure_stage: "Этап", engagement_stage: "Этап работы", status: "Статус",
  lead_status: "Статус лида", last_call_result: "Результат звонка", promised_amount: "Обещанная сумма",
  contract_date: "Дата договора", debt_amount: "Долг", comment: "Комментарий",
  payment_date: "Дата платежа", amount: "Сумма", contact_note: "Заметка",
  payment_method: "Способ оплаты", archived_at: "Архив", paid_date: "Дата оплаты",
};

function eventLabel(event: Event) {
  const labels = [event.title];
  if (event.action) labels.push(statusLabel(event.action));
  if (event.field) {
    const field = fields[event.field] ?? auditFieldLabel(event.field);
    if (field !== event.field) labels.push(field);
  }
  if (event.result) labels.push(collectionCallResultLabel(event.result));
  if (event.promise) labels.push(`Обещание до ${formatDate(event.promise)}`);
  if (event.amount != null) labels.push(formatMoney(event.amount));
  if (event.previous || event.target) {
    const date = (value?: string) => value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? formatDate(value) : "—";
    labels.push(`${date(event.previous)} → ${date(event.target)}`);
  }
  return labels.join(" · ");
}

export function ClientTimeline({ clientId }: { clientId: string }) {
  const { user } = useAuth();
  if (!user || !canOpenClientCards(user)) return null;
  return <History key={`${user.id}:${user.role}:${clientId}`} clientId={clientId} />;
}

function History({ clientId }: { clientId: string }) {
  const path = `/workspace/clients/${clientId}`;
  const [data, setData] = useState<Timeline | null>(null);
  const [reload, setReload] = useState(0);
  const [editing, setEditing] = useState(false);
  const [number, setNumber] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"" | Event["kind"]>("");
  const [limit, setLimit] = useState(2);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    apiFetch<Timeline>(`${path}/timeline`, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setData(null);
          setError("Не удалось загрузить хронологию");
        }
      });
    return () => controller.abort();
  }, [path, reload]);

  async function save() {
    setSaving(true);
    setError("");
    try {
      await apiFetch(`${path}/contract-number`, {
        method: "PUT",
        body: JSON.stringify({ contract_number: number.trim() || null }),
      });
      setEditing(false);
      setReload((n) => n + 1);
    } catch {
      setError("Не удалось сохранить номер договора");
    } finally {
      setSaving(false);
    }
  }

  const events = data?.events ?? [];
  const visible = filter ? events.filter((event) => event.kind === filter) : events;
  const groups = Array.from(new Set(events.map((event) => event.kind)));
  return (
    <Card className="space-y-3 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Хронология клиента</h2>
        <Button type="button" variant="ghost" size="sm" disabled={editing} onClick={() => setReload((n) => n + 1)}>
          Обновить
        </Button>
      </div>
      {error && <p role="alert" className="text-xs text-status-danger-text">{error}</p>}
      {!data && !error && <p className="text-xs text-muted">Загрузка…</p>}
      {data && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {editing && data.can_edit ? (
              <>
                <div className="w-48">
                  <Input
                    aria-label="Номер договора"
                    placeholder="Без номера"
                    maxLength={64}
                    autoFocus
                    value={number}
                    disabled={saving}
                    onChange={(e) => setNumber(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void save();
                      }
                      if (e.key === "Escape") setEditing(false);
                    }}
                  />
                </div>
                <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>
                  {saving ? "Сохраняем…" : !number.trim() && data.contract_number ? "Убрать номер" : "Сохранить"}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => {
                  setError("");
                  setEditing(false);
                }}>Отмена</Button>
              </>
            ) : (
              <>
                <span className="break-all">Номер договора: {data.contract_number || "не указан"}</span>
                {data.can_edit && (
                  <Button type="button" size="sm" variant="secondary" onClick={() => {
                    setNumber(data.contract_number || "");
                    setEditing(true);
                  }}>{data.contract_number ? "Изменить" : "Указать"}</Button>
                )}
              </>
            )}
          </div>
          {groups.length > 1 && (
            <div className="flex flex-wrap gap-1">
              {(["", ...groups] as const).map((kind) => (
                <Button key={kind} size="sm" type="button" variant={filter === kind ? "secondary" : "ghost"}
                  aria-pressed={filter === kind} onClick={() => { setFilter(kind); setLimit(kind ? 10 : 2); }}>
                  {kind ? kinds[kind] : "Все"}
                </Button>
              ))}
            </div>
          )}
          <ol className="divide-y divide-border">
            {visible.slice(0, limit).map((event, i) => (
              <li key={`${event.at}:${i}`} className="grid gap-1 py-2 sm:grid-cols-[8rem_1fr] sm:gap-3">
                <time className="text-xs tabular-nums text-muted" dateTime={event.at}>
                  {event.at.includes("T") ? formatDateTime(event.at) : formatDate(event.at)}
                </time>
                <div className="min-w-0 break-words text-[13px]">
                  <p className="font-medium">{eventLabel(event)}</p>
                  {event.text && <p className="whitespace-pre-wrap">{event.text}</p>}
                  {event.actor && <p className="text-xs text-muted">{event.actor}</p>}
                </div>
              </li>
            ))}
          </ol>
          {visible.length > limit && (
            <Button type="button" variant="ghost" size="sm" onClick={() => setLimit(limit + 20)}>Показать ещё · {visible.length - limit}</Button>
          )}
          {limit > 2 && visible.length > 2 && (
            <Button type="button" variant="ghost" size="sm" onClick={() => setLimit(2)}>Свернуть</Button>
          )}
        </>
      )}
    </Card>
  );
}
