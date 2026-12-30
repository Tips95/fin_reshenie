"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";

import {
  ActionMenu,
  ActionMenuItem,
  AmountInput,
  Button,
  Input,
  LoadingState,
  Metric,
  MetricStrip,
  PageHeader,
  Panel,
} from "@/components/ui";
import { ApiRequestError, dashboardApi } from "@/lib/api-client";
import { formatAmountInput, formatMoney, formatMonthLabel, formatPayout, formatShortName } from "@/lib/format";
import { watchReceipts } from "@/lib/receipt-events";
import type { DashboardSummary, DocumentCollectionBreakdown, MandatoryPaymentBreakdown } from "@/lib/types";
import { clientListPath } from "@/lib/client-list-filters";
import { canManageClients, canUseQuestionnaires, getOrganizationFeatures, isCollector } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";
import { CashDayPanel } from "@/modules/dashboard/CashDayPanel";
import { DashboardReport, DashboardReports } from "@/modules/dashboard/DashboardReport";
import { FinanceOverview, useFinancePlan } from "@/modules/dashboard/FinancePlan";
import { OwnerOverview } from "@/modules/dashboard/OwnerOverview";
import { WorkToday } from "@/modules/workspace/WorkToday";
import { CollectorDashboard } from "@/modules/overdues/CollectorDashboard";
import { PaymentRemindersModal } from "@/modules/overdues/PaymentRemindersModal";

const PANEL_LINK = "interactive text-[13px] font-semibold text-brand-700 hover:text-brand-600";

function emptyCollection(): DocumentCollectionBreakdown {
  return {
    collection_cash: "0",
    notary_fee: "0",
    manager_commission: "0",
    paid_count: 0,
  };
}

function normalizeSummary(data: DashboardSummary): DashboardSummary {
  return {
    ...data,
    document_collection_total: data.document_collection_total ?? emptyCollection(),
    document_collection_this_month: data.document_collection_this_month ?? emptyCollection(),
    contracts_signed_this_month: data.contracts_signed_this_month ?? 0,
    civil_cases_total: data.civil_cases_total ?? 0,
    civil_cases_this_month: data.civil_cases_this_month ?? 0,
    civil_income_total: data.civil_income_total ?? "0",
    civil_income_this_month: data.civil_income_this_month ?? "0",
    collectable_by_month_end: data.collectable_by_month_end ?? data.expected_this_month ?? "0",
    cash_opening_balance: data.cash_opening_balance ?? "0",
    cash_opening_is_set: data.cash_opening_is_set ?? false,
    cash_in_this_month: data.cash_in_this_month ?? "0",
    expenses_paid_this_month: data.expenses_paid_this_month ?? "0",
    expenses_remaining_this_month: data.expenses_remaining_this_month ?? "0",
    cash_on_hand: data.cash_on_hand ?? "0",
    cash_forecast_end: data.cash_forecast_end ?? "0",
    open_tasks_count: data.open_tasks_count ?? 0,
    overdue_clients_preview: data.overdue_clients_preview ?? [],
    month_net_flow: data.month_net_flow ?? "0",
    month_net_forecast: data.month_net_forecast ?? "0",
    mandatory_pending: data.mandatory_pending ?? {
      deposit: "0",
      financial_management: "0",
      court_fee: "0",
      total: "0",
    },
    deposit_missing_count: data.deposit_missing_count ?? 0,
    deposit_missing_preview: data.deposit_missing_preview ?? [],
  };
}

function LedgerRow({
  label,
  value,
  sign,
  hint,
}: {
  label: string;
  value: string;
  sign: "+" | "−";
  hint?: string;
}) {
  return (
    <div className="ledger-row">
      <div className="min-w-0">
        <p className="text-foreground">{label}</p>
        {hint ? <p className="type-hint">{hint}</p> : null}
      </div>
      <p
        className={`tabular shrink-0 font-semibold ${
          sign === "+" ? "text-status-success-text" : "text-status-warning-text"
        }`}
      >
        {sign} {value}
      </p>
    </div>
  );
}

