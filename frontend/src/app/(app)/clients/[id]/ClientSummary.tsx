import { Button, Card } from "@/components/ui";
import { documentCollectionStatusLabel, formatDate, formatMoney } from "@/lib/format";
import { formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import type { ClientBrief, DocumentCollection } from "@/lib/types";

export function ClientSummary({
  client, manager, collection, onDocuments, onPayments, overdue, note,
}: {
  client: ClientBrief;
  manager?: string;
  collection?: DocumentCollection | null;
  onDocuments?: () => void;
  onPayments?: () => void;
  overdue: number;
  note?: string | null;
}) {
  const tel = phoneToTelHref(client.phone);
  return (
    <Card className="space-y-3 p-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="min-w-0">
          <p className="type-caption">Клиент</p>
          <p className="field-value break-words">{client.full_name}</p>
        </div>
        <div>
          <p className="type-caption">Телефон</p>
          {tel ? (
            <a href={tel} className="link-brand text-sm font-semibold">{formatPhoneDisplay(client.phone)}</a>
          ) : <p className="field-value">{client.phone || "Не указан"}</p>}
        </div>
        <div>
          <p className="type-caption">Дата договора</p>
          <p className="field-value">{formatDate(client.contract_date)}</p>
        </div>
        {manager && (
          <div>
            <p className="type-caption">Ответственный</p>
            <p className="field-value">{manager}</p>
          </div>
        )}
      </div>
      {note && <p className="break-words rounded-lg bg-surface-muted p-3 text-sm">{note}</p>}
      {collection && onDocuments && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <div>
            <p className="type-caption">Сбор документов · {documentCollectionStatusLabel(collection.status)}</p>
            <p className="field-value">
              {formatMoney(collection.total_amount)}
              {collection.paid_date && ` · ${formatDate(collection.paid_date)}`}
            </p>
          </div>
          <Button type="button" onClick={onDocuments}>Открыть сбор</Button>
        </div>
      )}
      {onPayments && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <Button type="button" variant={overdue ? "primary" : "secondary"} onClick={onPayments}>
            {overdue ? "Проверить просрочку" : "Открыть график платежей"}
          </Button>
          {onDocuments && <Button type="button" variant="ghost" onClick={onDocuments}>Документы</Button>}
        </div>
      )}
    </Card>
  );
}
