"use client";

import { useState } from "react";
import { Button, FormField, Input, Modal } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { addDaysIsoDate, formatDate, todayIsoDate } from "@/lib/format";
import type { QuestionnaireBrief } from "@/lib/types";
import { LeadRefreshError, notifyLeadChange, useLeadQuery } from "./useLeadPool";

export type DeskStage = "working" | "visit";

export function DeskMoveDialog({ item, initial, onClose }: {
  item: QuestionnaireBrief;
  initial: DeskStage;
  onClose: () => void;
}) {
  const [stage, setStage] = useState(initial);
  const [day, setDay] = useState(addDaysIsoDate(1));
  const [time, setTime] = useState("10:00");
  const [manager, setManager] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const visit = stage === "visit";
  const needsManager = visit && !item.assigned_manager_id;
  const managers = useLeadQuery(questionnairesApi.managers, 0, needsManager);
  return (
    <Modal open onClose={() => { if (!busy) onClose(); }}
      title={visit ? "Запись в офис" : "Взять в работу"} description={item.full_name || item.phone}>
      <form className="space-y-4" onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        try {
          await questionnairesApi.moveDesk(item.id, { stage, day, time: visit ? undefined : time,
            manager_id: needsManager ? manager : undefined });
          notifyLeadChange();
          onClose();
        } catch (err) {
          setError(err instanceof ApiRequestError ? err.message : "Не удалось перенести карточку");
          setBusy(false);
        }
      }}>
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={busy} variant={visit ? "secondary" : "primary"} onClick={() => setStage("working")}>Перезвонить</Button>
          <Button type="button" disabled={busy} variant={visit ? "primary" : "secondary"} onClick={() => setStage("visit")}>Записать в офис</Button>
        </div>
        {item.lead_status === "unqualified" && <p className="text-sm">После второй неявки заявка снова откроется.</p>}
        {item.appointment_at && <p className="text-sm text-status-danger-text">
          Запись на {formatDate(item.appointment_at)} будет заменена {visit ? "новой записью" : "задачей на звонок"}.
        </p>}
        <FormField label={visit ? "Дата визита" : "Дата звонка"}>
          <Input type="date" min={todayIsoDate()} required value={day} onChange={(e) => setDay(e.target.value)} />
        </FormField>
        {!visit && <FormField label="Время звонка по Москве">
          <Input type="time" required value={time} onChange={(e) => setTime(e.target.value)} />
        </FormField>}
        {needsManager && <>
          <LeadRefreshError query={managers} />
          <FormField label="Менеджер">
            <select className="w-full rounded-lg border border-border bg-surface p-2" required value={manager} onChange={e => setManager(e.target.value)}>
              <option value="">Выберите менеджера</option>
              {managers.data?.map(m => <option key={m.id} value={m.id}>{m.full_name}</option>)}
            </select>
          </FormField>
        </>}
        {visit && item.assigned_manager_name && <p className="text-sm">Менеджер · {item.assigned_manager_name}</p>}
        {error && <p role="alert" className="text-sm text-status-danger-text">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>Отмена</Button>
          <Button type="submit" disabled={busy}>{busy ? "Сохраняем…" : visit ? "Записать" : "В работу"}</Button>
        </div>
      </form>
    </Modal>
  );
}
