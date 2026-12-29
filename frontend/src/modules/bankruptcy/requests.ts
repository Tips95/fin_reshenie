import { formatDate } from "@/lib/format";
import type { BankruptcyClient } from "@/lib/types";

export const REQUESTS_CHANGED = "bankruptcy-requests-changed";
export const CONTACTS_CHANGED = "bankruptcy-contacts-changed";

export function contractLabel(client: Pick<BankruptcyClient, "contract_number" | "contract_date">) {
  const number = client.contract_number ? ` №${client.contract_number}` : "";
  return `Договор${number} от ${formatDate(client.contract_date)}`;
}
