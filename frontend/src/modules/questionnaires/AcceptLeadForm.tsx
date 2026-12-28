"use client";

import { useState } from "react";

import { Button, FormField, Input } from "@/components/ui";
import { addDaysIsoDate, todayIsoDate } from "@/lib/format";
import type { PoolLeadAccept } from "@/lib/types";
import { textareaClass } from "@/modules/questionnaires/form-ui";

export function AcceptLeadForm({
  busy,
  onSubmit,
}: {
  busy: boolean;
  onSubmit: (payload: PoolLeadAccept) => void;
}) {
  const [outcome, setOutcome] = useState<"answered" | "no_answer" | null>(null);
  const [comment, setComment] = useState("");
  const [day, setDay] = useState(() => addDaysIsoDate(1));
  const [time, setTime] = useState("");
  const [callback, setCallback] = useState(false);
  const text = comment.trim().replace(/\s+/g, " ");
  const inFuture = Date.parse(`${day}T${time}:00+03:00`) > Date.now();
  const needsCallback = outcome === "no_answer" || (outcome === "answered" && callback);
  const ready = !!outcome && (outcome === "no_answer" || text.length >= 5) && (!needsCallback || inFuture);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2">
        <Button
          type="button"
          variant={outcome === "answered" ? "primary" : "secondary"}
          onClick={() => setOutcome("answered")}
        >
          Дозвонился
        </Button>
        <Button
          type="button"
          variant={outcome === "no_answer" ? "primary" : "secondary"}
          onClick={() => setOutcome("no_answer")}
        >
          Не дозвонился
        </Button>
      </div>
      {outcome === "answered" ? (
        <>
          <FormField label="О чём договорились" required>
            <textarea
              className={textareaClass}
              maxLength={2000}
              rows={3}
              value={comment}
              autoFocus
              placeholder="Придёт в четверг, долг около 400 тысяч"
              onChange={(event) => setComment(event.target.value)}
            />
          </FormField>
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" checked={callback} onChange={event => setCallback(event.target.checked)} />
            Запланировать перезвон
          </label>
        </>
      ) : outcome === "no_answer" ? (
        <FormField label="Что было">
          <textarea
            className={textareaClass}
            maxLength={2000}
            rows={2}
            value={comment}
            autoFocus
            placeholder="Не берёт, сбросил, вне зоны"
            onChange={(event) => setComment(event.target.value)}
          />
        </FormField>
      ) : (
        <p className="text-xs text-muted">Выберите результат разговора с клиентом.</p>
      )}
      {needsCallback && (
        <>
          <div className="grid grid-cols-2 gap-2">
            <FormField label="Перезвонить" required>
              <Input type="date" min={todayIsoDate()} required value={day} onChange={(e) => setDay(e.target.value)} />
            </FormField>
            <FormField label="Время (МСК)" required>
              <Input type="time" step={60} required value={time} onChange={(e) => setTime(e.target.value)} />
            </FormField>
          </div>
          {day && time && !inFuture ? <p className="text-xs text-danger">Укажите время в будущем.</p> : null}
        </>
      )}
      <div className="flex justify-end">
        <Button
          type="button"
          disabled={!ready || busy}
          onClick={() => {
            if (!outcome || !ready) return;
            onSubmit(outcome === "answered"
              ? { outcome, comment: text, ...(callback ? { next_call_at: day, next_call_time: time } : {}) }
              : { outcome, comment: text || null, next_call_at: day, next_call_time: time });
          }}
        >
          {busy ? "Запись..." : "Сохранить итог звонка"}
        </Button>
      </div>
    </div>
  );
}
