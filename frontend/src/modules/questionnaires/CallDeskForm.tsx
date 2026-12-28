"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAuth } from "@/modules/auth/AuthProvider";
import { notifyLeadChange } from "./useLeadPool";
import { LeadComments } from "./LeadComments";

import { BackLink, Button, FormField, Input, PhoneInput, Select } from "@/components/ui";
import { ApiRequestError, getDuplicateQuestionnaireId, questionnairesApi } from "@/lib/api-client";
import { addDaysIsoDate, todayIsoDate } from "@/lib/format";
import { PHONE_PREFIX } from "@/lib/phone";
import type { LeadManagerOption, Questionnaire } from "@/lib/types";

type Disposition = "booked" | "callback" | "no_answer" | "not_fit";

const OUTCOMES: Array<{ id: Disposition; label: string; hint: string }> = [
  { id: "booked", label: "Записать на приём", hint: "Дата и менеджер" },
  { id: "callback", label: "Перезвонить", hint: "Договорились о другом дне" },
  { id: "no_answer", label: "Не дозвонились", hint: "Повтор завтра" },
  { id: "not_fit", label: "Не подходит", hint: "Закрыть лид" },
];

const fieldClass =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground shadow-soft outline-none focus:border-brand-600";

function emptyDraft() {
  return {
    phone: "",
    fullName: "",
    situation: "",
    disposition: "booked" as Disposition,
    appointmentAt: addDaysIsoDate(1),
    appointmentTime: "",
    appointmentNote: "",
    nextCallAt: addDaysIsoDate(1),
    managerId: "",
    reason: "",
  };
}

export type DeskMatch = {
  id: string;
  phone: string;
  message: string;
  manager: string;
  canOpen: boolean;
  canClaim: boolean;
};

export function deskMatch(error: unknown, phone: string): DeskMatch | null {
  if (!(error instanceof ApiRequestError)) return null;
  const detail = error.detail;
  if (!detail || typeof detail !== "object" || !("code" in detail) || detail.code !== "duplicate_questionnaire") return null;
  const openId = getDuplicateQuestionnaireId(error);
  const claimId = "desk_claim_id" in detail && typeof detail.desk_claim_id === "string" ? detail.desk_claim_id : null;
  const id = claimId || openId;
  if (!id) return null;
  return {
    id, phone, message: error.message, canOpen: Boolean(openId), canClaim: Boolean(claimId),
    manager: "manager_name" in detail && typeof detail.manager_name === "string" ? detail.manager_name : "",
  };
}

