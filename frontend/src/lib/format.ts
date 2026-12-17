import type { PaymentMethod } from "./types";

export const paymentMethods: Record<PaymentMethod, string> = {
  cash: "Наличные",
  transfer: "Перевод",
  bank: "Банковский счёт",
  unknown: "Не указан",
};

function normalizeRubles(value: string | number): number {
  const amount = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(amount)) return NaN;
  return Math.round(amount);
}

export function formatMoney(value: string | number): string {
  const amount = normalizeRubles(value);
  if (!Number.isFinite(amount)) return "—";
  return new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency: "RUB",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

/** @deprecated Use formatMoney — kept for call-site compatibility. */
export const formatMoneyCompact = formatMoney;

/** Whole rubles for number inputs. */
export function formatAmountInput(value: string | number): string {
  if (typeof value === "string" && value.trim() === "") {
    return "";
  }
  const amount = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(amount)) {
    return typeof value === "string" ? value : "";
  }
  return String(Math.round(amount));
}

/**
 * Разряды прямо в поле ввода: «35000» показывается как «35 000».
 * Разделитель — неразрывный пробел, тот же, что в formatMoney.
 */
export function groupAmountDigits(value: string): string {
  const digits = digitsOnly(value);
  return digits ? digits.replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0") : "";
}

/** Обратная операция: из «35 000» получаем «35000» для отправки на сервер. */
export function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

export function todayIsoDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** Calendar day in Moscow, shifted by `deltaDays` from today (negative = past). */
export function moscowIsoDateOffset(deltaDays: number): string {
  const now = new Date();
  const moscowNow = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Moscow" }));
  moscowNow.setDate(moscowNow.getDate() + deltaDays);
  const year = moscowNow.getFullYear();
  const month = String(moscowNow.getMonth() + 1).padStart(2, "0");
  const day = String(moscowNow.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isLeadCallbackDue(item: {
  lead_status: string;
  next_call_at: string | null;
}): boolean {
  if (item.lead_status !== "no_answer" || !item.next_call_at) return false;
  return item.next_call_at.slice(0, 10) <= todayIsoDate();
}

export function isLeadAppointmentDue(item: {
  lead_status: string;
  appointment_at: string | null;
}): boolean {
  if (!item.appointment_at) return false;
  if (item.lead_status === "converted" || item.lead_status === "unqualified") return false;
  return item.appointment_at.slice(0, 10) <= todayIsoDate();
}

export function addDaysIsoDate(deltaDays: number, from = todayIsoDate()): string {
  const [year, month, day] = from.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

export function formatShortName(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 2) return fullName.trim();
  return `${parts[0]} ${parts[1]}`;
}

export function effectiveDueDate(item: {
  due_date: string;
  deferred_until: string | null;
}): string {
  return item.deferred_until || item.due_date;
}

/** pluralRu(5, ["балл", "балла", "баллов"]) → «5 баллов». */
export function pluralRu(count: number, [one, few, many]: [string, string, string]): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  const word =
    mod10 === 1 && mod100 !== 11
      ? one
      : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
        ? few
        : many;
  return `${count} ${word}`;
}

export function formatMonthLabel(value: string): string {
  const date = new Date(value.length === 7 ? `${value}-01` : value);
  return new Intl.DateTimeFormat("ru-RU", {
    month: "long",
    year: "numeric",
    timeZone: "Europe/Moscow",
  }).format(date);
}

export function formatDate(value: string): string {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Europe/Moscow",
  }).format(new Date(value));
}

export function auditFieldLabel(fieldName: string | null | undefined): string {
  if (!fieldName) return "";
  const labels: Record<string, string> = {
    planned_amount: "Сумма платежа",
    due_date: "Дата платежа",
    phone: "Телефон",
    deferred_until: "Отсрочка до",
    deferral_comment: "Комментарий отсрочки",
    overdue_waived: "Снятие просрочки",
    manager_note: "Заметка",
    month_number: "Месяц графика",
    call_result: "Результат звонка",
    promised_pay_date: "Обещанная оплата",
    total_amount: "Сумма договора",
    from_tier: "График по тарифу",
  };
  return labels[fieldName] ?? fieldName;
}

