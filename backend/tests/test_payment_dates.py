import uuid
from datetime import date
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from app.services.payment_dates import realign_client_legacy_finances
from app.services.payment_sync import PaymentLedger, sync_client_payment_schedules
from app.services.schedule_rebuild import rebuild_schedule_dates_from_contract


CLIENT_ID = uuid.UUID("cccccccc-cccc-cccc-cccc-cccccccccccc")
PLAN_ID = uuid.UUID("dddddddd-dddd-dddd-dddd-dddddddddddd")
SCHEDULE_FEB = uuid.UUID("eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee")
SCHEDULE_MAR = uuid.UUID("ffffffff-ffff-ffff-ffff-ffffffffffff")
PAYMENT_ID = uuid.UUID("11111111-1111-1111-1111-111111111111")


def make_client(contract_date: date = date(2024, 2, 10)) -> SimpleNamespace:
    return SimpleNamespace(id=CLIENT_ID, contract_date=contract_date)


class TestScheduleRebuild:
    def test_rebuilds_months_from_contract_date(self):
        client = make_client(date(2024, 2, 10))
        plan = SimpleNamespace(id=PLAN_ID, client_id=CLIENT_ID, start_date=date(2026, 7, 1))
        schedules = [
            SimpleNamespace(id=SCHEDULE_FEB, month_number=1, due_date=date(2026, 7, 10)),
            SimpleNamespace(id=SCHEDULE_MAR, month_number=2, due_date=date(2026, 8, 10)),
        ]

        db = MagicMock()
        db.scalar.return_value = plan
        db.scalars.return_value = schedules

        updated = rebuild_schedule_dates_from_contract(db, client)

        assert updated == 2
        assert plan.start_date == date(2024, 2, 10)
        assert schedules[0].due_date == date(2024, 2, 10)
        assert schedules[1].due_date == date(2024, 3, 30)


class TestPaymentSyncMonthMatch:
    def test_validates_legacy_allocation_oldest_first_without_rewriting_history(self):
        schedules = [
            SimpleNamespace(
                id=SCHEDULE_FEB,
                month_number=1,
                due_date=date(2024, 2, 10),
                deferred_until=None,
                planned_amount=Decimal("20000.00"),
                paid_amount=Decimal("0.00"),
                status="pending",
                paid_date=None,
            ),
            SimpleNamespace(
                id=SCHEDULE_MAR,
                month_number=2,
                due_date=date(2024, 3, 10),
                deferred_until=None,
                planned_amount=Decimal("30000.00"),
                paid_amount=Decimal("0.00"),
                status="pending",
                paid_date=None,
            ),
        ]
        payment = SimpleNamespace(
            id=PAYMENT_ID,
            operation_id=None,
            allocations=[],
            client_id=CLIENT_ID,
            payment_schedule_id=None,
            amount=Decimal("30000.00"),
            payment_date=date(2024, 4, 5),
            is_refund=False,
            is_deleted=False,
        )
        plan = SimpleNamespace(id=PLAN_ID, client_id=CLIENT_ID, total_amount=Decimal("50000.00"))

        db = MagicMock()
        db.scalars.side_effect = [[plan], schedules, [payment]] * 2
        with pytest.raises(HTTPException) as exc:
            sync_client_payment_schedules(db, CLIENT_ID)
        assert exc.value.status_code == 409
        assert all(row.paid_amount == 0 for row in schedules)
        schedules[0].paid_amount = Decimal("20000.00")
        schedules[1].paid_amount = Decimal("10000.00")
        ledger = PaymentLedger(db, CLIENT_ID)
        assert ledger.parts[PAYMENT_ID] == {SCHEDULE_FEB: Decimal(20000), SCHEDULE_MAR: Decimal(10000)}
        db.commit.assert_not_called()


class TestRealignClientLegacyFinances:
    def test_only_unambiguous_old_payments_are_linked(self, monkeypatch):
        client = make_client()
        monkeypatch.setattr(
            "app.services.payment_dates.rebuild_schedule_dates_from_contract",
            lambda *_args, **_kwargs: 2,
        )
        receipts = {
            key: SimpleNamespace(id=key, operation_id=None, payment_schedule_id=None,
                                 is_refund=False, payment_date=date(2024, 4, 5))
            for key in range(3)
        }
        receipts[2].operation_id = uuid.uuid4()
        ledger = SimpleNamespace(payments=receipts, parts={
            0: {SCHEDULE_FEB: 100}, 1: {SCHEDULE_FEB: 100, SCHEDULE_MAR: 100}, 2: {SCHEDULE_MAR: 100},
        })
        monkeypatch.setattr("app.services.payment_dates.PaymentLedger", lambda *_args: ledger)
        assert realign_client_legacy_finances(MagicMock(), client) == (2, 1, 0)
        assert receipts[0].payment_schedule_id == SCHEDULE_FEB
        assert receipts[1].payment_schedule_id is receipts[2].payment_schedule_id is None
        assert all(row.payment_date == date(2024, 4, 5) for row in receipts.values())
