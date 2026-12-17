"use client";

import { useMoscowToday } from "@/lib/useMoscowToday";

import Link from "next/link";
import { useEffect, useState } from "react";

import { Badge, Button, Card } from "@/components/ui";
import { apiFetch, questionnairesApi } from "@/lib/api-client";
import type { QuestionnaireBrief } from "@/lib/types";
import { DeskMoveDialog } from "../questionnaires/DeskMoveDialog";
import { formatDate } from "@/lib/format";
import { isRemoteAgent } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";

type WorkItem = { href: string; full_name: string; action: string; due: string | null };

export function WorkToday() {
  const { user } = useAuth();
  if (!user || user.role === "owner" || isRemoteAgent(user)) return null;
  return <PersonalWork key={`${user.organization_id}:${user.id}:${user.role}`} />;
}

function PersonalWork() {
  const { user } = useAuth();
  const [resume, setResume] = useState<QuestionnaireBrief | null>(null);
  const [resumeError, setResumeError] = useState(false);
  useEffect(() => {
    if (user?.role !== "operator") return;
    const refresh = () => setReload(n => n + 1);
    window.addEventListener("pool-leads-changed", refresh);
    return () => window.removeEventListener("pool-leads-changed", refresh);
  }, [user?.role]);
  const [items, setItems] = useState<WorkItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [reload, setReload] = useState(0);
  const today = useMoscowToday();
  const [period, setPeriod] = useState("all");
  const periods = [
    { key: "all", label: "Все дела", rows: items ?? [] },
    { key: "late", label: "Просрочено", rows: items?.filter(row => row.due && row.due < today) ?? [] },
    { key: "today", label: "Сегодня", rows: items?.filter(row => row.due === today) ?? [] },
    { key: "next", label: "Впереди", rows: items?.filter(row => row.due && row.due > today) ?? [] },
  ];
  const visible = periods.find(row => row.key === period)?.rows ?? [];

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    apiFetch<WorkItem[]>("/workspace/today", { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setItems(data); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [reload, today]);

  return (
    <Card className="p-3">
      {resume && <DeskMoveDialog item={resume} initial="working" onClose={() => setResume(null)} />}
      {resumeError && <p role="alert" className="text-sm text-status-danger-text">Не удалось загрузить анкету</p>}
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Ближайшие дела · до 12 записей</h2>
        <Button type="button" size="sm" variant="ghost" onClick={() => setReload((n) => n + 1)}>
          Обновить
        </Button>
      </div>
      {!!items?.length && !failed && (
        <div className="my-2 flex flex-wrap gap-1.5">
          {periods.map(({ key, label, rows }) => (
            <button type="button" key={key} aria-pressed={key === period}
              onClick={() => { setPeriod(key); setExpanded(false); }}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium ${key === period
                ? "bg-brand-600 text-white" : key === "late" && rows.length
                ? "bg-status-danger-solid text-white" : "bg-surface-muted text-muted"}`}>
              {label} · {rows.length}
            </button>
          ))}
        </div>
      )}
      {failed || !items?.length ? (
        <p className="mt-1 text-xs text-muted">
          {failed ? "Не удалось загрузить дела" : !items ? "Загрузка…" : "На ближайшую неделю дел нет"}
        </p>
      ) : !visible.length ? (
        <p className="py-2 text-sm text-muted">На этот период дел нет</p>
      ) : (
        <ul className="mt-1 divide-y divide-border">
          {visible.slice(0, expanded ? visible.length : 4).map((item, index) => (
            <li className="flex items-center gap-2" key={`${item.href}:${index}`}>
              <Link
                href={item.href}
                prefetch={false}
                className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-md py-2 text-[13px] hover:bg-surface-muted"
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
              {user?.role === "operator" && item.due && item.due < today && item.href.startsWith("/questionnaires/") && (
                <Button type="button" size="sm" onClick={async () => {
                  setResumeError(false);
                  try { setResume(await questionnairesApi.get(item.href.split("/")[2])); }
                  catch { setResumeError(true); }
                }}>В работу</Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!failed && items && visible.length > 4 && (
        <Button type="button" size="sm" variant="ghost" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Свернуть" : `Ещё ${visible.length - 4}`}
        </Button>
      )}
    </Card>
  );
}
