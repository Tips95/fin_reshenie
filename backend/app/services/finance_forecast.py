"""Горизонты по остаткам рассрочки, без переиспользования суммы обещания как дохода."""

from dataclasses import dataclass
from datetime import date, timedelta
from decimal import Decimal, ROUND_HALF_UP
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import Client, InstallmentPlan, PaymentSchedule
from app.models.enums import ClientStatus, EngagementStage
from app.schemas.finance_plan import Projection
from app.services.payroll import ZERO
from app.services.schedule_dates import effective_due_date, payment_window_end, schedule_remainder

MIN_CONTRACTS = 10
MIN_MONTHS = 3


@dataclass(frozen=True)
class Observation:
    contract: UUID
    due: date
    amount: Decimal
    closed: date | None


def _history_rate(history: list[Observation], today: date, age: int, days: int) -> tuple[Decimal | None, int]:
    """Доля номинала, полностью закрытого за такое же окно относительно срока.

    Дата частичного погашения в графике неизвестна. Не выдаём текущее
    paid_amount за деньги, уже полученные на дату исторического среза.
    """
    contracts, months = set(), set()
    base = closed = ZERO
    for item in history:
        begin = item.due + timedelta(days=age)
        end = begin + timedelta(days=days)
        if end >= today or (item.closed and item.closed <= begin):
            continue
        contracts.add(item.contract)
        months.add(item.due.replace(day=1))
        base += item.amount
        if item.closed and item.closed <= end:
            closed += item.amount
    if len(contracts) < MIN_CONTRACTS or len(months) < MIN_MONTHS:
        return None, len(contracts)
    return closed / base, len(contracts)


def _portfolio(db: Session, org: UUID, today: date):
    # Как при пересчёте оплат: только последний график на договор.
    ranked = select(
        InstallmentPlan.id,
        func.row_number().over(
            partition_by=InstallmentPlan.client_id,
            order_by=(InstallmentPlan.created_at.desc(), InstallmentPlan.id.desc()),
        ).label("rank"),
        Client.status,
    ).join(Client, Client.id == InstallmentPlan.client_id).where(
        Client.organization_id == org, Client.is_deleted.is_(False),
        Client.engagement_stage == EngagementStage.BANKRUPTCY,
        Client.status != ClientStatus.CANCELLED, Client.contract_date <= today,
    )
    archived_at = getattr(Client, "archived_at", None)
    if archived_at is not None:
        ranked = ranked.where(archived_at.is_(None))
    plans = ranked.subquery()
    stmt = select(PaymentSchedule, plans.c.status).join(
        plans, plans.c.id == PaymentSchedule.installment_plan_id,
    ).where(plans.c.rank == 1, PaymentSchedule.overdue_waived.is_(False), PaymentSchedule.planned_amount > 0)
    history, open_rows = [], []
    for row, status in db.execute(stmt):
        due = effective_due_date(row)
        remainder = schedule_remainder(row)
        if due < today.replace(day=1) and (remainder or row.paid_date):
            history.append(Observation(
                row.installment_plan_id, due, row.planned_amount, None if remainder else row.paid_date,
            ))
        if remainder and status != ClientStatus.COMPLETED:
            open_rows.append(row)
    return history, open_rows


def _promise(row: PaymentSchedule, today: date, target: date) -> Decimal | None:
    day = row.promised_pay_date
    if not day or not today <= day <= target:
        return ZERO
    amount = getattr(row, "promised_amount", None)
    if amount is None:
        return None
    baseline = getattr(row, "promise_paid_baseline", None)
    received = max(ZERO, row.paid_amount - baseline) if baseline is not None else ZERO
    return min(schedule_remainder(row), max(ZERO, amount - received))


def projections(db: Session, org: UUID, today: date, free: Decimal, reserve_for) -> list[Projection]:
    history, rows = _portfolio(db, org, today)
    results = []
    for key, target in (
        ("7d", today + timedelta(days=7)),
        ("30d", today + timedelta(days=30)),
        ("month", payment_window_end(today)),
    ):
        promised = ceiling = expected = ZERO
        missing = 0
        by_age = {}
        for row in rows:
            due = effective_due_date(row)
            promise = _promise(row, today, target)
            if promise is None:
                missing += 1
            else:
                promised += promise
            # Досрочное обещание даёт только обещанную часть; в срок — весь
            # остаток, но никогда остаток плюс обещание по той же строке.
            possible = schedule_remainder(row) if due <= target else promise or ZERO
            if possible:
                ceiling += possible
                age = (today - due).days
                by_age[age] = by_age.get(age, ZERO) + possible
        sizes = []
        for age, amount in by_age.items():
            rate, count = _history_rate(history, today, age, (target - today).days)
            sizes.append(count)
            if rate is None or target == today:
                expected = None
                break
            expected += amount * rate
        reserve = reserve_for(target)
        results.append(Projection(
            horizon=key, target=target, minimum=free - reserve, promised=promised,
            unspecified_promises=missing, ceiling=ceiling, next_reserve=reserve,
            expected=expected.quantize(Decimal(".01"), rounding=ROUND_HALF_UP) if expected is not None else None,
            sample_contracts=min(sizes, default=0),
        ))
    return results
