import Link from "next/link";
import { Metric, MetricStrip, Panel } from "@/components/ui";
import { formatMoney, formatMonthLabel } from "@/lib/format";
import { FinancePlan, useFinancePlan } from "@/modules/dashboard/FinancePlan";

export default function FinanceSummary({ month }: { month: string }) {
  const finance = useFinancePlan(month);
  const period = finance.plan?.period;
  return (
    <div className="space-y-3">
      {period && (
        <MetricStrip columns={4}>
          <Metric label="Поступило" value={formatMoney(period.receipts)} hint="С учётом возвратов" />
          <Metric label="Оплачено расходов" value={formatMoney(period.expenses_paid)} hint="Статьи и разовые" />
          <Metric label="Зарплата по плану" value={formatMoney(period.payroll.outstanding)}
            hint={period.payroll.confirmed ? "Остаток с учётом непривязанных окладов" : "Требуется сверка в ведомости"} />
          <Metric label="Свободно" value={formatMoney(period.free)}
            tone={Number(period.free) < 0 ? "danger" : "success"} hint="После обязательств" />
        </MetricStrip>
      )}
      <Panel title={`Финансовый план · ${formatMonthLabel(month)}`} dot="brand"
        action={<Link className="link-brand text-sm" href={`/expenses?month=${month}&section=payroll`}>Ведомость и доплаты →</Link>}
        description="Прогноз, обязательства и сравнение с прошлым месяцем.">
        <FinancePlan finance={finance} />
      </Panel>
    </div>
  );
}
