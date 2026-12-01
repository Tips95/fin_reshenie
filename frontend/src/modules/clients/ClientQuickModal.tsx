"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { Badge, Button, EmptyState, LoadingState, Modal } from "@/components/ui";
import { ApiRequestError, clientsApi } from "@/lib/api-client";
import { clientDetailHref } from "@/lib/client-list-filters";
import {
  engagementStageLabel,
  formatDate,
  formatMoney,
  formatShortName,
  procedureStageLabel,
  statusLabel,
} from "@/lib/format";
import { formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import type { ClientDetail } from "@/lib/types";

export function ClientQuickModal({
  id,
  returnHref,
  tab,
  onClose,
}: {
  id: string;
  returnHref: string;
  tab?: string;
  onClose: () => void;
}) {
  const [item, setItem] = useState<ClientDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const detail = await clientsApi.getDetail(id);
        if (!cancelled) setItem(detail);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof ApiRequestError ? err.message : "Не удалось открыть карточку");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id]);

  const title = item ? formatShortName(item.full_name) : "Карточка клиента";
  const tel = item ? phoneToTelHref(item.phone) : null;
  const schedulePreview = item?.payment_schedule.slice(0, 4) ?? [];
  const collection = item?.document_collection ?? null;
  const fullHref = (() => {
    const base = clientDetailHref(id, returnHref);
    if (!tab) return base;
    const joiner = base.includes("?") ? "&" : "?";
    return `${base}${joiner}tab=${encodeURIComponent(tab)}`;
  })();

  return (
    <Modal
      open
      size="xl"
      onClose={onClose}
      title={title}
      description="Быстрый просмотр. Полная карточка — по ссылке ниже."
    >
      {loading ? (
        <LoadingState text="Загрузка карточки..." />
      ) : error || !item ? (
        <EmptyState
          action={
            <Button type="button" variant="secondary" onClick={onClose}>
              Закрыть
            </Button>
          }
        >
          {error || "Клиент не найден"}
        </EmptyState>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              tone={
                item.status === "active" ? "success" : item.status === "defaulted" ? "danger" : "default"
              }
            >
              {statusLabel(item.status)}
            </Badge>
            <Badge tone="default">{engagementStageLabel(item.engagement_stage)}</Badge>
            {item.engagement_stage === "bankruptcy" ? (
              <Badge tone="default">{procedureStageLabel(item.procedure_stage)}</Badge>
            ) : null}
            {item.has_overdue ? (
              <Badge tone="danger">
                Просрочка
                {item.overdue_days != null ? ` · ${item.overdue_days} дн.` : ""}
              </Badge>
            ) : null}
          </div>

          <dl className="grid gap-3 sm:grid-cols-2">
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-muted">Телефон</dt>
              <dd className="mt-0.5 text-sm tabular-nums text-foreground">
                {tel ? (
                  <a href={tel} className="link-brand">
                    {formatPhoneDisplay(item.phone)}
                  </a>
                ) : (
                  formatPhoneDisplay(item.phone)
                )}
              </dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-muted">Договор</dt>
              <dd className="mt-0.5 text-sm text-foreground">{formatDate(item.contract_date)}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-muted">Долг</dt>
              <dd className="mt-0.5 text-sm font-medium text-foreground">{formatMoney(item.debt_amount)}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-muted">Сумма договора</dt>
              <dd className="mt-0.5 text-sm font-medium text-foreground">
                {item.contract_total ? formatMoney(item.contract_total) : item.installment_plan ? formatMoney(item.installment_plan.total_amount) : "—"}
              </dd>
            </div>
          </dl>

          {collection ? (
            <section className="rounded-lg border border-border bg-surface-muted/40 p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Сбор документов</p>
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                <span>
                  Статус:{" "}
                  <span className="font-medium">
                    {collection.status === "paid" ? "Оплачен" : "Ожидает оплату"}
                  </span>
                </span>
                <span>Сумма: {formatMoney(collection.total_amount)}</span>
                {collection.paid_date ? <span>Дата: {formatDate(collection.paid_date)}</span> : null}
              </div>
            </section>
          ) : null}

          {item.engagement_stage === "bankruptcy" && schedulePreview.length > 0 ? (
            <section className="rounded-lg border border-border bg-surface-muted/40 p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">График</p>
              <ul className="mt-2 space-y-1.5">
                {schedulePreview.map((row) => (
                  <li key={row.id} className="flex items-baseline justify-between gap-3 text-sm">
                    <span className="text-muted">
                      {row.month_number} мес. · {formatDate(row.due_date)}
                    </span>
                    <span className="tabular-nums font-medium text-foreground">
                      {formatMoney(row.planned_amount)}{" "}
                      <span className="text-xs font-normal text-muted">
                        {row.status === "paid"
                          ? "оплачен"
                          : row.status === "overdue"
                            ? "просрочен"
                            : row.status === "partial"
                              ? "частично"
                              : "ожидает"}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
              {item.payment_schedule.length > schedulePreview.length ? (
                <p className="mt-2 text-xs text-muted">
                  Ещё {item.payment_schedule.length - schedulePreview.length} платежей — в полной карточке
                </p>
              ) : null}
            </section>
          ) : null}

          {item.latest_manager_note ? (
            <p className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground">
              {item.latest_manager_note}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
            <Link href={fullHref}>
              <Button type="button" size="sm">
                Открыть карточку
              </Button>
            </Link>
            <Button type="button" size="sm" variant="secondary" className="ml-auto" onClick={onClose}>
              Закрыть
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
