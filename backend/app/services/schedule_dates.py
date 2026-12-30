from calendar import monthrange
from datetime import date
from decimal import Decimal

from dateutil.relativedelta import relativedelta

from app.models.enums import PaymentScheduleStatus
from app.models.payment_schedule import PaymentSchedule

PAYMENT_WINDOW_START_DAY = 25
# В договорах 2-й и последующие платежи — до 30-го числа месяца графика.
SUBSEQUENT_PAYMENT_DAY = 30


def clamp_to_month_day(year: int, month: int, day: int) -> date:
    _, last_day = monthrange(year, month)
    return date(year, month, min(day, last_day))


def schedule_due_date(start_date: date, month_number: int) -> date:
    """Дата платежа: 1-й месяц — дата договора, со 2-го — 30-е того месяца."""
    if month_number <= 1:
        return start_date
    target = start_date + relativedelta(months=month_number - 1)
    return clamp_to_month_day(target.year, target.month, SUBSEQUENT_PAYMENT_DAY)


def next_schedule_due_date(previous_due: date, agreed_day: int | None = None) -> date:
    """Всегда от исходного числа, чтобы февраль не сдвигал март."""
    target = previous_due + relativedelta(months=1)
    return clamp_to_month_day(target.year, target.month, agreed_day or SUBSEQUENT_PAYMENT_DAY)


def effective_due_date(schedule: PaymentSchedule) -> date:
    return schedule.deferred_until or schedule.due_date


def schedule_month_key(value: date) -> tuple[int, int]:
    return value.year, value.month


def find_schedule_by_payment_month(
    schedules: list[PaymentSchedule],
    payment_date: date,
) -> PaymentSchedule | None:
    target = schedule_month_key(payment_date)
    for schedule in schedules:
        if schedule_month_key(effective_due_date(schedule)) == target:
            return schedule
    return None


def payment_window_start(due: date) -> date:
    return date(due.year, due.month, PAYMENT_WINDOW_START_DAY)


def payment_window_end(due: date) -> date:
    _, last_day = monthrange(due.year, due.month)
    return date(due.year, due.month, last_day)


def schedule_remainder(schedule: PaymentSchedule) -> Decimal:
    diff = schedule.planned_amount - schedule.paid_amount
    return diff if diff > Decimal("0.00") else Decimal("0.00")


def schedule_deadline(schedule: PaymentSchedule) -> date:
    due = effective_due_date(schedule)
    return due if getattr(schedule, "agreed_day", None) else payment_window_end(due)


def is_schedule_overdue(schedule: PaymentSchedule, today: date) -> bool:
    if today <= schedule_deadline(schedule):
        return False
    if schedule.overdue_waived:
        return False
    if schedule_remainder(schedule) <= Decimal("0.00"):
        return False

    if schedule.status == PaymentScheduleStatus.OVERDUE:
        return True
    if schedule.status in (PaymentScheduleStatus.PENDING, PaymentScheduleStatus.PARTIAL):
        return True
    return False


def schedule_overdue_days(schedule: PaymentSchedule, today: date) -> int:
    if not is_schedule_overdue(schedule, today):
        return 0
    return (today - schedule_deadline(schedule)).days
