from datetime import date
from decimal import Decimal
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models.expense_payment import ExpensePayment
from app.models.one_time_expense import OneTimeExpense
from app.models.operating_expense import ExpenseBudget, OperatingExpense


def expense_plan(organization_id: UUID, month: date):
    """Одна строка на статью. Стартовые шаблоны могут ещё не иметь версий."""
    versions = select(ExpenseBudget.effective_month).where(
        ExpenseBudget.expense_id == OperatingExpense.id
    ).correlate(OperatingExpense)
    effective = versions.where(ExpenseBudget.effective_month <= month).order_by(
        ExpenseBudget.effective_month.desc()
    ).limit(1).scalar_subquery()
    return (
        select(OperatingExpense, ExpenseBudget)
        .outerjoin(ExpenseBudget, (ExpenseBudget.expense_id == OperatingExpense.id)
                   & (ExpenseBudget.effective_month == effective))
        .where(
            OperatingExpense.organization_id == organization_id,
            ExpenseBudget.expense_id.is_not(None) | ~versions.exists(),
        )
    )


def fixed_monthly_expenses_total(
    db: Session, organization_id: UUID, *, month_start: date | None = None
) -> Decimal:
    plan = expense_plan(organization_id, month_start or date.today())
    amount = func.coalesce(ExpenseBudget.amount, OperatingExpense.amount)
    active = func.coalesce(ExpenseBudget.is_active, OperatingExpense.is_active)
    return db.scalar(
        plan.with_only_columns(func.sum(amount)).where(active.is_(True))
    ) or Decimal("0.00")


def one_time_expenses_total(
    db: Session,
    organization_id: UUID,
    *,
    month_start: date,
    month_end: date,
    by_payment_date: bool = False,
) -> Decimal:
    when = OneTimeExpense.expense_date if by_payment_date else OneTimeExpense.period_month
    return db.scalar(
        select(func.coalesce(func.sum(OneTimeExpense.amount), 0)).where(
            OneTimeExpense.organization_id == organization_id,
            when.between(month_start, month_end),
        )
    ) or Decimal("0.00")


def paid_fixed_expenses_total(
    db: Session,
    organization_id: UUID,
    *,
    month_start: date,
    month_end: date,
    by_period: bool = False,
    include_one_time: bool = False,
) -> Decimal:
    """Касса — по дате выдачи, исполнение плана — по назначению выплаты."""
    when = ExpensePayment.period_month if by_period else ExpensePayment.payment_date
    paid = db.scalar(
        select(func.coalesce(func.sum(ExpensePayment.amount), 0))
        .join(OperatingExpense, OperatingExpense.id == ExpensePayment.expense_id)
        .where(
            OperatingExpense.organization_id == organization_id,
            when.between(month_start, month_end),
        )
    ) or Decimal("0.00")
    if include_one_time:
        paid += one_time_expenses_total(
            db, organization_id, month_start=month_start, month_end=month_end,
            by_payment_date=not by_period,
        )
    return paid


def monthly_expenses_total(
    db: Session,
    organization_id: UUID,
    *,
    month_start: date,
    month_end: date,
) -> tuple[Decimal, Decimal, Decimal]:
    fixed = fixed_monthly_expenses_total(db, organization_id, month_start=month_start)
    one_time = one_time_expenses_total(
        db,
        organization_id,
        month_start=month_start,
        month_end=month_end,
    )
    return fixed + one_time, fixed, one_time
