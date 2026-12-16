"""Касса, обязательства и сохранённые прогнозы. Чтение не создаёт записей."""

from datetime import date, timedelta
from decimal import Decimal
from uuid import UUID

from sqlalchemy import case, func, or_, select
from sqlalchemy.orm import Session

from app.core.time import local_day_bounds, local_today
from app.models import CivilCasePayment, Client, Payment, User
from app.models.enums import ClientStatus, EngagementStage
from app.models.payroll import FinanceSnapshot, PayrollEntry
from app.schemas.finance_plan import Employee, FinancePlan, MonthTotals, Snapshot
from app.services.cash_balance import get_cash_balance
from app.services.document_collection_stats import get_document_collection_paid_totals
from app.services.expense_totals import paid_fixed_expenses_total
from app.services.finance_forecast import projections
from app.services.mandatory_payment_stats import (
    get_clients_missing_deposit,
    get_mandatory_paid_totals,
    get_mandatory_pending_totals,
)
from app.services.payroll import OPERATOR, ZERO, build_payroll, monthly_budget
from app.services.phone import month_bounds
from app.services.schedule_dates import clamp_to_month_day, payment_window_end


def signed_payments(db: Session, org: UUID, start: date, end: date) -> dict[date, Decimal]:
    stmt = (
        select(Payment.payment_date, func.sum(case((Payment.is_refund, -Payment.amount), else_=Payment.amount)))
        .join(Client, Client.id == Payment.client_id)
        .where(
            Client.organization_id == org, Client.is_deleted.is_(False),
            Payment.is_deleted.is_(False), Payment.payment_date.between(start, end),
        ).group_by(Payment.payment_date)
    )
    return dict(db.execute(stmt).all())


def _period(db, org, month, today, names, clients, payments) -> MonthTotals:
    start, end = month_bounds(month)
    cutoff = min(end, today)
    client_ids = [row.id for row in clients]
    contracts = [
        row.id for row in clients
        if row.status != ClientStatus.CANCELLED and row.engagement_stage == EngagementStage.BANKRUPTCY
        and start <= row.contract_date <= end
    ]
    opening = get_cash_balance(db, org, month)
    installments = sum((v for d, v in payments.items() if start <= d <= cutoff), ZERO)
    documents = get_document_collection_paid_totals(db, client_ids, date_from=start, date_to=cutoff)
    civil = db.scalar(select(func.sum(CivilCasePayment.amount)).where(
        CivilCasePayment.organization_id == org, CivilCasePayment.payment_date.between(start, cutoff),
    )) or ZERO
    receipts = installments + documents.collection_cash + civil
    mandatory_paid = get_mandatory_paid_totals(db, client_ids, date_from=start, date_to=cutoff).total
    pending = get_mandatory_pending_totals(db, contracts).total
    budget = monthly_budget(db, org, start, today)
    # Переплата по одной статье не уменьшает долг по другой.
    fixed_pending = sum((item.pending for item in budget), ZERO)
    paid = paid_fixed_expenses_total(db, org, month_start=start, month_end=cutoff, include_one_time=True)
    payroll = build_payroll(db, org, month, names, budget)
    # Оплаченный ФОТ уже в paid, неоплаченный в fixed_pending. Для прочих
    # выплат резервируем весь объём (выданное + долг), независимо от отметки.
    outside = payroll.accrued - payroll.salary
    cash = (opening.opening_amount if opening else ZERO) + receipts - mandatory_paid - paid
    target = mandatory_paid + paid + fixed_pending + pending + outside
    return MonthTotals(
        month=month, opening=opening.opening_amount if opening else None,
        installments=installments, receipts=receipts, mandatory_paid=mandatory_paid,
        expenses_paid=paid, fixed_pending=fixed_pending, mandatory_pending=pending,
        missing_deposits=len(get_clients_missing_deposit(db, contracts)),
        payroll=payroll, cash=cash, outside_budget=outside, break_even=target,
        gap=max(ZERO, target - receipts), free=cash - fixed_pending - pending - outside,
    )


