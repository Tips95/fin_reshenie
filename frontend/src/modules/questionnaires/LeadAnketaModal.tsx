"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { Badge, Button, EmptyState, LoadingState, Modal } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import { leadStatusLabel, leadStatusTone } from "@/lib/format";
import { canAssignLeads } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";
import { CallHistoryTimeline } from "@/modules/questionnaires/CallHistoryTimeline";
import { LeadActionModal, type LeadActionKind } from "@/modules/questionnaires/LeadActionModal";
import { LeadOverview } from "@/modules/questionnaires/LeadOverview";
import { LeadPanel } from "@/modules/questionnaires/LeadPanel";
import { questionnaireToForm } from "@/modules/questionnaires/defaults";
import type { LeadManagerOption, Questionnaire } from "@/lib/types";

function titleOf(item: Questionnaire): string {
  const name = item.full_name.trim();
  if (name) return name;
  const phone = formatPhoneDisplay(item.phone);
  return phone === "—" ? "Лид без имени" : phone;
}

export function LeadAnketaModal({
  id,
  onClose,
  onChanged,
}: {
  id: string;
  onClose: () => void;
  onChanged?: (next: Questionnaire) => void;
}) {
  const { user } = useAuth();
  const [item, setItem] = useState<Questionnaire | null>(null);
  const [managers, setManagers] = useState<LeadManagerOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [panelForm, setPanelForm] = useState<LeadActionKind>(null);
  const [handoffBusy, setHandoffBusy] = useState(false);

  const canAssign = canAssignLeads(user);
  const agentMode = user?.role === "agent";
  const canHandoff =
    user?.role === "manager" || user?.role === "head_manager" || user?.role === "owner";
  const visitRole =
    user?.role === "owner" ? "owner" : agentMode ? "agent" : user?.role === "operator" ? "operator" : "office";

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void (async () => {
      try {
        const [detail, managerRows] = await Promise.all([
          questionnairesApi.get(id),
          canAssign ? questionnairesApi.managers().catch(() => [] as LeadManagerOption[]) : Promise.resolve([]),
        ]);
        if (cancelled) return;
        setItem(detail);
        setManagers(managerRows);
      } catch (err) {
        if (cancelled) return;
        setLoadError(err instanceof ApiRequestError ? err.message : "Не удалось открыть анкету");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, canAssign]);

  function apply(next: Questionnaire) {
    setItem(next);
    onChanged?.(next);
  }

  async function toggleFollowup() {
    if (!item || handoffBusy) return;
    const active = Boolean(item.followup_requested_at);
    setHandoffBusy(true);
    setActionError(null);
    try {
      const next = active
        ? await questionnairesApi.cancelFollowup(item.id)
        : await questionnairesApi.requestFollowup(item.id);
      apply(next);
    } catch (err) {
      setActionError(
        err instanceof ApiRequestError
          ? err.message
          : active
            ? "Не удалось снять дожим"
            : "Не удалось передать на дожим",
      );
    } finally {
      setHandoffBusy(false);
    }
  }

  const title = item ? titleOf(item) : "Анкета";
  const tel = item ? phoneToTelHref(item.phone) : null;
  const form = item ? questionnaireToForm(item) : null;

  return (
    <>
      <Modal
        open
        size="2xl"
        onClose={panelForm ? () => undefined : onClose}
        title={title}
        description="Компактный просмотр. Полная анкета — по ссылке ниже."
      >
        {loading ? (
          <LoadingState text="Загрузка анкеты..." />
        ) : loadError || !item || !form ? (
          <EmptyState
            action={
              <Button type="button" variant="secondary" onClick={onClose}>
                Закрыть
              </Button>
            }
          >
            {loadError || "Анкета не найдена"}
          </EmptyState>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Badge tone={leadStatusTone(item.lead_status)}>{leadStatusLabel(item.lead_status)}</Badge>
                {item.followup_requested_at && !item.showed_at ? <Badge tone="warning">Дожим</Badge> : null}
                {tel ? (
                  <a href={tel} className="text-sm tabular-nums text-brand-700 hover:text-brand-600">
                    {formatPhoneDisplay(item.phone)}
                  </a>
                ) : (
                  <span className="text-sm tabular-nums text-muted">{formatPhoneDisplay(item.phone)}</span>
                )}
                {item.assigned_manager_name ? (
                  <span className="text-xs text-muted">· {item.assigned_manager_name}</span>
                ) : null}
              </div>
              {canHandoff && item.lead_status !== "unqualified" && !item.showed_at ? (
                <Button
                  type="button"
                  size="sm"
                  variant={item.followup_requested_at ? "danger" : "primary"}
                  className={
                    item.followup_requested_at
                      ? "shrink-0 self-start"
                      : "shrink-0 self-start border-status-warning-solid bg-status-warning-solid text-white hover:opacity-90"
                  }
                  disabled={handoffBusy}
                  onClick={() => void toggleFollowup()}
                >
                  {handoffBusy ? "…" : item.followup_requested_at ? "Снять дожим" : "Дожим"}
                </Button>
              ) : null}
            </div>

            {actionError ? <p className="alert-danger">{actionError}</p> : null}

            <LeadOverview item={item} form={form} />

            <LeadPanel
              item={item}
              visitRole={visitRole}
              agentMode={agentMode}
              managers={managers}
              canAssign={canAssign}
              onOpenAction={setPanelForm}
              onUpdated={apply}
              onError={setActionError}
            />

            <CallHistoryTimeline calls={item.calls} />

            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
              <Link href={`/questionnaires/${item.id}`}>
                <Button type="button" size="sm">
                  Открыть полную анкету
                </Button>
              </Link>
              {item.client_id ? (
                <Link href={`/clients/${item.client_id}`} className="link-brand text-sm">
                  Карточка клиента
                </Link>
              ) : null}
              <Button type="button" size="sm" variant="secondary" className="ml-auto" onClick={onClose}>
                Закрыть
              </Button>
            </div>
          </div>
        )}
      </Modal>
      {item && panelForm ? (
        <LeadActionModal
          item={item}
          kind={panelForm}
          onClose={() => setPanelForm(null)}
          onUpdated={(next) => {
            apply(next);
            setPanelForm(null);
          }}
          onError={setActionError}
        />
      ) : null}
    </>
  );
}
