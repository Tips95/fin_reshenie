"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { watchReceipts } from "@/lib/receipt-events";
import dynamic from "next/dynamic";

import {
  Badge,
  Button,
  EmptyState,
  FormField,
  Input,
  LoadingState,
  Metric,
  MetricStrip,
  PageHeader,
  Panel,
  Select,
} from "@/components/ui";
import { ApiRequestError, analyticsApi, civilCasesApi, clientsApi, expensesApi } from "@/lib/api-client";
import {
  formatDate,
  formatMoney,
  formatMonthLabel,
  formatPayout,
  pluralRu,
  formatShortName,
  todayIsoDate,
} from "@/lib/format";
import type {
  CivilShareLine,
  CivilSharesOverview,
  ExpenseCategory,
  ExpenseGroup,
  ExpensePayment,
  ManagerFirstCommissionsOverview,
  MandatoryOutflowsOverview,
  OneTimeExpense,
  OperatingExpense,
} from "@/lib/types";
import { expenseTotal } from "@/lib/one-time-expenses";
import { AgentPayouts } from "@/modules/agents/AgentPayouts";
import { PayoutHistory } from "@/modules/expenses/PayoutHistory";
import { OneTimeExpenseList } from "@/modules/expenses/OneTimeExpenseList";
import { PayeeRow, PayoutTracking } from "@/modules/expenses/PayoutTracking";
import { useAuth } from "@/modules/auth/AuthProvider";

import { FinanceNav, readSection, type ExpenseSection } from "@/modules/expenses/FinanceNav";
import type { EditForm, ExpensePayments, PaymentEditForm } from "./ExpenseTable";

const ExpenseTable = dynamic(() => import("./ExpenseTable"), {
  loading: () => <LoadingState text="Загрузка статей…" />,
});
const FinanceSummary = dynamic(() => import("./FinanceSummary"), {
  loading: () => <LoadingState text="Загрузка финансового плана…" />,
});
const PayoutSheet = dynamic(() => import("@/modules/expenses/PayoutSheet"), {
  loading: () => <LoadingState text="Загрузка ведомости…" />,
});

const emptyOneTimeForm = {
  name: "",
  amount: "",
  expense_date: "",
  comment: "",
};

const emptyForm = {
  name: "",
  category: "salary" as ExpenseCategory,
  expense_group: "salary_project" as ExpenseGroup,
  amount: "",
  pay_day: "10",
  sort_order: "0",
};

function toEditForm(item: OperatingExpense): EditForm {
  return {
    name: item.name,
    category: item.category,
    expense_group: item.expense_group,
    amount: item.amount,
    pay_day: item.pay_day ? String(item.pay_day) : "",
    sort_order: String(item.sort_order),
  };
}

function toPaymentEditForm(payment: ExpensePayment): PaymentEditForm {
  return {
    amount: payment.amount,
    payment_date: payment.payment_date,
  };
}

function currentMonthValue(): string {
  return todayIsoDate().slice(0, 7);
}

function monthToPeriodDate(month: string): string {
  return `${month}-01`;
}

export default function ExpensesPage() {
  return <Suspense fallback={<LoadingState text="Загрузка финансов…" />}><FinanceRoute /></Suspense>;
}

