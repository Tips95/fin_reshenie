"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { Button, Input, Modal, PageHeader, Toast } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { canCreateCivilCase, canSuperviseLeads } from "@/lib/organization-features";
import type { LeadManagerOption, QuestionnaireBrief } from "@/lib/types";
import { useAuth } from "@/modules/auth/AuthProvider";
import { AcceptLeadForm } from "@/modules/questionnaires/AcceptLeadForm";
import { fieldClass } from "@/modules/questionnaires/form-ui";
import { LeadPoolQueue } from "@/modules/questionnaires/LeadPoolQueue";
import { LeadVisitModal } from "@/modules/questionnaires/LeadVisitModal";
import { PoolEffectiveness } from "@/modules/questionnaires/PoolEffectiveness";
import { OfficeAppointment } from "@/modules/questionnaires/OfficeAppointment";
import { SalesNav } from "@/modules/questionnaires/SalesNav";
import { notifyLeadChange } from "@/modules/questionnaires/useLeadPool";

function personLabel(person: LeadManagerOption): string {
  return person.role === "head_manager" ? `${person.full_name} · начальник отдела` : person.full_name;
}

export default function LeadsPage() {
  const router = useRouter();
  const { user } = useAuth();
  const [selected, setSelected] = useState<QuestionnaireBrief | null>(null);
  const [visit, setVisit] = useState<QuestionnaireBrief | null>(null);
  const [reason, setReason] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: "success" | "error" } | null>(null);
  const [accepting, setAccepting] = useState<QuestionnaireBrief | null>(null);
  const [moving, setMoving] = useState<QuestionnaireBrief | null>(null);
  const [removing, setRemoving] = useState<QuestionnaireBrief | null>(null);
  const [managers, setManagers] = useState<LeadManagerOption[]>([]);
  const [managerId, setManagerId] = useState("");
  const civil = canCreateCivilCase(user);
  const supervises = canSuperviseLeads(user);

  async function run(id: string, action: () => Promise<void>) {
    setBusyId(id);
    try {
      await action();
    } catch (err) {
      setToast({
        message: err instanceof ApiRequestError ? err.message : "Не удалось выполнить действие",
        tone: "error",
      });
    } finally {
      setBusyId(null);
      notifyLeadChange();
    }
  }

  async function openMove(item: QuestionnaireBrief) {
    setMoving(item);
    setManagerId("");
    setManagers([]);
    try {
      setManagers(await questionnairesApi.managers());
    } catch (err) {
      setToast({
        message: err instanceof ApiRequestError ? err.message : "Не удалось загрузить менеджеров",
        tone: "error",
      });
    }
  }

  const subtitle = supervises
    ? "На принятие 20 минут. Закрепите лид за менеджером, чтобы он не перешёл дальше."
    : "Нажмите «Принять в работу» в течение 20 минут. Итог звонка можно записать позже.";

  const moveChoices = managers.filter(
    (person) =>
      (person.role === "manager" || person.role === "head_manager") &&
      person.id !== moving?.assigned_manager_id,
  );

  return (
    <div className="page-stack">
      {toast ? <Toast message={toast.message} tone={toast.tone} onClose={() => setToast(null)} /> : null}
      <Modal
        open={accepting !== null}
        title="Итог звонка"
        description={accepting?.full_name}
        onClose={() => {
          if (busyId) return;
          setAccepting(null);
        }}
      >
        {accepting ? (
          <AcceptLeadForm
            key={accepting.id}
            busy={busyId === accepting.id}
            onSubmit={(payload) => {
              const lead = accepting;
              void run(lead.id, async () => {
                if (lead.pool_accepted_at) await questionnairesApi.logCall(lead.id, payload);
                else await questionnairesApi.acceptPool(lead.id, payload);
                setAccepting(null);
                setToast({
                  message: payload.outcome === "answered" ? "Лид в работе" : "Записали недозвон",
                  tone: "success",
                });
              });
            }}
          />
        ) : null}
      </Modal>
      <Modal
        open={moving !== null}
        title="Передать лид"
        description={
          moving
            ? `${moving.full_name}. Закреплённый лид не уходит по таймеру. Передача на 20 минут снова запускает очередь.`
            : undefined
        }
        onClose={() => {
          if (busyId) return;
          setMoving(null);
        }}
      >
        {moving ? (
          <div className="space-y-3">
            {moveChoices.length === 0 ? (
              <p className="text-sm text-muted">Больше некому передать.</p>
            ) : (
              <select
                className={fieldClass}
                value={managerId}
                onChange={(event) => setManagerId(event.target.value)}
              >
                <option value="">Выберите менеджера</option>
                {moveChoices.map((person) => (
                  <option key={person.id} value={person.id}>
                    {personLabel(person)}
                  </option>
                ))}
              </select>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" disabled={busyId === moving.id} onClick={() => setMoving(null)}>
                Отмена
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={!managerId || busyId === moving.id}
                onClick={() => {
                  const lead = moving;
                  const nextName = moveChoices.find((person) => person.id === managerId)?.full_name;
                  void run(lead.id, async () => {
                    await questionnairesApi.reassignPool(lead.id, managerId);
                    setMoving(null);
                    setToast({ message: nextName ? `Лид у ${nextName} на 20 минут` : "Лид передан", tone: "success" });
                  });
                }}
              >
                {busyId === moving.id ? "Передача..." : "На 20 минут"}
              </Button>
              <Button
                type="button"
                disabled={!managerId || busyId === moving.id}
                onClick={() => {
                  const lead = moving;
                  const nextName = moveChoices.find((person) => person.id === managerId)?.full_name;
                  void run(lead.id, async () => {
                    await questionnairesApi.pinPool(lead.id, managerId);
                    setMoving(null);
                    setToast({ message: nextName ? `Лид закреплён за ${nextName}` : "Лид закреплён", tone: "success" });
                  });
                }}
              >
                {busyId === moving.id ? "Закрепление..." : "Закрепить"}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
      <Modal
        open={removing !== null}
        title="Убрать лид из раздачи"
        description={removing ? `${removing.full_name}. История сохранится в статистике.` : undefined}
        onClose={() => {
          if (busyId) return;
          setRemoving(null);
        }}
      >
        {removing ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Input
              aria-label="Причина архивации"
              placeholder="Причина архивации"
              value={reason}
              maxLength={2000}
              onChange={(event) => setReason(event.target.value)}
            />
            <Button type="button" variant="ghost" disabled={busyId === removing.id} onClick={() => setRemoving(null)}>
              Отмена
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={busyId === removing.id}
              onClick={() => {
                const lead = removing;
                void run(lead.id, async () => {
                  await questionnairesApi.deletePool(lead.id, reason.trim());
                  setRemoving(null);
                  setToast({ message: "Лид убран из раздачи", tone: "success" });
                });
              }}
            >
              {busyId === removing.id ? "Архивация..." : "Архивировать"}
            </Button>
          </div>
        ) : null}
      </Modal>
      {visit ? (
        <LeadVisitModal
          lead={visit}
          busy={busyId === visit.id}
          onClose={() => setVisit(null)}
          onChoose={(visit_kind) => {
            void run(visit.id, async () => {
              const next = await questionnairesApi.createClient(visit.id, { visit_kind });
              setVisit(null);
              if (next.client_id) router.push(`/clients/${next.client_id}`);
            });
          }}
        />
      ) : null}
      {selected ? (
        <Modal open title={selected.full_name} onClose={() => setSelected(null)}>
          <div className="grid gap-2">
            <Button variant="secondary" onClick={() => router.push(`/questionnaires/${selected.id}`)}>
              Анкета
            </Button>
            <Button onClick={() => { setVisit(selected); setSelected(null); }}>На сбор</Button>
            {civil ? (
              <Button
                variant="secondary"
                onClick={() => {
                  const query = new URLSearchParams({
                    questionnaire_id: selected.id,
                    full_name: selected.full_name,
                    phone: selected.phone,
                  });
                  router.push(`/civil-cases/new?${query}`);
                }}
              >
                Гражданское
              </Button>
            ) : null}
            {supervises ? (
              <>
                <Button variant="secondary" onClick={() => { setSelected(null); void openMove(selected); }}>
                  Передать менеджеру
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => { setReason(""); setRemoving(selected); setSelected(null); }}
                >
                  Архивировать
                </Button>
              </>
            ) : (
              (["owner", "head_manager"] as const).map((target) => (
                <Button
                  key={target}
                  variant="secondary"
                  onClick={() => {
                    setSelected(null);
                    void run(selected.id, async () => {
                      await questionnairesApi.transferPool(selected.id, target);
                      setToast({ message: "Лид передан", tone: "success" });
                    });
                  }}
                >
                  {target === "owner" ? "Руководителю" : "Начальнику отдела"}
                </Button>
              ))
            )}
          </div>
        </Modal>
      ) : null}
      <SalesNav active="incoming" />
      <PageHeader title="Входящие" subtitle={subtitle} action={user && ["manager", "head_manager", "owner"].includes(user.role) ? <OfficeAppointment /> : undefined} />
      <LeadPoolQueue
        actions={(lead) => (
          <>
            {lead.assigned_manager_id === user?.id ? (
              <>
                {!lead.pool_accepted_at && lead.lead_status !== "unqualified" && lead.lead_status !== "converted" ? (
                  <Button
                    size="sm"
                    disabled={Boolean(busyId)}
                    onClick={() => {
                      void run(lead.id, async () => {
                        await questionnairesApi.pinPool(lead.id);
                        setToast({ message: "Лид закреплён за вами", tone: "success" });
                      });
                    }}
                  >
                    {busyId === lead.id ? "Принимаем…" : "Принять в работу"}
                  </Button>
                ) : null}
                <Button size="sm" variant={lead.pool_accepted_at ? "primary" : "secondary"} disabled={Boolean(busyId)} onClick={() => setAccepting(lead)}>
                  Итог звонка
                </Button>
              </>
            ) : null}
            {supervises && lead.pool_needs_attention ? (
              <Button size="sm" disabled={Boolean(busyId)} onClick={() => void openMove(lead)}>
                Назначить
              </Button>
            ) : null}
            <Button size="sm" variant="secondary" disabled={Boolean(busyId)} onClick={() => setSelected(lead)}>
              Действия
            </Button>
          </>
        )}
      />
      {supervises ? <PoolEffectiveness /> : null}
    </div>
  );
}
