from datetime import date
from decimal import Decimal
from types import SimpleNamespace

from app.models.enums import PaymentScheduleStatus
from app.services.schedule_dates import (
    is_schedule_overdue,
    next_schedule_due_date,
    payment_window_end,
    payment_window_start,
    schedule_due_date,
    schedule_overdue_days,
)


def make_schedule(
    *,
    due_date: date,
    planned: str = "10000.00",
    paid: str = "0.00",
    status: PaymentScheduleStatus = PaymentScheduleStatus.PENDING,
    deferred_until: date | None = None,
    overdue_waived: bool = False,
) -> SimpleNamespace:
    return SimpleNamespace(
        due_date=due_date,
        deferred_until=deferred_until,
        planned_amount=Decimal(planned),
        paid_amount=Decimal(paid),
        status=status,
        overdue_waived=overdue_waived,
    )


class TestScheduleDueDate:
    def test_first_month_keeps_contract_day(self):
        assert schedule_due_date(date(2026, 7, 9), 1) == date(2026, 7, 9)

    def test_subsequent_months_use_30th(self):
        start = date(2026, 7, 9)
        assert schedule_due_date(start, 2) == date(2026, 8, 30)
        assert schedule_due_date(start, 3) == date(2026, 9, 30)
        assert next_schedule_due_date(date(2026, 7, 9)) == date(2026, 8, 30)

    def test_february_clamps_to_last_day(self):
        assert schedule_due_date(date(2026, 1, 9), 2) == date(2026, 2, 28)
        assert next_schedule_due_date(date(2026, 1, 30)) == date(2026, 2, 28)


class TestPaymentWindow:
    def test_window_starts_on_25th(self):
        due = date(2026, 7, 15)
        assert payment_window_start(due) == date(2026, 7, 25)

    def test_window_ends_on_last_day_of_month(self):
        due = date(2026, 2, 10)
        assert payment_window_end(due) == date(2026, 2, 28)


class TestOverdueRules:
    def test_not_overdue_before_month_end(self):
        schedule = make_schedule(due_date=date(2026, 7, 15))
        today = date(2026, 7, 16)
        assert is_schedule_overdue(schedule, today) is False
        assert schedule_overdue_days(schedule, today) == 0

    def test_not_overdue_during_payment_window(self):
        schedule = make_schedule(due_date=date(2026, 7, 15))
        today = date(2026, 7, 25)
        assert is_schedule_overdue(schedule, today) is False

    def test_overdue_after_month_end(self):
        schedule = make_schedule(due_date=date(2026, 7, 15))
        today = date(2026, 8, 3)
        assert is_schedule_overdue(schedule, today) is True
        assert schedule_overdue_days(schedule, today) == 3

    def test_paid_schedule_is_not_overdue(self):
        schedule = make_schedule(
            due_date=date(2026, 7, 15),
            paid="10000.00",
            status=PaymentScheduleStatus.PAID,
        )
        assert is_schedule_overdue(schedule, date(2026, 8, 10)) is False

    def test_waived_overdue_is_not_overdue(self):
        schedule = make_schedule(due_date=date(2026, 7, 15), overdue_waived=True)
        assert is_schedule_overdue(schedule, date(2026, 8, 10)) is False


def test_adjusting_first_due_date_shifts_the_rest_and_contract_date():
    from unittest.mock import MagicMock

    from app.services.schedule_management import update_schedule_item

    client = SimpleNamespace(contract_date=date(2026, 3, 10))
    plan = SimpleNamespace(
        id="plan",
        start_date=date(2026, 3, 10),
        client=client,
        total_months=3,
        total_amount=Decimal("30000.00"),
    )
    month1 = SimpleNamespace(
        month_number=1,
        due_date=date(2026, 3, 10),
        planned_amount=Decimal("10000.00"),
        paid_amount=Decimal("0.00"),
        status=PaymentScheduleStatus.PENDING,
        paid_date=None,
        installment_plan_id="plan",
        installment_plan=plan,
    )
    month2 = SimpleNamespace(
        month_number=2,
        due_date=date(2026, 4, 30),
        planned_amount=Decimal("10000.00"),
        paid_amount=Decimal("0.00"),
        installment_plan_id="plan",
    )
    month3 = SimpleNamespace(
        month_number=3,
        due_date=date(2026, 5, 30),
        planned_amount=Decimal("10000.00"),
        paid_amount=Decimal("0.00"),
        installment_plan_id="plan",
    )
    db = MagicMock()
    db.scalars.side_effect = [[month2, month3], [month1, month2, month3]]

    update_schedule_item(db, month1, due_date=date(2026, 6, 12))

    assert month1.due_date == date(2026, 6, 12)
    assert month2.due_date == date(2026, 7, 30)
    assert month3.due_date == date(2026, 8, 30)
    assert client.contract_date == date(2026, 6, 12)
    assert plan.start_date == date(2026, 6, 12)


def test_adjusting_later_month_shifts_only_the_following_ones():
    from unittest.mock import MagicMock

    from app.services.schedule_management import update_schedule_item

    client = SimpleNamespace(contract_date=date(2026, 3, 10))
    plan = SimpleNamespace(
        id="plan",
        start_date=date(2026, 3, 10),
        client=client,
        total_months=3,
        total_amount=Decimal("30000.00"),
    )
    month2 = SimpleNamespace(
        month_number=2,
        due_date=date(2026, 4, 30),
        planned_amount=Decimal("10000.00"),
        paid_amount=Decimal("0.00"),
        status=PaymentScheduleStatus.PENDING,
        paid_date=None,
        installment_plan_id="plan",
        installment_plan=plan,
    )
    month3 = SimpleNamespace(
        month_number=3,
        due_date=date(2026, 5, 30),
        planned_amount=Decimal("10000.00"),
        paid_amount=Decimal("0.00"),
        installment_plan_id="plan",
    )
    db = MagicMock()
    db.scalars.side_effect = [[month3], [month2, month3]]

    update_schedule_item(db, month2, due_date=date(2026, 8, 4))

    assert month2.due_date == date(2026, 8, 4)
    assert month3.due_date == date(2026, 9, 30)
    assert client.contract_date == date(2026, 3, 10)
