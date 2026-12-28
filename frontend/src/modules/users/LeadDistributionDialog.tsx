"use client";

import { useState } from "react";
import { Button, Input, Modal } from "@/components/ui";
import { ApiRequestError, usersApi } from "@/lib/api-client";
import type { LeadDistribution } from "@/lib/types";

const colors = ["bg-sky-500", "bg-teal-500", "bg-violet-500", "bg-amber-500", "bg-rose-500", "bg-indigo-500"];
type Manager = LeadDistribution["managers"][number];
type Draft = Record<string, number | "">;

function splitEvenly(managers: Manager[]): Draft {
  if (!managers.length) return {};
  const enabled = managers.filter(m => m.in_lead_rotation);
  const count = enabled.length || managers.length;
  let remainder = 100 % count;
  return Object.fromEntries(managers.map(m => [
    m.id, !enabled.length || m.in_lead_rotation ? Math.floor(100 / count) + Number(remainder-- > 0) : 0,
  ]));
}

function available(m: Manager) {
  return m.in_lead_rotation && m.on_shift;
}

export function LeadDistributionDialog({ data, onSave, onClose }: {
  data: LeadDistribution;
  onSave: (value: LeadDistribution) => void;
  onClose: () => void;
}) {
  const { managers } = data;
  const [custom, setCustom] = useState(data.shares !== null);
  const [draft, setDraft] = useState<Draft>(() => data.shares ?? splitEvenly(managers));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const total = managers.reduce((sum, m) => sum + Number(draft[m.id]), 0);
  const live = managers.filter(available).reduce((sum, m) => sum + Number(draft[m.id]), 0);
  const valid = total === 100 && managers.every(m => draft[m.id] !== "");
  const hint = total < 100 ? `Осталось ${100 - total}%` : total > 100 ? `Уберите ${total - 100}%` :
    valid ? "Распределено 100%" : "Заполните все поля";

  async function save() {
    if (busy || (custom && !valid)) return;
    setBusy(true);
    setError("");
    try {
      const shares = custom ? Object.fromEntries(managers.map(m => [m.id, Number(draft[m.id])])) : null;
      onSave(await usersApi.saveDistribution(shares));
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось сохранить распределение");
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={() => !busy && onClose()} title="Распределение лидов"
      description="Новые заявки из колл-центра. Уже назначенные лиды останутся у своих менеджеров.">
      <form className="space-y-4" onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="grid grid-cols-2 gap-1 rounded-xl bg-surface-muted p-1">
          {[false, true].map(mode => (
            <Button key={String(mode)} type="button" disabled={busy} aria-pressed={mode === custom}
              variant={mode === custom ? "secondary" : "ghost"} onClick={() => setCustom(mode)}>
              {mode ? "По процентам" : "По загрузке"}
            </Button>
          ))}
        </div>
        {!custom ? <p className="text-sm text-muted">
          Следующую заявку получит менеджер на смене, у которого меньше всего открытых лидов.
        </p> : !managers.length ? <p className="text-sm text-muted">
          В команде пока нет активных менеджеров или начальников отдела.
        </p> : <>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span role="status" className={`text-sm font-semibold ${valid ? "text-foreground" : "text-amber-700"}`}>{hint}</span>
              <Button size="sm" type="button" disabled={busy} variant="secondary"
                onClick={() => setDraft(splitEvenly(managers))}>Поровну</Button>
            </div>
            <div className="flex h-2 overflow-hidden rounded-full bg-surface-muted" aria-hidden>
              {managers.map((m, i) => <div key={m.id} className={colors[i % colors.length]}
                style={{ width: `${Number(draft[m.id])}%` }} />)}
            </div>
          </div>
          <div>
            <div className="grid grid-cols-[1fr_56px_78px] gap-2 text-xs text-muted">
              <span>Менеджер</span><span className="text-right">Сейчас</span><span className="text-right">Доля</span>
            </div>
            {managers.map((m, i) => (
              <label key={m.id} className="grid grid-cols-[1fr_56px_78px] items-center gap-2 border-b border-border py-2">
                <span className="flex min-w-0 items-center gap-2">
                  <span className={`h-2 w-2 shrink-0 rounded-full ${colors[i % colors.length]}`} />
                  <span className="min-w-0 break-words text-sm font-medium">{m.full_name}
                    {!available(m) && <span className="block text-xs font-normal text-muted">
                      {m.in_lead_rotation ? "Вне смены" : "На паузе"}
                    </span>}
                  </span>
                </span>
                <span className="text-right text-xs tabular-nums text-muted">
                  {available(m) && live ? (100 * Number(draft[m.id]) / live).toLocaleString("ru-RU", { maximumFractionDigits: 1 }) : 0}%
                </span>
                <span className="relative">
                  <Input inputMode="numeric" disabled={busy} aria-label={`Доля в процентах, ${m.full_name}`}
                    className="pr-7 text-right tabular-nums" value={draft[m.id]}
                    onFocus={event => event.target.select()} onChange={event => {
                      const text = event.target.value;
                      if (/^\d{0,3}$/.test(text) && Number(text) <= 100) {
                        setDraft({ ...draft, [m.id]: text === "" ? "" : Number(text) });
                      }
                    }} />
                  <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-xs text-muted">%</span>
                </span>
              </label>
            ))}
          </div>
          <p className="text-xs leading-relaxed text-muted">
            Укажите целые проценты в сумме 100%. При 0% менеджер не получит заявки автоматически.
            Доли отсутствующих временно делятся между остальными пропорционально.
          </p>
          {valid && !live && <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
            Сейчас некому принимать заявки. Лиды попадут к руководителю для ручного назначения.
          </p>}
        </>}
        {error && <p role="alert" className="alert-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>Отмена</Button>
          <Button type="submit" disabled={busy || (custom && !valid)}>{busy ? "Сохраняем…" : "Сохранить"}</Button>
        </div>
      </form>
    </Modal>
  );
}
