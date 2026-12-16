"use client";

import { useEffect, useState } from "react";

import { Badge, Button, CollapsibleCard, EmptyState, LoadingState } from "@/components/ui";
import { auditApi } from "@/lib/api-client";
import { auditFieldLabel, statusLabel } from "@/lib/format";
import type { AuditLogEntry } from "@/lib/types";

export function ClientHistory({ clientId }: { clientId: string }) {
  const [auditEntries, setEntries] = useState<AuditLogEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setFailed(false);
    setEntries(null);
    auditApi.list({ client_id: clientId, limit: 50 })
      .then(rows => { if (active) setEntries(rows); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [clientId, attempt]);

  if (failed) return (
    <div className="alert-danger" role="alert">
      Не удалось загрузить историю.{" "}
      <Button size="sm" variant="secondary" onClick={() => setAttempt(n => n + 1)}>Повторить</Button>
    </div>
  );
  if (!auditEntries) return <LoadingState text="Загрузка истории…" />;
  return (
    <CollapsibleCard
      title="История изменений"
      description="Последние 50 изменений в карточке, договоре и графике платежей"
      defaultOpen
      badge={
        auditEntries.length > 0 ? (
          <Badge tone="default">{auditEntries.length}</Badge>
        ) : undefined
      }
    >
      {auditEntries.length === 0 ? (
        <EmptyState>Изменений пока нет</EmptyState>
      ) : (
        <div className="space-y-3">
          {auditEntries.map((entry) => (
            <div key={entry.id} className="history-item">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    tone={
                      entry.action === "create"
                        ? "success"
                        : entry.action === "delete"
                          ? "danger"
                          : "warning"
                    }
                  >
                    {statusLabel(entry.action)}
                  </Badge>
                  {entry.entity_label ? (
                    <span className="text-sm font-semibold text-foreground">
                      {entry.entity_label}
                    </span>
                  ) : null}
                  {entry.field_name && (
                    <span className="text-sm font-medium text-foreground">
                      {auditFieldLabel(entry.field_name)}
                    </span>
                  )}
                </div>
                {entry.field_name && (
                  <p className="mt-1 text-sm text-muted">
                    {entry.old_value ?? "—"} → {entry.new_value ?? "—"}
                  </p>
                )}
                <p className="mt-1 text-xs text-muted">
                  {entry.changed_by_name ?? "Пользователь"} ·{" "}
                  {new Intl.DateTimeFormat("ru-RU", {
                    day: "2-digit",
                    month: "2-digit",
                    year: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                    timeZone: "Europe/Moscow",
                  }).format(new Date(entry.changed_at))}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </CollapsibleCard>
  );
}