export function DeskDuplicate({ match, note }: { match: DeskMatch; note: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = "/questionnaires/" + match.id;
  async function claim() {
    setBusy(true);
    setError("");
    try {
      await questionnairesApi.claimDesk(match.id, match.phone, note.trim());
      notifyLeadChange();
      router.push(path);
    } catch (reason) {
      setError(reason instanceof ApiRequestError ? reason.message : "Не удалось закрепить лид");
      setBusy(false);
    }
  }
  return (
    <section role="status" className="space-y-2 rounded-xl border border-brand-200 bg-brand-50 p-4 text-sm">
      <p className="font-semibold">{match.message}</p>
      {match.manager && <p>Менеджер · {match.manager}</p>}
      {match.canClaim && <p>Лид появится в «Моих лидах». Менеджер и запись на приём сохранятся.
        {note.trim() && " Текст обращения добавится в комментарии."} Остальные данные можно изменить в карточке.</p>}
      {error && <p className="text-danger">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        {match.canClaim && <Button type="button" disabled={busy} onClick={() => void claim()}>
          {busy ? "Сохраняем…" : "Взять в мои лиды"}
        </Button>}
        {match.canOpen && <Link className="link-brand" href={path}>Открыть карточку</Link>}
      </div>
    </section>
  );
}

export function CallDeskForm() {
  const [duplicate, setDuplicate] = useState<DeskMatch | null>(null);
  const [draft, setDraft] = useState(emptyDraft);
  const [managers, setManagers] = useState<LeadManagerOption[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ id: string; title: string } | null>(null);

  useEffect(() => {
    void questionnairesApi
      .managers()
      .then(setManagers)
      .catch(() => setManagers([]));
  }, []);

  function patch(partial: Partial<ReturnType<typeof emptyDraft>>) {
    if (partial.phone !== undefined) setDuplicate(null);
    setDraft((prev) => ({ ...prev, ...partial }));
  }

  async function submit() {
    const situation = draft.situation.trim();
    const phone = draft.phone.trim();
    if (!phone || phone === PHONE_PREFIX) {
      setError("Укажите номер телефона");
      return;
    }
    if (!situation) {
      setError("Коротко опишите ситуацию клиента");
      return;
    }
    if (draft.disposition === "booked" && !draft.managerId) {
      setError("Выберите менеджера, к кому записать");
      return;
    }
    if (draft.disposition === "booked" && (!draft.appointmentAt || !draft.appointmentTime)) {
      setError("Укажите дату и время приёма");
      return;
    }
    if (draft.disposition === "callback" && !draft.nextCallAt) {
      setError("Укажите дату перезвона");
      return;
    }
    if (draft.disposition === "not_fit" && !draft.reason.trim()) {
      setError("Напишите, почему клиент не подходит");
      return;
    }

    setSaving(true);
    setError(null);
    setDuplicate(null);
    try {
      const created = await questionnairesApi.createDesk({
        phone,
        full_name: draft.fullName.trim(),
        situation,
        disposition: draft.disposition,
        appointment_time: draft.disposition === "booked" ? draft.appointmentTime : null,
        appointment_at: draft.disposition === "booked" ? draft.appointmentAt : null,
        appointment_note:
          draft.disposition === "booked" ? draft.appointmentNote.trim() || null : null,
        next_call_at:
          draft.disposition === "callback"
            ? draft.nextCallAt
            : draft.disposition === "no_answer"
              ? draft.nextCallAt || addDaysIsoDate(1)
              : null,
        manager_id: draft.disposition === "booked" ? draft.managerId : draft.managerId || null,
        reason: draft.disposition === "not_fit" ? draft.reason.trim() : null,
      });
      setSaved({
        id: created.id,
        title: created.full_name.trim() || created.phone,
      });
      setDraft(emptyDraft());
    } catch (err) {
      const match = deskMatch(err, phone);
      if (match) {
        setDuplicate(match);
        return;
      }
      setError(err instanceof ApiRequestError ? err.message : "Не удалось сохранить звонок");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="page-stack">
      <PageIntro />
      {saved ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-success-border bg-status-success-bg px-4 py-3 text-sm text-status-success-text">
          <span>Звонок сохранён: {saved.title}</span>
          <Link href={`/questionnaires/${saved.id}`} className="font-semibold underline">
            Открыть карточку
          </Link>
        </div>
      ) : null}
      {error ? <p className="alert-danger">{error}</p> : null}
      {duplicate && duplicate.phone === draft.phone.trim() &&
        <DeskDuplicate match={duplicate} note={draft.situation} />}

      <form
        className="space-y-4 rounded-xl border border-border bg-surface p-4 shadow-card sm:p-5"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <FormField label="Телефон" required>
            <PhoneInput value={draft.phone} onValueChange={(phone) => patch({ phone })} autoFocus />
          </FormField>
          <FormField label="Как представился">
            <Input
              value={draft.fullName}
              onChange={(event) => patch({ fullName: event.target.value })}
              placeholder="Имя или фамилия"
            />
          </FormField>
        </div>

        <FormField label="Ситуация клиента" required>
          <textarea
            className={fieldClass}
            rows={4}
            value={draft.situation}
            placeholder="Долги, что случилось, когда удобно прийти — в двух-трёх фразах"
            onChange={(event) => patch({ situation: event.target.value })}
          />
        </FormField>

        <div>
          <p className="mb-1.5 text-xs font-medium text-muted">Чем закончился звонок</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {OUTCOMES.map((item) => {
              const active = draft.disposition === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => patch({ disposition: item.id })}
                  className={
                    active
                      ? "rounded-lg border border-brand-600 bg-brand-50 px-3 py-2 text-left"
                      : "rounded-lg border border-border bg-surface px-3 py-2 text-left hover:border-border-strong"
                  }
                >
                  <span className="block text-sm font-semibold text-foreground">{item.label}</span>
                  <span className="block text-xs text-muted">{item.hint}</span>
                </button>
              );
            })}
          </div>
        </div>

        {draft.disposition === "booked" ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField label="Дата приёма" required>
              <Input
                type="date"
                min={todayIsoDate()}
                value={draft.appointmentAt}
                onChange={(event) => patch({ appointmentAt: event.target.value })}
              />
            </FormField>
            <FormField label="Время встречи (МСК)" required>
              <Input type="time" value={draft.appointmentTime} onChange={e => patch({ appointmentTime: e.target.value })} />
            </FormField>
            <FormField label="Менеджер" required>
              <Select
                value={draft.managerId}
                onChange={(event) => patch({ managerId: event.target.value })}
              >
                <option value="">Выберите</option>
                {managers.map((manager) => (
                  <option key={manager.id} value={manager.id}>
                    {manager.full_name}
                  </option>
                ))}
              </Select>
            </FormField>
            <FormField label="К визиту">
              <Input
                value={draft.appointmentNote}
                placeholder="После обеда, с паспортом"
                onChange={(event) => patch({ appointmentNote: event.target.value })}
              />
            </FormField>
          </div>
        ) : null}

        {draft.disposition === "callback" || draft.disposition === "no_answer" ? (
          <FormField label={draft.disposition === "no_answer" ? "Когда перезвонить" : "Дата перезвона"} required>
            <Input
              type="date"
              min={todayIsoDate()}
              value={draft.nextCallAt}
              onChange={(event) => patch({ nextCallAt: event.target.value })}
            />
          </FormField>
        ) : null}

        {draft.disposition === "not_fit" ? (
          <FormField label="Почему не подходит" required>
            <Input
              value={draft.reason}
              placeholder="Маленький долг, другой город, отказ"
              onChange={(event) => patch({ reason: event.target.value })}
            />
          </FormField>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={saving}>
            {saving ? "Сохранение..." : "Сохранить звонок"}
          </Button>
          <span className="text-xs text-muted">После сохранения форма очистится для следующего звонка.</span>
        </div>
      </form>
    </div>
  );
}

function PageIntro() {
  return (
    <div className="space-y-2">
      <BackLink href="/questionnaires">К дожиму</BackLink>
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">Свой звонок</h1>
        <p className="mt-1 text-sm text-muted">
          Обычно заявки идут через менеджера, а вам — вкладка «Дожим». Эту форму используйте редко: если сами взяли номер и сразу записываете итог.
        </p>
      </div>
    </div>
  );
}

export function CallDeskCard({
  item,
  onUpdated,
  onError,
}: {
  item: Questionnaire;
  onUpdated: (next: Questionnaire) => void;
  onError: (message: string) => void;
}) {
  const { user } = useAuth();
  const [duplicate, setDuplicate] = useState<DeskMatch | null>(null);
  const [fullName, setFullName] = useState(item.full_name);
  const [phone, setPhone] = useState(item.phone);
  const [situation, setSituation] = useState(item.notes || "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDuplicate(null);
    setFullName(item.full_name);
    setPhone(item.phone);
    setSituation(item.notes || "");
  }, [item.full_name, item.id, item.notes, item.phone]);

  async function save() {
    if (!situation.trim()) {
      onError("Опишите ситуацию клиента");
      return;
    }
    setSaving(true);
    try {
      onUpdated(
        await questionnairesApi.updateDesk(item.id, {
          phone,
          full_name: fullName.trim(),
          situation: situation.trim(),
        }),
      );
    } catch (error) {
      const match = deskMatch(error, phone);
      if (match) setDuplicate(match);
      else onError(error instanceof ApiRequestError ? error.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-border bg-surface p-4 shadow-card sm:p-5">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Карточка звонка</p>
      {user?.role === "operator" && item.desk_owner_id === user.id &&
        <p className="text-sm font-medium text-brand-700">У вас на сопровождении · Мои лиды</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField label="Телефон">
          <PhoneInput value={phone} onValueChange={setPhone} />
        </FormField>
        <FormField label="Как представился">
          <Input value={fullName} onChange={(event) => setFullName(event.target.value)} />
        </FormField>
      </div>
      <FormField label="Ситуация клиента">
        <textarea
          className={fieldClass}
          rows={4}
          value={situation}
          onChange={(event) => setSituation(event.target.value)}
        />
      </FormField>
      <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>
        {saving ? "Сохранение..." : "Сохранить"}
      </Button>
      {duplicate && duplicate.phone === phone && <DeskDuplicate match={duplicate} note="" />}
      {user?.role === "operator" &&
        <LeadComments item={item} agentMode={false} onUpdated={onUpdated} onError={onError} />}
    </section>
  );
}
