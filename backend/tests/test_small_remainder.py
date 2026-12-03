from datetime import date
from decimal import Decimal
from unittest.mock import MagicMock
from uuid import uuid4

from app.models.enums import PaymentScheduleStatus
from app.models.payment_schedule import PaymentSchedule
from app.services.schedule_dates import is_schedule_overdue
from app.services.schedule_management import carry_small_schedule_remainders

PLAN_ID = uuid4()


def _month(
    number: int,
    planned: str,
    paid: str,
    *,
    due: date | None = None,
) -> PaymentSchedule:
    return PaymentSchedule(
        installment_plan_id=PLAN_ID,
        month_number=number,
        due_date=due or date(2026, number, 10),
        planned_amount=Decimal(planned),
        paid_amount=Decimal(paid),
        status=PaymentScheduleStatus.PARTIAL if Decimal(paid) > 0 else PaymentScheduleStatus.PENDING,
        paid_date=date(2026, number, 12) if Decimal(paid) > 0 else None,
    )


def test_five_and_two_thousand_remainders_move_to_the_last_month():
    first = _month(1, "25000.00", "20000.00")
    second = _month(2, "25000.00", "23000.00")
    last = _month(3, "25000.00", "0.00", due=date(2026, 3, 30))
    db = MagicMock()
    db.get.return_value = None

    assert carry_small_schedule_remainders(db, [first, second, last]) is True

    assert first.planned_amount == Decimal("20000.00")
    assert first.status == PaymentScheduleStatus.PAID
    assert is_schedule_overdue(first, date(2026, 6, 1)) is False
    assert second.planned_amount == Decimal("23000.00")
    assert second.status == PaymentScheduleStatus.PAID
    assert last.planned_amount == Decimal("32000.00")
    db.commit.assert_not_called()


def test_unpaid_month_and_large_remainder_stay_overdue():
    unpaid = _month(1, "25000.00", "0.00", due=date(2026, 1, 10))
    large = _month(2, "25000.00", "10000.00", due=date(2026, 2, 10))
    last = _month(3, "25000.00", "0.00", due=date(2026, 3, 30))
    db = MagicMock()

    assert carry_small_schedule_remainders(db, [unpaid, large, last]) is False
    assert unpaid.planned_amount == Decimal("25000.00")
    assert large.planned_amount == Decimal("25000.00")
    assert last.planned_amount == Decimal("25000.00")
    assert is_schedule_overdue(large, date(2026, 6, 1)) is True


def test_remainder_on_the_last_month_starts_a_new_month():
    last = _month(4, "25000.00", "23000.00", due=date(2026, 4, 30))
    db = MagicMock()
    db.get.return_value = None

    assert carry_small_schedule_remainders(db, [last]) is True

    assert last.planned_amount == Decimal("23000.00")
    assert last.status == PaymentScheduleStatus.PAID
    db.add.assert_called_once()
    created = db.add.call_args.args[0]
    assert created.month_number == 5
    assert created.planned_amount == Decimal("2000.00")
    assert created.paid_amount == Decimal("0.00")
    assert created.due_date == date(2026, 5, 30)
