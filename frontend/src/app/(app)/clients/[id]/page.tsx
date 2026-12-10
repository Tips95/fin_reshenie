"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";

import {
  ActionMenu,
  ActionMenuItem,
  AmountInput,
  BackLink,
  Badge,
  Button,
  Card,
  CollapsibleCard,
  EmptyState,
  DatePicker,
  FormField,
  Input,
  LoadingState,
  Modal,
  PageHeader,
  PhoneInput,
  SectionTitle,
  Select,
  StatCard,
  Toast,
} from "@/components/ui";
import { ApiRequestError, auditApi, clientsApi, documentCollectionApi, exportsApi, installmentApi, mandatoryPaymentsApi, paymentsApi, questionnairesApi, scheduleApi, usersApi } from "@/lib/api-client";
import { sanitizeClientListReturnHref } from "@/lib/client-list-filters";
import {
  auditFieldLabel,
  collectionCallResultLabel,
  contractStaffLabel,
  effectiveDueDate,
  documentCollectionStatusLabel,
  engagementStageLabel,
  formatAmountInput,
  formatDate,
  formatMoney,
  formatShortName,
  statusLabel,
  todayIsoDate,
} from "@/lib/format";
import { addOneMonth, ensurePhonePrefix, phoneToWhatsAppWebUrl } from "@/lib/phone";
import {
  filterDecimalInput,
  filterPersonName,
  validateFullName,
  validatePhone,
  validatePositiveAmount,
  validateRequiredDate,
} from "@/lib/validation";
import type {
  AuditLogEntry,
  ClientBrief,
  ClientDetail,
  ClientStatus,
  CollectionCallResult,
  MandatoryPayment,
  PaymentScheduleItem,
  ProcedureStage,
  User,
} from "@/lib/types";
import {
  canEditInstallmentContract,
  canEditPaymentSchedule,
  canManageClients,
  canWorkOverdues,
  isContractStaffRole,
} from "@/lib/organization-features";

const COLLECTION_CALL_RESULTS: CollectionCallResult[] = [
  "reached",
  "promised",
  "no_answer",
  "refused",
  "other",
];
import { useAuth, getAuthErrorMessage } from "@/modules/auth/AuthProvider";
import { cn } from "@/lib/cn";

type ClientCardTab = "overview" | "payments" | "documents" | "journal";

const CLIENT_SECTION_CLASS = "client-section-anchor";
const MIN_DEBT_AMOUNT = 300000;

type PendingScheduleAdd = {
  tempId: string;
  planned_amount: string;
  due_date: string;
};

type ScheduleDraft = {
  edits: Record<string, { planned_amount: string; due_date: string }>;
  pendingAdds: PendingScheduleAdd[];
  pendingDeletes: string[];
  pendingWaives: string[];
};

const EMPTY_SCHEDULE_DRAFT: ScheduleDraft = {
  edits: {},
  pendingAdds: [],
  pendingDeletes: [],
  pendingWaives: [],
};

type ToastState = {
  message: string;
  tone: "success" | "error" | "info";
};

function managerCommissionLabel(client: ClientBrief | ClientDetail | null): string {
  if (client && "source_agent_id" in client && client.source_agent_id) return "5 000 ₽";
  if (client && "brought_by_id" in client && client.brought_by_id) return "7 000 ₽";
  return "10 000 ₽";
}

function useClientListReturnHref(): string {
  const [href, setHref] = useState("/clients/contracts");
  useEffect(() => {
    const ret = sanitizeClientListReturnHref(
      new URLSearchParams(window.location.search).get("return"),
    );
    if (ret) setHref(ret);
  }, []);
  return href;
}

function getScheduleEditValues(
  item: PaymentScheduleItem,
  edits: ScheduleDraft["edits"],
): { planned_amount: string; due_date: string } {
  return (
    edits[item.id] ?? {
      planned_amount: item.planned_amount,
      due_date: item.due_date,
    }
  );
}

function cascadeDueDatesFrom(
  schedule: PaymentScheduleItem[],
  draft: ScheduleDraft,
  anchorId: string,
  anchorDate: string,
): ScheduleDraft {
  if (!anchorDate) {
    return draft;
  }

  const visible = schedule
    .filter((item) => !draft.pendingDeletes.includes(item.id))
    .slice()
    .sort((a, b) => a.month_number - b.month_number);
  const edits = { ...draft.edits };
  const pendingAdds = draft.pendingAdds.map((item) => ({ ...item }));
  const anchorIndex = visible.findIndex((item) => item.id === anchorId);
  let cursor = anchorDate;

  if (anchorIndex >= 0) {
    const anchor = visible[anchorIndex];
    const current = getScheduleEditValues(anchor, edits);
    edits[anchor.id] = { ...current, due_date: anchorDate };
    for (const item of visible.slice(anchorIndex + 1)) {
      cursor = addOneMonth(cursor);
      const values = getScheduleEditValues(item, edits);
      edits[item.id] = { ...values, due_date: cursor };
    }
    for (let index = 0; index < pendingAdds.length; index += 1) {
      cursor = addOneMonth(cursor);
      pendingAdds[index] = { ...pendingAdds[index], due_date: cursor };
    }
    return { ...draft, edits, pendingAdds };
  }

  const addIndex = pendingAdds.findIndex((item) => item.tempId === anchorId);
  if (addIndex >= 0) {
    pendingAdds[addIndex] = { ...pendingAdds[addIndex], due_date: anchorDate };
    for (let index = addIndex + 1; index < pendingAdds.length; index += 1) {
      cursor = addOneMonth(cursor);
      pendingAdds[index] = { ...pendingAdds[index], due_date: cursor };
    }
  }

  return { ...draft, edits, pendingAdds };
}

function isScheduleDraftDirty(draft: ScheduleDraft, schedule: PaymentScheduleItem[]): boolean {
  const hasEdits = schedule.some((item) => {
    if (draft.pendingDeletes.includes(item.id)) {
      return false;
    }
    const values = getScheduleEditValues(item, draft.edits);
    return (
      values.planned_amount !== item.planned_amount || values.due_date !== item.due_date
    );
  });

  return (
    hasEdits ||
    draft.pendingAdds.length > 0 ||
    draft.pendingDeletes.length > 0 ||
    draft.pendingWaives.length > 0
  );
}

function computeScheduleDraftPlannedTotal(
  schedule: PaymentScheduleItem[],
  draft: ScheduleDraft,
): number {
  let total = 0;
  for (const item of schedule) {
    if (draft.pendingDeletes.includes(item.id)) {
      continue;
    }
    const values = getScheduleEditValues(item, draft.edits);
    total += Number(values.planned_amount) || 0;
  }
  for (const add of draft.pendingAdds) {
    total += Number(add.planned_amount) || 0;
  }
  return total;
}

function formatScheduleMismatchMessage(
  contractTotal: number,
  plannedTotal: number,
): string {
  const diff = Math.round(plannedTotal - contractTotal);
  const formattedContract = Math.round(contractTotal).toLocaleString("ru-RU");
  const formattedPlanned = Math.round(plannedTotal).toLocaleString("ru-RU");
  if (diff > 0) {
    return `Сумма по графику (${formattedPlanned} ₽) превышает сумму договора (${formattedContract} ₽) на ${diff.toLocaleString("ru-RU")} ₽`;
  }
  if (diff < 0) {
    return `Не хватает ${Math.abs(diff).toLocaleString("ru-RU")} ₽: по графику ${formattedPlanned} ₽, договор ${formattedContract} ₽`;
  }
  return "";
}

function scheduleTone(status: string): "default" | "success" | "warning" | "danger" {
  if (status === "paid") return "success";
  if (status === "partial") return "warning";
  if (status === "overdue") return "danger";
  return "default";
}

function remainingAmount(item: PaymentScheduleItem): number {
  const diff = Number(item.planned_amount) - Number(item.paid_amount);
  return diff > 0 ? diff : 0;
}

function mandatoryRemaining(item: MandatoryPayment): number {
  const diff = Number(item.planned_amount) - Number(item.paid_amount);
  return diff > 0 ? diff : 0;
}

function firstUnpaidScheduleId(schedule: PaymentScheduleItem[]): string {
  const item = schedule.find((row) => remainingAmount(row) > 0);
  return item?.id ?? "";
}

function scheduleMonthLabel(
  schedule: PaymentScheduleItem[],
  paymentScheduleId: string | null,
): string | null {
  if (!paymentScheduleId) return "Авто";
  const item = schedule.find((row) => row.id === paymentScheduleId);
  if (!item) return null;
  return `${item.month_number} · ${formatDate(item.due_date)}`;
}

function mandatoryTypeHint(type: string): string {
  if (type === "court_fee") return "Включите, если пошлина нужна, и укажите сумму";
  return "Укажите плановую сумму вручную";
}

type ScheduleEditorState = {
  mode: "edit" | "create";
  itemId: string | null;
  monthNumber: number;
  paidAmount: number;
  amount: string;
  dueDate: string;
  redistribute: boolean;
};

type SchedulePreviewRow = {
  id: string;
  monthNumber: number;
  dueDate: string;
  amountCents: number;
  dateChanged: boolean;
  amountChanged: boolean;
};

function toCents(value: string | number): number {
  const amount = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 100);
}

function sumCents(values: Map<string, number>): number {
  let total = 0;
  values.forEach((value) => {
    total += value;
  });
  return total;
}

