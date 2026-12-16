"use client";

import { useEffect, useState } from "react";

import { Button, Input, Metric, MetricStrip, Select } from "@/components/ui";
import { apiFetch, ApiRequestError } from "@/lib/api-client";
import { formatDate, formatMoney, formatMonthLabel } from "@/lib/format";
import type { DashboardSummary } from "@/lib/types";
import { DashboardReport } from "./DashboardReport";

const ROOT = "/finance-plan";
const horizons = { "7d": "7 дней", "30d": "30 дней", month: "До конца месяца" };
type Money = string;
type SalaryLine = {
  name: string;
  label: string;
  source: "salary" | "manager" | "agent" | "award" | "civil" | "operator" | "manual";
  employee_id: string | null;
  entry_id: string | null;
  accrued: Money;
  paid: Money;
};
type Period = {
  month: string;
  opening: Money | null;
  receipts: Money;
  expenses_paid: Money;
  mandatory_paid: Money;
  cash: Money;
  fixed_pending: Money;
  mandatory_pending: Money;
  missing_deposits: number;
  outside_budget: Money;
  break_even: Money;
  gap: Money;
  free: Money;
  payroll: {
    lines: SalaryLine[];
    salary: Money;
    commissions: Money;
    extra: Money;
    overlap_limit: Money;
    overlap: Money;
    confirmed: boolean;
    accrued: Money;
    paid: Money;
    outstanding: Money;
  };
};
type Forecast = {
  horizon: keyof typeof horizons;
  target: string;
  minimum: Money;
  promised: Money;
  expected: Money | null;
  ceiling: Money;
};
type Plan = {
  today: string;
  period: Period;
  previous: Period;
  employees: { id: string; name: string }[];
  projections: (Forecast & { unspecified_promises: number; next_reserve: Money; sample_contracts: number })[];
  snapshots: (Forecast & { as_of: string; actual: Money | null })[];
  safety_reserve: Money;
  prior_extras: Money;
  withdrawal: Money | null;
};
type Save = (
  path: string,
  method: "POST" | "PUT" | "DELETE",
  fields?: Record<string, unknown>,
) => Promise<boolean>;

function money(value: Money | number | null) {
  if (value == null) return "—";
  const amount = Number(value);
  return Number.isInteger(amount)
    ? formatMoney(amount)
    : amount.toLocaleString("ru-RU", { style: "currency", currency: "RUB" });
}

type ReportProps = { plan: Plan; save: Save; error: string };

function Comparison({ plan, refresh, error }: { plan: Plan; refresh: () => void; error: string }) {
  const { period: p, previous: prev } = plan;
  const rows: [string, (item: Period) => Money | null][] = [
    ["На начало", (m) => m.opening],
    ["Поступило с учётом возвратов", (m) => m.receipts],
    ["Обязательные выплаты", (m) => m.mandatory_paid],
    ["Оплаченные статьи и разовые", (m) => m.expenses_paid],
    ["Касса по учёту", (m) => m.cash],
    ["Остаток по статьям", (m) => m.fixed_pending],
    ["Обязательства по договорам месяца", (m) => m.mandatory_pending],
    ["Начислено сверх статей ФОТ", (m) => m.outside_budget],
    ["Свободно", (m) => m.free],
    ["Точка безубыточности", (m) => m.break_even],
    ["До покрытия затрат", (m) => m.gap],
    ["Зарплата: начислено", (m) => m.payroll.accrued],
    ["Зарплата: выплачено", (m) => m.payroll.paid],
    ["Зарплата: осталось", (m) => m.payroll.outstanding],
  ];
  return (
    <DashboardReport
      id="dash-comparison"
      label="Сравнение месяцев"
      value={Number(p.gap) > 0 ? `Не хватает ${money(p.gap)}` : "Затраты покрыты"}
      title="Остаток и безубыточность · сравнение месяцев"
      action={
        <Button type="button" variant="secondary" size="sm" onClick={refresh}>
          Обновить план
        </Button>
      }
    >
      {error && (
        <p className="alert-danger" role="alert">
          {error}
        </p>
      )}
      {plan.projections.length > 0 && (
        <p className="text-sm">
          Ориентир вывода: <strong>{money(plan.withdrawal)}</strong> · Дополнительный резерв:{" "}
          {money(plan.safety_reserve)}
        </p>
      )}
      <div className="overflow-x-auto">
        <table className="data-table tabular-nums">
          <thead>
            <tr>
              <th>Показатель</th>
              <th>{formatMonthLabel(p.month)}</th>
              <th>{formatMonthLabel(prev.month)}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, value]) => (
              <tr key={name}>
                <td>{name}</td>
                <td>{money(value(p))}</td>
                <td>{money(value(prev))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="type-hint">
        Касса минус три следующие строки = свободно. Для безубыточности поступления должны покрыть выплаты и
        остаток обязательств без денег на начало. В поступлениях — рассрочка, гражданские оплаты и только доля
        компании за сбор документов. Расход уменьшает кассу по дате оплаты, а обязательство — за месяц
        назначения.
      </p>
      <p className="type-hint">
        В расчёте только обязательства месяца, без старых долгов. Статьи взяты из бюджета соответствующего
        месяца, отметки выплат — на сегодня. Прошлый месяц показан целиком. Без начального остатка расчёт идёт
        от нуля.
        {!prev.payroll.confirmed && " В прошлом месяце пересечение ФОТ и комиссий не сверено."}
      </p>
      {plan.projections.length > 0 && (
        <p className="type-hint">
          Для вывода дополнительно оставляем {money(plan.safety_reserve)}: статьи следующих месяцев со сроком
          в ближайшие 30 дней (без даты — с 1-го числа), доплаты этих месяцев и несверенное пересечение.
          {Number(plan.prior_extras) > 0 &&
            ` В резерв входят и доплаты прошлых месяцев, не закрытые на начало месяца: ${money(plan.prior_extras)}.`}{" "}
          Новые поступления не закладываем. Это ориентир по учтённым суммам, не гарантия остатка на счёте.
        </p>
      )}
    </DashboardReport>
  );
}

