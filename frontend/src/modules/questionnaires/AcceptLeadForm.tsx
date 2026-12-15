"use client";

import { useState } from "react";

import { Button, FormField } from "@/components/ui";
import { textareaClass } from "@/modules/questionnaires/form-ui";

export type AcceptLeadPayload = {
  outcome: "answered" | "no_answer";
  comment: string | null;
};

export function AcceptLeadForm({
  busy,
  onSubmit,
}: {
  busy: boolean;
  onSubmit: (payload: AcceptLeadPayload) => void;
}) {
  const [outcome, setOutcome] = useState<"answered" | "no_answer" | null>(null);
  const [comment, setComment] = useState("");
  const text = comment.trim();
  const ready = outcome === "no_answer" || (outcome === "answered" && text.length >= 5);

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
        <FormField label="О чём договорились" required>
          <textarea
            className={textareaClass}
            rows={3}
            value={comment}
            autoFocus
            placeholder="Придёт в четверг, долг около 400 тысяч"
            onChange={(event) => setComment(event.target.value)}
          />
        </FormField>
      ) : outcome === "no_answer" ? (
        <FormField label="Что было">
          <textarea
            className={textareaClass}
            rows={2}
            value={comment}
            autoFocus
            placeholder="Не берёт, сбросил, вне зоны"
            onChange={(event) => setComment(event.target.value)}
          />
        </FormField>
      ) : (
        <p className="text-xs text-muted">Выберите итог звонка. Без него лид в работу не берётся.</p>
      )}
      <div className="flex justify-end">
        <Button
          type="button"
          disabled={!ready || busy}
          onClick={() => {
            if (!outcome || !ready) return;
            onSubmit({ outcome, comment: text || null });
          }}
        >
          {busy ? "Запись..." : "Принять в работу"}
        </Button>
      </div>
    </div>
  );
}