function formatPreviewMoney(cents: number): string {
  if (cents % 100 === 0) return formatMoney(cents / 100);
  return new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency: "RUB",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

function previewScheduleEdit(
  schedule: PaymentScheduleItem[],
  item: PaymentScheduleItem,
  nextAmount: string,
  nextDate: string,
  redistribute: boolean,
): { rows: SchedulePreviewRow[]; error: string | null; totalCents: number; nextTotalCents: number } {
  const ordered = [...schedule].sort((a, b) => a.month_number - b.month_number);
  const original = new Map(ordered.map((row) => [row.id, toCents(row.planned_amount)]));
  const totalCents = sumCents(original);
  const amountCents = toCents(nextAmount);
  if (!nextAmount.trim() || amountCents <= 0) {
    return { rows: [], error: "Укажите сумму больше нуля", totalCents, nextTotalCents: totalCents };
  }
  if (amountCents < toCents(item.paid_amount)) {
    return {
      rows: [],
      error: "Сумма не может быть меньше уже оплаченного",
      totalCents,
      nextTotalCents: totalCents,
    };
  }
  if (!nextDate) {
    return { rows: [], error: "Укажите дату платежа", totalCents, nextTotalCents: totalCents };
  }

  const amounts = new Map(original);
  const dates = new Map(ordered.map((row) => [row.id, row.due_date]));
  amounts.set(item.id, amountCents);
  if (nextDate !== item.due_date) {
    dates.set(item.id, nextDate);
    let cursor = nextDate;
    for (const row of ordered) {
      if (row.month_number <= item.month_number) continue;
      cursor = addOneMonth(cursor);
      dates.set(row.id, cursor);
    }
  }

  if (redistribute) {
    const following = ordered.filter((row) => row.month_number > item.month_number);
    const lockedIds = new Set(
      following
        .filter(
          (row) => toCents(row.paid_amount) >= toCents(row.planned_amount) && toCents(row.planned_amount) > 0,
        )
        .map((row) => row.id),
    );
    const adjustable = following.filter((row) => !lockedIds.has(row.id));
    if (adjustable.length === 0) {
      return {
        rows: [],
        error: "Нет следующих платежей, которые можно пересчитать",
        totalCents,
        nextTotalCents: totalCents,
      };
    }
    let fixed = amountCents;
    for (const row of ordered) {
      if (row.id === item.id) continue;
      if (row.month_number < item.month_number || lockedIds.has(row.id)) {
        fixed += original.get(row.id) ?? 0;
      }
    }
    const pool = totalCents - fixed;
    const floors = adjustable.map((row) => toCents(row.paid_amount));
    const floorSum = floors.reduce((sum, value) => sum + value, 0);
    if (pool < floorSum) {
      return {
        rows: [],
        error: "Сумма слишком большая: на следующие платежи уже оплачено больше, чем останется",
        totalCents,
        nextTotalCents: totalCents,
      };
    }
    const extra = pool - floorSum;
    const each = Math.floor(extra / adjustable.length);
    const leftover = extra - each * adjustable.length;
    for (let index = 0; index < adjustable.length; index += 1) {
      const row = adjustable[index];
      const share = each + (index === adjustable.length - 1 ? leftover : 0);
      const next = floors[index] + share;
      if (next <= 0) {
        return {
          rows: [],
          error: "Нельзя перераспределить: на следующий платёж не остаётся суммы",
          totalCents,
          nextTotalCents: totalCents,
        };
      }
      amounts.set(row.id, next);
    }
  }

  const rows: SchedulePreviewRow[] = [];
  for (const row of ordered) {
    if (row.month_number < item.month_number) continue;
    const dueDate = dates.get(row.id) ?? row.due_date;
    const amount = amounts.get(row.id) ?? 0;
    const dateChanged = dueDate !== row.due_date;
    const amountChanged = amount !== (original.get(row.id) ?? amount);
    if (row.id === item.id || dateChanged || amountChanged) {
      rows.push({
        id: row.id,
        monthNumber: row.month_number,
        dueDate,
        amountCents: amount,
        dateChanged,
        amountChanged,
      });
    }
  }
  const nextTotalCents = sumCents(amounts);
  return { rows, error: null, totalCents, nextTotalCents };
}

function SchedulePaymentModal({
  editor,
  schedule,
  saving,
  error,
  onChange,
  onClose,
  onSubmit,
}: {
  editor: ScheduleEditorState;
  schedule: PaymentScheduleItem[];
  saving: boolean;
  error: string | null;
  onChange: (next: ScheduleEditorState) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const edited = editor.itemId ? (schedule.find((row) => row.id === editor.itemId) ?? null) : null;
  const laterAdjustable =
    editor.mode === "edit" &&
    schedule.some(
      (row) =>
        row.month_number > editor.monthNumber &&
        toCents(row.paid_amount) < toCents(row.planned_amount),
    );
  const preview =
    editor.mode === "edit" && edited
      ? previewScheduleEdit(
          schedule,
          edited,
          editor.amount,
          editor.dueDate,
          editor.redistribute && laterAdjustable,
        )
      : null;

  return (
    <Modal
      open
      onClose={onClose}
      title={editor.mode === "create" ? "Новый платёж" : `Платёж · ${editor.monthNumber} месяц`}
      description={
        editor.mode === "create"
          ? "Платёж добавится следующим в графике"
          : "После сохранения следующие даты сразу перестроятся по порядку"
      }
    >
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!preview?.error) onSubmit();
        }}
      >
        <FormField label="Сумма, ₽">
          <AmountInput
            autoFocus
            value={editor.amount}
            onValueChange={(amount) => onChange({ ...editor, amount })}
          />
        </FormField>
        {editor.mode === "edit" && editor.paidAmount > 0 ? (
          <p className="text-xs text-muted">
            Уже оплачено {formatMoney(editor.paidAmount)}. Новая сумма не может быть меньше.
          </p>
        ) : null}
        <FormField label="Плановая дата оплаты">
          <Input
            type="date"
            value={editor.dueDate}
            onChange={(event) => onChange({ ...editor, dueDate: event.target.value })}
          />
        </FormField>
        {edited && editor.dueDate && editor.dueDate !== edited.due_date ? (
          <p className="text-xs text-muted">
            Следующие месяцы сдвинутся по порядку: каждый следующий — на 30-е число.
          </p>
        ) : null}
        {laterAdjustable ? (
          <label className="flex items-start gap-2 rounded-md border border-border bg-surface-muted px-3 py-2 text-sm text-foreground">
            <input
              type="checkbox"
              className="mt-1"
              checked={editor.redistribute}
              onChange={(event) => onChange({ ...editor, redistribute: event.target.checked })}
            />
            <span>
              Перераспределить равномерно оставшиеся суммы
              <span className="mt-0.5 block text-xs text-muted">
                При изменении платежа оставшиеся суммы пересчитаются поровну, сумма договора сохранится.
              </span>
            </span>
          </label>
        ) : null}
        {preview?.error ? <p className="alert-danger">{preview.error}</p> : null}
        {preview && !preview.error && preview.rows.some((row) => row.dateChanged || row.amountChanged) ? (
          <div className="overflow-hidden rounded-md border border-border">
            <p className="border-b border-border px-3 py-2 text-xs text-muted">
              Как станет график
              {editor.redistribute
                ? ` · договор ${formatPreviewMoney(preview.totalCents)}`
                : preview.nextTotalCents !== preview.totalCents
                  ? ` · договор станет ${formatPreviewMoney(preview.nextTotalCents)}`
                  : ""}
            </p>
            <ul>
              {preview.rows.map((row) => (
                <li
                  key={row.id}
                  className="flex items-center justify-between gap-3 border-b border-border px-3 py-1.5 text-sm last:border-b-0"
                >
                  <span className="w-14 text-muted">{row.monthNumber} мес.</span>
                  <span className={row.dateChanged ? "font-medium text-foreground" : "text-muted"}>
                    {formatDate(row.dueDate)}
                  </span>
                  <span
                    className={
                      row.amountChanged
                        ? "font-medium tabular-nums text-foreground"
                        : "tabular-nums text-muted"
                    }
                  >
                    {formatPreviewMoney(row.amountCents)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {error ? <p className="alert-danger">{error}</p> : null}
        <div className="flex flex-wrap gap-2 pt-1">
          <Button type="submit" disabled={saving || Boolean(preview?.error)}>
            {saving ? "Сохранение..." : "Сохранить"}
          </Button>
          <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>
            Отмена
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export default function ClientDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { user } = useAuth();
  const listBackHref = useClientListReturnHref();
  const [client, setClient] = useState<ClientDetail | ClientBrief | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [payingId, setPayingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [paymentForm, setPaymentForm] = useState({
    payment_schedule_id: "",
    amount: "",
    payment_date: todayIsoDate(),
    comment: "",
  });
  const [refundForm, setRefundForm] = useState({
    payment_schedule_id: "",
    amount: "",
    payment_date: todayIsoDate(),
    comment: "",
  });
  const [mandatoryPayingId, setMandatoryPayingId] = useState<string | null>(null);
  const [mandatoryPayForm, setMandatoryPayForm] = useState<{
    paymentId: string;
    amount: string;
    payment_date: string;
  } | null>(null);
  const [deletingMandatoryRecordId, setDeletingMandatoryRecordId] = useState<string | null>(null);
  const [savingMandatoryRecordDateId, setSavingMandatoryRecordDateId] = useState<string | null>(null);
  const [mandatoryRecordDateEdits, setMandatoryRecordDateEdits] = useState<Record<string, string>>({});
  const [mandatoryRecordAmountEdits, setMandatoryRecordAmountEdits] = useState<Record<string, string>>({});
  const [plannedEdits, setPlannedEdits] = useState<Record<string, string>>({});
  const [editingPlannedId, setEditingPlannedId] = useState<string | null>(null);
  const [editingPhone, setEditingPhone] = useState(false);
  const [phoneValue, setPhoneValue] = useState("");
  const [phoneSaving, setPhoneSaving] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameValue, setNameValue] = useState("");
  const [nameSaving, setNameSaving] = useState(false);
  const [scheduleContractDraft, setScheduleContractDraft] = useState("");
  const [deferringId, setDeferringId] = useState<string | null>(null);
  const [deferForm, setDeferForm] = useState({ deferred_until: "", comment: "" });
  const [notePanelId, setNotePanelId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [promiseDraft, setPromiseDraft] = useState("");
  const [noteSavingId, setNoteSavingId] = useState<string | null>(null);
  const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft>(EMPTY_SCHEDULE_DRAFT);
  const [scheduleSaving, setScheduleSaving] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleEditor, setScheduleEditor] = useState<ScheduleEditorState | null>(null);
  const [scheduleEditorSaving, setScheduleEditorSaving] = useState(false);
  const [scheduleEditorError, setScheduleEditorError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [auditEntries, setAuditEntries] = useState<AuditLogEntry[]>([]);
  const [exporting, setExporting] = useState(false);
  const [questionnaireId, setQuestionnaireId] = useState<string | null>(null);
  const [questionnaireOpening, setQuestionnaireOpening] = useState(false);
  const [managers, setManagers] = useState<User[]>([]);
  const [cardSaving, setCardSaving] = useState<string | null>(null);
  const [docCollectionSaving, setDocCollectionSaving] = useState(false);
  const [editingDocCollectionAmounts, setEditingDocCollectionAmounts] = useState(false);
  const [docCollectionAmountForm, setDocCollectionAmountForm] = useState({
    collection_fee: "",
    notary_fee: "",
    manager_commission: "",
    paid_date: "",
  });
  const [docCollectionAmountsSaving, setDocCollectionAmountsSaving] = useState(false);
  const [docCollectionUnrecording, setDocCollectionUnrecording] = useState(false);
  const [convertSaving, setConvertSaving] = useState(false);
  const [revertToCollectionSaving, setRevertToCollectionSaving] = useState(false);
  const [commissionSaving, setCommissionSaving] = useState(false);
  const [convertError, setConvertError] = useState<string | null>(null);
  const [convertForm, setConvertForm] = useState({
    auto_installment: false,
    debt_amount: "",
    contract_total: "",
    contract_date: "",
  });
  const [autoTierForm, setAutoTierForm] = useState({ debt_amount: "", contract_date: "" });
  const [autoTierSaving, setAutoTierSaving] = useState(false);
  const [docCollectionPaymentDate, setDocCollectionPaymentDate] = useState("");
  const [aligningDates, setAligningDates] = useState(false);
  const [paymentDateEdits, setPaymentDateEdits] = useState<Record<string, string>>({});
  const [paymentAmountEdits, setPaymentAmountEdits] = useState<Record<string, string>>({});
  const [savingPaymentDateId, setSavingPaymentDateId] = useState<string | null>(null);
  const [receiptBusy, setReceiptBusy] = useState<{ id: string; action: "download" | "whatsapp" } | null>(
    null,
  );
  const [deletingClient, setDeletingClient] = useState(false);
  const [activeTab, setActiveTab] = useState<ClientCardTab>("overview");
  useEffect(() => {
    const tab = new URLSearchParams(window.location.search).get("tab");
    if (tab === "overview" || tab === "payments" || tab === "documents" || tab === "journal") {
      setActiveTab(tab);
      if (tab === "payments") setScheduleOpen(true);
    }
  }, []);
  const [tariffOpen, setTariffOpen] = useState(false);
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [claimModalOpen, setClaimModalOpen] = useState(false);

  const showToast = useCallback((message: string, tone: ToastState["tone"] = "success") => {
    setToast({ message, tone });
  }, []);

  const fetchClient = useCallback(async () => {
    return clientsApi.getDetail(params.id);
  }, [params.id]);

  useEffect(() => {
    if (!user) return;

    let cancelled = false;

    async function run() {
      setLoading(true);
      setLoadError(null);
      setNotFound(false);
      try {
        const data = await fetchClient();
        if (cancelled) return;
        setClient(data);
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiRequestError && error.status === 404) {
          setNotFound(true);
          setClient(null);
        } else {
          setLoadError(getAuthErrorMessage(error));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, [user, fetchClient, reloadKey]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    questionnairesApi
      .list({ client_id: params.id })
      .then((items) => {
        if (!cancelled) setQuestionnaireId(items[0]?.id ?? null);
      })
      .catch(() => {
        if (!cancelled) setQuestionnaireId(null);
      });
    return () => {
      cancelled = true;
    };
  }, [user, params.id, reloadKey]);

  const reloadClient = useCallback(() => {
    setReloadKey((value) => value + 1);
  }, []);

  const refreshClient = useCallback(async () => {
    setRefreshing(true);
    setLoadError(null);
    try {
      setClient(await fetchClient());
      setNotFound(false);
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 404) {
        setNotFound(true);
        setClient(null);
      } else {
        const message = getAuthErrorMessage(error);
        setLoadError(message);
        showToast(message, "error");
      }
    } finally {
      setRefreshing(false);
    }
  }, [fetchClient, showToast]);

  useEffect(() => {
    if (!client?.id || user?.role === "call_center") {
      setAuditEntries([]);
      return;
    }
    auditApi
      .list({ client_id: client.id, limit: 50 })
      .then(setAuditEntries)
      .catch(() => setAuditEntries([]));
  }, [client?.id, user?.role]);

  useEffect(() => {
    if (user?.role === "owner") {
      usersApi
        .list()
        .then((users) =>
          setManagers(
            users.filter((item) => item.is_active && isContractStaffRole(item.role)),
          ),
        )
        .catch(() => setManagers([]));
    }
  }, [user?.role]);

  useEffect(() => {
    if (!client) return;
    const today = todayIsoDate();
    setPaymentForm({
      payment_schedule_id: "",
      amount: "",
      payment_date: today,
      comment: "",
    });
    setRefundForm({
      payment_schedule_id: "",
      amount: "",
      payment_date: today,
      comment: "",
    });
    setDocCollectionPaymentDate(today);
  }, [client?.id]);

  useEffect(() => {
    if (!client) return;
    const debt = "debt_amount" in client ? Number(client.debt_amount) : 0;
    setAutoTierForm({
      debt_amount: debt >= MIN_DEBT_AMOUNT ? formatAmountInput(debt) : "",
      contract_date: client.contract_date,
    });
  }, [client?.id, client?.contract_date]);

  useEffect(() => {
    if (!client || !isDetail(client)) return;
    setPaymentDateEdits(
      Object.fromEntries(client.payments.map((payment) => [payment.id, payment.payment_date])),
    );
    setPaymentAmountEdits(
      Object.fromEntries(
        client.payments.map((payment) => [payment.id, formatAmountInput(payment.amount)]),
      ),
    );
  }, [client]);

  useEffect(() => {
    if (!client || !isDetail(client)) {
      setScheduleOpen(false);
      return;
    }
    const items = client.payment_schedule ?? [];
    const canEdit = canManageClients(user);
    // Only when switching clients: auto-open empty schedule for editing.
    // Do not collapse on refresh after payments or notes.
    setScheduleOpen(items.length === 0 && canEdit);
  }, [client?.id, user?.role]);

  useEffect(() => {
    if (!client || !isDetail(client)) return;
    if (isScheduleDraftDirty(scheduleDraft, client.payment_schedule ?? [])) {
      setScheduleOpen(true);
    }
  }, [scheduleDraft, client]);

  useEffect(() => {
    if (!client || !isDetail(client) || !client.installment_plan) return;
    if (isScheduleDraftDirty(scheduleDraft, client.payment_schedule ?? [])) return;
    setScheduleContractDraft(formatAmountInput(client.installment_plan.total_amount));
  }, [client, scheduleDraft]);

  function isDetail(data: ClientDetail | ClientBrief | null): data is ClientDetail {
    return data !== null && "debt_amount" in data;
  }

  function openPaymentModal() {
    if (!isDetail(client)) return;
    const today = todayIsoDate();
    const scheduleId = firstUnpaidScheduleId(client.payment_schedule);
    const scheduleItem = client.payment_schedule.find((row) => row.id === scheduleId);
    setPaymentForm({
      payment_schedule_id: scheduleId,
      amount: scheduleItem ? String(remainingAmount(scheduleItem)) : "",
      payment_date: today,
      comment: "",
    });
    setPaymentModalOpen(true);
  }

  function handleMonthSelect(scheduleId: string) {
    if (!isDetail(client)) return;

    const item = client.payment_schedule.find((row) => row.id === scheduleId);
    setPaymentForm({
      ...paymentForm,
      payment_schedule_id: scheduleId,
      amount: item ? String(remainingAmount(item)) : "",
    });
  }

  function handleRefundMonthSelect(scheduleId: string) {
    if (!isDetail(client)) return;

    const item = client.payment_schedule.find((row) => row.id === scheduleId);
    setRefundForm({
      ...refundForm,
      payment_schedule_id: scheduleId,
      amount: item ? String(Number(item.paid_amount)) : "",
    });
  }

  async function handleRefund(event: React.FormEvent) {
    event.preventDefault();
    if (!client) return;

    const amountError = validatePositiveAmount(refundForm.amount, { label: "Сумма возврата" });
    const dateError = validateRequiredDate(refundForm.payment_date);
    if (amountError || dateError) {
      showToast(amountError || dateError || "Проверьте данные формы", "error");
      return;
    }

    await paymentsApi.create({
      client_id: client.id,
      payment_schedule_id: refundForm.payment_schedule_id,
      amount: refundForm.amount,
      payment_date: refundForm.payment_date,
      comment: refundForm.comment || "Возврат",
      is_refund: true,
    });

    setRefundForm({
      payment_schedule_id: "",
      amount: "",
      payment_date: todayIsoDate(),
      comment: "",
    });
    refreshClient();
  }

  async function handleDeletePayment(paymentId: string) {
    if (
      !window.confirm(
        "Отменить этот платёж? Запись будет удалена, график платежей пересчитается.",
      )
    ) {
      return;
    }

    setDeletingId(paymentId);
    try {
      await paymentsApi.delete(paymentId);
      await refreshClient();
    } catch (error) {
      showToast(
        error instanceof ApiRequestError
          ? error.message
          : "Не удалось отменить платёж",
        "error",
      );
    } finally {
      setDeletingId(null);
    }
  }

  async function handleDownloadReceipt(paymentId: string) {
    setReceiptBusy({ id: paymentId, action: "download" });
    try {
      await paymentsApi.downloadReceipt(paymentId, `receipt_${paymentId.slice(0, 8)}.pdf`);
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось скачать квитанцию",
        "error",
      );
    } finally {
      setReceiptBusy(null);
    }
  }

  async function handleSendReceiptWhatsapp(paymentId: string) {
    setReceiptBusy({ id: paymentId, action: "whatsapp" });
    try {
      await paymentsApi.sendReceiptWhatsapp(paymentId);
      showToast("Квитанция отправлена в WhatsApp");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось отправить квитанцию",
        "error",
      );
    } finally {
      setReceiptBusy(null);
    }
  }

  async function handleUpdatePayment(paymentId: string) {
    const paymentDate = paymentDateEdits[paymentId];
    const amountRaw = paymentAmountEdits[paymentId];
    if (!paymentDate) {
      showToast("Укажите дату", "error");
      return;
    }
    const amount = Number(amountRaw);
    if (!Number.isFinite(amount) || amount <= 0) {
      showToast("Укажите сумму платежа", "error");
      return;
    }

    setSavingPaymentDateId(paymentId);
    try {
      await paymentsApi.update(paymentId, {
        payment_date: paymentDate,
        amount: amount.toFixed(2),
      });
      await refreshClient();
      showToast("Платёж обновлён");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось обновить платёж",
        "error",
      );
    } finally {
      setSavingPaymentDateId(null);
    }
  }

  async function handleAlignPaymentDates() {
    if (!client) return;
    if (
      !window.confirm(
        "Перестроить график от даты договора и привязать платежи к месяцам? Даты поступления в кассу не меняются. Только для старых клиентов с нестандартными суммами.",
      )
    ) {
      return;
    }

    setAligningDates(true);
    try {
      const result = await clientsApi.alignPaymentDates(client.id);
      await refreshClient();
      showToast(
        `График: ${result.schedule_dates_updated} мес., платежи: ${result.schedule_payments_updated}, обязательные: ${result.mandatory_records_updated}`,
      );
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось исправить даты",
        "error",
      );
    } finally {
      setAligningDates(false);
    }
  }

  async function handleDeleteClient() {
    if (!client) return;
    if (
      !window.confirm(
        `Удалить клиента «${client.full_name}» и все связанные данные без возможности восстановления?`,
      )
    ) {
      return;
    }
    if (!window.confirm("Подтвердите окончательное удаление.")) {
      return;
    }

    setDeletingClient(true);
    try {
      await clientsApi.delete(client.id);
      router.push("/clients");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError
          ? error.message
          : "Не удалось удалить клиента",
        "error",
      );
    } finally {
      setDeletingClient(false);
    }
  }

  async function handleToggleManagerCommission(collected: boolean) {
    if (!client) return;
    setCommissionSaving(true);
    try {
      await clientsApi.setManagerFirstCommission(client.id, collected);
      await refreshClient();
      showToast(
        collected
          ? `Менеджерские ${managerCommissionLabel(client)} отмечены как выданные`
          : "Отметка о выдаче снята",
        "success",
      );
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось сохранить отметку",
        "error",
      );
    } finally {
      setCommissionSaving(false);
    }
  }

  async function handlePayment(event: React.FormEvent) {
    event.preventDefault();
    if (!client) return;

    const amountError = validatePositiveAmount(paymentForm.amount, { label: "Сумма платежа" });
    const dateError = validateRequiredDate(paymentForm.payment_date);
    if (amountError || dateError) {
      showToast(amountError || dateError || "Проверьте данные формы", "error");
      return;
    }

    await paymentsApi.create({
      client_id: client.id,
      payment_schedule_id: paymentForm.payment_schedule_id || null,
      amount: paymentForm.amount,
      payment_date: paymentForm.payment_date,
      comment: paymentForm.comment || null,
    });

    const paidFirstMonth =
      isDetail(client) &&
      paymentForm.payment_schedule_id &&
      client.payment_schedule.find((item) => item.id === paymentForm.payment_schedule_id)
        ?.month_number === 1;

    setPaymentForm({
      payment_schedule_id: "",
      amount: "",
      payment_date: todayIsoDate(),
      comment: "",
    });
    await refreshClient();
    setPaymentModalOpen(false);
    if (
      paidFirstMonth &&
      isDetail(client) &&
      !client.manager_first_commission_collected
    ) {
      showToast(`Отметьте менеджерские ${managerCommissionLabel(client)}, если менеджер уже забрал`, "info");
    }
  }

  async function handleQuickPay(item: PaymentScheduleItem) {
    if (!client) return;

    const amount = remainingAmount(item);
    if (amount <= 0) return;

    setPayingId(item.id);
    try {
      await paymentsApi.create({
        client_id: client.id,
        payment_schedule_id: item.id,
        amount: amount.toFixed(2),
        payment_date: todayIsoDate(),
        comment: `Оплата за ${item.month_number} месяц`,
      });
      await refreshClient();
      if (
        item.month_number === 1 &&
        isDetail(client) &&
        !client.manager_first_commission_collected
      ) {
        showToast(`Отметьте менеджерские ${managerCommissionLabel(client)}, если менеджер уже забрал`, "info");
      }
    } finally {
      setPayingId(null);
    }
  }

  async function handleMandatoryPay(item: MandatoryPayment) {
    if (!client || !mandatoryPayForm || mandatoryPayForm.paymentId !== item.id) return;

    const amount = Number(mandatoryPayForm.amount);
    const rest = mandatoryRemaining(item);
    if (!Number.isFinite(amount) || amount <= 0) {
      showToast("Укажите сумму платежа", "error");
      return;
    }
    if (amount > rest) {
      showToast("Сумма превышает остаток", "error");
      return;
    }
    if (!mandatoryPayForm.payment_date) {
      showToast("Укажите дату платежа", "error");
      return;
    }

    setMandatoryPayingId(item.id);
    try {
      await mandatoryPaymentsApi.record(client.id, item.id, {
        amount: amount.toFixed(2),
        payment_date: mandatoryPayForm.payment_date,
        comment: statusLabel(item.payment_type),
      });
      setMandatoryPayForm(null);
      await refreshClient();
      showToast("Обязательный платёж записан");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось записать платёж",
        "error",
      );
    } finally {
      setMandatoryPayingId(null);
    }
  }

  function openMandatoryPayForm(item: MandatoryPayment) {
    const rest = mandatoryRemaining(item);
    setMandatoryPayForm({
      paymentId: item.id,
      amount: rest > 0 ? String(Math.round(rest)) : "",
      payment_date: todayIsoDate(),
    });
  }

  async function handleDeleteMandatoryRecord(paymentId: string, recordId: string) {
    if (!client) return;
    if (!window.confirm("Удалить эту запись о внесении? Сумма будет пересчитана.")) return;

    setDeletingMandatoryRecordId(recordId);
    try {
      await mandatoryPaymentsApi.deleteRecord(client.id, paymentId, recordId);
      setMandatoryRecordDateEdits((current) => {
        const next = { ...current };
        delete next[recordId];
        return next;
      });
      await refreshClient();
      showToast("Запись удалена");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось удалить запись",
        "error",
      );
    } finally {
      setDeletingMandatoryRecordId(null);
    }
  }

  async function handleUpdateMandatoryRecord(paymentId: string, recordId: string) {
    if (!client || !isDetail(client)) return;
    const paymentDate = mandatoryRecordDateEdits[recordId];
    const amountRaw = mandatoryRecordAmountEdits[recordId];
    const current = client.mandatory_payments
      .flatMap((item) => item.payment_records ?? [])
      .find((record) => record.id === recordId);
    const nextDate = paymentDate ?? current?.payment_date;
    const nextAmount = amountRaw ?? (current ? formatAmountInput(current.amount) : "");
    if (!nextDate) {
      showToast("Укажите дату", "error");
      return;
    }
    const amount = Number(nextAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      showToast("Укажите сумму", "error");
      return;
    }

    setSavingMandatoryRecordDateId(recordId);
    try {
      await mandatoryPaymentsApi.updateRecord(client.id, paymentId, recordId, {
        payment_date: nextDate,
        amount: amount.toFixed(2),
      });
      await refreshClient();
      showToast("Запись обновлена");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось обновить запись",
        "error",
      );
    } finally {
      setSavingMandatoryRecordDateId(null);
    }
  }

  async function handleSavePlannedAmount(item: MandatoryPayment) {
    if (!client) return;
    const value = plannedEdits[item.id] ?? item.planned_amount;
    const amount = Number(value);
    const paid = Number(item.paid_amount);
    if (!Number.isFinite(amount) || amount < 0) {
      showToast("Укажите корректную плановую сумму", "error");
      return;
    }
    if (amount < paid) {
      showToast("Плановая сумма не может быть меньше уже оплаченной", "error");
      return;
    }
    try {
      await mandatoryPaymentsApi.update(client.id, item.id, {
        planned_amount: amount.toFixed(2),
        is_applicable: true,
      });
      setEditingPlannedId(null);
      await refreshClient();
      showToast("Плановая сумма сохранена");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось сохранить сумму",
        "error",
      );
    }
  }

  async function handleToggleCourtFee(item: MandatoryPayment, enabled: boolean) {
    if (!client) return;
    await mandatoryPaymentsApi.update(client.id, item.id, {
      is_applicable: enabled,
      planned_amount: enabled ? item.planned_amount : "0.00",
    });
    await refreshClient();
  }

  async function handleSavePhone() {
    if (!client) return;
    const phoneError = validatePhone(phoneValue);
    if (phoneError) {
      showToast(phoneError, "error");
      return;
    }
    setPhoneSaving(true);
    try {
      const updated = await clientsApi.update(client.id, { phone: phoneValue.trim() });
      setClient((current) => (current ? { ...current, ...updated } : current));
      setEditingPhone(false);
      showToast("Телефон сохранён");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось сохранить телефон",
        "error",
      );
    } finally {
      setPhoneSaving(false);
    }
  }

  async function handleSaveName() {
    if (!client) return;
    const nameError = validateFullName(nameValue);
    if (nameError) {
      showToast(nameError, "error");
      return;
    }
    setNameSaving(true);
    try {
      const updated = await clientsApi.update(client.id, {
        full_name: nameValue.trim().replace(/\s+/g, " "),
      });
      setClient((current) => (current ? { ...current, ...updated } : current));
      setEditingName(false);
      showToast("ФИО сохранено");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось сохранить ФИО",
        "error",
      );
    } finally {
      setNameSaving(false);
    }
  }

  function startDefer(item: PaymentScheduleItem) {
    setDeferringId(item.id);
    setDeferForm({
      deferred_until: item.deferred_until || item.due_date,
      comment: item.deferral_comment || "",
    });
  }

  async function handleDefer(item: PaymentScheduleItem) {
    if (!deferForm.comment.trim()) {
      showToast("Укажите причину отсрочки", "error");
      return;
    }
    setDeferringId(item.id);
    try {
      await scheduleApi.defer(item.id, {
        deferred_until: deferForm.deferred_until,
        comment: deferForm.comment.trim(),
      });
      setDeferringId(null);
      setDeferForm({ deferred_until: "", comment: "" });
      await refreshClient();
      showToast("Отсрочка сохранена");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось оформить отсрочку",
        "error",
      );
    } finally {
      setDeferringId(null);
    }
  }

  function toggleNotePanel(item: PaymentScheduleItem) {
    if (notePanelId === item.id) {
      setNotePanelId(null);
      setNoteDraft("");
      setPromiseDraft("");
      return;
    }
    setNotePanelId(item.id);
    setNoteDraft(item.manager_note ?? "");
    setPromiseDraft(item.promised_pay_date ?? "");
  }

  async function handleCollectionUpdate(
    item: PaymentScheduleItem,
    data: Parameters<typeof scheduleApi.collection>[1],
    successMessage: string,
  ) {
    setNoteSavingId(item.id);
    try {
      await scheduleApi.collection(item.id, data);
      await refreshClient();
      showToast(successMessage);
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось сохранить",
        "error",
      );
    } finally {
      setNoteSavingId(null);
    }
  }

  async function handleSaveNote(item: PaymentScheduleItem) {
    const savedNote = noteDraft.trim() || null;
    if (canWorkOverdues(user)) {
      await handleCollectionUpdate(
        item,
        savedNote
          ? { manager_note: savedNote }
          : { clear_manager_note: true },
        savedNote ? "Примечание сохранено" : "Примечание удалено",
      );
      if (!savedNote) {
        setNotePanelId(null);
        setNoteDraft("");
      }
      return;
    }
    setNoteSavingId(item.id);
    try {
      await scheduleApi.updateNote(item.id, savedNote);
      setNoteDraft(savedNote ?? "");
      await refreshClient();
      showToast("Примечание сохранено");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось сохранить примечание",
        "error",
      );
    } finally {
      setNoteSavingId(null);
    }
  }

  async function handleClearNote(item: PaymentScheduleItem) {
    if (canWorkOverdues(user)) {
      await handleCollectionUpdate(item, { clear_manager_note: true }, "Примечание удалено");
      setNotePanelId(null);
      setNoteDraft("");
      return;
    }
    setNoteSavingId(item.id);
    try {
      await scheduleApi.updateNote(item.id, null);
      setNotePanelId(null);
      setNoteDraft("");
      await refreshClient();
      showToast("Примечание удалено");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось удалить примечание",
        "error",
      );
    } finally {
      setNoteSavingId(null);
    }
  }

  function scheduleEditValues(item: PaymentScheduleItem) {
    return getScheduleEditValues(item, scheduleDraft.edits);
  }

  function resetScheduleDraft() {
    setScheduleDraft(EMPTY_SCHEDULE_DRAFT);
    setScheduleError(null);
    if (client && isDetail(client) && client.installment_plan) {
      setScheduleContractDraft(formatAmountInput(client.installment_plan.total_amount));
    }
  }

  function handleAddPendingMonth() {
    const detailData = isDetail(client) ? client : null;
    const scheduleItems = detailData?.payment_schedule ?? [];
    const visible = scheduleItems.filter((item) => !scheduleDraft.pendingDeletes.includes(item.id));
    const lastExisting = visible[visible.length - 1];
    const lastAdd = scheduleDraft.pendingAdds[scheduleDraft.pendingAdds.length - 1];

    let due_date: string;
    let planned_amount: string;

    if (lastAdd) {
      due_date = addOneMonth(lastAdd.due_date);
      planned_amount = lastAdd.planned_amount;
    } else if (lastExisting) {
      const edited = getScheduleEditValues(lastExisting, scheduleDraft.edits);
      due_date = addOneMonth(edited.due_date);
      planned_amount = edited.planned_amount;
    } else if (detailData?.installment_plan) {
      due_date = detailData.installment_plan.start_date;
      planned_amount = "15000.00";
    } else if (client?.contract_date) {
      due_date = client.contract_date;
      planned_amount = "15000.00";
    } else {
      due_date = new Date().toISOString().slice(0, 10);
      planned_amount = "15000.00";
    }

    setScheduleDraft((current) => ({
      ...current,
      pendingAdds: [
        ...current.pendingAdds,
        {
          tempId: crypto.randomUUID(),
          planned_amount,
          due_date,
        },
      ],
    }));
  }

  async function handleToggleScheduleDelete(id: string) {
    if (!client || !isDetail(client)) return;
    const item = client.payment_schedule.find((row) => row.id === id);
    if (!item) return;
    const confirmed = window.confirm(
      `Удалить ${item.month_number}-й месяц (${formatDate(item.due_date)}, ${formatMoney(item.planned_amount)})?`,
    );
    if (!confirmed) return;
    setScheduleSaving(true);
    setScheduleError(null);
    try {
      await scheduleApi.delete(id);
      await refreshClient();
      showToast("Месяц удалён из графика");
    } catch (error) {
      const message = error instanceof ApiRequestError ? error.message : "Не удалось удалить месяц";
      setScheduleError(message);
      showToast(message, "error");
    } finally {
      setScheduleSaving(false);
    }
  }

  async function handleToggleScheduleWaive(id: string) {
    const confirmed = window.confirm("Снять просрочку с этого месяца?");
    if (!confirmed) return;
    setScheduleSaving(true);
    setScheduleError(null);
    try {
      await scheduleApi.waiveOverdue(id);
      await refreshClient();
      showToast("Просрочка снята");
    } catch (error) {
      const message =
        error instanceof ApiRequestError ? error.message : "Не удалось снять просрочку";
      setScheduleError(message);
      showToast(message, "error");
    } finally {
      setScheduleSaving(false);
    }
  }

  function openScheduleEditor(item: PaymentScheduleItem) {
    const values = getScheduleEditValues(item, scheduleDraft.edits);
    setScheduleEditorError(null);
    setScheduleEditor({
      mode: "edit",
      itemId: item.id,
      monthNumber: item.month_number,
      paidAmount: Number(item.paid_amount),
      amount: formatAmountInput(values.planned_amount),
      dueDate: values.due_date,
      redistribute: false,
    });
  }

  function openNewSchedulePayment() {
    if (!client || !isDetail(client)) return;
    const items = [...client.payment_schedule].sort((a, b) => a.month_number - b.month_number);
    const last = items[items.length - 1];
    setScheduleEditorError(null);
    setScheduleEditor({
      mode: "create",
      itemId: null,
      monthNumber: (last?.month_number ?? 0) + 1,
      paidAmount: 0,
      amount: last ? formatAmountInput(last.planned_amount) : "15000",
      dueDate: last
        ? addOneMonth(last.due_date)
        : client.installment_plan?.start_date ||
          client.contract_date ||
          new Date().toISOString().slice(0, 10),
      redistribute: false,
    });
  }

  async function handleSaveScheduleEditor() {
    if (!scheduleEditor || !client || !isDetail(client) || !client.installment_plan) return;
    const amountError = validatePositiveAmount(scheduleEditor.amount, { label: "Сумма" });
    if (amountError) {
      setScheduleEditorError(amountError);
      return;
    }
    if (!scheduleEditor.dueDate) {
      setScheduleEditorError("Укажите дату платежа");
      return;
    }

    setScheduleEditorSaving(true);
    setScheduleEditorError(null);
    try {
      if (scheduleEditor.mode === "create") {
        await scheduleApi.addMonth(client.id, client.installment_plan.id, {
          planned_amount: Number(scheduleEditor.amount).toFixed(2),
          due_date: scheduleEditor.dueDate,
        });
        showToast("Платёж добавлен в график");
      } else if (scheduleEditor.itemId) {
        const item = client.payment_schedule.find((row) => row.id === scheduleEditor.itemId);
        if (!item) return;
        const amountCents = Math.round(Number(scheduleEditor.amount) * 100);
        const currentCents = Math.round(Number(item.planned_amount) * 100);
        const payload: {
          planned_amount?: string;
          due_date?: string;
          redistribute_remaining?: boolean;
        } = {};
        if (amountCents !== currentCents || scheduleEditor.redistribute) {
          payload.planned_amount = (amountCents / 100).toFixed(2);
        }
        if (scheduleEditor.dueDate !== item.due_date) {
          payload.due_date = scheduleEditor.dueDate;
        }
        if (scheduleEditor.redistribute) {
          payload.redistribute_remaining = true;
        }
        if (!payload.planned_amount && !payload.due_date) {
          setScheduleEditor(null);
          return;
        }
        await scheduleApi.update(scheduleEditor.itemId, payload);
        showToast(
          scheduleEditor.redistribute
            ? "Платёж сохранён, оставшиеся суммы пересчитаны"
            : payload.due_date
              ? "Платёж сохранён, следующие даты перестроены"
              : "Платёж сохранён",
        );
      }
      setScheduleEditor(null);
      setScheduleDraft((current) => ({ ...current, edits: {} }));
      await refreshClient();
    } catch (error) {
      const message = error instanceof ApiRequestError ? error.message : "Не удалось сохранить платёж";
      setScheduleEditorError(message);
    } finally {
      setScheduleEditorSaving(false);
    }
  }

  function handleRemovePendingAdd(tempId: string) {
    setScheduleDraft((current) => ({
      ...current,
      pendingAdds: current.pendingAdds.filter((item) => item.tempId !== tempId),
    }));
  }

  function handleScheduleDueDateChange(anchorId: string, anchorDate: string) {
    const scheduleItems = client && isDetail(client) ? client.payment_schedule : [];
    setScheduleDraft((current) => cascadeDueDatesFrom(scheduleItems, current, anchorId, anchorDate));
  }

  function updatePendingAdd(
    tempId: string,
    field: "planned_amount" | "due_date",
    value: string,
  ) {
    if (field === "due_date") {
      handleScheduleDueDateChange(tempId, value);
      return;
    }
    setScheduleDraft((current) => ({
      ...current,
      pendingAdds: current.pendingAdds.map((item) =>
        item.tempId === tempId ? { ...item, [field]: value } : item,
      ),
    }));
  }

  function syncScheduleContractToDraftTotal() {
    setScheduleContractDraft(formatAmountInput(String(draftPlannedTotalForActions())));
  }

  function draftPlannedTotalForActions(): number {
    if (!client || !isDetail(client)) return 0;
    return computeScheduleDraftPlannedTotal(client.payment_schedule, scheduleDraft);
  }

  function adjustLastScheduleMonthToContract() {
    if (!client || !isDetail(client)) return;
    const target = Number(scheduleContractDraft) || Number(client.installment_plan?.total_amount ?? 0);
    const draftPlanned = draftPlannedTotalForActions();
    const delta = Math.round(target - draftPlanned);
    if (delta === 0) return;

    const scheduleItems = client.payment_schedule;
    const visible = scheduleItems.filter((item) => !scheduleDraft.pendingDeletes.includes(item.id));
    const lastAdd = scheduleDraft.pendingAdds[scheduleDraft.pendingAdds.length - 1];

    if (lastAdd) {
      const paidFloor = 0;
      const newVal = Math.max(paidFloor + 1, Math.round(Number(lastAdd.planned_amount) + delta));
      updatePendingAdd(lastAdd.tempId, "planned_amount", String(newVal));
      return;
    }

    const adjustable = visible.filter((item) => item.status !== "paid");
    const targetItem = adjustable[adjustable.length - 1] ?? visible[visible.length - 1];

    if (!targetItem) {
      if (delta > 0) {
        const startDate =
          client.installment_plan?.start_date ?? client.contract_date ?? new Date().toISOString().slice(0, 10);
        setScheduleDraft((current) => ({
          ...current,
          pendingAdds: [
            ...current.pendingAdds,
            {
              tempId: crypto.randomUUID(),
              planned_amount: String(delta),
              due_date: startDate,
            },
          ],
        }));
      }
      return;
    }

    const values = getScheduleEditValues(targetItem, scheduleDraft.edits);
    const minAmount = Math.max(1, Math.round(Number(targetItem.paid_amount)));
    const newAmount = Math.max(minAmount, Math.round(Number(values.planned_amount) + delta));
    setScheduleDraft((current) => ({
      ...current,
      edits: {
        ...current.edits,
        [targetItem.id]: { ...values, planned_amount: String(newAmount) },
      },
    }));
  }

  async function applyScheduleDraftChanges() {
    if (!client || !isDetail(client) || !client.installment_plan) return;

    if (scheduleDraft.pendingDeletes.length > 0) {
      await Promise.all(scheduleDraft.pendingDeletes.map((id) => scheduleApi.delete(id)));
    }

    const ordered = [...client.payment_schedule].sort((a, b) => a.month_number - b.month_number);
    for (const item of ordered) {
      if (scheduleDraft.pendingDeletes.includes(item.id)) {
        continue;
      }

      const values = getScheduleEditValues(item, scheduleDraft.edits);
      const payload: { planned_amount?: string; due_date?: string } = {};

      if (values.planned_amount !== item.planned_amount) {
        payload.planned_amount = Number(values.planned_amount).toFixed(2);
      }
      if (values.due_date !== item.due_date) {
        payload.due_date = values.due_date;
      }

      if (Object.keys(payload).length > 0) {
        await scheduleApi.update(item.id, payload);
      }
    }

    for (const add of scheduleDraft.pendingAdds) {
      if (!add.planned_amount || Number(add.planned_amount) <= 0) {
        throw new Error("Укажите сумму для каждого нового месяца");
      }

      await scheduleApi.addMonth(client.id, client.installment_plan.id, {
        planned_amount: Number(add.planned_amount).toFixed(2),
        due_date: add.due_date || undefined,
      });
    }

    if (scheduleDraft.pendingWaives.length > 0) {
      await Promise.all(scheduleDraft.pendingWaives.map((id) => scheduleApi.waiveOverdue(id)));
    }
  }

  async function handleGenerateFromTier() {
    if (!client) return;
    const debtError = validatePositiveAmount(autoTierForm.debt_amount, { label: "Сумма долга" });
    if (debtError) {
      showToast(debtError, "error");
      return;
    }
    if (Number(autoTierForm.debt_amount) < MIN_DEBT_AMOUNT) {
      showToast(
        `Для автоматической рассрочки укажите сумму долга от ${MIN_DEBT_AMOUNT.toLocaleString("ru-RU")} ₽`,
        "error",
      );
      return;
    }

    setAutoTierSaving(true);
    try {
      await installmentApi.generateFromTier(client.id, {
        debt_amount: Number(autoTierForm.debt_amount).toFixed(2),
        contract_date: autoTierForm.contract_date || undefined,
      });
      resetScheduleDraft();
      await refreshClient();
      setScheduleOpen(true);
      showToast("График построен по тарифу");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось построить график по тарифу",
        "error",
      );
    } finally {
      setAutoTierSaving(false);
    }
  }

  async function handleSaveContractAndSchedule() {
    if (!client || !isDetail(client) || !client.installment_plan) return;

    const draftPlanned = computeScheduleDraftPlannedTotal(client.payment_schedule, scheduleDraft);
    const scheduleDirty = isScheduleDraftDirty(scheduleDraft, client.payment_schedule);
    const savedContract = Number(client.installment_plan.total_amount);
    let targetContract = Number(scheduleContractDraft);
    if (!Number.isFinite(targetContract) || targetContract <= 0) {
      targetContract = draftPlanned;
    }
    const contractDirty = Math.round(targetContract) !== Math.round(savedContract);

    if (!scheduleDirty && !contractDirty) return;

    if (scheduleDirty && draftPlanned <= 0) {
      showToast("Укажите суммы для месяцев графика", "error");
      return;
    }

    if (contractDirty || scheduleDirty) {
      const amountError = validatePositiveAmount(String(targetContract), { label: "Сумма договора" });
      if (amountError) {
        showToast(amountError, "error");
        return;
      }
    }

    setScheduleSaving(true);
    setScheduleError(null);

    try {
      if (scheduleDirty) {
        await applyScheduleDraftChanges();
      }

      const needsContractUpdate =
        canEditContractTotal &&
        (contractDirty || (scheduleDirty && Math.round(targetContract) !== Math.round(draftPlanned)));
      if (needsContractUpdate) {
        await installmentApi.update(client.id, client.installment_plan.id, {
          total_amount: targetContract.toFixed(2),
        });
      }

      resetScheduleDraft();
      await refreshClient();
      showToast(scheduleDirty && needsContractUpdate ? "Договор и график сохранены" : scheduleDirty ? "График платежей сохранён" : "Сумма договора сохранена");
    } catch (error) {
      const message =
        error instanceof ApiRequestError
          ? error.message
          : error instanceof Error
            ? error.message
            : "Не удалось сохранить изменения";
      setScheduleError(message);
      showToast(message, "error");
    } finally {
      setScheduleSaving(false);
    }
  }

  const isOwner = user?.role === "owner";
  const isManager = user?.role === "manager" || user?.role === "head_manager";
  const isCollectionStaff = user?.role === "call_center";
  const canEditClient = canManageClients(user);
  const canCollectOverdues = canWorkOverdues(user);
  const canViewClientFinances = canEditClient || isCollectionStaff || canCollectOverdues;
  const canEditSchedule = canEditPaymentSchedule(user);
  const canEditContractTotal = canEditInstallmentContract(user);
  const canManageMandatory = isOwner;
  const canAssignManager = user?.role === "owner";
  const canRecordSchedulePayment = isOwner;
  const canRecordDocCollectionPayment = canEditClient;
  const canEditDocCollectionAmounts =
    canEditClient && (user?.role === "owner" || client?.engagement_stage !== "bankruptcy");
  const canClaimClient =
    isManager &&
    !client?.assigned_manager_id &&
    client?.engagement_stage === "document_collection";
  const canOpenQuestionnaire = canEditClient || isCollectionStaff;

  async function handleOpenQuestionnaire() {
    if (!client) return;
    setQuestionnaireOpening(true);
    try {
      if (questionnaireId) {
        router.push(`/questionnaires/${questionnaireId}`);
        return;
      }
      const created = await questionnairesApi.create({
        full_name: client.full_name,
        phone: client.phone,
        client_id: client.id,
      });
      setQuestionnaireId(created.id);
      router.push(`/questionnaires/${created.id}`);
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось открыть анкету",
        "error",
      );
    } finally {
      setQuestionnaireOpening(false);
    }
  }

  const STATUS_OPTIONS: Array<{ value: ClientStatus; label: string }> = [
    { value: "active", label: "Активен" },
    { value: "completed", label: "Завершён" },
    { value: "defaulted", label: "Просрочен" },
    { value: "cancelled", label: "Отменён" },
  ];

  const PROCEDURE_OPTIONS: Array<{ value: ProcedureStage; label: string }> = [
    { value: "contract_signed", label: "Договор" },
    { value: "deposit", label: "Депозит" },
    { value: "financial_management", label: "Фин. управление" },
    { value: "court", label: "Суд" },
    { value: "completed", label: "Завершение" },
  ];

  async function handleClaimClient() {
    if (!client || !user) return;
    setCardSaving("claim");
    try {
      const updated = await clientsApi.update(client.id, { assigned_manager_id: user.id });
      setClient((current) => (current ? { ...current, ...updated } : current));
      showToast("Клиент закреплён за вами");
      setClaimModalOpen(false);
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось закрепить клиента",
        "error",
      );
    } finally {
      setCardSaving(null);
    }
  }

  async function handleCardUpdate(data: Record<string, unknown>, field: string) {
    if (!client) return;
    setCardSaving(field);
    try {
      const updated = await clientsApi.update(client.id, data);
      setClient((current) => (current ? { ...current, ...updated } : current));
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось сохранить изменения",
        "error",
      );
    } finally {
      setCardSaving(null);
    }
  }

  async function handleSaveDocCollectionAmounts() {
    if (!client || !isDetail(client) || !client.document_collection) return;
    const total =
      Number(docCollectionAmountForm.collection_fee || 0) +
      Number(docCollectionAmountForm.notary_fee || 0) +
      Number(docCollectionAmountForm.manager_commission || 0);
    if (!Number.isFinite(total) || total <= 0) {
      showToast("Сумма сбора должна быть больше нуля", "error");
      return;
    }
    setDocCollectionAmountsSaving(true);
    try {
      await documentCollectionApi.update(client.id, {
        collection_fee: Number(docCollectionAmountForm.collection_fee).toFixed(2),
        notary_fee: Number(docCollectionAmountForm.notary_fee).toFixed(2),
        manager_commission: Number(docCollectionAmountForm.manager_commission).toFixed(2),
        paid_date:
          client.document_collection.status === "paid" && docCollectionAmountForm.paid_date
            ? docCollectionAmountForm.paid_date
            : undefined,
      });
      setEditingDocCollectionAmounts(false);
      await refreshClient();
      showToast("Суммы сбора сохранены");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось сохранить суммы сбора",
        "error",
      );
    } finally {
      setDocCollectionAmountsSaving(false);
    }
  }

  function openDocCollectionAmountEditor() {
    if (!isDetail(client) || !client.document_collection) return;
    const collection = client.document_collection;
    setDocCollectionAmountForm({
      collection_fee: formatAmountInput(collection.collection_fee),
      notary_fee: formatAmountInput(collection.notary_fee),
      manager_commission: formatAmountInput(collection.manager_commission),
      paid_date: collection.paid_date ?? "",
    });
    setEditingDocCollectionAmounts(true);
  }

  async function handleUnrecordDocumentCollection() {
    if (!client) return;
    if (
      !window.confirm(
        "Снять фиксацию оплаты сбора? Клиент снова будет в статусе «ожидает оплату», суммы сохранятся.",
      )
    ) {
      return;
    }
    setDocCollectionUnrecording(true);
    try {
      await documentCollectionApi.unrecordPayment(client.id);
      await refreshClient();
      showToast("Фиксация оплаты снята");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось снять фиксацию оплаты",
        "error",
      );
    } finally {
      setDocCollectionUnrecording(false);
    }
  }

  async function handleRecordDocumentCollection() {
    if (!client) return;
    setDocCollectionSaving(true);
    try {
      await documentCollectionApi.recordPayment(
        client.id,
        docCollectionPaymentDate || todayIsoDate(),
      );
      await refreshClient();
      showToast("Оплата сбора документов зафиксирована");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError ? error.message : "Не удалось зафиксировать оплату",
        "error",
      );
    } finally {
      setDocCollectionSaving(false);
    }
  }

  async function handleConvertToBankruptcy(event: React.FormEvent) {
    event.preventDefault();
    if (!client) return;

    if (convertForm.auto_installment) {
      const debtError = validatePositiveAmount(convertForm.debt_amount, { label: "Сумма долга" });
      if (debtError) {
        setConvertError(debtError);
        return;
      }
      if (Number(convertForm.debt_amount) < MIN_DEBT_AMOUNT) {
        setConvertError(`Для автоматической рассрочки укажите сумму долга от ${MIN_DEBT_AMOUNT.toLocaleString("ru-RU")} ₽`);
        return;
      }
    } else if (convertForm.contract_total.trim()) {
      const contractError = validatePositiveAmount(convertForm.contract_total, {
        label: "Сумма договора",
      });
      if (contractError) {
        setConvertError(contractError);
        return;
      }
    }

    if (!convertForm.contract_date) {
      setConvertError("Укажите дату первого платежа — она станет датой договора");
      return;
    }

    setConvertSaving(true);
    setConvertError(null);
    const wasAutoInstallment = convertForm.auto_installment;
    try {
      const updated = await documentCollectionApi.convertToBankruptcy(client.id, {
        auto_installment: wasAutoInstallment,
        debt_amount: wasAutoInstallment ? convertForm.debt_amount : undefined,
        contract_total:
          !wasAutoInstallment && convertForm.contract_total.trim()
            ? convertForm.contract_total
            : undefined,
        contract_date: convertForm.contract_date || undefined,
      });
      setClient(updated);
      setConvertForm({
        auto_installment: false,
        debt_amount: "",
        contract_total: "",
        contract_date: "",
      });
      if (!wasAutoInstallment) {
        setScheduleOpen(true);
        showToast("Клиент переведён на банкротство. Составьте график вручную.", "info");
        setActiveTab("payments");
      } else {
        setScheduleOpen(true);
        setActiveTab("payments");
        showToast("Клиент переведён на банкротство, график создан по тарифу");
      }
    } catch (error) {
      setConvertError(
        error instanceof ApiRequestError ? error.message : "Не удалось перевести на банкротство",
      );
    } finally {
      setConvertSaving(false);
    }
  }

  async function handleRevertToCollection() {
    if (!client) return;
    if (
      !window.confirm(
        "Вернуть клиента на сбор документов?\n\nГрафик рассрочки и обязательные платежи будут удалены, если по ним ещё не было оплат. Оплата сбора сохранится.",
      )
    ) {
      return;
    }
    setRevertToCollectionSaving(true);
    try {
      const updated = await documentCollectionApi.revertToCollection(client.id);
      setClient(updated);
      setScheduleOpen(false);
      setActiveTab("overview");
      showToast("Клиент возвращён на сбор документов");
    } catch (error) {
      showToast(
        error instanceof ApiRequestError
          ? error.message
          : "Не удалось вернуть клиента на сбор",
        "error",
      );
    } finally {
      setRevertToCollectionSaving(false);
    }
  }

  if (loading && !client && !loadError) {
    return <LoadingState text="Загрузка карточки..." />;
  }

  if (loadError && !client) {
    return (
      <div className="page-stack">
        <PageHeader
          title="Карточка клиента"
          back={<BackLink href={listBackHref}>К списку клиентов</BackLink>}
        />
        <Card>
          <EmptyState>{loadError}</EmptyState>
          <div className="mt-3 flex justify-center">
            <Button type="button" onClick={reloadClient}>
              Повторить
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  if (notFound || !client) return <EmptyState>Клиент не найден</EmptyState>;

  const detail = isDetail(client) ? client : null;
  const isBankruptcy = client.engagement_stage === "bankruptcy";
  const docCollection = detail?.document_collection ?? null;

  const clientTabs: Array<{ id: ClientCardTab; label: string }> = [
    { id: "overview", label: "Обзор" },
  ];
  if (detail && isBankruptcy) {
    clientTabs.push({ id: "payments", label: "Платежи" });
  }
  if ((canViewClientFinances && docCollection) || (isBankruptcy && canManageMandatory)) {
    clientTabs.push({ id: "documents", label: "Документы" });
  }
  if (canEditClient && detail) {
    clientTabs.push({ id: "journal", label: "Журнал" });
  }
  const effectiveTab = clientTabs.some((tab) => tab.id === activeTab) ? activeTab : "overview";

  const schedule = detail?.payment_schedule ?? [];
  const mandatory = detail?.mandatory_payments ?? [];
  const schedulePlannedTotal = schedule.reduce(
    (sum, item) => sum + Number(item.planned_amount),
    0,
  );
  const planTotal = detail?.installment_plan ? Number(detail.installment_plan.total_amount) : 0;
  const contractTotal = schedule.length > 0 ? schedulePlannedTotal : planTotal;
  const paidTotal = (detail?.payments ?? []).reduce((sum, payment) => {
    return sum + (payment.is_refund ? -Number(payment.amount) : Number(payment.amount));
  }, 0);
  const remainder = contractTotal - paidTotal;
  const collectedTotal = (detail?.payments ?? []).reduce((sum, payment) => {
    const signed = payment.is_refund ? -Number(payment.amount) : Number(payment.amount);
    return sum + signed;
  }, 0);
  const mandatoryPaidTotal = mandatory
    .filter((item) => item.is_applicable)
    .reduce((sum, item) => sum + Number(item.paid_amount), 0);
  const clientProfit = collectedTotal - mandatoryPaidTotal;
  const scheduleDraftDirty = canEditSchedule && isScheduleDraftDirty(scheduleDraft, schedule);
  const whatsappUrl = phoneToWhatsAppWebUrl(client.phone);
  const applicableMandatory = mandatory.filter((item) => item.is_applicable);
  const allMandatoryPaid =
    applicableMandatory.length > 0 &&
    applicableMandatory.every((item) => item.status === "paid");
  const overdueScheduleItems = schedule.filter((item) => item.status === "overdue");
  const nextDueItem = schedule
    .filter((item) => remainingAmount(item) > 0)
    .sort((a, b) => effectiveDueDate(a).localeCompare(effectiveDueDate(b)))[0];
  const scheduleNotesCount = schedule.filter((item) => item.manager_note?.trim()).length;
  const firstScheduleMonth = schedule.find((item) => item.month_number === 1);
  const firstMonthPaid = Boolean(firstScheduleMonth && Number(firstScheduleMonth.paid_amount) > 0);
  const managerCommissionCollected = Boolean(
    isDetail(client) && client.manager_first_commission_collected,
  );
  const managerCommissionEligible =
    isBankruptcy && Boolean(client?.contract_date && client.contract_date >= "2026-10-01");
  const showManagerCommission = managerCommissionEligible && canRecordSchedulePayment;
  const scheduleHasActions = canRecordSchedulePayment || canEditSchedule;
  const scheduleTableColSpan = 6 + (scheduleHasActions ? 1 : 0);

  function scheduleRowHasMenu(item: PaymentScheduleItem, rest: number, markedForDelete: boolean) {
    const canDefer = canRecordSchedulePayment && rest > 0 && !markedForDelete;
    const canToggleCommission =
      item.month_number === 1 && managerCommissionEligible && canRecordSchedulePayment;
    const canWaive =
      canEditSchedule &&
      isOwner &&
      item.status === "overdue" &&
      !item.overdue_waived &&
      !markedForDelete;
    const canDelete = canEditSchedule && Number(item.paid_amount) <= 0;
    return canDefer || canToggleCommission || canWaive || canDelete;
  }

  function renderCollectionPanel(item: PaymentScheduleItem) {
    const events = item.collection_events ?? [];
    const isOverdueMonth = item.status === "overdue" && !item.overdue_waived;
    return (
      <div className="space-y-2 py-1">
        <p className="text-[11px] font-medium uppercase tracking-wide text-muted">
          Контакт · {item.month_number} мес.
        </p>
        {canCollectOverdues ? (
          <>
            <textarea
              className="interactive w-full rounded-md border border-border bg-surface px-2 py-1 text-xs shadow-soft outline-none placeholder:text-muted focus:border-brand-600 focus:ring-2 focus:ring-brand-600/20"
              rows={2}
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              placeholder="Обещал перезвонить, просит отсрочку, договорились на…"
            />
            <div className="flex flex-wrap gap-1">
              <Button
                type="button"
                className="px-2 py-0.5"
                onClick={() => void handleSaveNote(item)}
                disabled={noteSavingId === item.id}
              >
                {noteSavingId === item.id ? "…" : "Сохранить заметку"}
              </Button>
              {(item.manager_note?.trim() ?? "") ? (
                <Button
                  type="button"
                  variant="secondary"
                  className="px-2 py-0.5"
                  onClick={() => void handleClearNote(item)}
                  disabled={noteSavingId === item.id}
                >
                  Удалить
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                className="px-2 py-0.5"
                onClick={() => {
                  setNotePanelId(null);
                  setNoteDraft("");
                  setPromiseDraft("");
                }}
              >
                Свернуть
              </Button>
            </div>
            {isOverdueMonth ? (
              <>
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted">
                  Результат звонка
                </p>
                <div className="flex flex-wrap gap-1">
                  {COLLECTION_CALL_RESULTS.map((result) => (
                    <Button
                      key={result}
                      type="button"
                      size="sm"
                      variant={item.last_call_result === result ? "primary" : "secondary"}
                      disabled={noteSavingId === item.id}
                      onClick={() =>
                        void handleCollectionUpdate(
                          item,
                          {
                            call_result: result,
                            ...(result === "promised" && promiseDraft
                              ? { promised_pay_date: promiseDraft }
                              : {}),
                          },
                          "Результат звонка сохранён",
                        )
                      }
                    >
                      {collectionCallResultLabel(result)}
                    </Button>
                  ))}
                </div>
                <FormField label="Обещал оплатить">
                  <div className="flex flex-wrap items-end gap-2">
                    <DatePicker
                      value={promiseDraft}
                      onChange={(event) => setPromiseDraft(event.target.value)}
                      placeholder="дд.мм.гггг"
                    />
                    <Button
                      type="button"
                      size="sm"
                      disabled={noteSavingId === item.id || !promiseDraft}
                      onClick={() =>
                        void handleCollectionUpdate(
                          item,
                          {
                            call_result: "promised",
                            promised_pay_date: promiseDraft,
                          },
                          "Дата обещания сохранена",
                        )
                      }
                    >
                      Сохранить дату
                    </Button>
                    {item.promised_pay_date ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={noteSavingId === item.id}
                        onClick={() =>
                          void handleCollectionUpdate(
                            item,
                            { clear_promised_pay_date: true },
                            "Дата обещания сброшена",
                          )
                        }
                      >
                        Сбросить
                      </Button>
                    ) : null}
                  </div>
                </FormField>
              </>
            ) : null}
          </>
        ) : (
          <p className="whitespace-pre-wrap text-xs text-foreground">
            {item.manager_note?.trim() || "—"}
          </p>
        )}
        {(item.last_call_result || item.promised_pay_date) && (
          <p className="text-xs text-muted">
            {item.last_call_result
              ? `Звонок: ${collectionCallResultLabel(item.last_call_result)}`
              : null}
            {item.last_call_result && item.promised_pay_date ? " · " : null}
            {item.promised_pay_date
              ? `обещал ${formatDate(item.promised_pay_date)}`
              : null}
          </p>
        )}
        {events.length > 0 ? (
          <div className="space-y-1 border-t border-border pt-2">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted">
              История
            </p>
            {events.slice(0, 5).map((event) => (
              <p key={event.id} className="text-xs text-muted">
                {formatDate(event.created_at.slice(0, 10))}
                {event.result ? ` · ${collectionCallResultLabel(event.result)}` : ""}
                {event.promised_pay_date
                  ? ` · обещал ${formatDate(event.promised_pay_date)}`
                  : ""}
                {event.body ? ` — ${event.body}` : ""}
              </p>
            ))}
          </div>
        ) : null}
      </div>
    );
  }
  const planContractTotal = detail?.installment_plan ? Number(detail.installment_plan.total_amount) : 0;
  const isManualInstallment = detail?.installment_plan?.pricing_tier_id == null;
  const draftPlannedTotal = computeScheduleDraftPlannedTotal(schedule, scheduleDraft);
  const effectiveScheduleContract = Number(scheduleContractDraft) || planContractTotal;
  const contractDraftDirty =
    canEditContractTotal &&
    scheduleContractDraft !== "" &&
    Math.round(effectiveScheduleContract) !== Math.round(planContractTotal);
  const contractScheduleDirty = scheduleDraftDirty || contractDraftDirty;
  const hasScheduleDraftRows =
    schedule.some((item) => !scheduleDraft.pendingDeletes.includes(item.id)) ||
    scheduleDraft.pendingAdds.length > 0;
  const scheduleMismatchMessage =
    hasScheduleDraftRows || contractDraftDirty
      ? formatScheduleMismatchMessage(effectiveScheduleContract, draftPlannedTotal)
      : "";

  function renderPaymentFormContent() {
    return (
      <form onSubmit={handlePayment} className="grid gap-2 md:grid-cols-2">
        <FormField label="Месяц графика">
          <Select
            value={paymentForm.payment_schedule_id}
            onChange={(e) => handleMonthSelect(e.target.value)}
          >
            <option value="">Старейший неоплаченный месяц</option>
            {schedule.map((item) => (
              <option key={item.id} value={item.id}>
                {item.month_number} — {formatDate(item.due_date)} (
                {formatMoney(item.planned_amount)}, остаток {formatMoney(remainingAmount(item))})
              </option>
            ))}
          </Select>
        </FormField>
        <FormField label="Дата поступления в кассу">
          <Input
            type="date"
            value={paymentForm.payment_date}
            onChange={(e) => setPaymentForm({ ...paymentForm, payment_date: e.target.value })}
            required
          />
          <p className="mt-1 text-xs text-muted">
            Дата поступления в кассу — месяц дохода в отчёте. Месяц графика — за какой платёж
            закрывается строка (можно выбрать просроченный месяц).
          </p>
        </FormField>
        <FormField label="Сумма">
          <Input
            inputMode="decimal"
            placeholder="Сумма"
            value={paymentForm.amount}
            onChange={(e) =>
              setPaymentForm({ ...paymentForm, amount: filterDecimalInput(e.target.value) })
            }
            required
          />
        </FormField>
        <Input
          placeholder="Комментарий"
          value={paymentForm.comment}
          onChange={(e) => setPaymentForm({ ...paymentForm, comment: e.target.value })}
        />
        <div className="flex flex-wrap gap-2 md:col-span-2">
          <Button type="submit">Сохранить платёж</Button>
          <Button type="button" variant="secondary" onClick={() => setPaymentModalOpen(false)}>
            Отмена
          </Button>
        </div>
      </form>
    );
  }

  const showMobilePayCta =
    effectiveTab === "payments" && canRecordSchedulePayment && isBankruptcy && Boolean(detail);

  return (
    <div className={cn("page-stack", showMobilePayCta && "mobile-pay-cta-pad")}>
      {toast && (
        <Toast message={toast.message} tone={toast.tone} onClose={() => setToast(null)} />
      )}
      {scheduleEditor ? (
        <SchedulePaymentModal
          editor={scheduleEditor}
          schedule={schedule}
          saving={scheduleEditorSaving}
          error={scheduleEditorError}
          onChange={setScheduleEditor}
          onClose={() => {
            if (!scheduleEditorSaving) setScheduleEditor(null);
          }}
          onSubmit={() => void handleSaveScheduleEditor()}
        />
      ) : null}
      <PageHeader
        title={formatShortName(client.full_name)}
        subtitle={`${statusLabel(client.status)} · ${engagementStageLabel(client.engagement_stage)}`}
        back={<BackLink href={listBackHref}>К списку клиентов</BackLink>}
        action={
          <div className="flex flex-wrap items-center gap-2">
            {canOpenQuestionnaire ? (
              <Button
                type="button"
                variant="secondary"
                disabled={questionnaireOpening}
                onClick={() => void handleOpenQuestionnaire()}
              >
                {questionnaireOpening ? "Анкета..." : questionnaireId ? "Анкета" : "Заполнить анкету"}
              </Button>
            ) : null}
            {canClaimClient ? (
              <Button type="button" variant="secondary" onClick={() => setClaimModalOpen(true)}>
                Принять в работу
              </Button>
            ) : null}
            {canRecordSchedulePayment && isBankruptcy ? (
              <Button type="button" className="hidden lg:inline-flex" onClick={openPaymentModal}>
                Зафиксировать платёж
              </Button>
            ) : null}
            {whatsappUrl ? (
              <a
                href={whatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="interactive inline-flex items-center justify-center rounded-md bg-[#25D366] px-3 py-1.5 text-xs font-semibold text-white shadow-soft hover:bg-[#20bd5a]"
              >
                WhatsApp
              </a>
            ) : null}
            {isOwner || !isCollectionStaff ? (
              <ActionMenu label="Действия с клиентом">
                {user?.role !== "call_center" && (
                  <ActionMenuItem
                    disabled={exporting}
                    onClick={async () => {
                      setExporting(true);
                      try {
                        await exportsApi.clientDetail(params.id);
                      } catch (error) {
                        showToast(
                          error instanceof ApiRequestError
                            ? error.message
                            : "Не удалось выгрузить Excel",
                          "error",
                        );
                      } finally {
                        setExporting(false);
                      }
                    }}
                  >
                    {exporting ? "Выгрузка..." : "Выгрузить в Excel"}
                  </ActionMenuItem>
                )}
                {isOwner && (
                  <ActionMenuItem
                    tone="danger"
                    disabled={deletingClient}
                    onClick={handleDeleteClient}
                  >
                    {deletingClient ? "Удаление..." : "Удалить клиента"}
                  </ActionMenuItem>
                )}
              </ActionMenu>
            ) : null}
          </div>
        }
      />

      {clientTabs.length > 1 ? (
        <div className="flex flex-wrap gap-2">
          {clientTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id);
                if (tab.id === "payments") setScheduleOpen(true);
              }}
              className={effectiveTab === tab.id ? "tab-pill-active" : "tab-pill-inactive"}
            >
              {tab.label}
            </button>
          ))}
        </div>
      ) : null}

      {effectiveTab === "overview" && detail && isBankruptcy ? (
        <Card className="p-2.5">
          <div className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3 xl:grid-cols-5">
            <div>
              <p className="type-caption">Договор</p>
              <p className="field-value">{formatMoney(contractTotal)}</p>
            </div>
            <div>
              <p className="type-caption">Остаток</p>
              <p
                className={cn(
                  "field-value",
                  remainder > 0 ? "text-status-warning-text" : "text-status-success-text",
                )}
              >
                {formatMoney(remainder)}
              </p>
            </div>
            {nextDueItem ? (
              <div>
                <p className="type-caption">След. платёж</p>
                <p className="field-value">
                  {formatDate(effectiveDueDate(nextDueItem))} ·{" "}
                  {formatMoney(remainingAmount(nextDueItem))}
                </p>
              </div>
            ) : null}
            {isOwner ? (
              <>
                <div>
                  <p className="type-caption">Получено</p>
                  <p className="field-value">{formatMoney(collectedTotal)}</p>
                </div>
                <div>
                  <p className="type-caption">Прибыль</p>
                  <p
                    className={cn(
                      "field-value",
                      clientProfit >= 0 ? "text-status-success-text" : "text-status-danger-text",
                    )}
                  >
                    {formatMoney(clientProfit)}
                  </p>
                </div>
              </>
            ) : null}
          </div>
          {showManagerCommission || overdueScheduleItems.length > 0 ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
              {overdueScheduleItems.length > 0 ? (
                <Badge tone="danger">Просрочка: {overdueScheduleItems.length} мес.</Badge>
              ) : null}
              {showManagerCommission ? (
                <Badge tone={managerCommissionCollected ? "success" : "warning"}>
                  Менеджерские:{" "}
                  {managerCommissionCollected
                    ? "выдано"
                    : `${managerCommissionLabel(client)} не отмечено`}
                </Badge>
              ) : null}
            </div>
          ) : null}
        </Card>
      ) : null}

      {effectiveTab === "overview" && user?.role === "call_center" ? (
        <Card>
          <SectionTitle title="Клиент" description="Контакты для сбора документов" />
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <p className="type-caption">ФИО</p>
              <p className="field-value">{client.full_name}</p>
            </div>
            <div>
              <p className="type-caption">Телефон</p>
              <p className="field-value">{client.phone}</p>
            </div>
            <div>
              <p className="type-caption">Дата</p>
              <p className="field-value">{formatDate(client.contract_date)}</p>
            </div>
            <div>
              <p className="type-caption">Этап</p>
              <p className="field-value">{engagementStageLabel(client.engagement_stage)}</p>
            </div>
          </div>
        </Card>
      ) : null}

      {effectiveTab === "overview" && canEditClient ? (
        <Card
          id="section-client"
          className={cn(CLIENT_SECTION_CLASS, "border-t-4 border-t-chrome")}
        >
          <SectionTitle
            title="Данные клиента"
            description="Контакты, даты и статус"
          />
          <div className="space-y-4">
            {isOwner && (
              <div>
                <p className="mb-1 text-xs text-muted">ФИО</p>
                {editingName ? (
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="min-w-[280px] flex-1">
                      <Input
                        value={nameValue}
                        onChange={(e) => setNameValue(filterPersonName(e.target.value))}
                        placeholder="Фамилия Имя Отчество"
                      />
                    </div>
                    <Button type="button" disabled={nameSaving} onClick={handleSaveName}>
                      {nameSaving ? "Сохранение..." : "Сохранить"}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        setEditingName(false);
                        setNameValue(client.full_name);
                      }}
                    >
                      Отмена
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="field-value">{client.full_name}</p>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        setNameValue(client.full_name);
                        setEditingName(true);
                      }}
                    >
                      Изменить ФИО
                    </Button>
                  </div>
                )}
              </div>
            )}

            {!isOwner && <p className="field-value">{client.full_name}</p>}

            <div>
              <p className="mb-1 text-xs text-muted">Телефон</p>
              {editingPhone ? (
                <div className="flex flex-wrap items-end gap-3">
                  <div className="min-w-[220px] flex-1">
                    <PhoneInput value={phoneValue} onValueChange={setPhoneValue} />
                  </div>
                  <Button type="button" disabled={phoneSaving} onClick={handleSavePhone}>
                    {phoneSaving ? "Сохранение..." : "Сохранить"}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setEditingPhone(false);
                      setPhoneValue(client.phone);
                    }}
                  >
                    Отмена
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="field-value">{client.phone}</p>
                    {whatsappUrl ? (
                      <a
                        href={whatsappUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs font-medium text-[#128C7E] hover:underline"
                      >
                        Открыть WhatsApp
                      </a>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setPhoneValue(ensurePhonePrefix(client.phone));
                      setEditingPhone(true);
                    }}
                  >
                    Изменить номер
                  </Button>
                </div>
              )}
            </div>

            {isDetail(client) && (
              <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
                  <FormField label="Дата договора (1-й месяц графика)">
                    <Input
                      type="date"
                      value={client.contract_date}
                      disabled={cardSaving === "contract_date"}
                      onChange={(e) =>
                        handleCardUpdate({ contract_date: e.target.value }, "contract_date")
                      }
                    />
                  </FormField>
                  <FormField label="Статус клиента">
                    <Select
                      value={client.status}
                      disabled={cardSaving === "status"}
                      onChange={(e) => handleCardUpdate({ status: e.target.value }, "status")}
                    >
                      {STATUS_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </Select>
                  </FormField>
                  {isBankruptcy && isOwner && (
                    <FormField label="Этап процедуры">
                      <Select
                        value={client.procedure_stage}
                        disabled={cardSaving === "procedure_stage"}
                        onChange={(e) =>
                          handleCardUpdate({ procedure_stage: e.target.value }, "procedure_stage")
                        }
                      >
                        {PROCEDURE_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </Select>
                    </FormField>
                  )}
                  {canAssignManager && (
                    <FormField label="Ответственный менеджер">
                      <Select
                        value={client.assigned_manager_id ?? ""}
                        disabled={cardSaving === "manager"}
                        onChange={(e) =>
                          handleCardUpdate(
                            { assigned_manager_id: e.target.value || null },
                            "manager",
                          )
                        }
                      >
                        <option value="">Не назначен</option>
                        {managers.map((manager) => (
                          <option key={manager.id} value={manager.id}>
                            {contractStaffLabel(manager.full_name, manager.role)}
                          </option>
                        ))}
                      </Select>
                    </FormField>
                  )}
                </div>
            )}

            {isBankruptcy && detail?.matched_tier ? (
              <div className="rounded-md border border-border bg-surface-muted">
                <button
                  type="button"
                  className="interactive flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs"
                  onClick={() => setTariffOpen((open) => !open)}
                  aria-expanded={tariffOpen}
                >
                  <span>
                    <span className="text-muted">Подобранный тариф: </span>
                    <span className="font-medium text-foreground">
                      {formatMoney(detail.matched_tier.min_amount)} –{" "}
                      {formatMoney(detail.matched_tier.max_amount)} ·{" "}
                      {detail.matched_tier.total_months} мес. ·{" "}
                      {formatMoney(detail.matched_tier.total_cost)}
                    </span>
                  </span>
                  <span className="shrink-0 text-muted">{tariffOpen ? "▲" : "▼"}</span>
                </button>
                {tariffOpen ? (
                  <div className="grid gap-2 border-t border-border px-3 py-2 text-sm md:grid-cols-2 xl:grid-cols-4">
                    <div>
                      <p className="text-muted">Диапазон долга</p>
                      <p className="mt-1 font-medium text-foreground">
                        {formatMoney(detail.matched_tier.min_amount)} –{" "}
                        {formatMoney(detail.matched_tier.max_amount)}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted">Стоимость по тарифу</p>
                      <p className="mt-1 font-medium text-foreground">
                        {formatMoney(detail.matched_tier.total_cost)}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted">Срок</p>
                      <p className="mt-1 font-medium text-foreground">
                        {detail.matched_tier.total_months} мес.
                      </p>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </Card>
      ) : null}

      {effectiveTab === "documents" && canViewClientFinances && isDetail(client) && docCollection ? (
        <Card
          id="section-doc"
          variant="accent"
          className={cn(CLIENT_SECTION_CLASS, "border-t-4 border-t-status-warning-solid")}
        >
          <SectionTitle
            title="Сбор документов"
            description={
              isBankruptcy
                ? `Оплачено ${formatDate(docCollection.paid_date ?? client.contract_date)} · ${formatMoney(docCollection.total_amount)}`
                : `Единоразовая оплата ${formatMoney(docCollection.total_amount)}. Суммы можно исправить после фиксации.`
            }
          />
          {editingDocCollectionAmounts && canEditDocCollectionAmounts ? (
            <div className="page-stack">
              <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-4">
                <FormField label="В кассу, ₽">
                  <Input
                    type="number"
                    min={0}
                    step={100}
                    value={docCollectionAmountForm.collection_fee}
                    onChange={(e) =>
                      setDocCollectionAmountForm({
                        ...docCollectionAmountForm,
                        collection_fee: e.target.value,
                      })
                    }
                  />
                </FormField>
                <FormField label="Нотариус, ₽">
                  <Input
                    type="number"
                    min={0}
                    step={100}
                    value={docCollectionAmountForm.notary_fee}
                    onChange={(e) =>
                      setDocCollectionAmountForm({
                        ...docCollectionAmountForm,
                        notary_fee: e.target.value,
                      })
                    }
                  />
                </FormField>
                <FormField label="Комиссия менеджера, ₽">
                  <Input
                    type="number"
                    min={0}
                    step={100}
                    value={docCollectionAmountForm.manager_commission}
                    onChange={(e) =>
                      setDocCollectionAmountForm({
                        ...docCollectionAmountForm,
                        manager_commission: e.target.value,
                      })
                    }
                  />
                </FormField>
                <FormField label="Итого к оплате">
                  <p className="rounded-md border border-border bg-surface px-3 py-2 field-value">
                    {formatMoney(
                      Number(docCollectionAmountForm.collection_fee || 0) +
                        Number(docCollectionAmountForm.notary_fee || 0) +
                        Number(docCollectionAmountForm.manager_commission || 0),
                    )}
                  </p>
                </FormField>
                {docCollection.status === "paid" ? (
                  <FormField label="Дата поступления в кассу">
                    <Input
                      type="date"
                      value={docCollectionAmountForm.paid_date}
                      onChange={(e) =>
                        setDocCollectionAmountForm({
                          ...docCollectionAmountForm,
                          paid_date: e.target.value,
                        })
                      }
                    />
                  </FormField>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-3">
                <Button
                  type="button"
                  disabled={docCollectionAmountsSaving}
                  onClick={handleSaveDocCollectionAmounts}
                >
                  {docCollectionAmountsSaving ? "Сохранение..." : "Сохранить суммы"}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setEditingDocCollectionAmounts(false);
                    setDocCollectionAmountForm({
                      collection_fee: formatAmountInput(docCollection.collection_fee),
                      notary_fee: formatAmountInput(docCollection.notary_fee),
                      manager_commission: formatAmountInput(docCollection.manager_commission),
                      paid_date: docCollection.paid_date ?? "",
                    });
                  }}
                >
                  Отмена
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-4">
                <StatCard label="К оплате" value={formatMoney(docCollection.total_amount)} tone="brand" />
                <StatCard label="В кассу" value={formatMoney(docCollection.collection_fee)} tone="default" />
                <StatCard label="Нотариус" value={formatMoney(docCollection.notary_fee)} tone="default" />
                <StatCard
                  label="Комиссия менеджера"
                  value={formatMoney(docCollection.manager_commission)}
                  tone="success"
                />
              </div>
              {canEditDocCollectionAmounts ? (
                <div className="mt-4">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={openDocCollectionAmountEditor}
                  >
                    Изменить суммы сбора
                  </Button>
                </div>
              ) : null}
            </>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Badge tone={docCollection.status === "paid" ? "success" : "warning"}>
              {documentCollectionStatusLabel(docCollection.status)}
            </Badge>
            {docCollection.paid_date && (
              <span className="text-sm text-muted">
                Оплачено {formatDate(docCollection.paid_date)}
              </span>
            )}
            {isBankruptcy && (
              <Badge tone="success">Переведён на банкротство</Badge>
            )}
          </div>
          {isBankruptcy && canEditClient && docCollection.status === "paid" ? (
            <div className="mt-4">
              <Button
                type="button"
                variant="secondary"
                disabled={revertToCollectionSaving}
                onClick={() => void handleRevertToCollection()}
              >
                {revertToCollectionSaving ? "Возврат..." : "Вернуть на сбор документов"}
              </Button>
              <p className="mt-1.5 text-[11px] text-muted">
                Если перевели по ошибке. Работает, пока нет оплат по графику и обязательным платежам.
              </p>
            </div>
          ) : null}
          {!isBankruptcy && canRecordDocCollectionPayment && docCollection.status !== "paid" && (
            <div className="mt-4 flex flex-wrap items-end gap-3">
              <FormField label="Дата поступления в кассу">
                <Input
                  type="date"
                  value={docCollectionPaymentDate}
                  onChange={(e) => setDocCollectionPaymentDate(e.target.value)}
                  required
                />
              </FormField>
              <Button disabled={docCollectionSaving} onClick={handleRecordDocumentCollection}>
                {docCollectionSaving
                  ? "Сохранение..."
                  : `Зафиксировать оплату ${formatMoney(docCollection.total_amount)}`}
              </Button>
            </div>
          )}
          {!isBankruptcy && canRecordDocCollectionPayment && docCollection.status === "paid" && (
            <>
              <div className="mt-4">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={docCollectionUnrecording}
                  onClick={handleUnrecordDocumentCollection}
                >
                  {docCollectionUnrecording ? "Снятие..." : "Снять фиксацию оплаты"}
                </Button>
              </div>
            <form onSubmit={handleConvertToBankruptcy} className="mt-3 space-y-3 border-t border-border pt-3">
              <SectionTitle
                title="Перевести на банкротство"
                description="Дату первого платежа вводит тот, кто переводит клиента. Эта дата становится датой договора и началом графика, а не днём оплаты сбора."
              />
              <label className="flex items-center gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  checked={convertForm.auto_installment}
                  onChange={(e) =>
                    setConvertForm({
                      ...convertForm,
                      auto_installment: e.target.checked,
                    })
                  }
                />
                Автоматическая рассрочка
              </label>
              {convertForm.auto_installment ? (
                <div className="grid gap-2 md:grid-cols-2">
                  <FormField label="Сумма долга для подбора тарифа (от 300 000 ₽)">
                    <Input
                      inputMode="decimal"
                      placeholder="300000"
                      value={convertForm.debt_amount}
                      onChange={(e) =>
                        setConvertForm({
                          ...convertForm,
                          debt_amount: filterDecimalInput(e.target.value),
                        })
                      }
                      required
                    />
                  </FormField>
                  <FormField label="Дата первого платежа">
                    <Input
                      type="date"
                      value={convertForm.contract_date}
                      onChange={(e) =>
                        setConvertForm({ ...convertForm, contract_date: e.target.value })
                      }
                      required
                    />
                  </FormField>
                </div>
              ) : (
                <div className="grid gap-2 md:grid-cols-2">
                  <FormField label="Сумма договора (можно задать позже)">
                    <Input
                      inputMode="decimal"
                      placeholder="350000"
                      value={convertForm.contract_total}
                      onChange={(e) =>
                        setConvertForm({
                          ...convertForm,
                          contract_total: filterDecimalInput(e.target.value),
                        })
                      }
                    />
                  </FormField>
                  <FormField label="Дата первого платежа">
                    <Input
                      type="date"
                      value={convertForm.contract_date}
                      onChange={(e) =>
                        setConvertForm({ ...convertForm, contract_date: e.target.value })
                      }
                      required
                    />
                  </FormField>
                </div>
              )}
              {convertError && <p className="text-sm text-status-danger-text">{convertError}</p>}
              <Button type="submit" disabled={convertSaving}>
                {convertSaving ? "Перевод..." : "Перевести на банкротство"}
              </Button>
            </form>
            </>
          )}
        </Card>
      ) : null}

      {effectiveTab === "overview" && detail && !isBankruptcy ? (
        <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-4">
          <StatCard label="Дата договора" value={formatDate(client.contract_date)} tone="brand" />
          <StatCard label="Статус" value={statusLabel(client.status)} tone="default" />
          <StatCard
            label="Услуга"
            value={engagementStageLabel(client.engagement_stage)}
            tone="warning"
          />
          {docCollection ? (
            <>
              <StatCard
                label="К оплате"
                value={formatMoney(docCollection.total_amount)}
                tone="success"
              />
              <StatCard
                label="Сбор"
                value={documentCollectionStatusLabel(docCollection.status)}
                tone={docCollection.status === "paid" ? "success" : "warning"}
              />
            </>
          ) : null}
        </div>
      ) : null}

      {effectiveTab === "documents" && detail && isBankruptcy && canManageMandatory ? (
          <CollapsibleCard
            id="section-mandatory"
            className={cn(CLIENT_SECTION_CLASS, "border-t-4 border-t-status-warning-solid")}
            title="Обязательные платежи по процедуре"
            description="Суммы вводятся вручную. Дата внесения определяет месяц вычета из чистой прибыли"
            defaultOpen={!allMandatoryPaid}
            badge={
              allMandatoryPaid ? (
                <Badge tone="success">Все оплачены</Badge>
              ) : (
                <Badge tone="warning">{applicableMandatory.length} шт.</Badge>
              )
            }
          >
            {mandatory.length === 0 ? (
              <EmptyState>Данные не сформированы</EmptyState>
            ) : (
              <div className="overflow-x-auto">
                <table className="data-table table-cards">
                  <thead>
                    <tr>
                      <th>Платёж</th>
                      <th>План</th>
                      <th>Оплачено</th>
                      <th>Остаток</th>
                      <th>Дата оплаты</th>
                      <th>Статус</th>
                      {canManageMandatory && <th>Действие</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {mandatory.map((item) => {
                      const rest = mandatoryRemaining(item);
                      const canEditPlanned = item.is_applicable && canManageMandatory;
                      const editingPlanned = editingPlannedId === item.id;
                      const plannedValue = plannedEdits[item.id] ?? item.planned_amount;
                      const paying = mandatoryPayForm?.paymentId === item.id;

                      return (
                        <Fragment key={item.id}>
                          <tr>
                          <td data-label="Платёж">
                            <div>
                              <p className="font-medium text-foreground">
                                {statusLabel(item.payment_type)}
                              </p>
                              <p className="text-xs text-muted">
                                {mandatoryTypeHint(item.payment_type)}
                              </p>
                            </div>
                          </td>
                          <td data-label="План">
                            {item.payment_type === "court_fee" && !item.is_applicable ? (
                              <span className="text-muted">Не требуется</span>
                            ) : canEditPlanned && (editingPlanned || Number(item.planned_amount) <= 0) ? (
                              <div className="flex flex-wrap items-center gap-2">
                                <AmountInput
                                  className="max-w-[130px]"
                                  value={plannedValue}
                                  onValueChange={(amount) =>
                                    setPlannedEdits({
                                      ...plannedEdits,
                                      [item.id]: amount,
                                    })
                                  }
                                />
                                <Button
                                  type="button"
                                  variant="secondary"
                                  onClick={() => handleSavePlannedAmount(item)}
                                >
                                  OK
                                </Button>
                                {editingPlanned && Number(item.planned_amount) > 0 ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    onClick={() => {
                                      setEditingPlannedId(null);
                                      setPlannedEdits((prev) => {
                                        const next = { ...prev };
                                        delete next[item.id];
                                        return next;
                                      });
                                    }}
                                  >
                                    Отмена
                                  </Button>
                                ) : null}
                              </div>
                            ) : (
                              <div className="flex flex-wrap items-center gap-2">
                                <span>{formatMoney(item.planned_amount)}</span>
                                {canEditPlanned ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    onClick={() => {
                                      setEditingPlannedId(item.id);
                                      setPlannedEdits({
                                        ...plannedEdits,
                                        [item.id]: String(Math.round(Number(item.planned_amount))),
                                      });
                                    }}
                                  >
                                    Изменить
                                  </Button>
                                ) : null}
                              </div>
                            )}
                          </td>
                          <td data-label="Оплачено">{formatMoney(item.paid_amount)}</td>
                          <td data-label="Остаток">
                            {item.is_applicable ? formatMoney(rest) : "—"}
                          </td>
                          <td data-label="Дата оплаты">
                            {item.paid_date ? formatDate(item.paid_date) : "—"}
                          </td>
                          <td data-label="Статус">
                            <Badge tone={scheduleTone(item.status)}>
                              {statusLabel(item.status)}
                            </Badge>
                          </td>
                          {canManageMandatory && (
                            <td data-label="Действие">
                              {item.payment_type === "court_fee" && (
                                <label className="mb-2 flex items-center gap-2 text-xs text-muted">
                                  <input
                                    type="checkbox"
                                    checked={item.is_applicable}
                                    onChange={(e) =>
                                      handleToggleCourtFee(item, e.target.checked)
                                    }
                                  />
                                  Пошлина нужна
                                </label>
                              )}
                              {item.is_applicable && rest > 0 && Number(item.planned_amount) > 0 ? (
                                paying ? (
                                  <div className="flex min-w-[200px] flex-col gap-2">
                                    <FormField label="Сумма">
                                      <Input
                                        type="number"
                                        min={1}
                                        step={1}
                                        max={rest}
                                        value={mandatoryPayForm.amount}
                                        onChange={(e) =>
                                          setMandatoryPayForm({
                                            ...mandatoryPayForm,
                                            amount: e.target.value,
                                          })
                                        }
                                      />
                                    </FormField>
                                    <FormField label="Дата поступления в кассу">
                                      <Input
                                        type="date"
                                        value={mandatoryPayForm.payment_date}
                                        onChange={(e) =>
                                          setMandatoryPayForm({
                                            ...mandatoryPayForm,
                                            payment_date: e.target.value,
                                          })
                                        }
                                      />
                                    </FormField>
                                    <div className="flex flex-wrap gap-2">
                                      <Button
                                        type="button"
                                        disabled={mandatoryPayingId === item.id}
                                        onClick={() => handleMandatoryPay(item)}
                                      >
                                        {mandatoryPayingId === item.id
                                          ? "Сохранение..."
                                          : "Записать"}
                                      </Button>
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        disabled={mandatoryPayingId === item.id}
                                        onClick={() => setMandatoryPayForm(null)}
                                      >
                                        Отмена
                                      </Button>
                                    </div>
                                  </div>
                                ) : (
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    onClick={() => openMandatoryPayForm(item)}
                                  >
                                    Внести платёж
                                  </Button>
                                )
                              ) : item.is_applicable && item.status === "paid" ? (
                                <span className="text-xs text-status-success-text">Оплачено</span>
                              ) : null}
                            </td>
                          )}
                        </tr>
                        {(item.payment_records?.length ?? 0) > 0 ? (
                          <tr>
                            <td colSpan={canManageMandatory ? 7 : 6} className="bg-surface/60">
                              <div className="space-y-2 py-2">
                                <p className="text-xs font-semibold uppercase tracking-wide text-muted">
                                  История внесений
                                </p>
                                <div className="space-y-2">
                                  {item.payment_records!.map((record) => (
                                    <div
                                      key={record.id}
                                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm"
                                    >
                                      <div>
                                        <p className="font-medium text-foreground">
                                          {formatMoney(record.amount)}
                                        </p>
                                        <p className="text-xs text-muted">
                                          Месяц в отчёте: {formatDate(record.payment_date)}
                                        </p>
                                      </div>
                                      {canManageMandatory ? (
                                        <div className="flex flex-wrap items-center gap-2">
                                          <FormField label="Сумма, ₽">
                                            <AmountInput
                                              className="w-[130px]"
                                              value={
                                                mandatoryRecordAmountEdits[record.id] ??
                                                formatAmountInput(record.amount)
                                              }
                                              onValueChange={(amount) =>
                                                setMandatoryRecordAmountEdits((current) => ({
                                                  ...current,
                                                  [record.id]: amount,
                                                }))
                                              }
                                            />
                                          </FormField>
                                          <FormField label="Дата кассы">
                                            <Input
                                              type="date"
                                              className="w-[150px]"
                                              value={
                                                mandatoryRecordDateEdits[record.id] ??
                                                record.payment_date
                                              }
                                              onChange={(e) =>
                                                setMandatoryRecordDateEdits((current) => ({
                                                  ...current,
                                                  [record.id]: e.target.value,
                                                }))
                                              }
                                            />
                                          </FormField>
                                          <Button
                                            type="button"
                                            variant="secondary"
                                            disabled={
                                              savingMandatoryRecordDateId === record.id ||
                                              ((mandatoryRecordDateEdits[record.id] ??
                                                record.payment_date) === record.payment_date &&
                                                (mandatoryRecordAmountEdits[record.id] ??
                                                  formatAmountInput(record.amount)) ===
                                                  formatAmountInput(record.amount))
                                            }
                                            onClick={() =>
                                              handleUpdateMandatoryRecord(item.id, record.id)
                                            }
                                          >
                                            {savingMandatoryRecordDateId === record.id
                                              ? "..."
                                              : "Сохранить"}
                                          </Button>
                                          <Button
                                            type="button"
                                            variant="danger"
                                            disabled={deletingMandatoryRecordId === record.id}
                                            onClick={() =>
                                              handleDeleteMandatoryRecord(item.id, record.id)
                                            }
                                          >
                                            {deletingMandatoryRecordId === record.id
                                              ? "..."
                                              : "Удалить"}
                                          </Button>
                                        </div>
                                      ) : null}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            </td>
                          </tr>
                        ) : null}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </CollapsibleCard>
      ) : null}

      {effectiveTab === "payments" && detail && isBankruptcy ? (
        <>
          <CollapsibleCard
            id="section-schedule"
            className={cn(CLIENT_SECTION_CLASS, "border-t-4 border-t-brand-600")}
            title="График платежей"
            description={
              canEditSchedule
                ? canEditContractTotal
                  ? isManualInstallment
                    ? "Нажмите платёж, чтобы изменить сумму или дату. Следующие даты сразу перестроятся по порядку"
                    : "1-й месяц = дата договора. Изменение даты сдвигает следующие месяцы на 30-е"
                  : "Сумму и дату меняйте во всплывающем окне. Сдвиг даты переносит следующие платежи"
                : "Раскройте, чтобы посмотреть помесячный график"
            }
            badge={
              <>
                {schedule.length > 0 ? (
                  <Badge tone="default">{schedule.length} мес.</Badge>
                ) : (
                  <Badge tone="warning">Не настроен</Badge>
                )}
                {scheduleNotesCount > 0 ? (
                  <Badge tone="warning">{scheduleNotesCount} прим.</Badge>
                ) : null}
              </>
            }
            open={scheduleOpen}
            onOpenChange={setScheduleOpen}
          >
            {canEditContractTotal && detail?.installment_plan ? (
              <div className="mb-3 flex flex-wrap items-end gap-3 rounded-md border border-border bg-surface-muted p-3">
                <div className="min-w-[180px]">
                  <FormField label="Сумма договора, ₽">
                    <AmountInput
                      value={scheduleContractDraft}
                      onValueChange={setScheduleContractDraft}
                    />
                  </FormField>
                </div>
                <div className="text-xs text-muted">
                  <p>
                    По графику: <strong className="text-foreground">{formatMoney(draftPlannedTotal)}</strong>
                  </p>
                  {scheduleMismatchMessage ? (
                    <p className="mt-1 text-status-warning-text">{scheduleMismatchMessage}</p>
                  ) : (
                    <p className="mt-1 text-status-success-text">Суммы совпадают</p>
                  )}
                </div>
                {scheduleMismatchMessage ? (
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="secondary" onClick={syncScheduleContractToDraftTotal}>
                      Договор = график
                    </Button>
                    <Button type="button" variant="secondary" onClick={adjustLastScheduleMonthToContract}>
                      Подогнать последний месяц
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
            {canEditSchedule && detail?.installment_plan ? (
              <div className="mb-2 flex justify-end">
                <Button type="button" variant="secondary" onClick={openNewSchedulePayment}>
                  + Добавить платёж
                </Button>
              </div>
            ) : null}
            {refreshing && (
              <p className="mb-2 text-xs text-muted">Обновление данных...</p>
            )}
            {scheduleError && (
              <p className="mb-2 alert-danger">
                {scheduleError}
              </p>
            )}
            {canEditContractTotal && schedule.length === 0 && scheduleDraft.pendingAdds.length === 0 ? (
              <div className="mb-4 rounded-md border border-border bg-surface-muted p-3">
                <SectionTitle
                  title="Построить график по тарифу"
                  description={`Укажите сумму долга от ${MIN_DEBT_AMOUNT.toLocaleString("ru-RU")} ₽ — месяцы подставятся из тарифной сетки`}
                />
                <div className="mt-3 flex flex-wrap items-end gap-3">
                  <FormField label="Сумма долга, ₽">
                    <Input
                      inputMode="decimal"
                      placeholder="350000"
                      value={autoTierForm.debt_amount}
                      onChange={(e) =>
                        setAutoTierForm({
                          ...autoTierForm,
                          debt_amount: filterDecimalInput(e.target.value),
                        })
                      }
                    />
                  </FormField>
                  <FormField label="Дата первого платежа">
                    <Input
                      type="date"
                      value={autoTierForm.contract_date}
                      onChange={(e) =>
                        setAutoTierForm({
                          ...autoTierForm,
                          contract_date: e.target.value,
                        })
                      }
                    />
                  </FormField>
                  <Button
                    type="button"
                    disabled={autoTierSaving}
                    onClick={handleGenerateFromTier}
                  >
                    {autoTierSaving ? "Построение..." : "Построить автоматически"}
                  </Button>
                </div>
              </div>
            ) : null}
            {schedule.length === 0 && scheduleDraft.pendingAdds.length === 0 ? (
              <EmptyState>
                {canEditContractTotal
                  ? "График не сформирован. Постройте автоматически по сумме долга или нажмите «+ Добавить платёж»."
                  : canEditSchedule
                    ? "График не сформирован. Нажмите «+ Добавить платёж»."
                    : "График не сформирован"}
              </EmptyState>
            ) : (
              <>
                <div className="desktop-only overflow-x-auto">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th className="w-8">#</th>
                      <th>Дата</th>
                      <th className="w-[108px] text-right">План</th>
                      <th className="w-[108px] text-right">Опл./ост.</th>
                      <th className="w-24">Статус</th>
                      <th>Примечание</th>
                      {scheduleHasActions && <th className="text-right">Действия</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {schedule.map((item) => {
                      const rest = remainingAmount(item);
                      const editValues = scheduleEditValues(item);
                      const markedForDelete = scheduleDraft.pendingDeletes.includes(item.id);
                      const markedForWaive = scheduleDraft.pendingWaives.includes(item.id);
                      const rowChanged =
                        editValues.planned_amount !== item.planned_amount ||
                        editValues.due_date !== item.due_date;
                      const noteText = item.manager_note?.trim() ?? "";

                      return (
                        <Fragment key={item.id}>
                        <tr
                          className={cn(
                            markedForDelete && "bg-surface-muted opacity-60",
                            item.month_number === 1 &&
                              firstMonthPaid &&
                              (managerCommissionCollected
                                ? "bg-status-success-bg/60 hover:bg-status-success-bg"
                                : "bg-status-warning-bg/40 hover:bg-status-warning-bg/50"),
                          )}
                        >
                          <td data-label="Месяц" className="tabular-nums text-muted">
                            {item.month_number}
                            {rowChanged && (
                              <span className="ml-0.5 text-brand-600" title="Изменён">*</span>
                            )}
                          </td>
                          <td data-label="Дата">
                            {canEditSchedule && !markedForDelete ? (
                              <button
                                type="button"
                                className="interactive whitespace-nowrap rounded px-0.5 text-left hover:bg-surface-muted"
                                title={
                                  item.deferral_comment
                                    ? `Изменить платёж. ${item.deferral_comment}`
                                    : "Изменить платёж"
                                }
                                onClick={() => openScheduleEditor(item)}
                              >
                                {formatDate(
                                  editValues.due_date !== item.due_date
                                    ? editValues.due_date
                                    : effectiveDueDate(item),
                                )}
                                {item.deferred_until ? (
                                  <span className="ml-1 text-[11px] text-status-warning-text">отср.</span>
                                ) : null}
                              </button>
                            ) : (
                              <div className="leading-tight">
                                <p>{formatDate(effectiveDueDate(item))}</p>
                                {item.deferred_until && (
                                  <p className="text-[11px] text-status-warning-text">
                                    было {formatDate(item.due_date)}
                                  </p>
                                )}
                                {item.deferral_comment && (
                                  <p className="mt-0.5 line-clamp-2 text-[11px] text-status-warning-text" title={item.deferral_comment}>
                                    {item.deferral_comment}
                                  </p>
                                )}
                              </div>
                            )}
                          </td>
                          <td data-label="План" className="text-right">
                            {canEditSchedule && !markedForDelete ? (
                              <button
                                type="button"
                                className="interactive ml-auto block rounded px-1 py-0.5 tabular-nums hover:bg-surface-muted"
                                title="Изменить платёж"
                                onClick={() => openScheduleEditor(item)}
                              >
                                {formatMoney(editValues.planned_amount)}
                              </button>
                            ) : (
                              <span className="whitespace-nowrap tabular-nums">
                                {formatMoney(item.planned_amount)}
                              </span>
                            )}
                          </td>
                          <td data-label="Оплачено / остаток" className="whitespace-nowrap text-right tabular-nums leading-tight">
                            <span>{formatMoney(item.paid_amount)}</span>
                            <span className={cn("ml-1.5 text-[11px]", rest > 0 ? "text-muted" : "text-status-success-text")}>
                              / {formatMoney(rest)}
                            </span>
                          </td>
                          <td data-label="Статус" className="whitespace-nowrap">
                            <Badge tone={scheduleTone(item.status)}>
                              {statusLabel(item.status)}
                            </Badge>
                            {(item.overdue_waived || markedForWaive) && (
                              <span className="ml-1 text-[11px] text-muted">
                                {markedForWaive ? "снятие" : "снята"}
                              </span>
                            )}
                          </td>
                          <td data-label="Примечание" className="max-w-[220px]">
                            {canCollectOverdues ? (
                              <button
                                type="button"
                                className={cn(
                                  "interactive block w-full truncate rounded px-0.5 text-left",
                                  noteText
                                    ? "text-foreground hover:bg-surface-muted"
                                    : "italic text-muted hover:bg-surface-muted hover:text-foreground",
                                  notePanelId === item.id && "bg-brand-50 ring-1 ring-brand-200",
                                )}
                                title={
                                  [
                                    noteText,
                                    item.last_call_result
                                      ? collectionCallResultLabel(item.last_call_result)
                                      : "",
                                    item.promised_pay_date
                                      ? `обещал ${formatDate(item.promised_pay_date)}`
                                      : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" · ") || "Добавить примечание"
                                }
                                onClick={() => toggleNotePanel(item)}
                              >
                                {noteText || "+ примечание"}
                                {item.promised_pay_date
                                  ? ` · обещал ${formatDate(item.promised_pay_date)}`
                                  : ""}
                              </button>
                            ) : noteText ? (
                              <p className="truncate text-foreground" title={noteText}>
                                {noteText}
                              </p>
                            ) : (
                              <span className="text-muted">—</span>
                            )}
                          </td>
                          {scheduleHasActions && (
                            <td data-label="Действия">
                              {deferringId === item.id ? (
                                <div className="w-full space-y-1 rounded border border-border bg-surface-muted p-1.5">
                                  <Input
                                    type="date"
                                    className="py-0.5"
                                    value={deferForm.deferred_until}
                                    onChange={(e) =>
                                      setDeferForm({
                                        ...deferForm,
                                        deferred_until: e.target.value,
                                      })
                                    }
                                  />
                                  <Input
                                    placeholder="Причина"
                                    className="py-0.5"
                                    value={deferForm.comment}
                                    onChange={(e) =>
                                      setDeferForm({ ...deferForm, comment: e.target.value })
                                    }
                                  />
                                  <div className="flex gap-1">
                                    <Button type="button" size="sm" onClick={() => handleDefer(item)}>
                                      OK
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      onClick={() => setDeferringId(null)}
                                    >
                                      ×
                                    </Button>
                                  </div>
                                </div>
                              ) : (
                                <div className="flex flex-nowrap items-center justify-end gap-1">
                                  {canEditSchedule && !markedForDelete ? (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      className="px-2"
                                      onClick={() => openScheduleEditor(item)}
                                    >
                                      Изменить
                                    </Button>
                                  ) : null}
                                  {canRecordSchedulePayment && rest > 0 && !markedForDelete ? (
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="sm"
                                      disabled={payingId === item.id}
                                      onClick={() => handleQuickPay(item)}
                                    >
                                      {payingId === item.id ? "…" : "Оплатить"}
                                    </Button>
                                  ) : canRecordSchedulePayment ? (
                                    <span className="text-[11px] text-muted">
                                      {markedForDelete ? "К удалению" : "Оплачено"}
                                    </span>
                                  ) : null}
                                  {scheduleRowHasMenu(item, rest, markedForDelete) ? (
                                    <ActionMenu
                                      size="sm"
                                      label={`Действия по ${item.month_number} месяцу`}
                                    >
                                      {canRecordSchedulePayment && rest > 0 && !markedForDelete ? (
                                        <ActionMenuItem onClick={() => startDefer(item)}>
                                          Отсрочить платёж
                                        </ActionMenuItem>
                                      ) : null}
                                      {item.month_number === 1 &&
                                      firstMonthPaid &&
                                      canRecordSchedulePayment ? (
                                        <ActionMenuItem
                                          disabled={commissionSaving}
                                          onClick={() =>
                                            handleToggleManagerCommission(!managerCommissionCollected)
                                          }
                                        >
                                          {managerCommissionCollected
                                            ? `Отменить ${managerCommissionLabel(client)} менеджеру`
                                            : `Отметить ${managerCommissionLabel(client)} менеджеру`}
                                        </ActionMenuItem>
                                      ) : null}
                                      {canEditSchedule &&
                                      isOwner &&
                                      item.status === "overdue" &&
                                      !item.overdue_waived &&
                                      !markedForDelete ? (
                                        <ActionMenuItem
                                          onClick={() => handleToggleScheduleWaive(item.id)}
                                        >
                                          {markedForWaive ? "Не снимать просрочку" : "Снять просрочку"}
                                        </ActionMenuItem>
                                      ) : null}
                                      {canEditSchedule && Number(item.paid_amount) <= 0 ? (
                                        <ActionMenuItem
                                          tone={markedForDelete ? "default" : "danger"}
                                          onClick={() => handleToggleScheduleDelete(item.id)}
                                        >
                                          {markedForDelete ? "Вернуть месяц" : "Удалить месяц"}
                                        </ActionMenuItem>
                                      ) : null}
                                    </ActionMenu>
                                  ) : null}
                                </div>
                              )}
                            </td>
                          )}
                        </tr>
                        {notePanelId === item.id && (
                          <tr className="bg-surface-muted">
                            <td colSpan={scheduleTableColSpan}>{renderCollectionPanel(item)}</td>
                          </tr>
                        )}
                        </Fragment>
                      );
                    })}
                    {scheduleDraft.pendingAdds.map((item, index) => (
                      <tr key={item.tempId} className="bg-brand-50/40">
                        <td data-label="Месяц" className="text-muted">
                          {schedule.filter((row) => !scheduleDraft.pendingDeletes.includes(row.id)).length +
                            index +
                            1}
                          <Badge tone="warning">+</Badge>
                        </td>
                        <td data-label="Дата">
                          <Input
                            type="date"
                            className="max-w-[142px] py-0.5"
                            value={item.due_date}
                            onChange={(e) =>
                              updatePendingAdd(item.tempId, "due_date", e.target.value)
                            }
                          />
                        </td>
                        <td data-label="План">
                          <AmountInput
                            className="w-[100px] py-0.5 text-right tabular-nums"
                            value={formatAmountInput(item.planned_amount)}
                            onValueChange={(amount) =>
                              updatePendingAdd(item.tempId, "planned_amount", amount)
                            }
                          />
                        </td>
                        <td
                          data-label="Оплачено / остаток"
                          className="text-right tabular-nums leading-tight text-muted"
                        >
                          <p className="whitespace-nowrap">{formatMoney(0)}</p>
                          <p className="whitespace-nowrap">{formatMoney(item.planned_amount)}</p>
                        </td>
                        <td data-label="Статус">
                          <Badge tone="warning">Новый</Badge>
                        </td>
                        <td data-label="Примечание">
                          <span className="text-muted">—</span>
                        </td>
                        {scheduleHasActions && (
                          <td data-label="Действия">
                            {canEditSchedule ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => handleRemovePendingAdd(item.tempId)}
                              >
                                Убрать
                              </Button>
                            ) : (
                              <span className="text-[11px] text-muted">После сохр.</span>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="mobile-only space-y-2">
                {schedule.map((item) => {
                  const rest = remainingAmount(item);
                  const markedForDelete = scheduleDraft.pendingDeletes.includes(item.id);
                  const markedForWaive = scheduleDraft.pendingWaives.includes(item.id);
                  const noteText = item.manager_note?.trim() ?? "";
                  const isOverdue = item.status === "overdue" && !item.overdue_waived;

                  return (
                    <div
                      key={item.id}
                      className={cn(
                        "row-card",
                        isOverdue && "row-card-overdue",
                        markedForDelete && "opacity-60",
                      )}
                    >
                      <div className="row-card-head">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-foreground">
                            Мес. {item.month_number}
                            <span className="ml-1.5 font-normal text-muted">
                              · {formatDate(effectiveDueDate(item))}
                            </span>
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5">
                            <Badge tone={scheduleTone(item.status)}>
                              {statusLabel(item.status)}
                            </Badge>
                            {(item.overdue_waived || markedForWaive) && (
                              <span className="text-[11px] text-muted">
                                {markedForWaive ? "Снятие проср." : "Проср. снята"}
                              </span>
                            )}
                            {item.deferred_until ? (
                              <span className="text-[11px] text-status-warning-text">
                                отсрочка до {formatDate(item.deferred_until)}
                              </span>
                            ) : null}
                          </div>
                        </div>
                        {scheduleRowHasMenu(item, rest, markedForDelete) || canCollectOverdues ? (
                          <ActionMenu label={`Действия по ${item.month_number} месяцу`}>
                            {canRecordSchedulePayment && rest > 0 && !markedForDelete ? (
                              <ActionMenuItem onClick={() => startDefer(item)}>
                                Отсрочить платёж
                              </ActionMenuItem>
                            ) : null}
                            {item.month_number === 1 &&
                            firstMonthPaid &&
                            canRecordSchedulePayment ? (
                              <ActionMenuItem
                                disabled={commissionSaving}
                                onClick={() =>
                                  handleToggleManagerCommission(!managerCommissionCollected)
                                }
                              >
                                {managerCommissionCollected
                                  ? `Отменить ${managerCommissionLabel(client)} менеджеру`
                                  : `Отметить ${managerCommissionLabel(client)} менеджеру`}
                              </ActionMenuItem>
                            ) : null}
                            {canEditSchedule &&
                            isOwner &&
                            item.status === "overdue" &&
                            !item.overdue_waived &&
                            !markedForDelete ? (
                              <ActionMenuItem
                                onClick={() => handleToggleScheduleWaive(item.id)}
                              >
                                {markedForWaive ? "Не снимать просрочку" : "Снять просрочку"}
                              </ActionMenuItem>
                            ) : null}
                            {canCollectOverdues ? (
                              <ActionMenuItem onClick={() => toggleNotePanel(item)}>
                                {noteText ? "Контакт / заметка" : "Добавить контакт"}
                              </ActionMenuItem>
                            ) : null}
                            {canEditSchedule && Number(item.paid_amount) <= 0 ? (
                              <ActionMenuItem
                                tone={markedForDelete ? "default" : "danger"}
                                onClick={() => handleToggleScheduleDelete(item.id)}
                              >
                                {markedForDelete ? "Вернуть месяц" : "Удалить месяц"}
                              </ActionMenuItem>
                            ) : null}
                          </ActionMenu>
                        ) : null}
                      </div>

                      <div className="row-card-grid grid-cols-3">
                        <div>
                          <p className="row-card-label">План</p>
                          <p className="row-card-value">{formatMoney(item.planned_amount)}</p>
                        </div>
                        <div>
                          <p className="row-card-label">Оплачено</p>
                          <p className="row-card-value">{formatMoney(item.paid_amount)}</p>
                        </div>
                        <div>
                          <p className="row-card-label">Остаток</p>
                          <p
                            className={cn(
                              "row-card-value",
                              rest > 0 ? "text-status-warning-text" : "text-status-success-text",
                            )}
                          >
                            {formatMoney(rest)}
                          </p>
                        </div>
                      </div>

                      {noteText && notePanelId !== item.id ? (
                        <p className="mt-2 line-clamp-2 text-xs text-muted">{noteText}</p>
                      ) : null}

                      {notePanelId === item.id ? (
                        <div className="mt-2 rounded-md border border-border bg-surface-muted p-2">
                          {renderCollectionPanel(item)}
                        </div>
                      ) : null}

                      {deferringId === item.id ? (
                        <div className="mt-2 space-y-1.5 rounded-md border border-border bg-surface-muted p-2">
                          <Input
                            type="date"
                            className="py-1"
                            value={deferForm.deferred_until}
                            onChange={(e) =>
                              setDeferForm({ ...deferForm, deferred_until: e.target.value })
                            }
                          />
                          <Input
                            placeholder="Причина отсрочки"
                            className="py-1"
                            value={deferForm.comment}
                            onChange={(e) =>
                              setDeferForm({ ...deferForm, comment: e.target.value })
                            }
                          />
                          <div className="flex gap-2">
                            <Button type="button" className="flex-1" onClick={() => handleDefer(item)}>
                              OK
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              className="flex-1"
                              onClick={() => setDeferringId(null)}
                            >
                              Отмена
                            </Button>
                          </div>
                        </div>
                      ) : null}

                      <div className="mt-2 flex gap-2">
                      {canEditSchedule && !markedForDelete ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          className="flex-1"
                          onClick={() => openScheduleEditor(item)}
                        >
                          Изменить
                        </Button>
                      ) : null}
                      {canRecordSchedulePayment && rest > 0 && !markedForDelete ? (
                        <Button
                          type="button"
                          size="sm"
                          className="flex-1"
                          disabled={payingId === item.id}
                          onClick={() => handleQuickPay(item)}
                        >
                          {payingId === item.id
                            ? "Сохранение..."
                            : `Оплатить · ${formatMoney(rest)}`}
                        </Button>
                      ) : canRecordSchedulePayment && !markedForDelete ? (
                        <p className="mt-2 text-center text-xs font-medium text-status-success-text">
                          Оплачено
                        </p>
                      ) : markedForDelete ? (
                        <p className="mt-2 text-center text-xs font-medium text-muted">К удалению</p>
                      ) : null}
                      </div>
                    </div>
                  );
                })}

                {scheduleDraft.pendingAdds.map((item, index) => (
                  <div key={item.tempId} className="row-card border-brand-200 bg-brand-50/40">
                    <div className="row-card-head">
                      <p className="text-sm font-semibold text-foreground">
                        Новый мес.{" "}
                        {schedule.filter((row) => !scheduleDraft.pendingDeletes.includes(row.id))
                          .length +
                          index +
                          1}
                      </p>
                      <Badge tone="warning">+</Badge>
                    </div>
                    <div className="mt-2 grid gap-2">
                      <FormField label="Дата">
                        <Input
                          type="date"
                          value={item.due_date}
                          onChange={(e) =>
                            updatePendingAdd(item.tempId, "due_date", e.target.value)
                          }
                        />
                      </FormField>
                      <FormField label="План, ₽">
                        <AmountInput
                          value={formatAmountInput(item.planned_amount)}
                          onValueChange={(amount) =>
                            updatePendingAdd(item.tempId, "planned_amount", amount)
                          }
                        />
                      </FormField>
                      {canEditSchedule ? (
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => handleRemovePendingAdd(item.tempId)}
                        >
                          Убрать
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>

              {canEditSchedule && contractScheduleDirty && (
                <div className="sticky bottom-[calc(var(--mobile-nav-height)+var(--safe-area-bottom)+4.5rem)] z-10 mt-3 flex flex-wrap items-center justify-between gap-2 rounded border border-border-strong bg-surface p-2 lg:bottom-2">
                  <p className="text-xs font-medium text-foreground">
                    {scheduleDraftDirty && contractDraftDirty
                      ? "Есть несохранённые изменения в договоре и графике"
                      : scheduleDraftDirty
                        ? "Есть несохранённые изменения в графике"
                        : "Изменена сумма договора"}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={scheduleSaving}
                      onClick={resetScheduleDraft}
                    >
                      Отменить
                    </Button>
                    <Button
                      type="button"
                      disabled={scheduleSaving}
                      onClick={handleSaveContractAndSchedule}
                    >
                      {scheduleSaving
                        ? "Сохранение..."
                        : scheduleDraftDirty && contractDraftDirty
                          ? "Сохранить договор и график"
                          : scheduleDraftDirty
                            ? "Сохранить график"
                            : "Сохранить сумму договора"}
                    </Button>
                  </div>
                </div>
              )}
              </>
              )}
          </CollapsibleCard>

          {canRecordSchedulePayment && (
            <>
              <CollapsibleCard
                title="Оформить возврат"
                description="Редкая операция — раскройте, если нужно уменьшить оплаченную сумму по месяцу графика"
                defaultOpen={false}
              >
                <form onSubmit={handleRefund} className="grid gap-2 md:grid-cols-2">
                  <FormField label="Месяц графика">
                    <Select
                      value={refundForm.payment_schedule_id}
                      onChange={(e) => handleRefundMonthSelect(e.target.value)}
                      required
                    >
                      <option value="">Выберите месяц</option>
                      {schedule
                        .filter((item) => Number(item.paid_amount) > 0)
                        .map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.month_number} — {formatDate(item.due_date)} (оплачено{" "}
                            {formatMoney(item.paid_amount)})
                          </option>
                        ))}
                    </Select>
                  </FormField>
                  <FormField label="Дата возврата">
                    <Input
                      type="date"
                      value={refundForm.payment_date}
                      onChange={(e) =>
                        setRefundForm({ ...refundForm, payment_date: e.target.value })
                      }
                      required
                    />
                  </FormField>
                  <FormField label="Сумма возврата">
                    <Input
                      inputMode="decimal"
                      placeholder="Сумма возврата"
                      value={refundForm.amount}
                      onChange={(e) =>
                        setRefundForm({ ...refundForm, amount: filterDecimalInput(e.target.value) })
                      }
                      required
                    />
                  </FormField>
                  <Input
                    placeholder="Причина возврата"
                    value={refundForm.comment}
                    onChange={(e) => setRefundForm({ ...refundForm, comment: e.target.value })}
                  />
                  <Button type="submit" variant="danger" className="md:col-span-2">
                    Оформить возврат
                  </Button>
                </form>
              </CollapsibleCard>
            </>
          )}

          <Card
            id="section-payments"
            className={cn(CLIENT_SECTION_CLASS, "border-t-4 border-t-border-strong")}
          >
            <SectionTitle
              title="История платежей"
              description={
                isOwner
                  ? "Дата поступления в кассу определяет месяц в отчёте. Месяц графика — за какой платёж по рассрочке закрывается строка."
                  : undefined
              }
              action={
                isOwner && detail.payments.length > 0 ? (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={aligningDates}
                    onClick={handleAlignPaymentDates}
                  >
                    {aligningDates ? "Перестройка..." : "Перестроить от даты договора"}
                  </Button>
                ) : undefined
              }
            />
            {detail.payments.length === 0 ? (
              <EmptyState>Платежей пока нет</EmptyState>
            ) : (
              <div className="space-y-3">
                {detail.payments.map((payment) => (
                  <div key={payment.id} className="history-item">
                    <div>
                      <div className="flex items-center gap-2">
                        <p
                          className={`font-medium ${
                            payment.is_refund ? "text-status-danger-text" : "text-foreground"
                          }`}
                        >
                          {payment.is_refund ? "−" : ""}
                          {formatMoney(payment.amount)}
                        </p>
                        {payment.is_refund && <Badge tone="danger">Возврат</Badge>}
                      </div>
                      <p className="text-sm text-muted">
                        {payment.comment ? payment.comment : "Без комментария"}
                      </p>
                      <p className="text-xs text-muted">
                        Касса: {formatDate(payment.payment_date)}
                        {" · "}
                        График:{" "}
                        {scheduleMonthLabel(schedule, payment.payment_schedule_id) ?? "—"}
                      </p>
                      {isOwner && !payment.is_refund ? (
                        <div className="mt-2 flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={receiptBusy?.id === payment.id}
                            onClick={() => handleDownloadReceipt(payment.id)}
                          >
                            {receiptBusy?.id === payment.id && receiptBusy.action === "download"
                              ? "Квитанция..."
                              : "Скачать квитанцию"}
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={receiptBusy?.id === payment.id}
                            onClick={() => handleSendReceiptWhatsapp(payment.id)}
                          >
                            {receiptBusy?.id === payment.id && receiptBusy.action === "whatsapp"
                              ? "Отправка..."
                              : "В WhatsApp"}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                    {isOwner && (
                      <div className="history-item-actions">
                        <FormField label="Сумма, ₽">
                          <AmountInput
                            className="w-full max-w-none lg:w-[130px]"
                            value={
                              paymentAmountEdits[payment.id] ?? formatAmountInput(payment.amount)
                            }
                            onValueChange={(amount) =>
                              setPaymentAmountEdits((current) => ({
                                ...current,
                                [payment.id]: amount,
                              }))
                            }
                          />
                        </FormField>
                        <FormField label="Дата кассы">
                          <Input
                            type="date"
                            className="w-full max-w-none lg:w-[150px]"
                            value={paymentDateEdits[payment.id] ?? payment.payment_date}
                            onChange={(e) =>
                              setPaymentDateEdits((current) => ({
                                ...current,
                                [payment.id]: e.target.value,
                              }))
                            }
                          />
                        </FormField>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant="secondary"
                            className="flex-1 lg:flex-none"
                            disabled={
                              savingPaymentDateId === payment.id ||
                              ((paymentDateEdits[payment.id] ?? payment.payment_date) ===
                                payment.payment_date &&
                                (paymentAmountEdits[payment.id] ??
                                  formatAmountInput(payment.amount)) ===
                                  formatAmountInput(payment.amount))
                            }
                            onClick={() => handleUpdatePayment(payment.id)}
                          >
                            {savingPaymentDateId === payment.id ? "..." : "Сохранить"}
                          </Button>
                          <Button
                            type="button"
                            variant="danger"
                            className="flex-1 lg:flex-none"
                            disabled={deletingId === payment.id}
                            onClick={() => handleDeletePayment(payment.id)}
                          >
                            {deletingId === payment.id ? "Удаление..." : "Удалить"}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>
        </>
      ) : null}

      {effectiveTab === "journal" && canEditClient ? (
            <CollapsibleCard
              title="История изменений"
              description="Карточка, график платежей и договор. Видно, кто и когда менял — в том числе коллектор."
              defaultOpen
              badge={
                auditEntries.length > 0 ? (
                  <Badge tone="default">{auditEntries.length}</Badge>
                ) : undefined
              }
            >
              {auditEntries.length === 0 ? (
                <EmptyState>Изменений пока нет</EmptyState>
              ) : (
                <div className="space-y-3">
                  {auditEntries.map((entry) => (
                    <div key={entry.id} className="history-item">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge
                            tone={
                              entry.action === "create"
                                ? "success"
                                : entry.action === "delete"
                                  ? "danger"
                                  : "warning"
                            }
                          >
                            {statusLabel(entry.action)}
                          </Badge>
                          {entry.entity_label ? (
                            <span className="text-sm font-semibold text-foreground">
                              {entry.entity_label}
                            </span>
                          ) : null}
                          {entry.field_name && (
                            <span className="text-sm font-medium text-foreground">
                              {auditFieldLabel(entry.field_name)}
                            </span>
                          )}
                        </div>
                        {entry.field_name && (
                          <p className="mt-1 text-sm text-muted">
                            {entry.old_value ?? "—"} → {entry.new_value ?? "—"}
                          </p>
                        )}
                        <p className="mt-1 text-xs text-muted">
                          {entry.changed_by_name ?? "Пользователь"} ·{" "}
                          {new Intl.DateTimeFormat("ru-RU", {
                            day: "2-digit",
                            month: "2-digit",
                            year: "numeric",
                            hour: "2-digit",
                            minute: "2-digit",
                            timeZone: "Europe/Moscow",
                          }).format(new Date(entry.changed_at))}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CollapsibleCard>
      ) : null}

      {showMobilePayCta ? (
        <div className="mobile-pay-cta">
          <Button type="button" className="w-full" onClick={openPaymentModal}>
            Внести платёж
          </Button>
        </div>
      ) : null}

      <Modal
        open={paymentModalOpen}
        onClose={() => setPaymentModalOpen(false)}
        title="Зафиксировать платёж"
        description="Выберите месяц графика (за какой платёж по рассрочке) и дату поступления денег в кассу. При опоздании месяцы будут разными — это нормально."
      >
        {renderPaymentFormContent()}
      </Modal>

      <Modal
        open={claimModalOpen}
        onClose={() => setClaimModalOpen(false)}
        title="Принять клиента в работу"
        description="Нераспределённые клиенты с этапа сбора можно закрепить за собой"
      >
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={cardSaving === "claim"} onClick={handleClaimClient}>
            {cardSaving === "claim" ? "Закрепление..." : "Принять в работу"}
          </Button>
          <Button type="button" variant="secondary" onClick={() => setClaimModalOpen(false)}>
            Отмена
          </Button>
        </div>
      </Modal>
    </div>
  );
}
