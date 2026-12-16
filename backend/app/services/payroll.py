"""Ведомость месяца начисления, а не кассовые операции по дате отметки."""

from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from uuid import UUID

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, joinedload

from app.core.time import local_today, to_local_date
from app.models import AgentAward, CivilCase, Client, ClientQuestionnaire, ExpensePayment, OperatingExpense, User
from app.models.client import (
    AGENT_COMMISSION,
    CALL_CENTER_RATES_FROM,
    call_center_contract_fee,
    CALL_CENTER_POOL_CLIENT_FEE,
    CALL_CENTER_POOL_CONTRACT_FEE,
    CIVIL_CALL_CENTER_SHARE,
    MANAGER_COMMISSION_FOR_AGENT_CLIENT,
    MANAGER_FIRST_COMMISSION_SINCE,
)
from app.models.enums import ClientStatus, EngagementStage, ExpenseCategory, ExpenseGroup
from app.models.payroll import PayrollCoverage, PayrollEntry
from app.schemas.finance_plan import Payroll, SalaryLine
from app.services.civil_case_shares import share_lines
from app.services.operator_visits import credited_visits
from app.services.expense_totals import expense_plan
from app.services.manager_first_commissions import first_payment_dates_subquery, office_manager_commission
from app.services.phone import month_bounds
from app.services.schedule_dates import payment_window_end

ZERO = Decimal("0.00")
OPERATOR = "operator"
LABELS = {
    "manager": "Договоры",
    "agent": "Агентские",
    "award": "Премия агента",
    "civil": "Гражданские дела",
    OPERATOR: "Колл-центр",
}


@dataclass(frozen=True)
class BudgetLine:
    expense: OperatingExpense
    planned: Decimal
    paid: Decimal

    @property
    def pending(self) -> Decimal:
        return max(ZERO, self.planned - self.paid)


def monthly_budget(db: Session, org: UUID, start: date, today: date) -> list[BudgetLine]:
    """Назначение определяет исполнение статьи. Авансы уменьшают будущий резерв."""
    paid = dict(db.execute(
        select(ExpensePayment.expense_id, func.sum(ExpensePayment.amount))
        .join(OperatingExpense, OperatingExpense.id == ExpensePayment.expense_id)
        .where(
            OperatingExpense.organization_id == org,
            ExpensePayment.period_month.between(start, payment_window_end(start)),
            ExpensePayment.payment_date <= today,
        ).group_by(ExpensePayment.expense_id)
    ).all())
    lines = []
    for item, version in db.execute(expense_plan(org, start)):
        budget = version or item
        lines.append(BudgetLine(item, budget.amount if budget.is_active else ZERO, paid.get(item.id, ZERO)))
    return lines


def _commissions(db: Session, org: UUID, month: str, names: dict[UUID, str]) -> list[SalaryLine]:
    start, end = month_bounds(month)
    rows = {}

    def add(source, employee, amount, paid=False):
        if amount <= ZERO:
            return
        key = (source, employee)
        if key not in rows:
            rows[key] = SalaryLine(
                source=source, name=names.get(employee, "Не назначен"),
                employee_id=employee if employee in names else None,
                label=LABELS[source], accrued=ZERO, paid=ZERO,
            )
        rows[key].accrued += amount
        if paid:
            rows[key].paid += amount

    if end >= CALL_CENTER_RATES_FROM:
        for visit in credited_visits(db, org):
            if start <= to_local_date(visit.showed_at) <= end:
                add(OPERATOR, visit.brought_by_id, CALL_CENTER_POOL_CLIENT_FEE)
    first = first_payment_dates_subquery()
    # У сводки колл-центра нет id получателя: группировка по ФИО смешала бы тёзок.
    pool = select(
        ClientQuestionnaire.client_id,
        func.min(ClientQuestionnaire.showed_at).label("showed_at"),
        func.min(ClientQuestionnaire.pool_contract_on).label("contract_on"),
    ).where(
        ClientQuestionnaire.organization_id == org, ClientQuestionnaire.client_id.is_not(None),
        ClientQuestionnaire.pool_intake.is_(True),
    ).group_by(ClientQuestionnaire.client_id).subquery()
    stmt = (
        select(Client, first.c.first_payment_date, pool.c.client_id, pool.c.showed_at, pool.c.contract_on)
        .outerjoin(first, first.c.client_id == Client.id)
        .outerjoin(pool, pool.c.client_id == Client.id)
        .where(
            Client.organization_id == org, Client.is_deleted.is_(False),
            Client.status != ClientStatus.CANCELLED,
            or_(Client.contract_date.between(start, end), first.c.first_payment_date.between(start, end),
                pool.c.client_id.is_not(None)),
        )
    )
    for client, first_paid, from_pool, showed, signed in db.execute(stmt):
        contract = client.engagement_stage == EngagementStage.BANKRUPTCY
        if client.brought_by_id:
            if from_pool:
                if showed and start <= to_local_date(showed) <= end and to_local_date(showed) < CALL_CENTER_RATES_FROM:
                    add(OPERATOR, client.brought_by_id, CALL_CENTER_POOL_CLIENT_FEE)
                if contract and start <= (signed or client.contract_date) <= end:
                    add(OPERATOR, client.brought_by_id, CALL_CENTER_POOL_CONTRACT_FEE)
            elif contract and start <= client.contract_date <= end:
                add(OPERATOR, client.brought_by_id, call_center_contract_fee(client.contract_date))
        earned = first_paid if client.source_agent_id else client.contract_date
        if not contract or not earned or not max(start, MANAGER_FIRST_COMMISSION_SINCE) <= earned <= end:
            continue
        if client.source_agent_id:
            add("agent", client.source_agent_id, AGENT_COMMISSION, client.agent_commission_collected)
            fee = MANAGER_COMMISSION_FOR_AGENT_CLIENT
        else:
            fee = office_manager_commission(client)
        add("manager", client.assigned_manager_id, fee, client.manager_first_commission_collected)

    for award in db.scalars(select(AgentAward).where(AgentAward.organization_id == org, AgentAward.month == month)):
        add("award", award.agent_id, award.amount, award.paid_at is not None)

    cases = select(CivilCase).options(joinedload(CivilCase.concluding_manager)).where(
        CivilCase.organization_id == org, CivilCase.appeal_date.between(start, end),
    )
    for case in db.scalars(cases):
        for line in share_lines(case):
            payee = case.assigned_executor_id if line.role == "executor" else case.concluding_manager_id
            add("civil", payee, line.amount, line.collected)
        if case.brought_by_id:
            add(OPERATOR, case.brought_by_id, (case.price * CIVIL_CALL_CENTER_SHARE).quantize(Decimal(".01")))
    return list(rows.values())


