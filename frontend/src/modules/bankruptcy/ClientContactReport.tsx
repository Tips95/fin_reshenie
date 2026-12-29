"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card, EmptyState, Input, LoadingState, PageHeader, Pagination } from "@/components/ui";
import { RefreshError, usePollingQuery } from "@/components/usePollingQuery";
import { bankruptcyApi } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import type { ContactFilter } from "@/lib/types";
import { CONTACTS_CHANGED, contractLabel } from "./requests";

const PAGE_SIZE = 25;
const filters: Array<[ContactFilter, string]> = [
  ["all", "Все поручения"], ["pending", "Ждут подтверждения"],
  ["confirmed", "Клиенты уведомлены"], ["unassigned", "Без активного менеджера"],
];

export function ClientContactReport({ back }: { back: () => void }) {
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<ContactFilter>("all");
  const [page, setPage] = useState(1);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(search.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const load = useCallback(() => bankruptcyApi.contactReport(query, status, (page - 1) * PAGE_SIZE, PAGE_SIZE),
    [query, status, page]);
  const report = usePollingQuery(load, CONTACTS_CHANGED, 10_000);
  const { data } = report;
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE));
  useEffect(() => {
    if (data && page > pages) setPage(pages);
  }, [page, pages, data]);
  return (
    <div className="page-stack">
      <PageHeader title="Контроль уведомлений"
        subtitle="Поручения по новым признаниям банкротом. Время подтверждения фиксируется при нажатии «Клиент уведомлён»."
        action={<div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={back}>К делам</Button>
          <Button variant="secondary" onClick={report.refresh}>Обновить</Button>
        </div>} />
      <Card className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="section-title">Поручения менеджерам</h2>
          <div className="w-full sm:w-80">
            <Input type="search" aria-label="Поиск по клиенту, менеджеру или договору"
              placeholder="Клиент, менеджер или номер договора" maxLength={255}
              value={search} onChange={event => setSearch(event.target.value)} />
          </div>
        </div>
        <div role="group" aria-label="Статус уведомления" className="flex flex-wrap gap-2">
          {filters.map(([key, label]) => (
            <Button key={key} size="sm" variant={status === key ? "primary" : "secondary"}
              aria-pressed={status === key} onClick={() => { setStatus(key); setPage(1); }}>
              {label} · {data ? key === "all" ? data.pending + data.confirmed : data[key] : "…"}
            </Button>
          ))}
        </div>
        <RefreshError query={report} />
        {!data && !report.error && <LoadingState text="Загрузка поручений…" />}
        {data && !data.items.length && <EmptyState>
          {query || status !== "all" ? "Нет поручений по этим условиям" : "Поручений по новым признаниям пока нет"}
        </EmptyState>}
        {data && data.items.length > 0 && (
          <>
            <table className="data-table table-cards w-full">
              <thead>
                <tr>
                  <th>Клиент и договор</th>
                  <th>Признание отмечено</th>
                  <th>Менеджер</th>
                  <th>Уведомление клиента</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map(item => (
                  <tr key={item.client_id}>
                    <td data-label="Клиент">
                      <div className="max-w-sm break-words">
                        {item.archived ? <span className="font-semibold">{item.full_name} · Архив</span> :
                          <Link href={`/clients/${item.client_id}`} className="font-semibold text-brand-700 hover:underline">
                            {item.full_name}
                          </Link>}
                        <p className="mt-1 text-xs text-muted">{contractLabel(item)}</p>
                      </div>
                    </td>
                    <td data-label="Признание отмечено">{formatDateTime(item.created_at)} МСК</td>
                    <td data-label="Менеджер">
                      <div className="max-w-xs break-words">
                        {item.manager_name || "Не назначен"}
                        {!item.client_notified_at && !item.manager_active &&
                          <p className="mt-1 text-xs text-status-danger-text">Назначьте менеджера в карточке</p>}
                      </div>
                    </td>
                    <td data-label="Уведомление">
                      {item.client_notified_at ? (
                        <div>
                          <Badge tone="success">Клиент уведомлён</Badge>
                          <p className="mt-1 text-xs text-muted">{formatDateTime(item.client_notified_at)} МСК</p>
                        </div>
                      ) : item.manager_active ? <Badge tone="warning">Ждёт подтверждения</Badge> :
                        <Badge tone="danger">Без активного менеджера</Badge>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} totalPages={pages} onPageChange={setPage} />
          </>
        )}
      </Card>
    </div>
  );
}
