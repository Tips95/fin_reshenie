"use client";

import { Button, Modal } from "@/components/ui";
import type { QuestionnaireBrief, VisitKind } from "@/lib/types";

export function LeadVisitModal({
  lead,
  busy,
  onClose,
  onChoose,
}: {
  lead: QuestionnaireBrief;
  busy: boolean;
  onClose: () => void;
  onChoose: (kind: VisitKind) => void;
}) {
  return (
    <Modal
      open
      title="Перевести на сбор"
      description={lead.full_name}
      onClose={() => { if (!busy) onClose(); }}
    >
      <div className="space-y-3 text-sm">
        <p>
          {lead.showed_at
            ? "Явка уже подтверждена. Доступно только оформление в офисе."
            : "«Клиент в офисе» подтверждает явку и начисляет колл-центру 500 ₽. При дистанционном оформлении выплаты за явку нет."}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={busy} onClick={() => onChoose("office")}>
            Клиент в офисе
          </Button>
          {!lead.showed_at ? (
            <Button type="button" variant="secondary" disabled={busy} onClick={() => onChoose("remote")}>
              Дистанционно
            </Button>
          ) : null}
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>Отмена</Button>
        </div>
      </div>
    </Modal>
  );
}
