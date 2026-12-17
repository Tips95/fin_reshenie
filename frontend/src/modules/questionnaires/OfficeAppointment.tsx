"use client";

import { useState } from "react";
import Link from "next/link";
import { Button, FormField, Input, Modal, PhoneInput, Select } from "@/components/ui";
import { ApiRequestError, civilCasesApi, getDuplicateQuestionnaireId, questionnairesApi } from "@/lib/api-client";
import { formatDate, todayIsoDate } from "@/lib/format";
import { validatePhone } from "@/lib/validation";
import type { CivilCase, Questionnaire } from "@/lib/types";

type Props = {
  civil?: boolean;
  onCreated?: (lead: Questionnaire) => void;
  existing?: CivilCase;
  onUpdated?: (item: CivilCase) => void;
};

export function OfficeAppointment(props: Props) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<Questionnaire | null>(null);
  const item = props.existing;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {item?.appointment_at && <span className="text-sm font-medium">
        Приём {formatDate(item.appointment_at)} · {item.appointment_time} МСК
      </span>}
      <Button type="button" onClick={() => { setOpen(true); setSaved(null); }}>
        {item?.appointment_at ? "Изменить приём" : "Записать на приём"}
      </Button>
      {open && <BookingForm {...props} close={() => setOpen(false)} saved={lead => {
        setSaved(lead);
        props.onCreated?.(lead);
      }} />}
      {saved && <Link className="text-sm text-brand-700 underline" href={`/questionnaires/${saved.id}`}>
        {saved.full_name} · {formatDate(saved.appointment_at!)} в {saved.appointment_time}
      </Link>}
    </div>
  );
}

function BookingForm({ existing, civil, onUpdated, close, saved }: Props & {
  close: () => void;
  saved: (lead: Questionnaire) => void;
}) {
  const today = todayIsoDate();
  const [day, setDay] = useState(existing?.appointment_at && existing.appointment_at >= today ? existing.appointment_at : today);
  const [time, setTime] = useState(existing?.appointment_time ?? "");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [note, setNote] = useState(existing?.appointment_note ?? "");
  const [kind, setKind] = useState(civil ? "civil" : "bankruptcy");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [duplicate, setDuplicate] = useState<string | null>(null);

  async function submit(cancel = false) {
    if (busy) return;
    if (!existing) {
      const problem = validatePhone(phone);
      if (problem) return setError(problem);
      if (!name.trim()) return setError("Укажите имя клиента");
    }
    if (!cancel && !(Date.parse(day + "T" + time + ":00+03:00") > Date.now())) {
      return setError("Выберите будущее время приёма по Москве");
    }
    setBusy(true);
    setError("");
    setDuplicate(null);
    try {
      if (existing) {
        const updated = await civilCasesApi.update(existing.id, {
          appointment_at: cancel ? null : day, appointment_time: cancel ? null : time,
          appointment_note: cancel ? null : note.trim() || null,
        });
        onUpdated?.(updated);
      } else {
        saved(await questionnairesApi.create({
          full_name: name.trim(), phone, notes: note.trim() || null,
          appointment_kind: kind, appointment_at: day, appointment_time: time,
        }));
      }
      close();
    } catch (err) {
      setDuplicate(getDuplicateQuestionnaireId(err) || null);
      setError(err instanceof ApiRequestError ? err.message : "Не удалось сохранить запись");
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={() => !busy && close()} title={existing?.full_name || "Запись в офис"}
      description={existing ? "Гражданское дело" : "Клиент появится в разделе «Анкеты и визиты»."}>
      <form className="space-y-3" onSubmit={e => { e.preventDefault(); void submit(); }}>
        {!existing && <>
          <FormField label="Направление">
            <Select value={kind} onChange={e => setKind(e.target.value)}>
              <option value="civil">Гражданское дело</option>
              <option value="bankruptcy">Банкротство</option>
            </Select>
          </FormField>
          <FormField label="Имя клиента"><Input required maxLength={255} value={name} onChange={e => setName(e.target.value)} /></FormField>
          <FormField label="Телефон"><PhoneInput value={phone} onValueChange={setPhone} /></FormField>
        </>}
        <FormField label={existing ? "Комментарий к приёму" : "Кратко о ситуации"}>
          <textarea className="w-full rounded-lg border border-border p-2 text-sm" rows={2} maxLength={2000}
            value={note} onChange={e => setNote(e.target.value)} />
        </FormField>
        <div className="grid grid-cols-2 gap-3">
          <FormField label="Дата приёма"><Input required type="date" min={today} value={day} onChange={e => setDay(e.target.value)} /></FormField>
          <FormField label="Время (МСК)"><Input required type="time" value={time} onChange={e => setTime(e.target.value)} /></FormField>
        </div>
        <p className="text-sm text-muted">{existing ? "Менеджер дела · " + (existing.concluding_manager_name || "не назначен") : "Встреча закрепится за вами"}. Напомним за час. Если до встречи меньше часа, напомним сразу.</p>
        {error && <p className="alert-danger">{error}</p>}
        {duplicate && <Link className="text-brand-700 underline" href={`/questionnaires/${duplicate}`}>Открыть клиента и назначить приём</Link>}
        <div className="flex flex-wrap justify-end gap-2">
          {existing?.appointment_at && <Button type="button" variant="danger" disabled={busy} onClick={() => void submit(true)}>Отменить приём</Button>}
          <Button type="submit" disabled={busy}>Сохранить запись</Button>
        </div>
      </form>
    </Modal>
  );
}