function FinanceRoute() {
  const params = useSearchParams();
  const requested = params.get("month");
  const periodMonth = requested && /^\d{4}-(0[1-9]|1[0-2])$/.test(requested) ? requested : currentMonthValue();
  const [hash, setHash] = useState("");
  useEffect(() => {
    // Older bookmarks use #payroll, #salary and the former commission tabs.
    const read = () => setHash(window.location.hash);
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  const section = readSection(params.has("section") ? "#" + params.get("section") : hash);

  function navigate(next: ExpenseSection, month: string) {
    const url = new URL(window.location.href);
    url.hash = "";
    url.searchParams.set("section", next);
    url.searchParams.set("month", month);
    window.history.replaceState(null, "", url);
    setHash("");
  }

  return (
    <ExpensePeriod key={periodMonth + section} periodMonth={periodMonth} setPeriodMonth={month => navigate(section, month)}
      section={section} setSection={next => navigate(next, periodMonth)} />
  );
}

function ExpensePeriod({ periodMonth, setPeriodMonth, section, setSection }: {
  periodMonth: string;
  setPeriodMonth: (month: string) => void;
  section: ExpenseSection;
  setSection: (section: ExpenseSection) => void;
}) {
  const { user } = useAuth();
  const router = useRouter();
  const [expenses, setExpenses] = useState<OperatingExpense[]>([]);
  const [payments, setPayments] = useState<ExpensePayment[]>([]);
  const [oneTimeExpenses, setOneTimeExpenses] = useState<OneTimeExpense[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const initialForm = section === "production"
    ? { ...emptyForm, expense_group: "production" as const, category: "other" as const, pay_day: "" }
    : emptyForm;
  const [form, setForm] = useState<typeof emptyForm>(initialForm);
  const [oneTimeEditing, setOneTimeEditing] = useState<string | null>(null);
  const attempts = useRef(new Map<string, string>());
  const pendingOneTime = useRef(false);
  const [oneTimeForm, setOneTimeForm] = useState(() => ({ ...emptyOneTimeForm, expense_date: todayIsoDate() }));
  const [oneTimeSaving, setOneTimeSaving] = useState(false);
  const [addedExpense, setAddedExpense] = useState<OneTimeExpense | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<EditForm | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [editingPaymentId, setEditingPaymentId] = useState<string | null>(null);
  const [paymentEditForm, setPaymentEditForm] = useState<PaymentEditForm | null>(null);
  const [savingPaymentId, setSavingPaymentId] = useState<string | null>(null);
  const request = useRef(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [managerPayouts, setManagerPayouts] = useState<ManagerFirstCommissionsOverview | null>(null);
  const [civilShares, setCivilShares] = useState<CivilSharesOverview | null>(null);
  const [mandatoryOutflows, setMandatoryOutflows] = useState<MandatoryOutflowsOverview | null>(null);
  const [expandedManagers, setExpandedManagers] = useState<Record<string, boolean>>({});
  const [markingClientId, setMarkingClientId] = useState<string | null>(null);
  const [markingManagerKey, setMarkingManagerKey] = useState<string | null>(null);
  const [markingShareKey, setMarkingShareKey] = useState<string | null>(null);
  const [markingSharePayeeId, setMarkingSharePayeeId] = useState<string | null>(null);
  const busy = Boolean(mutating || oneTimeSaving || savingId || recordingId || savingPaymentId ||
    markingClientId || markingManagerKey || markingShareKey || markingSharePayeeId);

  useEffect(() => {
    if (user && user.role !== "owner") {
      router.replace("/");
    }
  }, [user, router]);

  const report = section === "manager-payouts" || section === "civil-shares" ||
    section === "deposit-fin" || section === "agent-payouts" || section === "overview" ||
    section === "payroll" || section === "history" ? section : "expenses";

  async function loadData(background = false) {
    const seq = ++request.current;
    setLoadFailed(false);
    if (!background) setLoading(true);
    setError(null);
    try {
      if (report === "overview" || report === "agent-payouts" || report === "payroll" || report === "history") return;
      if (report === "manager-payouts") {
        const data = await analyticsApi.managerFirstCommissions(periodMonth);
        if (request.current === seq) setManagerPayouts(data);
        return;
      }
      if (report === "civil-shares") {
        const data = await analyticsApi.civilShares(periodMonth);
        if (request.current === seq) setCivilShares(data);
        return;
      }
      if (report === "deposit-fin") {
        const data = await analyticsApi.mandatoryOutflows(periodMonth);
        if (request.current === seq) setMandatoryOutflows(data);
        return;
      }
      const [expenseData, periodPayments, oneTimeData] = await Promise.all([
        expensesApi.list(periodMonth),
        expensesApi.listPayments({ period_month: periodMonth }),
        expensesApi.listOneTime({ period_month: periodMonth }),
      ]);
      if (request.current !== seq) return;
      setExpenses(expenseData);
      setPayments(periodPayments);
      setOneTimeExpenses(oneTimeData);
      setAddedExpense(null);
    } catch (err) {
      if (request.current !== seq) return;
      setLoadFailed(true);
      setError(err instanceof ApiRequestError ? err.message : "Не удалось загрузить расходы");
    } finally {
      if (request.current === seq) setLoading(false);
    }
  }

  useEffect(() => {
    if (user?.role !== "owner") return;
    void loadData();
    const stop = report === "deposit-fin" ? watchReceipts(() => void loadData(true)) : undefined;
    return () => {
      stop?.();
      request.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.role, periodMonth, report]);

  async function refreshManagerPayouts() {
    const payoutData = await analyticsApi.managerFirstCommissions(periodMonth);
    setManagerPayouts(payoutData);
  }

  async function refreshCivilShares() {
    setCivilShares(await analyticsApi.civilShares(periodMonth));
  }

  async function handleMarkCivilShare(line: CivilShareLine, collected: boolean) {
    const lineKey = `${line.case_id}:${line.role}`;
    setMarkingShareKey(lineKey);
    setError(null);
    try {
      await civilCasesApi.markShares([{ case_id: line.case_id, role: line.role }], collected);
      await refreshCivilShares();
    } catch (err) {
      setError(
        err instanceof ApiRequestError || err instanceof Error
          ? err.message
          : "Не удалось обновить долю по гражданке",
      );
    } finally {
      setMarkingShareKey(null);
    }
  }

  async function handleMarkCivilShareAll(
    payeeId: string,
    lines: CivilShareLine[],
    collected: boolean,
  ) {
    if (lines.length === 0) return;
    setMarkingSharePayeeId(payeeId);
    setError(null);
    try {
      await civilCasesApi.markShares(
        lines.map((line) => ({ case_id: line.case_id, role: line.role })),
        collected,
      );
      await refreshCivilShares();
    } catch (err) {
      setError(
        err instanceof ApiRequestError || err instanceof Error
          ? err.message
          : "Не удалось обновить доли по гражданке",
      );
    } finally {
      setMarkingSharePayeeId(null);
    }
  }

  function toggleManagerExpanded(managerKey: string) {
    setExpandedManagers((prev) => ({ ...prev, [managerKey]: !prev[managerKey] }));
  }

  async function handleMarkManagerPayout(clientId: string, collected: boolean) {
    setMarkingClientId(clientId);
    setError(null);
    try {
      await clientsApi.setManagerFirstCommission(clientId, collected);
      await refreshManagerPayouts();
    } catch (err) {
      setError(
        err instanceof ApiRequestError || err instanceof Error
          ? err.message
          : "Не удалось обновить менеджерские",
      );
    } finally {
      setMarkingClientId(null);
    }
  }

  async function handleMarkManagerPayoutAll(
    managerKey: string,
    clientIds: string[],
    collected: boolean,
  ) {
    if (clientIds.length === 0) return;
    setMarkingManagerKey(managerKey);
    setError(null);
    try {
      await clientsApi.setManagerFirstCommissionBulk(clientIds, collected);
      await refreshManagerPayouts();
    } catch (err) {
      setError(
        err instanceof ApiRequestError || err instanceof Error
          ? err.message
          : "Не удалось обновить менеджерские",
      );
    } finally {
      setMarkingManagerKey(null);
    }
  }

  function normalizeAmount(value: string): string {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error("Укажите сумму больше 0");
    }
    return parsed.toFixed(2);
  }

  async function handleCreateOneTime(event: React.FormEvent) {
    event.preventDefault();
    if (busy || loading || loadFailed) return;
    if (pendingOneTime.current) return;
    pendingOneTime.current = true;
    setOneTimeSaving(true);
    setAddedExpense(null);
    setError(null);
    try {
      const data = {
        name: oneTimeForm.name.trim(),
        amount: normalizeAmount(oneTimeForm.amount),
        period_month: monthToPeriodDate(periodMonth),
        expense_date: oneTimeForm.expense_date,
        comment: oneTimeForm.comment.trim() || null,
      };
      const key = JSON.stringify(data);
      const operation = attempts.current.get(key) ?? crypto.randomUUID();
      if (!oneTimeEditing) attempts.current.set(key, operation);
      const expense = oneTimeEditing
        ? await expensesApi.updateOneTime(oneTimeEditing, data)
        : await expensesApi.createOneTime({ ...data, operation_id: operation });
      if (!oneTimeEditing) attempts.current.delete(key);
      setOneTimeEditing(null);
      const keptDate = oneTimeForm.expense_date;
      setOneTimeForm({
        ...emptyOneTimeForm,
        expense_date: keptDate,
      });
      setOneTimeExpenses(rows => [{
        ...expense, created_by_name: rows.find(row => row.id === expense.id)?.created_by_name ?? user?.full_name,
      }, ...rows.filter(row => row.id !== expense.id)]);
      setAddedExpense(expense);
      requestAnimationFrame(() => document.getElementById("one-time-expense-name")?.focus());
    } catch (err) {
      setError(
        err instanceof ApiRequestError || err instanceof Error
          ? err.message
          : "Не удалось добавить разовый расход",
      );
    } finally {
      pendingOneTime.current = false;
      setOneTimeSaving(false);
    }
  }

  function resetOneTime() {
    setOneTimeEditing(null);
    setOneTimeForm({ ...emptyOneTimeForm, expense_date: todayIsoDate() });
  }

  function editOneTime(item: OneTimeExpense) {
    setAddedExpense(null);
    setOneTimeEditing(item.id);
    setOneTimeForm({ name: item.name, amount: item.amount, expense_date: item.expense_date, comment: item.comment ?? "" });
    document.getElementById("one-time-expense-name")?.focus();
  }

  async function handleDeleteOneTime(id: string, name: string) {
    if (!window.confirm(`Удалить разовый расход «${name}»?`)) return;
    setMutating(true);
    setError(null);
    try {
      await expensesApi.deleteOneTime(id);
      if (id === oneTimeEditing) resetOneTime();
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiRequestError ? err.message : "Не удалось удалить разовый расход",
      );
    } finally {
      setMutating(false);
    }
  }

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    if (busy || loading || loadFailed) return;
    setMutating(true);
    setError(null);
    try {
      await expensesApi.create({
        name: form.name.trim(),
        category: form.category,
        expense_group: form.expense_group,
        amount: normalizeAmount(form.amount),
        pay_day: form.expense_group === "salary_project" ? Number(form.pay_day) || null : null,
        sort_order: Number(form.sort_order) || 0,
        is_active: true,
      }, periodMonth);
      setForm(initialForm);
      setCreating(false);
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiRequestError || err instanceof Error
          ? err.message
          : "Ошибка сохранения",
      );
    } finally {
      setMutating(false);
    }
  }

  function startEdit(item: OperatingExpense) {
    setEditingId(item.id);
    setEditForm(toEditForm(item));
    setError(null);
  }

  function cancelEdit() {
    setEditingId(null);
    setEditForm(null);
  }

  function startPaymentEdit(payment: ExpensePayment) {
    setEditingPaymentId(payment.id);
    setPaymentEditForm(toPaymentEditForm(payment));
    setError(null);
  }

  function cancelPaymentEdit() {
    setEditingPaymentId(null);
    setPaymentEditForm(null);
  }

  async function handleSaveEdit(itemId: string) {
    if (!editForm) return;
    setSavingId(itemId);
    setError(null);
    try {
      await expensesApi.update(itemId, {
        name: editForm.name.trim(),
        category: editForm.category,
        expense_group: editForm.expense_group,
        amount: normalizeAmount(editForm.amount),
        pay_day:
          editForm.expense_group === "salary_project" && editForm.pay_day
            ? Number(editForm.pay_day)
            : null,
        sort_order: Number(editForm.sort_order) || 0,
      }, periodMonth);
      cancelEdit();
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiRequestError || err instanceof Error
          ? err.message
          : "Ошибка сохранения",
      );
    } finally {
      setSavingId(null);
    }
  }

  async function handleSavePaymentEdit(paymentId: string) {
    if (!paymentEditForm) return;
    setSavingPaymentId(paymentId);
    setError(null);
    try {
      const data = {
        amount: normalizeAmount(paymentEditForm.amount),
        payment_date: paymentEditForm.payment_date,
      };
      try {
        await expensesApi.updatePayment(paymentId, data);
      } catch (error) {
        if (!(error instanceof ApiRequestError) || error.status !== 409 || !error.message.startsWith("Переплата по окладу")) throw error;
        if (!window.confirm(error.message)) return;
        await expensesApi.updatePayment(paymentId, { ...data, confirm_overpayment: true });
      }
      cancelPaymentEdit();
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiRequestError || err instanceof Error
          ? err.message
          : "Не удалось сохранить выплату",
      );
    } finally {
      setSavingPaymentId(null);
    }
  }

  async function handleDelete(id: string, name: string) {
    if (!window.confirm(`Отключить «${name}» с месяца ${formatMonthLabel(periodMonth)}? Предыдущие месяцы и выплаты сохранятся.`)) return;
    setMutating(true);
    setError(null);
    try {
      await expensesApi.delete(id, periodMonth);
      if (editingId === id) cancelEdit();
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiRequestError ? err.message : "Не удалось удалить расход",
      );
    } finally {
      setMutating(false);
    }
  }

  async function handleRecordPayment(item: OperatingExpense) {
    if (busy || loading || loadFailed || paymentByExpenseId.has(item.id)) return;
    setRecordingId(item.id);
    setError(null);
    try {
      await expensesApi.recordPayment(item.id, {
        amount: normalizeAmount(item.amount),
        payment_date: todayIsoDate(),
        period_month: monthToPeriodDate(periodMonth),
        comment: `${item.name} за ${formatMonthLabel(periodMonth)}`,
      });
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiRequestError || err instanceof Error
          ? err.message
          : "Не удалось зафиксировать выплату",
      );
    } finally {
      setRecordingId(null);
    }
  }

  const activeExpenses = expenses.filter((item) => item.is_active);
  const salaryExpenses = activeExpenses.filter((item) => item.expense_group === "salary_project");
  const productionExpenses = activeExpenses.filter((item) => item.expense_group === "production");
  const salaryTotal = salaryExpenses.reduce((sum, item) => sum + Number(item.amount), 0);
  const productionTotal = productionExpenses.reduce((sum, item) => sum + Number(item.amount), 0);
  const totalMonthly = salaryTotal + productionTotal;
  const oneTimeMonthTotal = expenseTotal(oneTimeExpenses);
  const totalWithOneTime = totalMonthly + oneTimeMonthTotal;

  const paymentByExpenseId = useMemo(() => {
    const map = new Map<string, ExpensePayments>();
    for (const payment of payments) {
      if (payment.period_month.slice(0, 7) !== periodMonth) continue;
      const existing = map.get(payment.expense_id);
      map.set(payment.expense_id, {
        last: !existing || payment.payment_date > existing.last.payment_date ? payment : existing.last,
        total: Math.round(((existing?.total ?? 0) + Number(payment.amount)) * 100) / 100,
        count: (existing?.count ?? 0) + 1,
      });
    }
    return map;
  }, [payments, periodMonth]);

  const currentMonthSalaryPayments = useMemo(
    () =>
      payments.filter(
        (payment) =>
          payment.period_month.slice(0, 7) === periodMonth &&
          payment.expense_group === "salary_project",
      ),
    [payments, periodMonth],
  );

  const monthPaidTotal = currentMonthSalaryPayments.reduce(
    (sum, payment) => sum + Number(payment.amount),
    0,
  );
  const monthPaidCount = salaryExpenses.filter((item) =>
    (paymentByExpenseId.get(item.id)?.total ?? 0) >= Number(item.amount)).length;
  const monthPendingCount = Math.max(salaryExpenses.length - monthPaidCount, 0);

  const filteredHistory = payments.filter(payment => payment.expense_group ===
    (section === "salary" ? "salary_project" : "production"));

  if (user?.role !== "owner") {
    return <LoadingState text="Доступ только для руководителя" />;
  }

  return (
    <div className="page-stack">
      <div className="space-y-3">
        <PageHeader
          title="Финансы"
          action={
            <div className="flex items-center gap-2">
              <span className="type-caption hidden sm:inline">Месяц</span>
              <Input
                type="month"
                value={periodMonth}
                disabled={busy}
                onChange={(e) => setPeriodMonth(e.target.value || currentMonthValue())}
                className="w-[160px]"
                aria-label="Расчётный месяц"
              />
            </div>
          }
        />

        <FinanceNav section={section} onSelect={setSection} busy={busy} />
        {(section === "salary" || section === "production") && !creating && (
          <Button size="sm" disabled={busy || loading || loadFailed} onClick={() => setCreating(true)}>
            {section === "salary" ? "+ Добавить оклад" : "+ Добавить статью"}
          </Button>
        )}
        {error && <p className="alert-danger">{error}</p>}
        {loadFailed && <Button variant="secondary" onClick={() => void loadData()}>Повторить</Button>}

        {report === "expenses" && !loading && !loadFailed && <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 rounded-lg border border-border bg-surface px-3 py-2 text-sm">
          <p>
            <span className="text-muted">По статьям и разовым </span>
            <span className="font-semibold tabular-nums text-status-danger-text">
              {formatPayout(totalWithOneTime)}
            </span>
          </p>
          <p className="text-muted">
            зарплата <span className="tabular-nums text-foreground">{formatMoney(salaryTotal)}</span>
          </p>
          <p className="text-muted">
            производство{" "}
            <span className="tabular-nums text-foreground">{formatMoney(productionTotal)}</span>
          </p>
          <p className="text-muted">
            разовые{" "}
            <span className="tabular-nums text-foreground">{formatPayout(oneTimeMonthTotal)}</span>
          </p>
          <p className="text-muted">
            зарплата за месяц выплачена{" "}
            <span className="tabular-nums text-status-success-text">{formatMoney(monthPaidTotal)}</span>
            {" · "}
            {monthPaidCount} из {salaryExpenses.length}
          </p>
        </div>}
      </div>

      {section === "overview" && <FinanceSummary month={periodMonth} />}
      {section === "payroll" && <PayoutSheet month={periodMonth} onBusy={setMutating} />}
      {section === "history" && <PayoutHistory month={periodMonth} />}
      {loading && report !== "overview" && report !== "agent-payouts" && report !== "payroll" && report !== "history" && <LoadingState text="Загрузка данных…" />}
      <fieldset className="min-w-0" hidden={loading || loadFailed} disabled={busy || loading || loadFailed}>
      {section === "manager-payouts" && (
      <Panel
        id="manager-payouts"
        dot="brand"
        title={`Менеджерские выплаты · ${formatMonthLabel(periodMonth)}`}
        description="Свой клиент — 10 000 ₽. С 16.12.2026 за договор с участием колл-центра менеджеру 9 000 ₽, оператору 1 000 ₽. От удалённого менеджера — 5 000 ₽ после первого платежа."
      >
        {managerPayouts ? (
          <>
            <MetricStrip columns={3}>
              <Metric
                label="К выдаче"
                value={formatMoney(managerPayouts.to_pay_amount)}
                tone="warning"
                hint={`${managerPayouts.clients_count} клиентов`}
              />
              <Metric
                label="Выплачено"
                value={formatMoney(managerPayouts.paid_amount)}
                tone="success"
              />
              <Metric label="Начислено за месяц" value={formatMoney(managerPayouts.total_amount)} />
            </MetricStrip>
            {managerPayouts.managers.length === 0 ? (
              <EmptyState>За этот месяц нет договоров на банкротство</EmptyState>
            ) : (
              <div className="space-y-2">
                {managerPayouts.managers.map((row) => {
                  const managerKey = row.manager_id ?? "none";
                  const expanded = Boolean(expandedManagers[managerKey]);
                  const unpaidIds = row.clients
                    .filter((item) => !item.collected)
                    .map((item) => item.client_id);
                  const busy =
                    markingManagerKey === managerKey ||
                    row.clients.some((item) => markingClientId === item.client_id);

                  return (
                    <PayeeRow
                      key={managerKey}
                      name={row.manager_name}
                      meta={`${row.clients_count} кл. · выплачено ${formatMoney(row.paid_amount)} из ${formatMoney(row.total_amount)}`}
                      toPay={row.to_pay_amount}
                      paid={row.paid_amount}
                      total={row.total_amount}
                      open={expanded}
                      onToggle={() => toggleManagerExpanded(managerKey)}
                      action={
                        unpaidIds.length > 0 ? (
                          <Button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void handleMarkManagerPayoutAll(managerKey, unpaidIds, true)
                            }
                          >
                            {markingManagerKey === managerKey ? "…" : "Выплатить всё"}
                          </Button>
                        ) : (
                          <Badge tone="success">Закрыто</Badge>
                        )
                      }
                    >
                      <div className="overflow-x-auto">
                        <table className="data-table table-cards text-xs">
                          <thead>
                            <tr>
                              <th>Клиент</th>
                              <th>Договор</th>
                              <th className="text-right">Сумма</th>
                              <th>Статус</th>
                              <th />
                            </tr>
                          </thead>
                          <tbody>
                            {row.clients.map((item) => (
                              <tr key={item.client_id}>
                                <td data-label="Клиент">
                                  <Link href={`/clients/${item.client_id}`} className="link-brand">
                                    {formatShortName(item.client_name)}
                                  </Link>
                                  {item.from_agent ? (
                                    <span className="ml-1.5 text-[10px] font-semibold uppercase text-muted">
                                      от агента
                                    </span>
                                  ) : null}
                                  {item.call_center_fee ? (
                                    <span className="ml-1.5 text-[10px] font-semibold uppercase text-muted">
                                      колл-центр {formatMoney(item.call_center_fee)}
                                    </span>
                                  ) : null}
                                </td>
                                <td data-label="Договор" className="tabular text-muted">
                                  {formatDate(item.contract_date)}
                                  {item.first_payment_date
                                    ? ` · платёж ${formatDate(item.first_payment_date)}`
                                    : ""}
                                </td>
                                <td data-label="Сумма" className="tabular text-right font-medium">
                                  {formatMoney(item.amount)}
                                </td>
                                <td data-label="Статус">
                                  <Badge tone={item.collected ? "success" : "warning"}>
                                    {item.collected ? "Выплачено" : "К выдаче"}
                                  </Badge>
                                </td>
                                <td data-label="Действие" className="text-right">
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant={item.collected ? "ghost" : "secondary"}
                                    disabled={busy}
                                    onClick={() =>
                                      handleMarkManagerPayout(item.client_id, !item.collected)
                                    }
                                  >
                                    {markingClientId === item.client_id
                                      ? "…"
                                      : item.collected
                                        ? "Снять"
                                        : "Выплатить"}
                                  </Button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </PayeeRow>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <EmptyState>Не удалось загрузить менеджерские</EmptyState>
        )}
      </Panel>
      )}

      {section === "agent-payouts" && <AgentPayouts month={periodMonth} />}

      {(section === "civil-shares" || section === "deposit-fin") && (
      <PayoutTracking
        month={periodMonth}
        loading={loading}
        civil={civilShares}
        outflows={mandatoryOutflows}
        markingLineKey={markingShareKey}
        markingPayeeId={markingSharePayeeId}
        part={section === "civil-shares" ? "civil" : "deposit"}
        onMarkLine={(line, collected) => void handleMarkCivilShare(line, collected)}
        onMarkPayee={(payeeId, lines, collected) =>
          void handleMarkCivilShareAll(payeeId, lines, collected)
        }
      />
      )}

      {creating && (section === "salary" || section === "production") && (
      <Panel
        title={section === "salary" ? "Добавить оклад" : "Производственный расход"}
        action={<Button type="button" variant="ghost" onClick={() => setCreating(false)}>Отмена</Button>}
        description={`Первый месяц в плане — ${formatMonthLabel(periodMonth)}`}
      >
        <form onSubmit={handleCreate} className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
          <FormField label="Название" required>
            <Input
              placeholder={section === "salary" ? "Название оклада или ФИО" : "Название статьи"}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
          </FormField>
          {section === "production" && (
          <FormField label="Категория">
            <Select
              value={form.category}
              onChange={(e) => setForm({ ...form, category: e.target.value as ExpenseCategory })}
            >
              <option value="rent">Аренда</option>
              <option value="utilities">Коммунальные</option>
              <option value="marketing">Маркетинг</option>
              <option value="other">Прочее</option>
            </Select>
          </FormField>
          )}
          <FormField label="Сумма в месяц, ₽" required>
            <Input
              placeholder="0"
              type="number"
              min={0.01}
              step={0.01}
              value={form.amount}
              onChange={(e) => setForm({ ...form, amount: e.target.value })}
              required
            />
          </FormField>
          {form.expense_group === "salary_project" && (
            <FormField label="День выплаты">
              <Input
                placeholder="1–31"
                type="number"
                min={1}
                max={31}
                value={form.pay_day}
                onChange={(e) => setForm({ ...form, pay_day: e.target.value })}
              />
            </FormField>
          )}
          <FormField label="Порядок в списке">
            <Input
              placeholder="0"
              type="number"
              min={0}
              step={1}
              value={form.sort_order}
              onChange={(e) => setForm({ ...form, sort_order: e.target.value })}
            />
          </FormField>
          <div className="flex justify-end md:col-span-2 xl:col-span-3">
            <Button type="submit">Добавить статью</Button>
          </div>
        </form>
      </Panel>
      )}

      {section === "one-time" && (
      <Panel
        id="one-time"
        dot="warning"
        title={`Разовые · ${formatMonthLabel(periodMonth)}`}
        description="Прибыль учитывает выбранный месяц. Для кассы и группировки по датам используется дата оплаты."
        action={
          <span className="tabular text-sm font-semibold text-foreground">
            <span className="type-hint mr-2">{pluralRu(oneTimeExpenses.length, ["расход", "расхода", "расходов"])}</span>
            {formatPayout(oneTimeMonthTotal)}
          </span>
        }
        bodyClassName="space-y-2"
      >
        {oneTimeEditing && <div className="flex items-center justify-between gap-2">
          <strong className="text-sm">Изменить расход</strong>
          <Button type="button" size="sm" variant="ghost" onClick={resetOneTime}>Отмена</Button>
        </div>}
        <form
          onSubmit={handleCreateOneTime}
          className="grid items-center gap-1.5 lg:grid-cols-[minmax(0,1fr)_7.5rem_11.5rem_11rem_auto]"
        >
          <Input
            id="one-time-expense-name"
            placeholder="Название"
            aria-label="Название разового расхода"
            value={oneTimeForm.name}
            onChange={(e) => setOneTimeForm({ ...oneTimeForm, name: e.target.value })}
            required
            className="min-w-0"
          />
          <Input
            placeholder="Сумма"
            aria-label="Сумма, рубли"
            type="number"
            min={0.01}
            step={0.01}
            value={oneTimeForm.amount}
            onChange={(e) => setOneTimeForm({ ...oneTimeForm, amount: e.target.value })}
            required
            className="min-w-0"
          />
          <Input
            type="date"
            aria-label="Дата оплаты"
            value={oneTimeForm.expense_date}
            onChange={(e) => setOneTimeForm({ ...oneTimeForm, expense_date: e.target.value })}
            required
            className="min-w-0"
          />
          <Input
            placeholder="Комментарий"
            aria-label="Комментарий"
            value={oneTimeForm.comment}
            onChange={(e) => setOneTimeForm({ ...oneTimeForm, comment: e.target.value })}
            className="min-w-0"
          />
          <Button type="submit" size="sm" disabled={oneTimeSaving}>
            {oneTimeSaving ? "…" : oneTimeEditing ? "Сохранить" : "Добавить"}
          </Button>
        </form>
        {addedExpense && (
          <p role="status" className="break-words text-xs text-status-success-text">
            Сохранено · {addedExpense.name} · {formatPayout(addedExpense.amount)} · {formatDate(addedExpense.expense_date)}
          </p>
        )}
        <OneTimeExpenseList rows={oneTimeExpenses} onEdit={editOneTime} onDelete={handleDeleteOneTime} />
      </Panel>
      )}

      {section === "salary" && (
      <Panel
        id="salary"
        dot="success"
        title={`Зарплатный проект · ${formatMonthLabel(periodMonth)}`}
        description="План меняется с выбранного месяца. В кассе — по дате выплаты. Сумму и дату можно поправить."
      >
        <MetricStrip columns={3}>
          <Metric
            label="Выплачено"
            value={formatMoney(monthPaidTotal)}
            tone="success"
            hint={`${monthPaidCount} из ${salaryExpenses.length}`}
          />
          <Metric
            label="Ожидают выплаты"
            value={monthPendingCount}
            tone={monthPendingCount > 0 ? "warning" : "muted"}
            hint="сотрудников"
          />
          <Metric label="План по зарплате" value={formatMoney(salaryTotal)} />
        </MetricStrip>
        {loading ? (
          <LoadingState text="Загрузка..." />
        ) : (
          <ExpenseTable
            items={salaryExpenses}
            editingId={editingId}
            editForm={editForm}
            savingId={savingId}
            onStartEdit={startEdit}
            onCancelEdit={cancelEdit}
            onSaveEdit={handleSaveEdit}
            onDelete={handleDelete}
            onRecordPayment={handleRecordPayment}
            recordingId={recordingId}
            showPayDay
            trackMonthlyPayments
            periodMonth={periodMonth}
            paymentByExpenseId={paymentByExpenseId}
            editingPaymentId={editingPaymentId}
            paymentEditForm={paymentEditForm}
            savingPaymentId={savingPaymentId}
            onStartPaymentEdit={startPaymentEdit}
            onCancelPaymentEdit={cancelPaymentEdit}
            onSavePaymentEdit={handleSavePaymentEdit}
            setEditForm={setEditForm}
            setPaymentEditForm={setPaymentEditForm}
          />
        )}
      </Panel>
      )}

      {section === "production" && (
      <Panel
        id="production"
        title="Производственные расходы"
        description="План меняется с выбранного месяца. В кассе — по дате выплаты."
        action={
          <span className="tabular text-sm font-semibold text-foreground">
            {formatMoney(productionTotal)} / мес.
          </span>
        }
      >
        {loading ? (
          <LoadingState text="Загрузка..." />
        ) : (
          <ExpenseTable
            items={productionExpenses}
            editingId={editingId}
            editForm={editForm}
            savingId={savingId}
            onStartEdit={startEdit}
            onCancelEdit={cancelEdit}
            onSaveEdit={handleSaveEdit}
            onDelete={handleDelete}
            onRecordPayment={handleRecordPayment}
            recordingId={recordingId}
            showPayDay={false}
            trackMonthlyPayments
            periodMonth={periodMonth}
            paymentByExpenseId={paymentByExpenseId}
            editingPaymentId={editingPaymentId}
            paymentEditForm={paymentEditForm}
            savingPaymentId={savingPaymentId}
            onStartPaymentEdit={startPaymentEdit}
            onCancelPaymentEdit={cancelPaymentEdit}
            onSavePaymentEdit={handleSavePaymentEdit}
            setEditForm={setEditForm}
            setPaymentEditForm={setPaymentEditForm}
          />
        )}
      </Panel>
      )}

      {(section === "production" || section === "salary") && filteredHistory.length > 0 && (
      <details className="mt-4 rounded-xl border border-border bg-surface p-3">
        <summary className="cursor-pointer text-sm font-medium">
          {section === "salary" ? "Выплаты окладов" : "Оплаты статей"} · {filteredHistory.length} · Изменить сумму или дату
        </summary>
        {loading ? (
          <LoadingState text="Загрузка выплат..." />
        ) : filteredHistory.length === 0 ? (
          <EmptyState>Выплаты ещё не зафиксированы</EmptyState>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="data-table table-cards text-xs">
              <thead>
                <tr>
                  <th>Месяц</th>
                  <th>Статья</th>
                  <th className="text-right">Сумма</th>
                  <th>Дата выплаты</th>
                  <th>Зафиксировал</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {filteredHistory.map((payment) => {
                  const isEditing = editingPaymentId === payment.id && paymentEditForm;

                  return (
                    <tr key={payment.id}>
                      <td data-label="Месяц" className="first-letter:uppercase">
                        {formatMonthLabel(payment.period_month.slice(0, 7))}
                      </td>
                      <td data-label="Статья" className="font-medium text-foreground">
                        {payment.expense_name ?? "Статья расхода"}
                      </td>
                      <td data-label="Сумма" className="text-right">
                        {isEditing ? (
                          <Input
                            type="number"
                            min={0.01}
                            step={0.01}
                            className="w-24 py-0.5 text-right"
                            value={paymentEditForm.amount}
                            onChange={(e) =>
                              setPaymentEditForm({ ...paymentEditForm, amount: e.target.value })
                            }
                          />
                        ) : (
                          <span className="tabular font-semibold text-status-success-text">
                            {formatMoney(payment.amount)}
                          </span>
                        )}
                      </td>
                      <td data-label="Дата выплаты" className="tabular">
                        {isEditing ? (
                          <Input
                            type="date"
                            className="w-32 py-0.5"
                            value={paymentEditForm.payment_date}
                            onChange={(e) =>
                              setPaymentEditForm({
                                ...paymentEditForm,
                                payment_date: e.target.value,
                              })
                            }
                          />
                        ) : (
                          formatDate(payment.payment_date)
                        )}
                      </td>
                      <td data-label="Зафиксировал" className="text-muted">
                        {payment.created_by_name ?? "—"}
                      </td>
                      <td data-label="Действие">
                        <div className="flex flex-wrap justify-end gap-1">
                          {isEditing ? (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                disabled={savingPaymentId === payment.id}
                                onClick={() => handleSavePaymentEdit(payment.id)}
                              >
                                {savingPaymentId === payment.id ? "…" : "Сохранить"}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={cancelPaymentEdit}
                              >
                                Отмена
                              </Button>
                            </>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => startPaymentEdit(payment)}
                            >
                              Изменить
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </details>
      )}
      </fieldset>
    </div>
  );
}