function MandatoryPaymentsTable({
  month,
  monthLabel,
  total,
}: {
  month: MandatoryPaymentBreakdown;
  monthLabel: string;
  total: MandatoryPaymentBreakdown;
}) {
  const rows = [
    { label: monthLabel, data: month },
    { label: "За всё время", data: total },
  ];
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="data-table table-cards w-full lg:min-w-[520px]">
        <thead>
          <tr>
            <th>Период</th>
            <th className="text-right">Депозит</th>
            <th className="text-right">Фин. управление</th>
            <th className="text-right">Госпошлина</th>
            <th className="text-right">Итого</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <td data-label="Период" className="font-medium text-foreground first-letter:uppercase">
                {row.label}
              </td>
              <td data-label="Депозит" className="tabular text-right">
                {formatMoney(row.data.deposit)}
              </td>
              <td data-label="Фин. управление" className="tabular text-right">
                {formatMoney(row.data.financial_management)}
              </td>
              <td data-label="Госпошлина" className="tabular text-right">
                {formatMoney(row.data.court_fee)}
              </td>
              <td data-label="Итого" className="tabular text-right font-semibold text-foreground">
                {formatMoney(row.data.total)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function currentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function nextMonth(month: string): string {
  const [year, monthNumber] = month.split("-").map(Number);
  const nextYear = monthNumber === 12 ? year + 1 : year;
  const next = monthNumber === 12 ? 1 : monthNumber + 1;
  return `${nextYear}-${String(next).padStart(2, "0")}`;
}

export default function DashboardPage() {
  const { user } = useAuth();
  if (isCollector(user)) {
    return (
      <div className="space-y-4">
        <WorkToday />
        <CollectorDashboard />
      </div>
    );
  }
  return <OfficeDashboard />;
}

function OfficeDashboard() {
  const { user } = useAuth();
  const [month, setMonth] = useState(currentMonth);
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [openingEdit, setCashDraft] = useState<string | null>(null);
  const [actualEdit, setCashActualDraft] = useState<string | null>(null);
  const cashDraft = openingEdit ?? (summary?.cash_opening_is_set ? formatAmountInput(summary.cash_opening_balance) : "");
  const cashActualDraft = actualEdit ?? (summary ? formatAmountInput(summary.cash_on_hand) : "");
  const [cashSaving, setCashSaving] = useState(false);
  const [cashError, setCashError] = useState<string | null>(null);
  const [remindersOpen, setRemindersOpen] = useState(false);
  const isOwner = user?.role === "owner";
  const features = getOrganizationFeatures(user);
  const canEditClients = canManageClients(user);
  const showQuestionnaires = canUseQuestionnaires(user);
  const finance = useFinancePlan(isOwner && !loading ? summary : null);
  const monthLabel = formatMonthLabel(month);
  const isCurrentMonth = month === currentMonth();

  const request = useRef(0);
  const load = useCallback(
    async (signal?: AbortSignal, background = false) => {
      const current = ++request.current;
      if (!background) setLoading(true);
      try {
        const data = normalizeSummary(await dashboardApi.summary(month));
        if (signal?.aborted || current !== request.current) return;
        setRefreshFailed(false);
        // Сохраняем открытые разделы и черновики кассы при фоновом обновлении.
        setSummary(previous => background && JSON.stringify(previous) === JSON.stringify(data) ? previous : data);
        if (!background) {
          setCashDraft(null);
          setCashActualDraft(null);
        }
      } catch {
        if (signal?.aborted || current !== request.current) return;
        if (background) setRefreshFailed(true);
        else setSummary(null);
      } finally {
        if (!signal?.aborted && current === request.current) setLoading(false);
      }
    },
    [month],
  );

  async function handleSaveCashBalance() {
    setCashSaving(true);
    setCashError(null);
    try {
      await dashboardApi.setCashBalance({
        month,
        opening_amount: cashDraft.trim() === "" ? "0" : cashDraft.trim(),
      });
      await load();
    } catch (error) {
      setCashError(error instanceof ApiRequestError ? error.message : "Не удалось сохранить остаток");
    } finally {
      setCashSaving(false);
    }
  }

  async function handleActualizeCashOnHand() {
    setCashSaving(true);
    setCashError(null);
    try {
      const amount = cashActualDraft.trim() === "" ? "0" : cashActualDraft.trim();
      await dashboardApi.setCashBalanceActual({
        month,
        actual_amount: amount,
      });
      await load();
    } catch (error) {
      setCashError(error instanceof ApiRequestError ? error.message : "Не удалось актуализировать кассу");
    } finally {
      setCashSaving(false);
    }
  }

  async function handleCarryForwardCash() {
    setCashSaving(true);
    setCashError(null);
    try {
      await dashboardApi.carryForwardCashBalance(month);
      setMonth(nextMonth(month));
    } catch (error) {
      setCashError(error instanceof ApiRequestError ? error.message : "Не удалось перенести остаток");
    } finally {
      setCashSaving(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const refreshReceipts = useCallback(() => {
    if (isOwner && !loading && !cashSaving && document.visibilityState === "visible") {
      void load(undefined, true);
    }
  }, [isOwner, loading, cashSaving, load]);

  useEffect(() => {
    if (!isOwner) return;
    return watchReceipts(refreshReceipts);
  }, [isOwner, refreshReceipts]);

  const openTasksCount = summary?.open_tasks_count ?? 0;
  const cashOutThisMonth =
    Number(summary?.mandatory_paid_this_month?.total ?? 0) + Number(summary?.expenses_paid_this_month ?? 0);

  if (loading) return <LoadingState text="Загрузка дашборда..." />;
  if (!summary)
    return (
      <div className="space-y-2">
        <p className="alert-danger">Не удалось загрузить данные за {monthLabel}.</p>
        <Button onClick={() => void load()}>Повторить</Button>
        {!isCurrentMonth && (
          <Button variant="secondary" onClick={() => setMonth(currentMonth())}>
            Текущий месяц
          </Button>
        )}
      </div>
    );

  const profitPositive = Number(summary.net_profit_this_month) >= 0;
  const cashPositive = Number(summary.cash_on_hand) >= 0;
  const shortcuts = [
    ...(showQuestionnaires
      ? [
          { href: "/questionnaires/new", label: "Новый лид" },
          { href: "/leads", label: "Заявки" },
        ]
      : []),
    ...(features.tasks && !isOwner ? [{ href: "/tasks", label: openTasksCount ? `Задачи · ${openTasksCount}` : "Задачи" }] : []),
    ...(isOwner && features.analytics ? [{ href: "/analytics", label: "Аналитика" }] : []),
  ];

  return (
    <div
      className={
        isOwner
          ? "owner-dashboard space-y-3 [&_.metric-cell-value]:[overflow-wrap:anywhere] [&_.metric-cell_.type-caption]:whitespace-normal"
          : "space-y-5"
      }
    >
      <div className={isOwner ? "space-y-3" : "space-y-4"}>
        <PageHeader
          title={isOwner ? "Обзор компании" : "Мой день"}
          subtitle={isOwner ? undefined : `Добро пожаловать, ${user?.full_name}`}
          action={
            canEditClients ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <Input
                  type="month"
                  value={month}
                  disabled={cashSaving || (isOwner && finance.busy && !!finance.plan)}
                  onChange={(e) => setMonth(e.target.value || currentMonth())}
                  className={
                    isOwner
                      ? "w-[150px] [&>[role=dialog]]:left-auto [&>[role=dialog]]:right-0 max-sm:[&>[role=dialog]]:-right-12"
                      : "w-[150px]"
                  }
                  aria-label="Отчётный месяц"
                />
                {isOwner ? (
                  <>
                    {showQuestionnaires && (
                      <Link href="/questionnaires/new" className="btn-primary inline-flex min-h-10 items-center gap-2 rounded-lg px-4 text-sm font-semibold">
                        <span aria-hidden="true" className="text-lg">+</span> Новый лид
                      </Link>
                    )}
                    <ActionMenu label="Действия руководителя">
                      {shortcuts.filter(item => item.href !== "/questionnaires/new").map(({ href, label }) => (
                        <Link key={href} role="menuitem" className="action-menu-item" href={href}>{label}</Link>
                      ))}
                      <ActionMenuItem onClick={() => setRemindersOpen(true)}>WhatsApp</ActionMenuItem>
                    </ActionMenu>
                  </>
                ) : (
                  <div className="contents">
                    {shortcuts.map(({ href, label }) => (
                      <Link
                        key={href}
                        href={href}
                        className={`interactive inline-flex min-h-[40px] items-center rounded-lg border px-3.5 py-1.5 text-[13px] font-semibold tracking-tight lg:min-h-[36px] ${
                          href === "/questionnaires/new"
                            ? "btn-primary"
                            : "border-border-strong bg-surface shadow-soft hover:bg-surface-muted"
                        }`}
                      >
                        {label}
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            ) : undefined
          }
        />

        {refreshFailed && (
          <div className="alert-danger flex flex-wrap items-center justify-between gap-2" role="alert">
            Не удалось обновить дашборд. Показаны предыдущие суммы.
            <Button size="sm" variant="secondary" onClick={refreshReceipts}>Обновить</Button>
          </div>
        )}
        {!isOwner && <WorkToday />}
        {isOwner ? (
          <PaymentRemindersModal open={remindersOpen} onClose={() => setRemindersOpen(false)} month={month} />
        ) : null}

        {!isCurrentMonth && (
          <p className="alert-warning">
            Показаны данные за {monthLabel}. Просрочка и остатки по графикам всегда считаются на сегодня.{" "}
            <button type="button" className="link-brand font-medium" onClick={() => setMonth(currentMonth())}>
              Вернуться к текущему месяцу
            </button>
          </p>
        )}

        {isOwner ? (
          <>
            <OwnerOverview summary={summary} tasks={features.tasks} onReceiptsMismatch={refreshReceipts} />
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <h2 className="text-lg font-bold">Касса и обязательства</h2>
              {features.expenses && <div className="flex flex-wrap gap-4 text-sm">
                <Link href={`/expenses?month=${month}&section=overview`} className={PANEL_LINK}>Финансовый план →</Link>
                <Link href={`/expenses?month=${month}&section=payroll`} className={PANEL_LINK}>Ведомость →</Link>
              </div>}
            </div>
            <FinanceOverview summary={summary} finance={finance} />
          </>
        ) : (
          <MetricStrip columns={4}>
            <Metric label="Всего клиентов" value={summary.clients_total} tone="brand" />
            <Metric label="Активных" value={summary.clients_active} tone="success" />
            <Metric label="С просрочкой" value={summary.clients_overdue} tone="danger" />
            <Metric label="Открытых задач" value={openTasksCount} tone="warning" />
          </MetricStrip>
        )}
      </div>

      {showQuestionnaires && !canEditClients ? (
        <Panel
          title="Анкеты"
          dot="brand"
          description="Первичный отбор на банкротство. Анкета сохранится, даже если клиент ещё не заведён."
          action={
            <>
              <Link href="/questionnaires" className={PANEL_LINK}>
                Все анкеты
              </Link>
              <Link href="/questionnaires/new">
                <Button type="button">Новая анкета</Button>
              </Link>
            </>
          }
        />
      ) : null}

      {isOwner && (
        <>
          <CashDayPanel />
          <DashboardReports
            money={
              <>
                <DashboardReport
                  id="dash-flow"
                  label="Движение денег"
                  value={formatPayout(summary.month_net_flow)}
                  title={`Движение денег за ${monthLabel}`}
                  description="Поступления и выплаты без остатка с прошлого месяца."
                >
                  <div className="grid gap-5 lg:grid-cols-2 lg:gap-8">
                    <div>
                      <p className="type-caption mb-1">Уже произошло</p>
                      <LedgerRow
                        sign="+"
                        label="Рассрочка"
                        hint="Платежи клиентов за вычетом возвратов"
                        value={formatMoney(summary.collected_this_month)}
                      />
                      <LedgerRow
                        sign="+"
                        label="Сбор документов"
                        value={formatMoney(summary.document_collection_this_month.collection_cash)}
                      />
                      <LedgerRow
                        sign="+"
                        label="Гражданские дела"
                        hint="Фактические оплаты по делам"
                        value={formatPayout(summary.civil_income_this_month)}
                      />
                      <LedgerRow
                        sign="−"
                        label="Отдано на депозит"
                        value={formatMoney(summary.mandatory_paid_this_month.deposit)}
                      />
                      <LedgerRow
                        sign="−"
                        label="Отдано на фин. управление"
                        value={formatMoney(summary.mandatory_paid_this_month.financial_management)}
                      />
                      {Number(summary.mandatory_paid_this_month.court_fee) > 0 ? (
                        <LedgerRow
                          sign="−"
                          label="Госпошлина"
                          value={formatMoney(summary.mandatory_paid_this_month.court_fee)}
                        />
                      ) : null}
                      <LedgerRow
                        sign="−"
                        label="Оплаченные расходы"
                        hint="Зарплаты, аренда и разовые траты"
                        value={formatMoney(summary.expenses_paid_this_month)}
                      />
                      <div className="ledger-total">
                        <span>Чистыми за месяц</span>
                        <span
                          className={`tabular text-lg ${
                            Number(summary.month_net_flow) >= 0
                              ? "text-status-success-text"
                              : "text-status-danger-text"
                          }`}
                        >
                          {formatPayout(summary.month_net_flow)}
                        </span>
                      </div>
                    </div>

                    <div>
                      <p className="type-caption mb-1">Ещё предстоит</p>
                      <LedgerRow
                        sign="+"
                        label="К получению по графику"
                        hint={
                          summary.is_current_month
                            ? `Просрочка ${formatMoney(summary.overdue_amount)} + сроки месяца ${formatMoney(summary.expected_this_month)}`
                            : "Только неоплаченное со сроком в выбранном месяце"
                        }
                        value={formatMoney(summary.collectable_by_month_end)}
                      />
                      <LedgerRow
                        sign="−"
                        label="Депозит к отдаче"
                        hint={`По договорам за ${monthLabel}, ещё не отдано`}
                        value={formatMoney(summary.mandatory_pending?.deposit ?? "0")}
                      />
                      <LedgerRow
                        sign="−"
                        label="Фин. управление к отдаче"
                        hint={`По договорам за ${monthLabel}, ещё не отдано`}
                        value={formatMoney(summary.mandatory_pending?.financial_management ?? "0")}
                      />
                      {Number(summary.mandatory_pending?.court_fee ?? 0) > 0 ? (
                        <LedgerRow
                          sign="−"
                          label="Госпошлина к отдаче"
                          value={formatMoney(summary.mandatory_pending?.court_fee ?? "0")}
                        />
                      ) : null}
                      <LedgerRow
                        sign="−"
                        label="Неоплаченные расходы"
                        hint={`План ${formatMoney(summary.fixed_monthly_expenses)}`}
                        value={formatMoney(summary.expenses_remaining_this_month)}
                      />
                      <div className="ledger-total">
                        <span>Останется чистыми к концу месяца</span>
                        <span
                          className={`tabular text-lg ${
                            Number(summary.month_net_forecast) >= 0
                              ? "text-status-success-text"
                              : "text-status-danger-text"
                          }`}
                        >
                          {formatMoney(summary.month_net_forecast)}
                        </span>
                      </div>
                      <p className="type-hint mt-1.5">
                        «Чистыми за месяц» плюс ожидаемые платежи, минус всё, что ещё нужно отдать. Депозит и
                        фин. управление за клиентов прошлых месяцев сюда не входят: когда отдадите за них,
                        сумма попадёт в «отдано» за этот месяц.
                      </p>
                    </div>
                  </div>

                  {summary.deposit_missing_count > 0 ? (
                    <div className="alert-warning space-y-1.5">
                      <p className="font-semibold">
                        Депозит не вписан у {summary.deposit_missing_count}{" "}
                        {summary.deposit_missing_count === 1 ? "клиента" : "клиентов"} этого месяца, которые
                        уже платят
                      </p>
                      <p>
                        Пока сумма не вписана, депозит не попадает в «к отдаче», и остаток выглядит больше
                        реального. Откройте карточку и укажите 25 000 или 35 000 ₽:
                      </p>
                      <p className="flex flex-wrap gap-x-3 gap-y-1">
                        {summary.deposit_missing_preview.map((client) => (
                          <Link
                            key={client.id}
                            href={`/clients/${client.id}`}
                            className="font-semibold underline underline-offset-2"
                          >
                            {formatShortName(client.full_name)}
                          </Link>
                        ))}
                        {summary.deposit_missing_count > summary.deposit_missing_preview.length
                          ? `и ещё ${summary.deposit_missing_count - summary.deposit_missing_preview.length}`
                          : null}
                      </p>
                    </div>
                  ) : null}
                </DashboardReport>

                <DashboardReport
                  id="dash-cash"
                  label="Остаток на начало"
                  value={summary.cash_opening_is_set ? formatMoney(summary.cash_opening_balance) : "Задать"}
                  title="Касса"
                  description="Остаток на начало задаётся вручную, дальше касса живёт по факту: плюс поступления, минус реально сделанные выплаты."
                  footer={
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-end gap-2">
                        <div className="min-w-[180px] flex-1 sm:max-w-[240px]">
                          <label className="mb-1 block text-xs font-semibold text-muted">
                            Фактически в кассе после пересчёта, ₽
                          </label>
                          <AmountInput
                            value={cashActualDraft}
                            onValueChange={setCashActualDraft}
                            placeholder="0"
                          />
                        </div>
                        <Button type="button" disabled={cashSaving} onClick={handleActualizeCashOnHand}>
                          {cashSaving ? "Сохранение..." : "Актуализировать"}
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={cashSaving}
                          onClick={handleCarryForwardCash}
                        >
                          Перенести {formatPayout(summary.cash_on_hand)} на{" "}
                          {formatMonthLabel(nextMonth(month))}
                        </Button>
                      </div>
                      <p className="type-hint">
                        Остаток на начало подстроится сам, чтобы «сейчас в кассе» совпало с фактом.
                      </p>
                      <details className="group">
                        <summary className="interactive inline-flex cursor-pointer list-none items-center gap-1.5 text-xs font-semibold text-muted hover:text-foreground [&::-webkit-details-marker]:hidden">
                          <span className="transition-transform group-open:rotate-90" aria-hidden>
                            ›
                          </span>
                          Задать остаток на начало {monthLabel} вручную
                        </summary>
                        <div className="mt-2 flex flex-wrap items-end gap-2">
                          <div className="min-w-[180px] flex-1 sm:max-w-[240px]">
                            <label className="mb-1 block text-xs text-muted">Остаток на начало, ₽</label>
                            <AmountInput value={cashDraft} onValueChange={setCashDraft} placeholder="0" />
                          </div>
                          <Button
                            type="button"
                            variant="secondary"
                            disabled={cashSaving}
                            onClick={handleSaveCashBalance}
                          >
                            {cashSaving ? "Сохранение..." : "Сохранить остаток"}
                          </Button>
                        </div>
                      </details>
                      {cashError ? <p className="alert-danger">{cashError}</p> : null}
                      {summary.cash_opening_comment ? (
                        <p className="type-hint">Последняя правка: {summary.cash_opening_comment}</p>
                      ) : null}
                    </div>
                  }
                >
                  <MetricStrip columns={4}>
                    <Metric
                      label="Остаток на начало"
                      value={formatMoney(summary.cash_opening_balance)}
                      tone={summary.cash_opening_is_set ? "default" : "muted"}
                      hint={summary.cash_opening_is_set ? "Указан вручную" : "Не указан"}
                    />
                    <Metric
                      label={`Поступило за ${monthLabel}`}
                      value={formatPayout(summary.cash_in_this_month)}
                      tone="success"
                      hint="Рассрочка, сбор документов, гражданка"
                    />
                    <Metric
                      label={`Выплачено за ${monthLabel}`}
                      value={formatMoney(cashOutThisMonth)}
                      tone="warning"
                      hint="Обязательные платежи и оплаченные расходы"
                    />
                    <Metric
                      label="Сейчас в кассе"
                      value={formatPayout(summary.cash_on_hand)}
                      tone={cashPositive ? "success" : "danger"}
                    />
                  </MetricStrip>
                </DashboardReport>
                <DashboardReport
                  id="dash-expenses"
                  label="Расходы"
                  value={formatMoney(summary.monthly_expenses)}
                  title="Расходы организации"
                  description="Плановые статьи и разовые траты за выбранный месяц."
                  action={
                    <Link href={`/expenses?month=${month}&section=one-time`} className={PANEL_LINK}>
                      Управление
                    </Link>
                  }
                >
                  <MetricStrip columns={2}>
                    <Metric
                      label="Всего за месяц"
                      value={formatMoney(summary.monthly_expenses)}
                      tone="warning"
                      className="col-span-2"
                    />
                    <Metric
                      label="Плановые статьи"
                      value={formatMoney(summary.fixed_monthly_expenses)}
                      hint="Ежемесячный бюджет"
                    />
                    <Metric
                      label={`Разовые за ${monthLabel}`}
                      value={formatMoney(summary.one_time_expenses_this_month)}
                      tone="danger"
                    />
                  </MetricStrip>
                </DashboardReport>
                <DashboardReport
                  id="dash-mandatory"
                  label="Обязательные платежи"
                  value={formatMoney(summary.mandatory_paid_this_month.total)}
                  description="Депозит, финансовое управление и госпошлина по каждой статье."
                  action={
                    <Link href={`/expenses?month=${month}&section=deposit-fin`} className={PANEL_LINK}>
                      Депозит и фин. управление по дням
                    </Link>
                  }
                >
                  <MandatoryPaymentsTable
                    month={summary.mandatory_paid_this_month}
                    monthLabel={monthLabel}
                    total={summary.mandatory_paid_total}
                  />
                </DashboardReport>
              </>
            }
            plan={
              <>
                <DashboardReport
                  id="dash-month"
                  label="Расчёт прибыли"
                  value={formatMoney(summary.net_profit_this_month)}
                  title={`Итоги за ${monthLabel}`}
                  description="Прибыль по банкротству. Гражданка идёт в кассу, но в эту прибыль не входит."
                >
                  <div>
                    <LedgerRow sign="+" label="Рассрочка" value={formatMoney(summary.collected_this_month)} />
                    <LedgerRow
                      sign="+"
                      label="Касса сбора документов"
                      value={formatMoney(summary.document_collection_this_month.collection_cash)}
                    />
                    <LedgerRow
                      sign="−"
                      label="Обязательные платежи"
                      hint="Депозит, фин. управление, госпошлина"
                      value={formatMoney(summary.mandatory_paid_this_month.total)}
                    />
                    <LedgerRow
                      sign="−"
                      label="Расходы по плану"
                      hint={`Оплачено ${formatMoney(summary.expenses_paid_this_month)}`}
                      value={formatMoney(summary.monthly_expenses)}
                    />
                    <div className="ledger-total">
                      <span>Чистая прибыль</span>
                      <span
                        className={`tabular text-lg ${
                          profitPositive ? "text-status-success-text" : "text-status-danger-text"
                        }`}
                      >
                        {formatMoney(summary.net_profit_this_month)}
                      </span>
                    </div>
                  </div>
                  <p className="type-hint">
                    Прибыль считает расходы по плану, касса — по факту оплаты, поэтому касса выше прибыли на
                    неоплаченные {formatMoney(summary.expenses_remaining_this_month)}.
                  </p>
                </DashboardReport>
              </>
            }
            clients={
              <>
                <DashboardReport
                  id="dash-portfolio"
                  label="Остаток по графикам"
                  value={formatMoney(summary.total_remainder)}
                  title="Портфель"
                  description="К получению по графику — максимум, а не прогноз поступлений."
                  action={
                    <Link href="/clients/contracts" className={PANEL_LINK}>
                      Договоры
                    </Link>
                  }
                >
                  <MetricStrip columns={2}>
                    <Metric
                      label="Остаток по графикам"
                      value={formatMoney(summary.total_remainder)}
                      tone="brand"
                    />
                    <Metric
                      label="Из них просрочено"
                      value={formatMoney(summary.overdue_amount)}
                      tone="danger"
                      hint={`Клиентов: ${summary.clients_overdue}`}
                    />
                    <Metric
                      label="Активные договоры"
                      value={formatMoney(summary.active_contract_total)}
                      hint={`Активных клиентов: ${summary.clients_active}`}
                    />
                    <Metric
                      label="Получено за всё время"
                      value={formatMoney(summary.total_collected)}
                      tone="success"
                    />
                    <Metric
                      label="К получению по графику"
                      value={formatMoney(summary.collectable_by_month_end)}
                      hint={
                        isCurrentMonth
                          ? `Сроки месяца ${formatMoney(summary.expected_this_month)} и просрочка`
                          : "В выбранном месяце"
                      }
                      className="col-span-2"
                    />
                  </MetricStrip>
                </DashboardReport>
                <DashboardReport
                  id="dash-activity"
                  label="Новые договоры"
                  value={summary.contracts_signed_this_month}
                  title={`Активность за ${monthLabel}`}
                  description="Кто пришёл, оплатил сбор документов и заключил договор."
                  action={
                    <>
                      <Link href="/clients/collection" className={PANEL_LINK}>
                        Сбор
                      </Link>
                      <Link href="/clients/contracts" className={PANEL_LINK}>
                        Договоры
                      </Link>
                    </>
                  }
                >
                  <MetricStrip columns={2}>
                    <Metric
                      label="Новых клиентов"
                      value={summary.clients_new_this_month}
                      tone="brand"
                      hint="По дате договора"
                    />
                    <Link
                      href={clientListPath("collection", {
                        collection_view: "all",
                        collection_paid_month: month,
                      })}
                      className="group block bg-surface"
                    >
                      <Metric
                        className="h-full group-hover:bg-surface-muted"
                        label="Оплатили сбор"
                        value={summary.document_collection_this_month.paid_count}
                        hint="Открыть список поимённо →"
                      />
                    </Link>
                    <Metric
                      label="Заключили договор"
                      value={summary.contracts_signed_this_month}
                      tone="success"
                      hint="Переведены на банкротство"
                    />
                    <Metric
                      label="Сейчас на сборе"
                      value={summary.collection_in_progress}
                      tone="warning"
                      hint="На сегодня, не зависит от месяца"
                    />
                  </MetricStrip>
                </DashboardReport>

                <DashboardReport
                  id="dash-civil"
                  label="Гражданские дела"
                  value={formatPayout(summary.civil_income_this_month)}
                  description="Доход — фактические оплаты по дате оплаты. Число дел — по дате обращения."
                  action={
                    <Link href="/civil-cases" className={PANEL_LINK}>
                      Все дела
                    </Link>
                  }
                >
                  <MetricStrip columns={2}>
                    <Metric
                      label={`Доход за ${monthLabel}`}
                      value={formatPayout(summary.civil_income_this_month)}
                      tone="success"
                    />
                    <Metric
                      label={`Дел за ${monthLabel}`}
                      value={summary.civil_cases_this_month}
                      tone="brand"
                    />
                    <Metric label="Доход всего" value={formatPayout(summary.civil_income_total)} />
                    <Metric label="Всего дел" value={summary.civil_cases_total} />
                  </MetricStrip>
                </DashboardReport>

                <DashboardReport
                  id="dash-collection"
                  label="Сбор документов"
                  value={formatMoney(summary.document_collection_this_month.collection_cash)}
                  description="10 000 ₽ в кассу · 2 000 ₽ нотариусу · 1 000 ₽ менеджеру. Выписки и госпошлина — отдельно."
                >
                  <MetricStrip columns={2}>
                    <Metric
                      label={`Касса за ${monthLabel}`}
                      value={formatMoney(summary.document_collection_this_month.collection_cash)}
                      tone="success"
                      hint={`${summary.document_collection_this_month.paid_count} оплат`}
                    />
                    <Metric
                      label="Касса всего"
                      value={formatMoney(summary.document_collection_total.collection_cash)}
                      hint={`${summary.document_collection_total.paid_count} оплат`}
                    />
                    <Metric
                      label="Нотариусу всего"
                      value={formatMoney(summary.document_collection_total.notary_fee)}
                    />
                    <Metric
                      label="Менеджерам всего"
                      value={formatMoney(summary.document_collection_total.manager_commission)}
                    />
                  </MetricStrip>
                </DashboardReport>
              </>
            }
          />
        </>
      )}
    </div>
  );
}