function Payroll({ plan, save, error }: ReportProps) {
  const { payroll: pay } = plan.period;
  return (
    <DashboardReport
      id="dash-payroll"
      label="Ведомость"
      value={
        <span className={pay.confirmed ? "" : "text-status-warning-text"}>
          К выплате {money(pay.outstanding)}
        </span>
      }
      title={`Ведомость · начислено ${money(pay.accrued)} · выплачено ${money(pay.paid)}`}
    >
      {!pay.confirmed && (
        <p className="alert-warning">До сверки ФОТ в резерве остаётся {money(pay.overlap)}.</p>
      )}
      <p className="text-sm tabular-nums">
        ФОТ {money(pay.salary)} + комиссии и премии {money(pay.commissions)} + доплаты {money(pay.extra)} −
        пересечение {money(pay.overlap)} = {money(pay.accrued)}
      </p>
      {Number(pay.overlap_limit) > 0 && (
        <form
          className="space-y-2 rounded-lg bg-surface-muted p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void save("/coverage", "PUT", { amount: new FormData(event.currentTarget).get("amount") });
          }}
        >
          <p className="type-hint">
            {pay.confirmed ? "Пересечение подтверждено." : "До сверки начисления показаны по нижней границе."}{" "}
            Укажите, сколько комиссий уже входит в статьи ФОТ. Если все сверх оклада, укажите 0. Оплаты в
            пределах пересечения считаем совпадающими до меньшей из двух сумм.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <label>
              <span className="type-hint">Уже в ФОТ, до {money(pay.overlap_limit)}</span>
              <Input
                key={pay.overlap}
                name="amount"
                type="number"
                min="0"
                max={pay.overlap_limit}
                step="0.01"
                required
                defaultValue={pay.overlap}
              />
            </label>
            <Button type="submit" variant="secondary">
              Подтвердить сумму
            </Button>
          </div>
        </form>
      )}
      {pay.lines.length > 0 && (
        <div className="overflow-x-auto">
          <table className="data-table table-cards tabular-nums">
            <thead>
              <tr>
                <th>Сотрудник / статья</th>
                <th>Начислено</th>
                <th>Выплачено</th>
                <th>Остаток</th>
                <th>Оплата</th>
              </tr>
            </thead>
            <tbody>
              {pay.lines.map((row, i) => {
                const balance = Math.round((Number(row.accrued) - Number(row.paid)) * 100) / 100;
                const paid = balance === 0;
                const manual = row.source === "manual";
                const operator = row.source === "operator" && row.employee_id;
                return (
                  <tr key={row.entry_id ?? `${row.source}-${row.employee_id}-${i}`}>
                    <td data-label="Сотрудник">
                      {row.name}
                      <p className="type-hint">{row.label}</p>
                    </td>
                    <td data-label="Начислено">{money(row.accrued)}</td>
                    <td data-label="Выплачено">{money(row.paid)}</td>
                    <td data-label="Остаток">{money(balance)}</td>
                    <td data-label="Оплата">
                      {manual || operator ? (
                        <div className="flex flex-wrap gap-1">
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              void (manual
                                ? save(`/entries/${row.entry_id}`, "PUT", { paid: !paid })
                                : save("/operator", "PUT", {
                                    paid: !paid,
                                    employee_id: row.employee_id,
                                    amount: row.accrued,
                                  }))
                            }
                          >
                            {paid ? "Снять оплату" : "Оплачено"}
                          </Button>
                          {manual && !paid && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    `Отменить начисление «${row.label}» на ${money(row.accrued)}?`,
                                  )
                                ) {
                                  void save(`/entries/${row.entry_id}`, "DELETE");
                                }
                              }}
                            >
                              Отменить
                            </Button>
                          )}
                        </div>
                      ) : (
                        <span className="type-hint">
                          {row.source === "salary" ? "В расходах" : "В комиссиях"}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="type-hint">
        Строки показаны до сверки. Статьи без привязки к человеку остаются отдельными. Добавляйте только
        доплаты, которых нет в расходах и комиссиях. Отметка закрывает долг, не создаёт расход и не меняет
        сумму резерва.
      </p>
      <form
        className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4"
        onSubmit={async (event) => {
          event.preventDefault();
          const form = event.currentTarget;
          if (await save("/entries", "POST", Object.fromEntries(new FormData(form)))) form.reset();
        }}
      >
        <Select required name="employee_id" aria-label="Сотрудник" defaultValue="">
          <option value="" disabled>
            Сотрудник
          </option>
          {plan.employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </Select>
        <Input required name="label" maxLength={120} placeholder="За что" aria-label="Назначение доплаты" />
        <Input
          required
          name="amount"
          type="number"
          min="0.01"
          step="0.01"
          placeholder="Сумма, ₽"
          aria-label="Сумма доплаты"
        />
        <Button type="submit">Начислить доплату</Button>
      </form>
      {error && (
        <p className="alert-danger" role="alert">
          {error}
        </p>
      )}
    </DashboardReport>
  );
}

function Forecasts({ plan, save, error }: ReportProps) {
  const saved = plan.snapshots.some((s) => s.as_of === plan.today);
  return (
    <DashboardReport
      id="dash-forecast"
      label="Прогноз"
      value={plan.projections.length ? "7 и 30 дней" : `Снимков: ${plan.snapshots.length}`}
      title="Прогноз на 7 и 30 дней, конец месяца · план и факт"
    >
      {!plan.projections.length && !plan.snapshots.length && (
        <p className="type-hint">Прогноз доступен за текущий месяц. Снимков за выбранный месяц нет.</p>
      )}
      {plan.projections.length > 0 && (
        <>
          <div className="grid gap-2 md:grid-cols-3">
            {plan.projections.map((p) => (
              <div key={p.horizon} className="space-y-2 rounded-lg bg-surface-muted p-3 text-sm tabular-nums">
                <p className="font-semibold">
                  {horizons[p.horizon]} · {formatDate(p.target)}
                </p>
                <p>
                  Минимум остатка: <strong>{money(p.minimum)}</strong>
                </p>
                <p className="type-hint">Учтено на следующие месяцы: {money(p.next_reserve)}</p>
                <p>
                  Обещано: {money(p.promised)}
                  {p.unspecified_promises > 0 && ` + без суммы: ${p.unspecified_promises}`}
                </p>
                <p>
                  По истории:{" "}
                  {p.expected == null ? "мало данных" : money(Number(p.minimum) + Number(p.expected))}
                </p>
                {p.expected != null && (
                  <p className="type-hint">
                    Поступит {money(p.expected)} · выборка от {p.sample_contracts} договоров
                  </p>
                )}
                <p>Максимум остатка: {money(Number(p.minimum) + Number(p.ceiling))}</p>
                <p className="type-hint">Поступит до {money(p.ceiling)}</p>
              </div>
            ))}
          </div>
          <p className="type-hint">
            Минимум — свободные деньги после резервов без новых поступлений. К нему добавляем либо оценку по
            истории, либо максимум по рассрочке. Максимум включает остатки к сроку, просрочку и досрочные
            обещания в пределах долга. Обещания без суммы не оцениваем.
          </p>
          <p className="type-hint">
            Для каждого возраста долга берём долю сумм, полностью закрытых за такое же число дней относительно
            срока, минимум по 10 договорам за 3 разных месяца. Частичное погашение не считаем закрытием.
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={saved}
            onClick={() => void save("/snapshots", "POST")}
          >
            {saved ? "Снимок за сегодня сохранён" : "Сохранить прогноз на сегодня"}
          </Button>
          {error && (
            <p className="alert-danger" role="alert">
              {error}
            </p>
          )}
        </>
      )}
      {plan.snapshots.length > 0 && (
        <div className="max-h-72 overflow-auto">
          <p className="type-hint mb-2">
            Факт — новые поступления по рассрочке за вычетом возвратов с момента снимка. Видно после окончания
            срока.
          </p>
          <table className="data-table tabular-nums">
            <thead>
              <tr>
                <th>Снимок → срок</th>
                <th>Обещано</th>
                <th>По истории</th>
                <th>Максимум</th>
                <th>Факт</th>
              </tr>
            </thead>
            <tbody>
              {plan.snapshots.map((s) => (
                <tr key={`${s.as_of}-${s.horizon}`}>
                  <td>
                    {formatDate(s.as_of)} → {formatDate(s.target)}
                    <p className="type-hint">{horizons[s.horizon]}</p>
                  </td>
                  <td>{money(s.promised)}</td>
                  <td>{money(s.expected)}</td>
                  <td>{money(s.ceiling)}</td>
                  <td>{money(s.actual)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </DashboardReport>
  );
}

export function useFinancePlan(summary: DashboardSummary | string | null) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const month = typeof summary === "string" ? summary : summary?.period_month ?? "";
  const url = `${ROOT}?month=${encodeURIComponent(month)}`;

  useEffect(() => {
    setPlan(null);
    setError("");
    setBusy(true);
    if (!month) return;
    const controller = new AbortController();
    apiFetch<Plan>(url, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setPlan(data);
      })
      .catch((err) => {
        if (!controller.signal.aborted)
          setError(err instanceof ApiRequestError ? err.message : "Не удалось загрузить план");
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [month, url, summary]);

  async function refresh(path?: string, method?: string, fields?: Record<string, unknown>) {
    setBusy(true);
    setError("");
    let saved = false;
    try {
      if (path) {
        const remove = method === "DELETE";
        await apiFetch<void>(`${ROOT}${path}${remove ? `?month=${month}` : ""}`, {
          method,
          body: remove ? undefined : JSON.stringify({ month, ...fields }),
        });
        saved = true;
      }
      setPlan(await apiFetch<Plan>(url));
      return true;
    } catch (err) {
      if (saved) setPlan(null);
      setError(
        saved
          ? "Запись сохранена. Обновите план."
          : err instanceof ApiRequestError
            ? err.message
            : "Не удалось обновить план",
      );
      return saved;
    } finally {
      setBusy(false);
    }
  }

  return { plan: plan?.period.month === month ? plan : null, busy, error, refresh };
}

type FinanceState = ReturnType<typeof useFinancePlan>;

export function FinanceOverview({ summary, finance }: { summary: DashboardSummary; finance: FinanceState }) {
  const { plan, error } = finance;
  const p = plan?.period;
  const warnings = [
    !summary.cash_opening_is_set && "Касса рассчитана от нуля",
    (p?.missing_deposits ?? summary.deposit_missing_count) > 0 && "Нет сумм депозитов — см. «Движение денег»",
    p && !p.payroll.confirmed && "Сверьте ФОТ в ведомости",
  ].filter(Boolean);
  return (
    <>
      <MetricStrip>
        <Metric
          label={summary.is_current_month ? "В кассе" : "Остаток кассы"}
          value={money(summary.cash_on_hand)}
          tone={Number(summary.cash_on_hand) < 0 ? "danger" : "default"}
          hint={`Поступило ${money(summary.cash_in_this_month)}`}
        />
        <Metric
          label="Свободно"
          value={p ? money(p.free) : error ? "—" : "…"}
          tone={p && Number(p.free) < 0 ? "danger" : "default"}
          hint={plan?.withdrawal != null ? `Ориентир вывода ${money(plan.withdrawal)}` : "После обязательств"}
        />
        <Metric
          label="Прибыль"
          value={money(summary.net_profit_this_month)}
          tone={Number(summary.net_profit_this_month) >= 0 ? "success" : "danger"}
          hint="По банкротству"
        />
        <Metric
          label="Просрочка"
          value={money(summary.overdue_amount)}
          tone={Number(summary.overdue_amount) > 0 ? "danger" : "default"}
          hint={`Клиентов: ${summary.clients_overdue} · на сегодня`}
        />
      </MetricStrip>
      {warnings.length > 0 && <p className="alert-warning">{warnings.join(" · ")}</p>}
    </>
  );
}

export function FinancePlan({ finance }: { finance: FinanceState }) {
  const { plan, busy, error, refresh } = finance;
  return (
    <>
      {error && (
        <div role="alert" className="alert-danger">
          {error}{" "}
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void refresh()}>
            Повторить
          </Button>
        </div>
      )}
      {!plan && busy && <p className="type-hint p-4">Загрузка плана…</p>}
      {plan && (
        <fieldset
          id="dash-finance-plan"
          disabled={busy}
          aria-busy={busy}
          className="min-w-0 divide-y divide-border"
        >
          <Forecasts plan={plan} save={refresh} error={error} />
          <Payroll plan={plan} save={refresh} error={error} />
          <Comparison plan={plan} refresh={() => void refresh()} error={error} />
        </fieldset>
      )}
    </>
  );
}
