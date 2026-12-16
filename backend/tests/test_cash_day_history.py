from datetime import date, datetime, timezone
from decimal import Decimal
from io import StringIO
from pathlib import Path
from runpy import run_path

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import HTTPException
from sqlalchemy import create_engine, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.dashboard import put_cash_day
from app.api.operating_expenses import (
    create_operating_expense, delete_operating_expense, list_operating_expenses,
    update_operating_expense,
)
from app.models.base import Base
from app.models.cash_balance import CashBalance
from app.models.cash_day_check import CashDayCheck
from app.models.civil_case import CivilCase, CivilCasePayment
from app.models.client import Client
from app.models.client_mandatory_payment import ClientMandatoryPayment
from app.models.client_mandatory_payment_record import ClientMandatoryPaymentRecord
from app.models.document_collection import DocumentCollection
from app.models.enums import DocumentCollectionStatus, ExpenseCategory, MandatoryPaymentType, UserRole
from app.models.expense_payment import ExpensePayment
from app.models.one_time_expense import OneTimeExpense
from app.models.operating_expense import OperatingExpense
from app.models.organization import Organization
from app.models.payment import Payment
from app.models.user import User
from app.schemas.dashboard import CashDayCountUpdate
from app.schemas.operating_expense import OperatingExpenseCreate, OperatingExpenseUpdate
from app.services.cash_day import cash_day_report
from app.services.dashboard import get_dashboard_summary

DAY = date(2026, 12, 3)
DEC = DAY.replace(day=1)
NOV = date(2026, 11, 1)


@pytest.fixture
def db():
    engine = create_engine("sqlite:///:memory:")
    with engine.connect() as connection:
        connection.exec_driver_sql("PRAGMA foreign_keys=ON")
        Base.metadata.create_all(connection)
        connection.commit()
        with Session(connection, autoflush=False) as session:
            yield session
    engine.dispose()


@pytest.fixture
def owner(db):
    user = User(organization=Organization(name="Офис"), full_name="Иван",
                password_hash="test", role=UserRole.OWNER)
    db.add(user)
    db.commit()
    return user


def _save(db, owner, report, amount=0, **kwargs):
    return put_cash_day(CashDayCountUpdate(
        day=report.day, token=report.token, counted_amount=amount, **kwargs,
    ), owner, db)


def test_close_diff_recheck_and_immutable_history(db, owner):
    client = Client(organization_id=owner.organization_id, full_name="А", phone="1", contract_date=DAY)
    payment = Payment(client=client, created_by=owner.id, amount=20000, payment_date=DAY,
                      payment_method="transfer", comment="Взнос")
    db.add(payment)
    db.commit()
    initial = cash_day_report(db, owner, DAY)
    closed = _save(db, owner, initial, 20000, note=" Сверено ")
    assert closed.difference == 0 and closed.changes == []
    first = closed.versions[0]
    assert first.checked_by == owner.id and first.checked_at.tzinfo is not None
    assert first.note == "Сверено" and first.system_total == 20000
    with pytest.raises(HTTPException) as duplicate:
        _save(db, owner, initial)
    assert duplicate.value.status_code == 409
    with pytest.raises(HTTPException) as wrong_action:
        _save(db, owner, closed)
    assert wrong_action.value.status_code == 409
    with pytest.raises(HTTPException) as missing_reason:
        _save(db, owner, closed, action="recheck", reason=" ")
    assert missing_reason.value.status_code == 422
    owner.full_name = "Другое имя"
    payment.is_deleted = True
    db.commit()
    with pytest.raises(HTTPException) as stale:
        _save(db, owner, closed, action="recheck", reason="Поздняя правка")
    assert stale.value.status_code == 409
    changed = cash_day_report(db, owner, DAY)
    assert changed.system_total == 0 and changed.difference == 0
    assert changed.changes[0].before.comment == "Взнос" and changed.changes[0].after is None
    repeated = _save(db, owner, changed, 100, action="recheck", reason="Отмена")
    assert repeated.versions[0].version == 2 and repeated.versions[0].reason == "Отмена"
    assert repeated.difference == 100 and repeated.changes == []
    assert repeated.versions[1] == first and first.checked_by_name == "Иван"
    db.scalar(select(CashDayCheck)).note = "Правка"
    with pytest.raises(ValueError, match="неизменяема"):
        db.flush()
    db.rollback()


