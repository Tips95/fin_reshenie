from datetime import date
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.time import local_today
from app.models.enums import PaymentScheduleStatus
from app.models.payment_schedule import PaymentSchedule
from app.services.schedule_dates import is_schedule_overdue


def display_schedule_status(item: PaymentSchedule, today: date | None = None) -> PaymentScheduleStatus:
    """Статус на дату просмотра без изменения строки, суммы и сроков договора."""
    if item.status == PaymentScheduleStatus.PAID:
        return item.status
    if is_schedule_overdue(item, today or local_today()):
        return PaymentScheduleStatus.OVERDUE
    return PaymentScheduleStatus.PARTIAL if item.paid_amount > 0 else PaymentScheduleStatus.PENDING


def refresh_overdue_statuses(db: Session, installment_plan_id) -> None:
    """Применяется только при изменениях графика."""
    from app.services.schedule_management import carry_small_schedule_remainders

    today = local_today()
    plan_schedules = list(
        db.scalars(
            select(PaymentSchedule).where(PaymentSchedule.installment_plan_id == installment_plan_id)
        )
    )
    carry_small_schedule_remainders(db, plan_schedules)
    for item in plan_schedules:
        item.status = display_schedule_status(item, today)


def remaining_amount(planned: Decimal, paid: Decimal) -> Decimal:
    diff = planned - paid
    return diff if diff > Decimal("0.00") else Decimal("0.00")
