"use client";

import { useEffect, useRef, useState } from "react";

import { LineIcon } from "@/components/LineIcon";
import { Badge, Button } from "@/components/ui";
import { bankruptcyApi } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import type { PendingBankruptcyRequest } from "@/lib/types";
import { usePollingQuery } from "@/components/usePollingQuery";
import { contractLabel, REQUESTS_CHANGED } from "./requests";

export function DocumentRequestAlert() {
  const queue = usePollingQuery(bankruptcyApi.pending, REQUESTS_CHANGED, 10_000);
  if (!queue.data) {
    return queue.error ? (
      <div role="alert" className="alert-danger fixed inset-x-3 top-3 z-50 mx-auto flex max-w-lg items-center justify-between gap-3 shadow-hover">
        Не удалось проверить запросы по банкротству.
        <Button size="sm" variant="secondary" onClick={queue.refresh}>Повторить</Button>
      </div>
    ) : null;
  }
  const request = queue.data;
  return (
    <ReceiptDialog key={request.id} request={request} onAccepted={() => {
      queue.patch(current => current?.id === request.id ? null : current);
      window.dispatchEvent(new Event(REQUESTS_CHANGED));
    }} />
  );
}

function ReceiptDialog({ request, onAccepted }: {
  request: PendingBankruptcyRequest;
  onAccepted: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const node = dialog.current!;
    // The application also handles Escape at document level for other open forms.
    const keepDialog = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    node.showModal();
    window.addEventListener("keydown", keepDialog, true);
    return () => {
      window.removeEventListener("keydown", keepDialog, true);
      node.close();
    };
  }, []);

  async function accept() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await bankruptcyApi.accept(request.id);
      onAccepted();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      onCancel={event => event.preventDefault()}
      aria-labelledby="request-title"
      aria-describedby="request-comment"
      className="m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl border border-border bg-surface p-5 text-foreground shadow-hover backdrop:bg-black/50 backdrop:backdrop-blur-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-sm font-semibold text-brand-700">
          <LineIcon name="folder" /> Банкротство
        </span>
        {request.total_pending > 1 && <Badge tone="warning">Ещё {request.total_pending - 1}</Badge>}
      </div>
      <h2 id="request-title" tabIndex={-1} className="mt-4 text-xl font-bold outline-none">Не хватает документов</h2>
      <p className="mt-3 break-words text-base font-semibold">{request.full_name}</p>
      <p className="break-words text-xs text-muted">{contractLabel(request)}</p>
      <div className="my-4 rounded-lg border border-border bg-surface-muted p-3">
        <p id="request-comment" className="whitespace-pre-wrap break-words text-sm leading-relaxed">{request.comment}</p>
        <p className="mt-2 break-words text-xs text-muted">{request.author} · {formatDateTime(request.created_at)} МСК</p>
      </div>
      <p className="mb-3 text-xs leading-relaxed text-muted">
        Подтвердите получение запроса за отдел. Исполнитель увидит ваше имя и время подтверждения.
      </p>
      {failed && <p role="alert" className="alert-danger mb-3">Не удалось сохранить подтверждение. Попробуйте ещё раз.</p>}
      <Button className="w-full" size="lg" disabled={busy} onClick={accept}>
        {busy ? "Сохраняем…" : "Сведения приняты"}
      </Button>
    </dialog>
  );
}
