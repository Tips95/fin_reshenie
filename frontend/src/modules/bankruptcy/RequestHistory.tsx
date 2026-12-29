"use client";

import { useCallback, useState } from "react";
import { Badge, Button, LoadingState, Modal } from "@/components/ui";
import { ApiRequestError, bankruptcyApi } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import type { BankruptcyClient } from "@/lib/types";
import { RefreshError, usePollingQuery } from "@/components/usePollingQuery";
import { contractLabel, REQUESTS_CHANGED } from "./requests";

export function RequestHistory({ client, canSend, close }: {
  client: BankruptcyClient;
  canSend: boolean;
  close: () => void;
}) {
  const load = useCallback(() => bankruptcyApi.history(client.id), [client.id]);
  const history = usePollingQuery(load, REQUESTS_CHANGED, 10_000);
  const [comment, setComment] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (sending || !comment.trim()) return;
    setSending(true);
    setError("");
    try {
      const request = await bankruptcyApi.send(client.id, comment.trim());
      history.patch(rows => [request, ...rows.filter(row => row.id !== request.id)]);
      setComment("");
      setSent(true);
      window.dispatchEvent(new Event(REQUESTS_CHANGED));
    } catch (reason) {
      setError(reason instanceof ApiRequestError ? reason.message : "Не удалось отправить запрос. Попробуйте ещё раз.");
    } finally {
      setSending(false);
    }
  }

  return (
    <Modal open size="xl" title={client.full_name} description={contractLabel(client)} onClose={() => !sending && close()}>
      <RefreshError query={history} />
      {canSend && (
        <form className="mb-5 space-y-2" onSubmit={send}>
          <label htmlFor="missing-documents" className="block text-sm font-semibold">Каких документов не хватает?</label>
          <textarea id="missing-documents" rows={4} maxLength={2000} required disabled={sending} value={comment}
            className="w-full rounded-lg border border-border bg-surface p-3 text-sm focus:border-brand-600"
            placeholder="Например, нужны копия паспорта и справка о доходах за 2025 год."
            onChange={event => { setComment(event.target.value); setSent(false); setError(""); }} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted">Отдел сбора должен подтвердить каждый запрос.</p>
            <Button type="submit" disabled={sending || !comment.trim() || !history.data || !!history.error}>
              {sending ? "Отправляем…" : "Отправить в сбор документов"}
            </Button>
          </div>
          {error && <p className="alert-danger" role="alert">{error}</p>}
          {sent && <p className="alert-success" role="status">Запрос отправлен в отдел сбора документов.</p>}
        </form>
      )}
      <h3 className="mb-2 border-t border-border pt-3 text-sm font-semibold">История запросов</h3>
      {!history.data && !history.error && <LoadingState text="Загрузка запросов…" />}
      {history.data?.length === 0 && <p className="text-sm text-muted">По этому делу запросов пока нет.</p>}
      <ol className="space-y-2">
        {history.data?.map(item => (
          <li key={item.id} className="space-y-2 rounded-lg border border-border bg-surface-muted p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="break-words text-xs text-muted">{item.author} · {formatDateTime(item.created_at)} МСК</p>
              {item.accepted_at ? <Badge tone="success">Сведения приняты</Badge> : <Badge tone="warning">Ждёт подтверждения</Badge>}
            </div>
            <p className="whitespace-pre-wrap break-words text-sm">{item.comment}</p>
            {item.accepted_at && <p className="break-words text-xs text-muted">
              Подтверждение · {item.accepted_by} · {formatDateTime(item.accepted_at)} МСК
            </p>}
          </li>
        ))}
      </ol>
    </Modal>
  );
}
