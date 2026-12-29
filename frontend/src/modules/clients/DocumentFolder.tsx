"use client";

import { useState } from "react";
import { Badge, Button, FormField, Input, Modal } from "@/components/ui";
import { ApiRequestError, documentCollectionApi } from "@/lib/api-client";
import { formatDate, formatDateTime, procedureStageLabel, todayIsoDate } from "@/lib/format";
import type { Client, FolderStatus } from "@/lib/types";

const labels = {
  collecting: "На сборе",
  handed: "Передана",
  problem: "Передана с проблемой",
};

export function FolderSummary({ client, edit, compact = false }: {
  client: Client;
  edit?: () => void;
  compact?: boolean;
}) {
  const state = client.folder_status ?? (client.engagement_stage === "document_collection" ? "collecting" : null);
  const due = client.folder_check_on;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5 whitespace-normal text-left">
      <Badge tone={state === "problem" ? "danger" : state === "handed" ? "success" : state ? "warning" : "default"}>
        {client.folder_with_executors && state === "handed" ? "У исполнителей" : state ? labels[state] : "Передача не отмечена"}
      </Badge>
      {client.folder_note && (
        <p className={`whitespace-pre-wrap break-words text-sm text-foreground ${compact ? "line-clamp-2 max-w-xs" : ""}`}>
          {client.folder_note}
        </p>
      )}
      {due && <span className={`text-xs font-medium ${due < todayIsoDate() ? "text-status-danger-text" : "text-brand-700"}`}>
        {due < todayIsoDate() ? "Просрочено" : "Проверить"} · {formatDate(due)}
      </span>}
      {!compact && client.folder_updated_at && <span className="text-xs text-muted">
        {client.folder_author} · {formatDateTime(client.folder_updated_at)}
      </span>}
      {edit && <Button type="button" variant="secondary" size="sm" onClick={event => {
        event.stopPropagation();
        edit();
      }}>{state === "problem" ? "Проверить папку" : "Статус и комментарий"}</Button>}
    </div>
  );
}

export function FolderEditor({ client, close, saved }: {
  client: Client;
  close: () => void;
  saved: (updated: Client) => void;
}) {
  const [status, setStatus] = useState<FolderStatus>(client.folder_status ?? "collecting");
  const [note, setNote] = useState(client.folder_note ?? "");
  const [date, setDate] = useState(client.folder_check_on ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal open onClose={() => { if (!busy) close(); }} title="Папка для суда" description={client.full_name}>
      <form className="space-y-4" onSubmit={async event => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        try {
          const updated = await documentCollectionApi.folder(client.id, {
            status, note: note.trim(), check_on: status === "handed" ? null : date || null,
          });
          saved(updated);
          close();
        } catch (err) {
          setBusy(false);
          setError(err instanceof ApiRequestError ? err.message : "Не удалось сохранить папку");
        }
      }}>
        {client.folder_with_executors && <p className="text-sm text-muted">Депозит оплачен. Папка у исполнителей по банкротству.</p>}
        <div className="flex flex-wrap gap-2">
          {(Object.keys(labels) as FolderStatus[]).filter(key => key !== "collecting" || !client.folder_with_executors).map(key => (
            <button type="button" key={key} aria-pressed={status === key} onClick={() => setStatus(key)}
              className={`rounded-lg border px-3 py-2 text-sm font-medium ${status !== key ? "border-border" :
                key === "problem" ? "border-status-danger-solid bg-status-danger-bg text-status-danger-text" :
                "border-brand-600 bg-brand-600 text-white"}`}>
              {labels[key]}
            </button>
          ))}
        </div>
        <FormField label={status === "problem" ? "Причина проблемы (обязательно)" : "Комментарий"}>
          <textarea value={note} onChange={event => setNote(event.target.value)} rows={4} maxLength={2000}
            required={status === "problem"} className="w-full rounded-lg border border-border bg-surface p-3 text-sm"
            placeholder="Чего не хватает, у кого запросили, когда обещали прислать…" />
        </FormField>
        {status !== "handed" && <FormField label="Когда проверить">
          <Input type="date" value={date} onChange={event => setDate(event.target.value)} />
        </FormField>}
        <p className="text-xs text-muted">{status === "handed" ? "Папка уйдёт из ближайших дел." :
          "Дата проверки появится в ближайших делах отдела сбора."} Договор и оплаты останутся без изменений.</p>
        {error && <p role="alert" className="text-sm text-status-danger-text">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>Отмена</Button>
          <Button type="submit" disabled={busy || (status === "problem" && !note.trim())}>
            {busy ? "Сохраняем…" : "Сохранить"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function CaseProgress({ client, canEdit, refresh }: {
  client: Client;
  canEdit: boolean;
  refresh: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const stage = client.procedure_stage;
  const steps = ["contract_signed", "deposit", "court", "financial_management", "completed"];
  const automatic = client.manual_procedure_stage && stage !== client.manual_procedure_stage;
  return (
    <section className="space-y-4 rounded-xl border border-border bg-surface p-4 shadow-soft">
      {client.engagement_stage === "bankruptcy" && <div>
        <h2 className="text-sm font-semibold">Этап банкротства</h2>
        <ol className="mt-3 grid gap-2 sm:grid-cols-5">
          {steps.map(key => <li key={key} aria-current={key === stage ? "step" : undefined}
            className={`rounded-lg px-3 py-2 text-xs font-medium ${key === stage ? "bg-brand-600 text-white" : "bg-surface-muted text-muted"}`}>
            {procedureStageLabel(key)}
          </li>)}
        </ol>
        {automatic && <p className="mt-2 text-xs text-muted">
          {stage === "deposit" ? "По полной оплате депозита" : stage === "financial_management" ?
            "По полной оплате финансового управления" : "По статусу клиента"} · внутренний этап компании
        </p>}
      </div>}
      <div>
        <h2 className="mb-2 text-sm font-semibold">Папка для суда</h2>
        <FolderSummary client={client} edit={canEdit ? () => setEditing(true) : undefined} />
      </div>
      {editing && <FolderEditor client={client} close={() => setEditing(false)} saved={refresh} />}
    </section>
  );
}
