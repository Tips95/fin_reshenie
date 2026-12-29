"use client";

import Link from "next/link";
import { useState } from "react";

import { Badge, Button } from "@/components/ui";
import { LineIcon } from "@/components/LineIcon";
import { RefreshError, usePollingQuery } from "@/components/usePollingQuery";
import { ApiRequestError, bankruptcyApi } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import { formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import type { PendingContact } from "@/lib/types";
import { CONTACTS_CHANGED, contractLabel } from "./requests";

export function ClientContactAlert() {
  const [moved, setMoved] = useState(false);
  const queue = usePollingQuery(bankruptcyApi.pendingContacts, CONTACTS_CHANGED, 10_000);
  const tasks = queue.data ?? [];
  if (!queue.error && !tasks.length) return null;

  function confirmed(id: string) {
    queue.patch(current => current.filter(task => task.contact_id !== id));
    window.dispatchEvent(new Event(CONTACTS_CHANGED));
  }

  return (
    <aside role="dialog" aria-label="Уведомление клиентов о банкротстве"
      className={`fixed z-40 max-h-[42dvh] overflow-y-auto rounded-xl border border-border border-t-4 border-t-brand-600 bg-surface px-4 shadow-hover sm:w-[25rem] lg:max-h-[65dvh] ${
        moved ? "inset-x-3 top-[4.75rem] sm:right-auto lg:left-[16rem]" :
          "inset-x-3 bottom-[calc(var(--mobile-nav-height)+var(--safe-area-bottom)+0.75rem)] sm:left-auto lg:bottom-5 lg:right-5"
      }`}>
      <RefreshError query={queue} />
      {tasks.length > 0 && (
        <>
          <div className="sticky top-0 flex items-center gap-2 bg-surface py-2" aria-live="polite">
            <h2 className="flex-1 text-base font-semibold">{tasks.length === 1 ? "Ваш клиент признан банкротом" : "Клиенты признаны банкротами"}</h2>
            {tasks.length > 1 && <Badge tone="warning">{tasks.length}</Badge>}
            <Button type="button" size="sm" variant="ghost" title={moved ? "Переместить окно вниз" : "Переместить окно вверх"}
              aria-label={moved ? "Переместить окно вниз" : "Переместить окно вверх"} onClick={() => setMoved(value => !value)}>
              <LineIcon name="arrow" className={moved ? "h-4 w-4 rotate-90" : "h-4 w-4 -rotate-90"} />
            </Button>
          </div>
          <div className="space-y-2 pb-3">
            <p className="text-sm">Поздравьте клиента и напомните, что нужно прекратить любые переводы денежных средств на карту.</p>
            <p className="text-xs text-muted">Подтвердите после разговора. Руководитель увидит ваше имя и время подтверждения.</p>
          </div>
          {tasks.map(task => <ContactAction key={task.contact_id} task={task} confirmed={confirmed} refresh={queue.refresh} />)}
        </>
      )}
    </aside>
  );
}

function ContactAction({ task, confirmed, refresh }: {
  task: PendingContact;
  confirmed: (id: string) => void;
  refresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const phone = phoneToTelHref(task.phone);
  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await bankruptcyApi.confirmContact(task.contact_id);
      confirmed(task.contact_id);
    } catch (reason) {
      setBusy(false);
      setError(reason instanceof ApiRequestError ? reason.message : "Не удалось сохранить подтверждение. Повторите попытку.");
      refresh();
    }
  }

  return (
    <section aria-label={task.full_name} className="space-y-2 border-t border-border py-3">
      <div>
        <Link className="break-words font-semibold text-brand-700 hover:underline" href={`/clients/${task.client_id}`}>
          {task.full_name}
        </Link>
        <p className="break-words text-xs text-muted">{contractLabel(task)}</p>
        <p className="mt-1 text-xs text-muted">Признание отмечено {formatDateTime(task.created_at)} МСК</p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {phone ? <a href={phone} className="text-sm font-medium hover:underline">{formatPhoneDisplay(task.phone)}</a>
          : <span className="text-xs text-muted">Телефон не указан</span>}
        <Button type="button" disabled={busy} onClick={event => { if (event.detail < 2) void confirm(); }}>
          {busy ? "Сохраняем…" : "Клиент уведомлён"}
        </Button>
      </div>
      {error && <p className="alert-danger" role="alert">{error}</p>}
    </section>
  );
}
