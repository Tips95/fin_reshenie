"use client";

import { useState } from "react";
import Link from "next/link";
import { Button, Input, Modal } from "@/components/ui";
import { apiFetch } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import { formatPhoneDisplay } from "@/lib/phone";

type ArchivedClient = {
  id: string;
  full_name: string;
  phone: string;
  archived_at: string;
  engagement_stage: string;
};

type Review = { id: string; full_name: string; issues: string[]; paid: string; receipts: string };

export function FinancialReview() {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Review[] | null>(null);
  const [failed, setFailed] = useState(false);

  async function inspect() {
    setOpen(true);
    setRows(null);
    setFailed(false);
    try {
      setRows(await apiFetch<Review[]>("/clients/financial-review"));
    } catch {
      setFailed(true);
    }
  }

  return (
    <>
      <Button variant="secondary" type="button" onClick={() => void inspect()}>Проверить графики</Button>
      <Modal open={open} size="xl" onClose={() => setOpen(false)} title="Сверка договоров"
        description="Сравниваем суммы и число графиков с платежами за вычетом возвратов. Архив исключён. Проверка ничего не меняет.">
        {failed && <p className="alert-danger">Не удалось проверить договоры</p>}
        {!failed && !rows && <p className="type-hint">Сверяем…</p>}
        {rows?.length === 0 && <p className="type-hint">Дублей графиков и расхождений в суммах нет.</p>}
        {rows?.map(row => (
          <Link className="block border-b border-border py-2 text-sm" href={`/clients/${row.id}`} key={row.id}>
            <strong className="link-brand">{row.full_name}</strong> · {row.issues.join(" · ")}
            <p className="type-hint">Поступило {row.receipts} ₽ · зачтено по всем графикам {row.paid} ₽</p>
          </Link>
        ))}
      </Modal>
    </>
  );
}

export function ClientArchive({ onRestore }: { onRestore: () => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<ArchivedClient[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function show() {
    setOpen(true);
    setRows(null);
    setQuery("");
    setError("");
    try {
      setRows(await apiFetch<ArchivedClient[]>("/clients/archive"));
    } catch {
      setError("Не удалось загрузить архив");
    }
  }

  async function restore(row: ArchivedClient) {
    if (!window.confirm(`Вернуть «${row.full_name}» в работу вместе с графиком и задачами?`)) return;
    setBusy(true);
    setError("");
    try {
      await apiFetch<void>(`/clients/${row.id}/restore`, { method: "POST" });
      setRows(current => current?.filter(item => item.id !== row.id) ?? []);
      onRestore();
    } catch {
      setError("Не удалось восстановить клиента");
    } finally {
      setBusy(false);
    }
  }

  const term = query.trim().toLowerCase();
  const digits = term.replace(/\D/g, "");
  const visible = rows?.filter(row =>
    row.full_name.toLowerCase().includes(term) || (digits && row.phone.replace(/\D/g, "").includes(digits))
  );
  return (
    <>
      <Button type="button" variant="secondary" onClick={() => void show()}>Архив</Button>
      <Modal open={open} size="xl" onClose={() => !busy && setOpen(false)} title="Архив клиентов"
        description="Договоры и сбор документов. Платежи и выплаты остаются в финансовой истории.">
        <div className="space-y-2">
          <Input value={query} onChange={e => setQuery(e.target.value)} placeholder="ФИО или телефон" aria-label="Поиск в архиве" />
          {error && <p className="alert-danger">{error}</p>}
          {!rows && !error && <p className="type-hint">Загрузка…</p>}
          {visible?.length === 0 && <p className="type-hint">{term ? "Совпадений нет" : "Архив пуст"}</p>}
          {visible?.map(row => (
            <div key={row.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-2 text-sm">
              <div>
                <p className="font-medium">{row.full_name} · {formatPhoneDisplay(row.phone)}</p>
                <p className="type-hint">{row.engagement_stage === "bankruptcy" ? "Договор" : "Сбор"} · {formatDateTime(row.archived_at)}</p>
              </div>
              <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void restore(row)}>Восстановить</Button>
            </div>
          ))}
        </div>
      </Modal>
    </>
  );
}
