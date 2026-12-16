"""Взыскание: тесты только на новой SQLite :memory:, без lifespan приложения."""

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from io import StringIO
from uuid import uuid4
from importlib import import_module

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import HTTPException
from sqlalchemy import create_engine, event, inspect, select
from sqlalchemy.orm import Session

from app.api.payment_schedules import list_payment_schedule
from app.core.time import local_today
from app.models import Base, Client, InstallmentPlan, Organization, PaymentSchedule, User
from app.models.enums import EngagementStage, PaymentScheduleStatus, TaskStatus, UserRole
from app.models.manager_task import ManagerTask
from app.models.payment import Payment, PaymentAllocation
from app.schemas.overdue import CollectionUpdate
from app.services.access import clients_overdue_map
from app.services.collection_report import collection_report
from app.services.collector_dashboard import get_collector_dashboard
from app.services.funnel import (
    count_open_manager_tasks, list_manager_tasks, sync_overdue_tasks, update_manager_task,
)
from app.services.overdues import (
    list_overdue_queue, overdue_age_group, record_collection, sync_promised_pay_notifications,
)
from app.services.payment_sync import PaymentLedger


@pytest.fixture
def db():
    engine = create_engine("sqlite://")
    with engine.connect() as conn:
        conn.exec_driver_sql("PRAGMA foreign_keys=ON")
        Base.metadata.create_all(conn)
        conn.commit()
        with Session(conn, autoflush=False, expire_on_commit=False) as session:
            yield session
    engine.dispose()


@pytest.fixture
def staff(db):
    office = Organization(name="Офис")
    db.add(office)
    db.flush()
    users = [
        User(organization_id=office.id, full_name=name, password_hash="unused", role=role)
        for name, role in (("Анна", UserRole.MANAGER), ("Борис", UserRole.MANAGER),
                           ("Директор", UserRole.OWNER))
    ]
    db.add_all(users)
    db.commit()
    return users


def contract(db, manager, due=date(2020, 1, 10)):
    client = Client(
        organization_id=manager.organization_id, assigned_manager_id=manager.id,
        full_name=f"Клиент {manager.full_name}", phone="123", contract_date=due,
        engagement_stage=EngagementStage.BANKRUPTCY,
    )
    plan = InstallmentPlan(client=client, total_amount=20000, start_date=due, total_months=1)
    row = PaymentSchedule(
        installment_plan=plan, month_number=1, due_date=due, planned_amount=Decimal("20000"),
    )
    db.add(row)
    db.commit()
    return client, row


def tasks(db):
    return list(db.scalars(select(ManagerTask)))


def test_each_manager_sees_own_tasks_without_dismissing_others(db, staff):
    a, b, owner = staff
    ca, ra = contract(db, a)
    cb, rb = contract(db, b)
    assert [t.client_id for t in list_manager_tasks(db, a)] == [ca.id]
    assert [t.client_id for t in list_manager_tasks(db, b)] == [cb.id]
    for user in (b, a, owner, a):
        sync_overdue_tasks(db, user)
    assert len(list_manager_tasks(db, owner)) == len(tasks(db)) == 2
    rb.paid_amount = rb.planned_amount
    rb.status = PaymentScheduleStatus.PAID
    db.commit()
    sync_overdue_tasks(db, a)
    assert count_open_manager_tasks(db, b) == 0
    assert [t.payment_schedule_id for t in list_manager_tasks(db, owner)] == [ra.id]
    rb.paid_amount = 0
    rb.status = PaymentScheduleStatus.PENDING
    db.commit()
    sync_overdue_tasks(db, a)
    assert len(list_manager_tasks(db, owner)) == len(tasks(db)) == 2


@pytest.mark.parametrize("manual", [TaskStatus.DONE, TaskStatus.DISMISSED])
def test_reopen_only_legacy_automatic_closure(db, staff, manual):
    a, b, owner = staff
    _, first = contract(db, a)
    _, second = contract(db, b)
    sync_overdue_tasks(db, owner)
    indexed = {task.payment_schedule_id: task for task in tasks(db)}
    legacy, handled = indexed[first.id], indexed[second.id]
    legacy.status = TaskStatus.DISMISSED
    legacy.note = "Просрочка закрыта"
    legacy.completed_at = local_today()
    db.commit()
    update_manager_task(db, b, handled.id, status=manual, note="Просрочка закрыта")
    sync_overdue_tasks(db, b)
    assert legacy.status == TaskStatus.OPEN and not legacy.completed_at and not legacy.note
    assert handled.status == manual and handled.completed_by == b.id
    assert len(tasks(db)) == 2