def test_token_binds_date_even_without_movements_and_detects_opening_change(db, owner):
    initial = cash_day_report(db, owner, DAY)
    previous = cash_day_report(db, owner, DEC)
    assert initial.token != previous.token
    db.add(CashBalance(organization_id=owner.organization_id, period_month=DEC,
                       opening_amount=Decimal("31.21")))
    db.commit()
    with pytest.raises(HTTPException) as stale:
        _save(db, owner, initial)
    assert stale.value.status_code == 409
    latest = cash_day_report(db, owner, DAY)
    with pytest.raises(HTTPException) as missing_note:
        _save(db, owner, latest, Decimal("0.02"), note=" ")
    assert missing_note.value.status_code == 422
    closed = _save(db, owner, latest, Decimal("0.02"), note="Округление")
    assert closed.versions[0].snapshot.opening_balance == Decimal("31.21")
    assert closed.versions[0].difference == Decimal("0.02")


def test_methods_archives_expenses_and_balance(db, owner):
    org = owner.organization_id
    client = Client(organization_id=org, full_name="Архив", phone="1", contract_date=NOV,
                    archived_at=datetime.now(timezone.utc))
    other = Client(organization=Organization(name="Другой"), full_name="Б", phone="2", contract_date=DAY)
    case = CivilCase(organization_id=org, full_name="Дело", subject="Тест", appeal_date=DAY)
    mandatory = ClientMandatoryPayment(client=client, payment_type=MandatoryPaymentType.DEPOSIT,
                                       paid_date=DAY, paid_amount=20)
    db.add_all([
        CashBalance(organization_id=org, opening_amount=100, period_month=DEC),
        DocumentCollection(client=client, collection_fee=50, status=DocumentCollectionStatus.PAID, paid_date=DAY),
        CivilCasePayment(civil_case=case, organization_id=org, payment_date=DAY, amount=60),
        ClientMandatoryPaymentRecord(mandatory_payment=mandatory, payment_date=DAY, amount=20),
        OneTimeExpense(organization_id=org, name="Бумага", period_month=NOV, expense_date=DAY,
                       created_by=owner.id, amount=10),
        Payment(client=other, payment_date=DAY, created_by=owner.id, amount=100000),
        Payment(client=client, payment_date=DEC, created_by=owner.id, amount=300),
        Payment(client=client, payment_date=NOV, created_by=owner.id, amount=999),
    ])
    for method, amount in (("cash", 150), ("transfer", 40), ("cash", -25), ("bank", 65)):
        db.add(Payment(client=client, payment_date=DAY, created_by=owner.id, amount=abs(amount),
                       is_refund=amount < 0, payment_method=method))
    db.commit()
    report = cash_day_report(db, owner, DAY)
    assert report.by_method == {"cash": 125, "transfer": 40, "bank": 65, "unknown": 110}
    assert report.system_total == 340 and report.expense_total == 30
    assert report.opening_balance == 400 and report.closing_balance == 710
    assert cash_day_report(db, owner, DAY.replace(day=4)).opening_balance == 710
    _save(db, owner, report, 340)
    db.scalar(select(OneTimeExpense)).amount = 15
    db.add(Payment(client=client, payment_date=DAY, amount=10, created_by=owner.id))
    db.commit()
    changes = cash_day_report(db, owner, DAY).changes
    assert len(changes) == 2
    assert any(c.before is None and c.after.amount == 10 for c in changes)
    assert any(c.before and c.before.amount == -10 and c.after.amount == -15 for c in changes)