def coverage_for(db: Session, org: UUID, start: date) -> PayrollCoverage | None:
    return db.scalar(select(PayrollCoverage).where(
        PayrollCoverage.organization_id == org, PayrollCoverage.period_month == start,
    ))


def payroll_for_month(db: Session, org: UUID, month: str) -> Payroll:
    """Проверка перед записью не требует прогноза или расчёта прошлых периодов."""
    names = dict(db.execute(select(User.id, User.full_name).where(User.organization_id == org)).all())
    budget = monthly_budget(db, org, month_bounds(month)[0], local_today())
    return build_payroll(db, org, month, names, budget)


def build_payroll(
    db: Session, org: UUID, month: str, names: dict[UUID, str],
    budget: list[BudgetLine],
) -> Payroll:
    start, _ = month_bounds(month)
    salaries = []
    for expense in budget:
        item = expense.expense
        if item.category != ExpenseCategory.SALARY and item.expense_group != ExpenseGroup.SALARY_PROJECT:
            continue
        paid = expense.paid
        accrued = max(expense.planned, paid)
        if accrued:
            salaries.append(SalaryLine(
                source="salary", name=item.name, label="Статья ФОТ", accrued=accrued, paid=paid,
            ))
    commissions = _commissions(db, org, month, names)
    operators = {line.employee_id: line for line in commissions if line.source == OPERATOR}
    manual = []
    for item in db.scalars(select(PayrollEntry).where(
        PayrollEntry.organization_id == org, PayrollEntry.period_month == start,
        PayrollEntry.cancelled_at.is_(None),
    )):
        if item.entry_key == OPERATOR:
            # Отметка не создаёт начисления. Рост суммы не закрывает новые выплаты.
            if item.paid_at and item.employee_id in operators:
                line = operators[item.employee_id]
                line.paid = min(line.accrued, item.amount)
            continue
        manual.append(SalaryLine(
            source="manual", name=names.get(item.employee_id, "Сотрудник"), label=item.label,
            employee_id=item.employee_id, entry_id=item.id, accrued=item.amount,
            paid=item.amount if item.paid_at else ZERO,
        ))

    salary = sum((row.accrued for row in salaries), ZERO)
    salary_paid = sum((row.paid for row in salaries), ZERO)
    commission = sum((row.accrued for row in commissions), ZERO)
    commission_paid = sum((row.paid for row in commissions), ZERO)
    extra = sum((row.accrued for row in manual), ZERO)
    extra_paid = sum((row.paid for row in manual), ZERO)
    limit = min(salary, commission)
    coverage = coverage_for(db, org, start)
    confirmed = not limit or (coverage is not None and coverage.amount <= limit)
    overlap = min(coverage.amount, limit) if coverage else limit
    # Пока нет сверки, показываем нижнюю границу. В выводе учитывается риск
    # полного отсутствия пересечения. Две отметки одной выплаты также не суммируем.
    accrued = salary + commission - overlap + extra
    paid = salary_paid + commission_paid - min(overlap, salary_paid, commission_paid) + extra_paid
    lines = sorted(salaries + commissions + manual, key=lambda r: (r.name.casefold(), r.label))
    return Payroll(
        lines=lines, salary=salary, salary_paid=salary_paid, commissions=commission,
        commission_paid=commission_paid, extra=extra, overlap_limit=limit, overlap=overlap,
        confirmed=confirmed, accrued=accrued, paid=paid, outstanding=accrued - paid,
    )