def test_no_remainder_carry_or_writes_on_read(db, staff):
    a, _, owner = staff
    client, row = contract(db, a)
    row.paid_amount = Decimal("17000")
    row.status = PaymentScheduleStatus.PARTIAL
    db.commit()
    writes = []

    @event.listens_for(db.get_bind(), "before_cursor_execute")
    def trace(conn, cursor, statement, *args):
        if statement.split()[0].upper() in {"UPDATE", "DELETE", "INSERT"}:
            writes.append(statement)

    assert clients_overdue_map(db, [client.id])[client.id]
    assert list_overdue_queue(db, a).items[0].paid_amount == 17000
    assert get_collector_dashboard(db, owner).overdue_amount == 3000
    assert len(list_payment_schedule(client.id, row.installment_plan_id, owner, db)) == 1
    assert row.planned_amount == 20000 and not db.dirty and not writes
    db.expire_all()
    assert len(list(db.scalars(select(PaymentSchedule)))) == 1


def test_carry_still_happens_once_on_receipt(db, staff):
    a = staff[0]
    client, row = contract(db, a)
    receipt = Payment(id=uuid4(), client_id=client.id, payment_schedule_id=row.id,
                      is_refund=False, created_by=a.id)
    PaymentLedger(db, client.id).apply(
        db, receipt, user=a, amount=Decimal("17000"), payment_date=local_today(),
    )
    db.commit()
    list_overdue_queue(db, a)
    clients_overdue_map(db, [client.id])
    assert list(db.scalars(select(PaymentSchedule.planned_amount).order_by(
        PaymentSchedule.month_number
    ))) == [17000, 3000]


def test_promise_reschedule_payment_and_clear(db, staff):
    a = staff[0]
    _, row = contract(db, a)
    row.paid_amount = Decimal("3000")
    db.commit()
    today = local_today()
    tomorrow = today + timedelta(days=1)
    yesterday = today - timedelta(days=1)
    response = record_collection(db, a, row.id, CollectionUpdate(
        promised_pay_date=yesterday, promised_amount=5000,
    ))
    assert response.collection_events[0].promised_amount == 5000
    task, = tasks(db)
    assert task.due_date == yesterday and "нарушено" in task.title
    assert list_overdue_queue(db, a).items[0].promise_broken
    row.paid_amount = Decimal("5000")
    db.commit()
    record_collection(db, a, row.id, CollectionUpdate(promised_pay_date=tomorrow))
    sync_overdue_tasks(db, a)
    item = list_overdue_queue(db, a).items[0]
    assert not item.promise_broken and item.promised_amount == 5000
    assert item.installments[0].promise_received == 2000
    assert task.due_date == tomorrow and len(tasks(db)) == 1
    row.paid_amount = Decimal("8000")
    db.commit()
    assert list_overdue_queue(db, a).items[0].promised_pay_date is None
    assert sync_promised_pay_notifications(db, today=tomorrow) == 0
    sync_overdue_tasks(db, a)
    assert task.due_date == today and "Проверить" not in task.title
    record_collection(db, a, row.id, CollectionUpdate(promised_pay_date=tomorrow, promised_amount=2000))
    response = record_collection(db, a, row.id, CollectionUpdate(clear_promised_pay_date=True))
    assert response.promised_amount is None and row.promise_paid_baseline is None
    assert task.due_date == today and len(tasks(db)) == 1
    assert response.collection_events[0].body == "Обещание снято"