def _next_reserves(db: Session, org: UUID, today: date) -> list[tuple[date, Decimal]]:
    """С начала следующего месяца до горизонта. Без срока — в первый день."""
    first = payment_window_end(today) + timedelta(days=1)
    target = today + timedelta(days=30)
    due = list(db.execute(select(PayrollEntry.period_month, PayrollEntry.amount).where(
        PayrollEntry.organization_id == org, PayrollEntry.entry_key != OPERATOR,
        PayrollEntry.cancelled_at.is_(None), PayrollEntry.period_month.between(first, target),
    )).tuples())
    while first <= target:
        for line in monthly_budget(db, org, first, today):
            day = clamp_to_month_day(first.year, first.month, line.expense.pay_day or 1)
            due.append((day, line.pending))
        first = payment_window_end(first) + timedelta(days=1)
    return due


def _snapshots(db, org, start, end, today, payments):
    rows = db.scalars(select(FinanceSnapshot).where(
        FinanceSnapshot.organization_id == org, FinanceSnapshot.as_of.between(start, end),
    ).order_by(FinanceSnapshot.as_of.desc(), FinanceSnapshot.target))
    snapshots = []
    for row in rows:
        # База уже включает оплаты в день записи. Не пропускаем последующие
        # оплаты того же дня, возвраты и корректировки задним числом.
        actual = None
        if row.target < today:
            actual = sum((v for d, v in payments.items() if start <= d <= row.target), ZERO) - row.baseline
        snapshots.append(Snapshot(
            as_of=row.as_of, target=row.target, horizon=row.horizon,
            minimum=row.minimum, promised=row.promised, expected=row.expected,
            ceiling=row.ceiling, actual=actual,
        ))
    return snapshots


def finance_plan(db: Session, user: User, month: str) -> FinancePlan:
    org = user.organization_id
    today = local_today()
    start, end = month_bounds(month)
    previous = (start - timedelta(days=1)).strftime("%Y-%m")
    staff = db.execute(select(User.id, User.full_name, User.is_active, User.deleted_at)
                       .where(User.organization_id == org).order_by(User.full_name)).all()
    names = {row.id: row.full_name for row in staff}
    clients = db.execute(select(
        Client.id, Client.status, Client.engagement_stage, Client.contract_date,
    ).where(Client.organization_id == org, Client.is_deleted.is_(False))).all()
    payments = signed_payments(db, org, month_bounds(previous)[0], min(today, end + timedelta(days=30)))
    period = _period(db, org, month, today, names, clients, payments)
    prior = _period(db, org, previous, today, names, clients, payments)
    current = start <= today <= end
    uncertain = ZERO if period.payroll.confirmed else period.payroll.overlap
    due = _next_reserves(db, org, today) if current else []

    def reserve_for(target: date) -> Decimal:
        return sum((amount for day, amount in due if day <= target), ZERO)

    # Начисления из собственной ведомости не исчезают при смене месяца.
    # Выплаченное до начала месяца уже должно быть учтено во входящем остатке.
    prior_extras = ZERO
    if current:
        prior_extras = db.scalar(select(func.sum(PayrollEntry.amount)).where(
            PayrollEntry.organization_id == org, PayrollEntry.entry_key != OPERATOR,
            PayrollEntry.cancelled_at.is_(None), PayrollEntry.period_month < start,
            or_(PayrollEntry.paid_at.is_(None), PayrollEntry.paid_at >= local_day_bounds(start)[0]),
        )) or ZERO
    reserve = reserve_for(today + timedelta(days=30)) + uncertain + prior_extras if current else ZERO
    withdrawal = None
    if current and period.opening is not None and not period.missing_deposits:
        withdrawal = max(ZERO, period.free - reserve)
    forecasts = projections(db, org, today, period.free - uncertain - prior_extras, reserve_for) if current else []
    return FinancePlan(
        today=today, period=period, previous=prior,
        employees=[Employee(id=row.id, name=row.full_name) for row in staff if row.is_active and not row.deleted_at],
        projections=forecasts, snapshots=_snapshots(db, org, start, end, today, payments),
        safety_reserve=reserve, prior_extras=prior_extras, withdrawal=withdrawal,
    )