export function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    active: "Активен",
    completed: "Завершён",
    defaulted: "Просрочен",
    cancelled: "Отменён",
    open: "Открыта",
    done: "Выполнена",
    dismissed: "Отклонена",
    overdue_payment: "Просрочка",
    first_payment_record: "Первый платёж",
    manual: "Ручная",
    pending: "Ожидает",
    paid: "Оплачен",
    partial: "Частично",
    overdue: "Просрочен",
    owner: "Руководитель",
    manager: "Менеджер",
    head_manager: "Начальник отдела",
    call_center: "Сбор документов",
    executor: "Исполнитель",
    agent: "Удалённый менеджер",
    collector: "Коллектор",
    operator: "Колл-центр",
    salary: "Зарплата",
    rent: "Аренда",
    utilities: "Коммунальные",
    marketing: "Маркетинг",
    other: "Прочее",
    salary_project: "Зарплатный проект",
    production: "Производственные расходы",
    deferred: "Отсрочен",
    deposit: "Депозит",
    financial_management: "Финансовое управление",
    court_fee: "Судебная пошлина",
    not_applicable: "Не требуется",
    create: "Создание",
    update: "Изменение",
    delete: "Удаление",
  };
  return labels[status] ?? status;
}

export function contractStaffLabel(fullName: string, role?: string | null): string {
  if (role === "owner") return `${fullName} · Руководитель`;
  if (role === "head_manager") return `${fullName} · Начальник отдела`;
  return fullName;
}

export function collectionCallResultLabel(result: string | null | undefined): string {
  const labels: Record<string, string> = {
    reached: "Дозвонились",
    promised: "Обещал оплатить",
    no_answer: "Не берёт",
    refused: "Отказывается",
    other: "Другое",
  };
  if (!result) return "—";
  return labels[result] ?? result;
}

export function leadStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    new: "Новый",
    in_progress: "В работе",
    no_answer: "Не дозвонились",
    unqualified: "Некачественный",
    converted: "Клиент",
  };
  return labels[status] ?? status;
}

export function leadStatusTone(status: string): "default" | "success" | "warning" | "danger" {
  if (status === "converted") return "success";
  if (status === "no_answer") return "warning";
  if (status === "unqualified") return "danger";
  return "default";
}

export function engagementStageLabel(stage: string): string {
  const labels: Record<string, string> = {
    document_collection: "Сбор документов",
    bankruptcy: "Банкротство",
  };
  return labels[stage] ?? stage;
}

export function documentCollectionStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    pending: "Ожидает оплаты",
    paid: "Оплачено",
  };
  return labels[status] ?? status;
}

export function procedureStageLabel(stage: string): string {
  const labels: Record<string, string> = {
    contract_signed: "Договор заключён",
    deposit: "Заявление подано в суд",
    financial_management: "Признан банкротом",
    court: "Рассмотрение в суде",
    completed: "Дело завершено",
  };
  return labels[stage] ?? stage;
}

export function overdueBucketLabel(days: number | null): string {
  if (!days || days <= 0) return "—";
  if (days >= 15) return "15+ дней";
  if (days >= 8) return "8–14 дней";
  if (days >= 4) return "4–7 дней";
  return "1–3 дня";
}

export function civilCaseStageLabel(stage: string): string {
  const labels: Record<string, string> = {
    intake: "Новое",
    documents: "Подготовка документов",
    submitted: "Подано в орган",
    completed: "Исполнено",
  };
  return labels[stage] ?? stage;
}

export function formatDateTime(value: string): string {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Moscow",
  }).format(new Date(value));
}

export function isFullClient(client: unknown): client is import("./types").Client {
  return Boolean(client && typeof client === "object" && "debt_amount" in client);
}
