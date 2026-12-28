"use client";

import { useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";

import { BackLink, Button, EmptyState, LoadingState, Toast } from "@/components/ui";
import { ApiRequestError, getDuplicateClientId, questionnairesApi } from "@/lib/api-client";
import {
  canAssignLeads,
  canOpenClientCards,
  isCallOperator,
  isRemoteAgent,
} from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";
import { useListBackHref } from "@/lib/view-memory";
import { CallDeskCard } from "@/modules/questionnaires/CallDeskForm";
import { CallHistoryTimeline } from "@/modules/questionnaires/CallHistoryTimeline";
import {
  DeleteLeadModal,
  LeadClientHeader,
} from "@/modules/questionnaires/LeadClientHeader";
import { LeadActionModal, type LeadActionKind } from "@/modules/questionnaires/LeadActionModal";
import { LeadComments } from "@/modules/questionnaires/LeadComments";
import { LeadOverview } from "@/modules/questionnaires/LeadOverview";
import { LeadPanel } from "@/modules/questionnaires/LeadPanel";
import { LeadVisitModal } from "@/modules/questionnaires/LeadVisitModal";
import { notifyLeadChange } from "@/modules/questionnaires/useLeadPool";
import { LeadSectionNav, useActiveLeadSection } from "@/modules/questionnaires/LeadSectionNav";
import { QuestionnaireForm } from "@/modules/questionnaires/QuestionnaireForm";
import {
  formToPayload,
  questionnaireToForm,
  type QuestionnaireFormValue,
} from "@/modules/questionnaires/defaults";
import {
  UnsavedChangesGuard,
  questionnaireFormSnapshot,
} from "@/modules/questionnaires/UnsavedChangesGuard";
import type { LeadManagerOption, Questionnaire, VisitKind } from "@/lib/types";

export default function QuestionnaireDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { user } = useAuth();
  const [item, setItem] = useState<Questionnaire | null>(null);
  const [form, setForm] = useState<QuestionnaireFormValue | null>(null);
  const [baseline, setBaseline] = useState<string>("");
  const [managers, setManagers] = useState<LeadManagerOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [creatingClient, setCreatingClient] = useState(false);
  const [choosingVisit, setChoosingVisit] = useState(false);
  const [markingShowed, setMarkingShowed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [panelForm, setPanelForm] = useState<LeadActionKind>(null);
  const [toast, setToast] = useState<{ message: string; tone: "success" | "error" | "info" } | null>(
    null,
  );
  const [leaveHref, setLeaveHref] = useState<string | null>(null);
  const { active, scrollTo } = useActiveLeadSection();
  const agentMode = isRemoteAgent(user);
  const listBackHref = useListBackHref(null, agentMode ? "/agent" : "/questionnaires");

  const dirty = useMemo(() => {
    if (!form || !baseline) return false;
    return questionnaireFormSnapshot(formToPayload(form)) !== baseline;
  }, [form, baseline]);

  useEffect(() => {
    let flash = false;
    try {
      flash = sessionStorage.getItem("lead-saved-flash") === "1";
      if (flash) sessionStorage.removeItem("lead-saved-flash");
    } catch {
      flash = false;
    }
    if (!flash) return;
    setToast({ message: "Лид сохранён", tone: "success" });
  }, []);

  useEffect(() => {
    void (async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const data = await questionnairesApi.get(params.id);
        const nextForm = questionnaireToForm(data);
        setItem(data);
        setForm(nextForm);
        setBaseline(questionnaireFormSnapshot(formToPayload(nextForm)));
      } catch (error) {
        setLoadError(error instanceof ApiRequestError ? error.message : "Не удалось открыть анкету");
      } finally {
        setLoading(false);
      }
    })();
  }, [params.id, reloadKey]);

  useEffect(() => {
    if (!canAssignLeads(user)) return;
    void (async () => {
      try {
        setManagers(await questionnairesApi.managers());
      } catch {
        setManagers([]);
      }
    })();
  }, [user]);

  async function saveQuestionnaire() {
    if (!form) return;
    setSaving(true);
    try {
      // Запись меняется отдельно в окне приёма. Черновик анкеты не должен её перезаписать.
      const updated = await questionnairesApi.update(params.id, formToPayload(form, false));
      const nextForm = questionnaireToForm(updated);
      setItem(updated);
      setForm(nextForm);
      setBaseline(questionnaireFormSnapshot(formToPayload(nextForm)));
      setToast({ message: "Изменения сохранены", tone: "success" });
    } catch (error) {
      setToast({
        message: error instanceof ApiRequestError ? error.message : "Не удалось сохранить",
        tone: "error",
      });
      throw error;
    } finally {
      setSaving(false);
    }
  }

  function discardChanges() {
    if (!item) return;
    const nextForm = questionnaireToForm(item);
    setForm(nextForm);
    setBaseline(questionnaireFormSnapshot(formToPayload(nextForm)));
  }

  async function handlePdf() {
    // PDF строится с сервера: сначала сохраняем форму, иначе график рассрочки
    // из несохранённых долгов на экране в файл не попадёт.
    if (dirty) {
      try {
        await saveQuestionnaire();
      } catch {
        return;
      }
    }
    setDownloading(true);
    try {
      await questionnairesApi.downloadPdf(params.id, `anketa_${params.id.slice(0, 8)}.pdf`);
    } catch (error) {
      setToast({
        message: error instanceof ApiRequestError ? error.message : "Не удалось скачать PDF",
        tone: "error",
      });
    } finally {
      setDownloading(false);
    }
  }

  async function handleCreateClient(visitKind?: VisitKind) {
    if (item?.pool_intake && !visitKind) {
      setChoosingVisit(true);
      return;
    }
    setChoosingVisit(false);
    if (dirty) {
      try {
        await saveQuestionnaire();
      } catch {
        return;
      }
    }
    setCreatingClient(true);
    try {
      const updated = await questionnairesApi.createClient(params.id, visitKind ? { visit_kind: visitKind } : undefined);
      if (updated.pool_intake) notifyLeadChange();
      setItem(updated);
      const nextForm = questionnaireToForm(updated);
      setForm(nextForm);
      setBaseline(questionnaireFormSnapshot(formToPayload(nextForm)));
      if (updated.client_id) {
        router.push(`/clients/${updated.client_id}`);
      }
    } catch (error) {
      const clientId = getDuplicateClientId(error);
      if (clientId) {
        setToast({
          message: "Клиент с такими данными уже есть — можно открыть его карточку",
          tone: "info",
        });
        router.push(`/clients/${clientId}`);
        return;
      }
      setToast({
        message:
          error instanceof ApiRequestError
            ? error.message
            : "Не удалось создать клиента. Проверьте ФИО и телефон.",
        tone: "error",
      });
    } finally {
      setCreatingClient(false);
    }
  }

  async function handleFollowup() {
    if (!item) return;
    const active = Boolean(item.followup_requested_at);
    try {
      setItem(
        active
          ? await questionnairesApi.cancelFollowup(item.id)
          : await questionnairesApi.requestFollowup(item.id),
      );
      setToast({
        message: active
          ? "Дожим снят. Лид убран из очереди колл-центра."
          : "Лид у колл-центра. Его видно в очереди «Дожим».",
        tone: "success",
      });
    } catch (error) {
      setToast({
        message:
          error instanceof ApiRequestError
            ? error.message
            : active
              ? "Не удалось снять дожим"
              : "Не удалось передать на дожим",
        tone: "error",
      });
    }
  }

  async function handleMarkShowed() {
    if (!item || markingShowed) return;
    setMarkingShowed(true);
    try {
      setItem(await questionnairesApi.markShowed(item.id));
      if (item.pool_intake) notifyLeadChange();
      setToast({
        message: "Явка отмечена. Договор можно создать позже.",
        tone: "success",
      });
    } catch (error) {
      setToast({
        message: error instanceof ApiRequestError ? error.message : "Не удалось отметить явку",
        tone: "error",
      });
    } finally {
      setMarkingShowed(false);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      await questionnairesApi.remove(params.id);
      router.replace("/questionnaires");
    } catch (error) {
      setToast({
        message: error instanceof ApiRequestError ? error.message : "Не удалось удалить",
        tone: "error",
      });
      setDeleting(false);
      setDeleteOpen(false);
    }
  }

  if (loadError && !item) {
    return (
      <div className="page-stack">
        <BackLink href={listBackHref}>
          {agentMode ? "В кабинет" : "К списку лидов"}
        </BackLink>
        <EmptyState
          action={
            <Button type="button" onClick={() => setReloadKey((key) => key + 1)}>
              Повторить
            </Button>
          }
        >
          {loadError}
        </EmptyState>
      </div>
    );
  }

  if (loading || !form || !item) {
    return <LoadingState text="Загрузка карточки..." />;
  }

  return (
    <div className="page-stack">
      <UnsavedChangesGuard
        dirty={dirty && !saving && !deleting}
        saving={saving}
        onSave={saveQuestionnaire}
        requestHref={leaveHref}
        onRequestHandled={() => setLeaveHref(null)}
        title="Сохранить анкету перед выходом?"
        description="Есть несохранённые изменения. Если уйдёте сейчас — они пропадут."
      />
      {choosingVisit ? (
        <LeadVisitModal
          lead={item}
          busy={creatingClient || saving}
          onClose={() => setChoosingVisit(false)}
          onChoose={(kind) => void handleCreateClient(kind)}
        />
      ) : null}
      <DeleteLeadModal
        open={deleteOpen}
        deleting={deleting}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => void handleDelete()}
      />
      <LeadActionModal
        item={item}
        kind={panelForm}
        onClose={() => setPanelForm(null)}
        onUpdated={(next) => {
          setItem(next);
          const nextForm = questionnaireToForm(next);
          if (!dirty) {
            setForm(nextForm);
            setBaseline(questionnaireFormSnapshot(formToPayload(nextForm)));
          } else {
            setForm((prev) =>
              prev
                ? {
                    ...prev,
                    appointment_at: next.appointment_at,
                    appointment_note: next.appointment_note ?? "",
                  }
                : nextForm,
            );
          }
        }}
        onError={(message) => setToast({ message, tone: "error" })}
      />
      {toast ? (
        <Toast message={toast.message} tone={toast.tone} onClose={() => setToast(null)} />
      ) : null}

      <BackLink href={agentMode ? "/agent" : listBackHref}>
        {isCallOperator(user) ? "К воронке" : agentMode ? "К моим клиентам" : "К списку лидов"}
      </BackLink>

      <LeadClientHeader
        item={item}
        agentMode={agentMode}
        canDelete={user?.role === "owner"}
        canHandoff={!isCallOperator(user) && !agentMode}
        canMarkShowed={!isCallOperator(user) && !agentMode}
        onRequestFollowup={() => void handleFollowup()}
        onMarkShowed={() => void handleMarkShowed()}
        markingShowed={markingShowed}
        deleting={deleting}
        creatingClient={creatingClient || saving}
        canOpenClient={canOpenClientCards(user)}
        canCreateClient={!isCallOperator(user) && !item.civil_case_id && item.lead_status !== "unqualified"}
        onCallAnswered={() => setPanelForm("answered")}
        onCallNoAnswer={() => setPanelForm("no_answer")}
        onBookAppointment={() => setPanelForm("appointment")}
        onUnqualify={() => setPanelForm("unqualify")}
        onCreateClient={() => void handleCreateClient()}
        onOpenClient={() => {
          const href = `/clients/${item.client_id}`;
          if (dirty) setLeaveHref(href);
          else router.push(href);
        }}
        onDelete={() => setDeleteOpen(true)}
      />

      {isCallOperator(user) ? (
        <div className="space-y-4">
          <CallDeskCard
            item={item}
            onUpdated={setItem}
            onError={(message) => setToast({ message, tone: "error" })}
          />
          <LeadPanel
            item={item}
            visitRole="operator"
            managers={managers}
            canAssign={canAssignLeads(user)}
            onOpenAction={setPanelForm}
            onUpdated={setItem}
            onError={(message) => setToast({ message, tone: "error" })}
          />
          <CallHistoryTimeline calls={item.calls} />
        </div>
      ) : (
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <LeadSectionNav active={active} onSelect={scrollTo} />

        <div className="min-w-0 flex-1 space-y-4">
          <LeadOverview
            item={item}
            form={form}
            onChange={(partial) => {
              setForm((prev) => (prev ? { ...prev, ...partial } : prev));
            }}
            onApplyServiceCost={(cost) => {
              setForm((prev) => (prev ? { ...prev, service_cost: cost } : prev));
            }}
          />

          <LeadPanel
            item={item}
            visitRole={user?.role === "owner" ? "owner" : agentMode ? "agent" : "office"}
            agentMode={agentMode}
            managers={managers}
            canAssign={canAssignLeads(user)}
            onOpenAction={setPanelForm}
            onUpdated={(next) => {
              setItem(next);
              const nextForm = questionnaireToForm(next);
              if (!dirty) {
                setForm(nextForm);
                setBaseline(questionnaireFormSnapshot(formToPayload(nextForm)));
              } else {
                setForm((prev) =>
                  prev
                    ? {
                        ...prev,
                        appointment_at: next.appointment_at,
                        appointment_note: next.appointment_note ?? "",
                      }
                    : nextForm,
                );
              }
            }}
            onError={(message) => setToast({ message, tone: "error" })}
          />

          <QuestionnaireForm
            value={form}
            onChange={setForm}
            onSubmit={() => void saveQuestionnaire().catch(() => undefined)}
            saving={saving}
            dirty={dirty}
            onDiscard={discardChanges}
            submitLabel="Сохранить изменения"
            showAppointmentInContacts={false}
            hideHistoryHint
            extraActions={
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={downloading}
                onClick={() => void handlePdf()}
              >
                {downloading ? "PDF..." : "Скачать PDF"}
              </Button>
            }
          />

          <LeadComments
            item={item}
            agentMode={agentMode}
            onUpdated={setItem}
            onError={(message) => setToast({ message, tone: "error" })}
          />

          {agentMode ? null : <CallHistoryTimeline calls={item.calls} />}
        </div>
      </div>
      )}
    </div>
  );
}