def test_budget_versions_and_actual_cash(db, owner):
    org = owner.organization_id
    item = OperatingExpense(organization_id=org, name="Оклад", amount=30000, category=ExpenseCategory.SALARY)
    db.add_all([
        ExpensePayment(expense=item, amount=30000, payment_date=DAY, period_month=NOV, created_by=owner.id),
        OneTimeExpense(organization_id=org, name="Такси", amount=100, expense_date=DAY,
                       period_month=NOV, created_by=owner.id),
    ])
    db.commit()
    update_operating_expense(item.id, OperatingExpenseUpdate(amount=50000), owner, db, "2026-12")
    delete_operating_expense(item.id, owner, db, "2027-01")
    assert list_operating_expenses(owner, db, "2026-11")[0].amount == 30000
    assert list_operating_expenses(owner, db, "2026-12")[0].amount == 50000
    assert not list_operating_expenses(owner, db, "2027-01")[0].is_active
    november = get_dashboard_summary(db, owner, month="2026-11")
    december = get_dashboard_summary(db, owner, month="2026-12")
    assert november.net_profit_this_month == -30100 and november.cash_on_hand == 0
    assert november.expenses_remaining_this_month == 0
    assert december.expenses_remaining_this_month == 50000
    assert december.cash_on_hand == -30100 and december.net_profit_this_month == -50000
    assert cash_day_report(db, owner, DAY).expense_total == 30100
    create_operating_expense(
        OperatingExpenseCreate(name="Аренда", category="rent", amount=8000), owner, db, "2027-01"
    )
    assert get_dashboard_summary(db, owner, month="2027-01").monthly_expenses == 8000
    assert get_dashboard_summary(db, owner, month="2026-12").monthly_expenses == 50000


def test_sqlite_upgrade_preserves_existing_facts_and_budgets():
    versions = Path(__file__).parents[1] / "alembic" / "versions"
    with create_engine("sqlite:///:memory:").begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            conn.exec_driver_sql("CREATE TABLE users (id CHAR(32) PRIMARY KEY, full_name TEXT)")
            conn.exec_driver_sql("CREATE TABLE organizations (id CHAR(32) PRIMARY KEY)")
            conn.exec_driver_sql("CREATE TABLE operating_expenses (id CHAR(32) PRIMARY KEY, amount NUMERIC, is_active BOOLEAN)")
            conn.exec_driver_sql("CREATE TABLE expense_payments (payment_date DATE)")
            conn.exec_driver_sql("CREATE TABLE one_time_expenses (expense_date DATE)")
            run_path(str(versions / "r0s1t2u3v21_add_cash_day_checks.py"))["upgrade"]()
            conn.exec_driver_sql("INSERT INTO operating_expenses VALUES ('a', 30000, 1)")
            conn.exec_driver_sql("INSERT INTO users VALUES ('u', 'Иван')")
            conn.exec_driver_sql("""
                INSERT INTO cash_day_checks VALUES
                ('c','o','2026-12-03',123,'Факт','u',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
            """)
            migration = run_path(str(versions / "v4w5x6y7z25_cash_history.py"))
            migration["upgrade"]()
            assert conn.execute(text(
                "SELECT version, counted_amount, system_total, checked_by_name FROM cash_day_checks"
            )).one() == (1, 123, None, "Иван")
            assert conn.execute(text("SELECT effective_month, amount FROM expense_budgets")).one() == (
                "0001-01-01", 30000
            )
            with pytest.raises(IntegrityError, match="immutable"):
                conn.exec_driver_sql("DELETE FROM cash_day_checks")
            migration["downgrade"]()
            assert conn.scalar(text("SELECT counted_amount FROM cash_day_checks")) == 123


def test_postgresql_upgrade_sql_offline():
    versions = Path(__file__).parents[1] / "alembic" / "versions"
    sql = StringIO()
    context = MigrationContext.configure(
        dialect_name="postgresql", opts={"as_sql": True, "output_buffer": sql}
    )
    with Operations.context(context):
        run_path(str(versions / "v4w5x6y7z25_cash_history.py"))["upgrade"]()
    assert "UNIQUE (organization_id, day, version)" in sql.getvalue()
    assert "CREATE TRIGGER immutable_cash_day" in sql.getvalue()
    assert "CREATE TABLE expense_budgets" in sql.getvalue()
