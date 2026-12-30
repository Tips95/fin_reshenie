import uuid
from datetime import date
from decimal import Decimal
from types import SimpleNamespace

from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.models import Base, Client, ClientMandatoryPayment, Organization
from app.models.enums import MandatoryPaymentType
from app.services.mandatory_payments import (
    apply_mandatory_payment,
    delete_mandatory_payment_record,
    update_mandatory_payment_record,
)
from app.services.mandatory_outflows import get_mandatory_outflows_overview

ORG_ID = uuid.uuid4()


def test_outflows_sum_deposit_and_finance_by_month():
    client_id = uuid.uuid4()
    rows = [
        (client_id, "Петров", MandatoryPaymentType.DEPOSIT, Decimal("25000.00"), date(2026, 11, 4)),
        (client_id, "Петров", MandatoryPaymentType.FINANCIAL_MANAGEMENT, Decimal("25000.00"), date(2026, 11, 18)),
        (uuid.uuid4(), "Сидоров", MandatoryPaymentType.DEPOSIT, Decimal("10000.00"), date(2026, 10, 2)),
        (uuid.uuid4(), "Скрытый", MandatoryPaymentType.COURT_FEE, Decimal("9000.00"), date(2026, 11, 1)),
    ]

    class _Result:
        def all(self):
            return rows

    db = SimpleNamespace(execute=lambda _stmt: _Result())
    user = SimpleNamespace(organization_id=ORG_ID)

    overview = get_mandatory_outflows_overview(db, user, month="2026-11")

    assert overview.deposit == Decimal("25000.00")
    assert overview.financial_management == Decimal("25000.00")
    assert overview.total == Decimal("50000.00")
    assert len(overview.items) == 2
    assert all(item.payment_type != "court_fee" for item in overview.items)
    assert len(overview.history) == 12
    october = next(item for item in overview.history if item.month == "2026-10")
    assert october.deposit == Decimal("10000.00")
    assert october.financial_management == Decimal("0.00")
    empty = next(item for item in overview.history if item.month == "2026-01")
    assert empty.total == Decimal("0.00")


def test_outflow_items_follow_each_installment_date_after_corrections():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        org = Organization(name="Тест")
        db.add(org)
        db.flush()
        user = SimpleNamespace(organization_id=org.id)
        client = Client(organization_id=org.id, full_name="Клиент", phone="123", contract_date=date(2026, 9, 1))
        deposit, finance, fee = [
            ClientMandatoryPayment(client=client, payment_type=kind, planned_amount=Decimal("25000.00"))
            for kind in (MandatoryPaymentType.DEPOSIT, MandatoryPaymentType.FINANCIAL_MANAGEMENT,
                         MandatoryPaymentType.COURT_FEE)
        ]
        db.add_all([deposit, finance, fee])
        db.flush()

        start = date(2026, 12, 1)
        end = date(2026, 12, 31)
        first = apply_mandatory_payment(db, deposit, Decimal("5000.10"), start)
        second = apply_mandatory_payment(db, deposit, Decimal("5000.10"), start)
        apply_mandatory_payment(db, finance, Decimal("7500.50"), end)
        apply_mandatory_payment(db, fee, Decimal("1000.00"), start)
        db.flush()

        overview = get_mandatory_outflows_overview(db, user, month="2026-12")
        assert [row.payment_date for row in overview.items] == [end, start, start]
        assert overview.total == Decimal("17500.70")

        update_mandatory_payment_record(deposit, first.id, payment_date=date(2026, 11, 30))
        delete_mandatory_payment_record(db, deposit, second.id)
        db.flush()
        updated = get_mandatory_outflows_overview(db, user, month="2026-12")
        assert [(row.payment_date, row.amount) for row in updated.items] == [(end, Decimal("7500.50"))]
        assert updated.deposit == 0
        assert updated.total == Decimal("7500.50")
        assert updated.history[-2].deposit == Decimal("5000.10")
    engine.dispose()