def test_promises_target_right_month_and_archive_removes_all_work(db, staff):
    a, _, owner = staff
    client, row = contract(db, a)
    other = PaymentSchedule(installment_plan_id=row.installment_plan_id, month_number=2,
                            due_date=date(2020, 2, 10), planned_amount=Decimal("9000"))
    db.add(other)
    db.commit()
    with pytest.raises(HTTPException) as exc:
        record_collection(db, a, other.id, CollectionUpdate(
            promised_pay_date=local_today(), promised_amount=9001,
        ))
    assert exc.value.status_code == 422
    record_collection(db, a, other.id, CollectionUpdate(promised_pay_date=local_today(), promised_amount=2500))
    item = list_overdue_queue(db, a).items[0]
    assert item.payment_schedule_id == other.id and not item.promise_broken
    assert len(item.installments) == 2
    assert get_collector_dashboard(db, owner).promised_today_preview[0].promised_amount == 2500
    client.archived_at = datetime.now(timezone.utc)
    db.commit()
    sync_overdue_tasks(db, owner)
    assert count_open_manager_tasks(db, owner) == 0
    assert list_overdue_queue(db, a).total == 0
    assert not clients_overdue_map(db, [client.id])[client.id]
    assert sync_promised_pay_notifications(db) == 0


@pytest.mark.parametrize("days, expected", [
    (1, "1–7"), (7, "1–7"), (8, "8–15"), (15, "8–15"), (16, "16–30"),
    (30, "16–30"), (31, "31–60"), (60, "31–60"), (61, "61+"),
])
def test_age_boundaries(days, expected):
    assert overdue_age_group(days) == expected


def test_report_uses_allocations_refunds_and_only_opening_debt(db, staff):
    a, b, owner = staff
    client, row = contract(db, a)
    _, new_row = contract(db, b, date(2020, 2, 12))
    other = PaymentSchedule(installment_plan_id=row.installment_plan_id, month_number=2,
                            due_date=date(2020, 3, 10), planned_amount=Decimal("10000"),
                            paid_amount=Decimal("3000"))
    db.add(other)
    db.flush()
    row.paid_amount = Decimal("12000")
    for day, refund, parts in [
        (date(2020, 1, 30), False, [(row.id, 4000)]),
        (date(2020, 2, 1), False, [(row.id, 9000), (other.id, 3000)]),
        (date(2020, 3, 1), True, [(row.id, 2000)]),
        (date(2020, 3, 2), False, [(row.id, 1000)]),
    ]:
        db.add(Payment(
            client_id=client.id, created_by=a.id, payment_date=day,
            amount=sum(value for _, value in parts), is_refund=refund,
            allocations=[PaymentAllocation(payment_schedule_id=key, amount=value) for key, value in parts],
        ))
    db.commit()
    start, end = date(2020, 2, 1), date(2020, 3, 1)
    report = collection_report(db, owner, start, end)
    assert report.excluded_clients == 0
    assert report.totals.opening_debt == 16000
    assert report.totals.recovered_amount == 7000
    assert report.totals.recovery_percent == Decimal("43.75")
    assert report.totals.added_debt == new_row.planned_amount
    assert report.totals.closing_debt == 29000 and report.totals.debt_change == 13000
    assert {r.manager_id for r in report.by_manager} == {a.id, b.id}
    assert collection_report(db, a, start, end).totals.closing_debt == 9000
    assert collection_report(db, b, start, end).totals.recovery_percent is None
    row.paid_amount += 1
    db.commit()
    unverified = collection_report(db, a, start, end)
    assert unverified.excluded_clients == 1 and unverified.totals is None
    with pytest.raises(HTTPException):
        collection_report(db, owner, end, start)


def test_migration_in_memory_and_offline_postgres(monkeypatch):
    from importlib.util import module_from_spec, spec_from_file_location
    from pathlib import Path

    spec = spec_from_file_location(
        "collection_migration", Path(__file__).parents[1] / "alembic/versions/w5x6y7z8a26_collection_promises.py"
    )
    migration = module_from_spec(spec)
    spec.loader.exec_module(migration)
    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        for table in ("manager_tasks", "payment_schedule", "collection_events"):
            conn.exec_driver_sql(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY)")
        monkeypatch.setattr(migration, "op", Operations(MigrationContext.configure(conn)))
        migration.upgrade()
        assert "promise_paid_baseline" in {c["name"] for c in inspect(conn).get_columns("payment_schedule")}
        migration.downgrade()
        assert len(inspect(conn).get_columns("manager_tasks")) == 1
    engine.dispose()
    output = StringIO()
    context = MigrationContext.configure(dialect_name="postgresql", opts={"as_sql": True, "output_buffer": output})
    monkeypatch.setattr(migration, "op", Operations(context))
    migration.upgrade()
    migration.downgrade()
    assert output.getvalue().count("ALTER TABLE") == 8
