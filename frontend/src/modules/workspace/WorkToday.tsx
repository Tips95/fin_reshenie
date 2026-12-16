"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { Badge, Button, Card } from "@/components/ui";
import { apiFetch } from "@/lib/api-client";
import { formatDate, todayIsoDate } from "@/lib/format";
import { isRemoteAgent } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";

type WorkItem = { href: string; full_name: string; action: string; due: string | null };

export function WorkToday() {
  const { user } = useAuth();
  if (!user || user.role === "owner" || isRemoteAgent(user)) return null;
  return <PersonalWork key={`${user.organization_id}:${user.id}:${user.role}`} />;
}

function PersonalWork() {
  const [items, setItems] = useState<WorkItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [reload, setReload] = useState(0);
  const today = todayIsoDate();

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    apiFetch<WorkItem[]>("/workspace/today", { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setItems(data); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [reload]);

  return (
    <Card className="p-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Мои ближайшие дела</h2>
        <Button type="button" size="sm" variant="ghost" onClick={() => setReload((n) => n + 1)}>
          Обновить
        </Button>
      </div>
      {failed || !items?.length ? (
        <p className="mt-1 text-xs text-muted">
          {failed ? "Не удалось загрузить дела" : !items ? "Загрузка…" : "На ближайшую неделю дел нет"}
        </p>
      ) : (
        <ul className="mt-1 divide-y divide-border">
          {items.slice(0, expanded ? items.length : 4).map((item, index) => (
            <li key={`${item.href}:${index}`}>
              <Link
                href={item.href}
                prefetch={false}
                className="flex items-center justify-between gap-3 rounded-md py-2 text-[13px] hover:bg-surface-muted"
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">{item.full_name}</span>
                  <span className="block break-words text-xs text-muted">{item.action}</span>
                </span>
                <span className="shrink-0">
                  <Badge tone={item.due === today ? "warning" : item.due && item.due < today ? "danger" : "default"}>
                    {!item.due ? "Без срока" : item.due === today ? "Сегодня" : formatDate(item.due)}
                  </Badge>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {!failed && items && items.length > 4 && (
        <Button type="button" size="sm" variant="ghost" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Свернуть" : `Ещё ${items.length - 4}`}
        </Button>
      )}
    </Card>
  );
}
