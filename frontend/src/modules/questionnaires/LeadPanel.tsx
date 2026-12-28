"use client";

import { useMoscowToday } from "@/lib/useMoscowToday";

import { useState } from "react";
import { notifyLeadChange } from "./useLeadPool";

import { Badge, Button, FormField, Input, Select } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { useAuth } from "@/modules/auth/AuthProvider";
import {
  addDaysIsoDate,
  formatDate,
  formatDateTime,
  isLeadAppointmentDue,
  leadStatusLabel,
  leadStatusTone,
} from "@/lib/format";
import type { LeadActionKind } from "@/modules/questionnaires/LeadActionModal";
import type { LeadManagerOption, Questionnaire } from "@/lib/types";

export function LeadPanel({
  item,
  managers,
  canAssign,
  onUpdated,
  onError,
  onOpenAction,
  agentMode = false,
  visitRole = "office",
}: {
  item: Questionnaire;
  agentMode?: boolean;
  visitRole?: "operator" | "office" | "owner" | "agent";
  managers: LeadManagerOption[];
  canAssign: boolean;
  onUpdated: (next: Questionnaire) => void;
  onError: (message: string) => void;
  onOpenAction: (kind: Exclude<LeadActionKind, null>) => void;
}) {
  const { user } = useAuth();
  const [busy, setBusy] = useState(false);
  const [rebookOpen, setRebookOpen] = useState(false);
  const [rebookDate, setRebookDate] = useState(addDaysIsoDate(1));
  const [rebookTime, setRebookTime] = useState(item.appointment_time || "");
  const [rebookNote, setRebookNote] = useState(item.appointment_note ?? "");
  const [rebookManager, setRebookManager] = useState(item.assigned_manager_id ?? "");
  const converted = item.lead_status === "converted";
  const today = useMoscowToday();
  const appointmentDue = isLeadAppointmentDue(item, today);
  const appointmentDay = item.appointment_at?.slice(0, 10) ?? "";
  const openLead = item.lead_status !== "converted" && item.lead_status !== "unqualified";
  const controlsDesk = visitRole === "operator" || visitRole === "owner";
  const missed =
    controlsDesk &&
    openLead &&
    Boolean(appointmentDay) &&
    appointmentDay < today &&
    !item.showed_at &&
    !(item.no_show_count ?? 0);
  const canConfirm =
    controlsDesk &&
    openLead &&
    Boolean(appointmentDay) &&
    appointmentDay >= today &&
    !item.showed_at &&
    !item.appointment_confirmed_at;
  const canShow =
    (visitRole === "office" || visitRole === "owner") &&
    item.lead_status !== "unqualified" &&
    item.lead_status !== "converted" &&
    !item.showed_at;

  async function runVisit(action: () => Promise<Questionnaire>) {
    setBusy(true);
    try {
      onUpdated(await action());
      if (item.pool_intake) notifyLeadChange();
      setRebookOpen(false);
    } catch (error) {
      onError(error instanceof ApiRequestError ? error.message : "Не удалось сохранить явку");
    } finally {
      setBusy(false);
    }
  }

  async function reopen() {
    setBusy(true);
    try {
      onUpdated(await questionnairesApi.reopen(item.id));
    } catch (error) {
      onError(error instanceof ApiRequestError ? error.message : "Не удалось вернуть лид в работу");
    } finally {
      setBusy(false);
    }
  }

  async function assign(managerId: string | null) {
    setBusy(true);
    try {
      onUpdated(
        item.pool_intake && managerId
          ? await questionnairesApi.pinPool(item.id, managerId)
          : await questionnairesApi.assign(item.id, managerId),
      );
    } catch (error) {
      onError(error instanceof ApiRequestError ? error.message : "Не удалось переназначить лид");
    } finally {
      setBusy(false);
    }
  }

  async function pin() {
    setBusy(true);
    try {
      onUpdated(await questionnairesApi.pinPool(item.id));
      notifyLeadChange();
    } catch (error) {
      onError(error instanceof ApiRequestError ? error.message : "Не удалось закрепить лид");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div id="status-panel" className="scroll-mt-24 space-y-3 rounded-xl border border-border bg-surface p-4 shadow-card sm:p-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Badge tone={leadStatusTone(item.lead_status)}>{leadStatusLabel(item.lead_status)}</Badge>
        <span className="text-xs text-muted">
          Попыток: {item.call_attempts}
          {item.last_call_at ? ` · ${formatDateTime(item.last_call_at)}` : ""}
        </span>
        {item.next_call_at ? (
          <span className="text-xs font-semibold text-status-warning-text">
            Перезвонить {formatDate(item.next_call_at)} {item.next_call_time && `${item.next_call_time} МСК`}
          </span>
        ) : null}
        {item.appointment_at ? (
          <span
            className={
              appointmentDue
                ? "text-xs font-semibold text-status-danger-text"
                : "text-xs font-semibold text-brand-700"
            }
          >
            {item.appointment_kind === "civil" ? "Гражданское дело · " : ""}Приём {formatDate(item.appointment_at)} {item.appointment_time}
            {appointmentDue ? " · сегодня" : ""}
          </span>
        ) : null}
      </div>

      {item.showed_at ? (
        <p className="rounded-lg bg-surface-muted/70 px-3 py-2 text-xs leading-snug text-foreground">
          {item.brought_by_id
            ? "Визит после дожима отмечен. Начисления за визит и договор учитываются отдельно."
            : "Пришёл с первой даты без подтверждения. Менеджеру 10 000 ₽."}
        </p>
      ) : item.appointment_confirmed_at && appointmentDay >= today ? (
        <p className="text-xs font-semibold text-brand-700">Визит подтверждён, офис ждёт.</p>
      ) : missed ? (
        <p className="rounded-lg bg-status-danger-bg px-3 py-2 text-xs leading-snug text-status-danger-text">
          Не пришёл. Можно дать одну новую дату.
        </p>
      ) : null}

      {canConfirm ? (
        <Button type="button" size="sm" disabled={busy} onClick={() => void runVisit(() => questionnairesApi.confirmVisit(item.id))}>
          Подтвердил, что придёт
        </Button>
      ) : null}
      {canShow ? (
        <div className="space-y-1.5">
          <Button
            type="button"
            size="sm"
            disabled={busy}
            className="border-[#7bd500] bg-[#7bd500] text-white hover:opacity-90"
            onClick={() => void runVisit(() => questionnairesApi.markShowed(item.id))}
          >
            {busy ? "…" : "Клиент пришёл в офис"}
          </Button>
          <p className="text-[11px] text-muted">
            Отметьте явку даже если договор пока не заключали. Это не создаёт карточку клиента.
          </p>
        </div>
      ) : null}
      {missed ? (
        <div className="space-y-2">
          {rebookOpen ? (
            <div className="grid gap-2 sm:grid-cols-2">
              <FormField label="Новая дата">
                <Input
                  type="date"
                  value={rebookDate}
                  min={today}
                  onChange={(event) => setRebookDate(event.target.value)}
                />
              </FormField>
              <FormField label="Время (МСК)">
                <Input type="time" value={rebookTime} onChange={e => setRebookTime(e.target.value)} />
              </FormField>
              <FormField label="Менеджер">
                <Select value={rebookManager} onChange={(event) => setRebookManager(event.target.value)}>
                  <option value="">Выберите</option>
                  {managers.map((manager) => (
                    <option key={manager.id} value={manager.id}>
                      {manager.full_name}
                    </option>
                  ))}
                </Select>
              </FormField>
              <FormField label="Что взять с собой">
                <Input value={rebookNote} onChange={(event) => setRebookNote(event.target.value)} />
              </FormField>
              <div className="flex gap-2 sm:col-span-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || !rebookDate || !rebookTime || !rebookManager}
                  onClick={() =>
                    void runVisit(() =>
                      questionnairesApi.rebookVisit(item.id, {
                        appointment_at: rebookDate,
                        appointment_time: rebookTime,
                        appointment_note: rebookNote,
                        manager_id: rebookManager,
                      }),
                    )
                  }
                >
                  Перезаписать
                </Button>
                <Button type="button" size="sm" variant="secondary" onClick={() => setRebookOpen(false)}>
                  Отмена
                </Button>
              </div>
            </div>
          ) : (
            <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => setRebookOpen(true)}>
              Дать новую дату
            </Button>
          )}
        </div>
      ) : null}

      {item.appointment_note ? (
        <p className="rounded-lg bg-surface-muted/70 px-3 py-2 text-xs leading-snug text-muted">
          К визиту: {item.appointment_note}
        </p>
      ) : null}

      {item.lead_status === "unqualified" && item.unqualified_reason ? (
        <p className="rounded-lg bg-status-danger-bg px-3 py-2 text-xs leading-snug text-status-danger-text">
          Некачественный лид: {item.unqualified_reason}
        </p>
      ) : null}

      {converted ? (
        <p className="text-xs text-muted">Лид переведён в клиента — статусы обзвона больше не меняются.</p>
      ) : agentMode ? (
        item.lead_status === "unqualified" ? null : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => onOpenAction("appointment")}
            >
              {item.appointment_at ? "Изменить дату приёма" : "Записать в офис"}
            </Button>
            <span className="text-xs text-muted">Звонки и договор ведёт офис.</span>
          </div>
        )
      ) : (
        <div className="space-y-2">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Действия</p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => onOpenAction("answered")}
            >
              Дозвонились
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => onOpenAction("no_answer")}
            >
              Не дозвонились
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy || item.lead_status === "unqualified"}
              onClick={() => onOpenAction("appointment")}
              className={missed ? "hidden" : undefined}
            >
              {item.appointment_at ? "Изменить приём" : "Записать на приём"}
            </Button>
            {item.lead_status === "unqualified" ? (
              <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void reopen()}>
                Вернуть в работу
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() => onOpenAction("unqualify")}
              >
                Некачественный лид
              </Button>
            )}
          </div>
        </div>
      )}

      {item.pool_intake && openLead && item.pool_accepted_at ? (
        <p className="text-xs text-muted">Закреплён за менеджером и не уйдёт по таймеру.</p>
      ) : null}
      {item.pool_intake && openLead && !item.pool_accepted_at && item.assigned_manager_id === user?.id ? (
        <Button type="button" size="sm" disabled={busy} onClick={() => void pin()}>
          {busy ? "Принимаем…" : "Принять в работу"}
        </Button>
      ) : null}

      {canAssign ? (
        <FormField label="Закреплён за менеджером">
          <Select
            value={item.assigned_manager_id ?? ""}
            disabled={busy}
            onChange={(event) => void assign(event.target.value || null)}
          >
            <option value="">Не закреплён</option>
            {managers.map((manager) => (
              <option key={manager.id} value={manager.id}>
                {manager.full_name}
              </option>
            ))}
          </Select>
        </FormField>
      ) : (
        <p className="text-xs text-muted">
          Менеджер: {item.assigned_manager_name || item.created_by_name || "не закреплён"}
        </p>
      )}
    </div>
  );
}
