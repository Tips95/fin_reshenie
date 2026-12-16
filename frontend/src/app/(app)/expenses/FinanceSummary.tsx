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
          <Metric label="К выплате сотрудникам" value={formatMoney(period.payroll.outstanding)}
            hint={period.payroll.confirmed ? "По ведомости" : "Требуется сверка"} />
          <Metric label="Свободно" value={formatMoney(period.free)}
            tone={Number(period.free) < 0 ? "danger" : "success"} hint="После обязательств" />
        </MetricStrip>
      )}
      <Panel title={`Финансовый план · ${formatMonthLabel(month)}`} dot="brand"
        description="Ведомость включает оклады, премии и начисления колл-центра.">
        <FinancePlan finance={finance} />
      </Panel>
    </div>
  );
}
