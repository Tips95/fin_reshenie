"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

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

export function CallDeskForm() {
  const router = useRouter();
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
      const existingId = getDuplicateQuestionnaireId(err);
      if (existingId) {
        setError(
          err instanceof ApiRequestError
            ? err.message
            : "Этот номер уже есть в воронке",
        );
        router.push(`/questionnaires/${existingId}`);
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
  const [fullName, setFullName] = useState(item.full_name);
  const [phone, setPhone] = useState(item.phone);
  const [situation, setSituation] = useState(item.notes || "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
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
      onError(error instanceof ApiRequestError ? error.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-border bg-surface p-4 shadow-card sm:p-5">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Карточка звонка</p>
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
    </section>
  );
}
