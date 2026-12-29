"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { Badge, Button, Card, EmptyState, Input, LoadingState, Modal, PageHeader, Pagination, Select } from "@/components/ui";
import { ApiRequestError, bankruptcyApi } from "@/lib/api-client";
import { formatDate } from "@/lib/format";
import { canViewBankruptcy, isBankruptcyExecutor } from "@/lib/organization-features";
import type { BankruptcyClient } from "@/lib/types";
import { useAuth } from "@/modules/auth/AuthProvider";
import { RequestHistory } from "@/modules/bankruptcy/RequestHistory";
import { ClientContactReport } from "@/modules/bankruptcy/ClientContactReport";
import { contractLabel, REQUESTS_CHANGED } from "@/modules/bankruptcy/requests";
import { RefreshError, usePollingQuery } from "@/components/usePollingQuery";

const PAGE_SIZE = 25;

export default function BankruptcyPage() {
  const { user } = useAuth();
  const executor = isBankruptcyExecutor(user);
  const [reportOpen, setReportOpen] = useState(false);
  const showReport = user?.role === "owner" && reportOpen;
  const [selected, setSelected] = useState<BankruptcyClient | null>(null);
  const [marking, setMarking] = useState<BankruptcyClient | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ message: string; pending: boolean } | null>(null);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [pendingOnly, setPendingOnly] = useState(false);
  const [stage, setStage] = useState("all");
  const [page, setPage] = useState(1);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(search.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const load = useCallback(() => bankruptcyApi.list(query, pendingOnly, (page - 1) * PAGE_SIZE, PAGE_SIZE,
    stage === "all" ? undefined : stage === "recognized"), [query, pendingOnly, page, stage]);
  const cases = usePollingQuery(load, REQUESTS_CHANGED, 15_000, canViewBankruptcy(user) && !showReport);
  const data = cases.data;
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE));
  useEffect(() => {
    if (data && page > totalPages) setPage(totalPages);
  }, [page, totalPages, data]);

  if (!canViewBankruptcy(user)) return null;
  if (showReport) return <ClientContactReport back={() => setReportOpen(false)} />;

  async function markRecognized() {
    if (!marking || saving) return;
    setSaving(true);
    setError("");
    try {
      const { changed, manager_notified } = await bankruptcyApi.recognize(marking.id);
      const message = !changed ? "Признание уже отмечено." : manager_notified
        ? "Признание отмечено. Менеджеру отправлено уведомление."
        : "Признание отмечено. Уведомление будет отправлено, когда у клиента появится активный менеджер.";
      setResult({ message: `${marking.full_name}. ${message}`, pending: changed && !manager_notified });
      setMarking(null);
      cases.refresh();
    } catch (reason) {
      setError(reason instanceof ApiRequestError ? reason.message : "Не удалось сохранить отметку. Повторите попытку.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="page-stack">
      <PageHeader title="Банкротство"
        subtitle="Здесь появляются действующие дела после полной оплаты депозита."
        action={<div className="flex flex-wrap gap-2">
          {user?.role === "owner" && <Button onClick={() => setReportOpen(true)}>Контроль уведомлений</Button>}
          <Button variant="secondary" onClick={cases.refresh}>Обновить</Button>
        </div>} />
      <Card className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 className="section-title">Клиенты</h2>
            {data && <Badge>{data.total}</Badge>}
          </div>
          <div className="flex w-full flex-wrap items-center gap-3 md:w-auto">
            <div className="w-full md:w-60">
              <Input type="search" aria-label="Поиск по ФИО или номеру договора" placeholder="ФИО или номер договора"
                maxLength={255} value={search} onChange={event => setSearch(event.target.value)} />
            </div>
            <div className="w-full md:w-auto">
              <Select aria-label="Статус дела" value={stage} onChange={event => {
                setStage(event.target.value);
                setPage(1);
              }}>
                <option value="all">Все дела</option>
                <option value="waiting">Ожидают признания</option>
                <option value="recognized">Признаны банкротами</option>
              </Select>
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" checked={pendingOnly} onChange={event => {
                setPendingOnly(event.target.checked);
                setPage(1);
              }} />
              Запросы без подтверждения
            </label>
          </div>
        </div>
        {result && <div role="status" className={`flex items-center justify-between gap-2 ${result.pending ? "alert-warning" : "alert-success"}`}>
          <span>{result.message}</span>
          <button type="button" className="px-2 text-lg" aria-label="Скрыть сообщение" onClick={() => setResult(null)}>×</button>
        </div>}
        <RefreshError query={cases} />
        {!data && !cases.error && <LoadingState text="Загрузка дел…" />}
        {data && !data.items.length && <EmptyState>
          {query || stage !== "all" ? "По этим условиям дел нет" : pendingOnly ? "Все запросы приняты" : "Пока нет дел с оплаченным депозитом"}
        </EmptyState>}
        {data && data.items.length > 0 && (
          <>
            <table className="data-table table-cards w-full">
              <thead>
                <tr>
                  <th>Клиент и договор</th>
                  <th>Статус дела</th>
                  <th>Запросы документов</th>
                  <th className="text-right">Действие</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map(client => (
                  <tr key={client.id}>
                    <td data-label="Клиент">
                      <div className="max-w-md break-words">
                        {executor ? <span className="font-semibold">{client.full_name}</span> :
                          <Link href={`/clients/${client.id}`} className="font-semibold text-brand-700 hover:underline">{client.full_name}</Link>}
                        <p className="mt-1 text-xs text-muted">{contractLabel(client)}</p>
                      </div>
                    </td>
                    <td data-label="Статус дела">
                      <div className="space-y-1">
                        {client.recognized ? <Badge tone="success">Признан банкротом</Badge> : <Badge>У исполнителей</Badge>}
                        <p className="text-xs text-muted">{client.deposit_date ? `Депозит · ${formatDate(client.deposit_date)}` : "Депозит оплачен"}</p>
                        {client.recognized && client.manager_notice_pending &&
                          <p className="text-xs font-medium text-status-warning-text">Нет активного менеджера</p>}
                      </div>
                    </td>
                    <td data-label="Запросы">
                      {client.pending_requests > 0 ? <Badge tone="warning">Ожидают · {client.pending_requests}</Badge> :
                        client.total_requests > 0 ? <Badge tone="success">Приняты · {client.total_requests}</Badge> :
                          <span className="text-muted">Запросов нет</span>}
                    </td>
                    <td data-label="Действие" className="text-right">
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button variant="secondary" size="sm" onClick={() => setSelected(client)}>
                          {executor && !client.total_requests ? "Запросить документы" : "Открыть запросы"}
                        </Button>
                        {executor && !client.recognized && (
                          <Button size="sm" onClick={() => { setError(""); setResult(null); setMarking(client); }}>
                            Отметить признание
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} totalPages={totalPages} onPageChange={setPage} />
          </>
        )}
      </Card>
      {selected && <RequestHistory key={selected.id} client={selected} canSend={executor} close={() => setSelected(null)} />}
      {marking && (
        <Modal open onClose={() => !saving && setMarking(null)} title="Клиент признан банкротом?">
          <div className="space-y-4 text-sm">
            <div>
              <p className="font-semibold">{marking.full_name}</p>
              <p className="text-muted">{contractLabel(marking)}</p>
            </div>
            <p>Менеджер получит поручение поздравить клиента и напомнить о прекращении любых переводов денежных средств на карту.</p>
            <p className="text-muted">Отметка не меняет оплату финансового управления.</p>
            {error && <p role="alert" className="alert-danger">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" disabled={saving} onClick={() => setMarking(null)}>Отмена</Button>
              <Button disabled={saving} onClick={markRecognized}>{saving ? "Сохраняем…" : "Подтвердить признание"}</Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
