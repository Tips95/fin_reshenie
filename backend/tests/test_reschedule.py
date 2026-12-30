"""Collector changes dates without rewriting the payment ledger."""
from datetime import date, datetime
from decimal import Decimal
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.deps import get_current_active_user
from app.api.payment_schedules import router
from app.core.database import get_db
from app.models import AuditLog, Base, Client, InstallmentPlan, ManagerTask, Organization, PaymentSchedule, User
from app.models.enums import EngagementStage, PaymentScheduleStatus, TaskStatus, UserRole
from app.services.collector_dashboard import get_collector_dashboard
from app.services.dashboard import get_dashboard_summary
from app.services.funnel import reconcile_overdue_tasks
from app.services.overdues import clients_overdue_summaries
from app.services.payment_status import display_schedule_status
from app.services.schedule_dates import is_schedule_overdue, schedule_overdue_days


@pytest.fixture
def office(monkeypatch):
    monkeypatch.setattr("app.core.time.local_now", lambda: datetime(2028, 1, 2, 12))
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    with Session(engine, autoflush=False, expire_on_commit=False) as db:
        collector = User(organization=Organization(name="Тест"), full_name="Сотрудник",
                         role=UserRole.COLLECTOR, password_hash="unused")
        db.add(collector)
        db.flush()
        contract = date(2027, 11, 12)
        client = Client(organization_id=collector.organization_id, full_name="Клиент", phone="123",
                        contract_date=contract, engagement_stage=EngagementStage.BANKRUPTCY)
        plan = InstallmentPlan(client=client, start_date=contract, total_amount=50000, total_months=5)
        dates = [contract, date(2027, 12, 30), date(2028, 1, 30), date(2028, 2, 29), date(2028, 3, 30)]
        rows = [PaymentSchedule(installment_plan=plan, month_number=i + 1, due_date=due,
                                planned_amount=10000, paid_amount=0) for i, due in enumerate(dates)]
        rows[0].paid_amount, rows[0].paid_date, rows[0].status = 10000, contract, PaymentScheduleStatus.PAID
        rows[2].status, rows[2].paid_amount = PaymentScheduleStatus.PARTIAL, Decimal("8250.75")
        rows[2].manager_note = "Клиент позвонит"
        db.add_all(rows)
        db.commit()

        app = FastAPI()
        app.include_router(router)
        app.dependency_overrides[get_current_active_user] = lambda: collector
        app.dependency_overrides[get_db] = lambda: db
        path = f"/{client.id}/installment-plans/{plan.id}/reschedule"
        with TestClient(app) as api:
            yield SimpleNamespace(db=db, api=api, path=path, user=collector, client=client, plan=plan, rows=rows)
    engine.dispose()


def request(rows, day=5, include=False):
    return {
        "start_id": str(rows[0].id), "first_month": "2028-01-01", "day": day, "include_overdue": include,
        "rows": [dict(
            id=str(row.id), month_number=row.month_number, due_date=row.due_date.isoformat(),
            planned_amount=str(row.planned_amount), paid_amount=str(row.paid_amount), agreed_day=row.agreed_day,
            deferred_until=row.deferred_until.isoformat() if row.deferred_until else None,
            status=display_schedule_status(row).value, new_due_date=date(2028, i, min(day, last)).isoformat(),
        ) for i, (row, last) in enumerate(zip(rows, [31, 29, 31, 30, 31]), 1)],
    }


def test_collector_changes_only_open_dates_preserving_money_and_records(office):
    db, rows = office.db, office.rows
    before = [(r.id, r.planned_amount, r.paid_amount, r.paid_date) for r in rows]
    payload = request(rows[2:], 31)
    response = office.api.post(office.path, json=payload)
    assert response.status_code == 200, response.text
    assert response.json() == {"changed": 3}
    db.expire_all()
    assert [r.due_date for r in rows] == [date(2027, 11, 12), date(2027, 12, 30), date(2028, 1, 31),
                                         date(2028, 2, 29), date(2028, 3, 31)]
    assert [r.agreed_day for r in rows] == [None, None, 31, 31, 31]
    assert before == [(r.id, r.planned_amount, r.paid_amount, r.paid_date) for r in rows]
    assert office.plan.total_amount == 50000 and rows[2].manager_note == "Клиент позвонит"
    assert office.api.post(office.path, json=payload).status_code == 409
    audit = db.scalars(select(AuditLog)).all()
    assert {log.changed_by for log in audit} == {office.user.id}
    assert {log.entity_id for log in audit if log.field_name == "agreed_day"} == {r.id for r in rows[2:]}
    assert any(log.old_value == "2028-01-30" and log.new_value == "2028-01-31" for log in audit)


def test_overdue_opt_in_and_next_day_without_double_counting(office, monkeypatch):
    db, rows = office.db, office.rows
    reconcile_overdue_tasks(db, office.user.organization_id, client_id=office.client.id)
    db.commit()
    assert db.scalar(select(ManagerTask)).status == TaskStatus.OPEN
    payload = request(rows[1:])
    assert office.api.post(office.path, json=payload).status_code == 409
    payload["include_overdue"] = True
    assert office.api.post(office.path, json=payload).json() == {"changed": 4}
    assert not db.scalars(select(ManagerTask).where(ManagerTask.status == TaskStatus.OPEN)).all()
    assert not is_schedule_overdue(rows[1], date(2028, 1, 5))
    assert schedule_overdue_days(rows[1], date(2028, 1, 6)) == 1
    assert not is_schedule_overdue(rows[1], date(2028, 1, 2))
    monkeypatch.setattr("app.core.time.local_now", lambda: datetime(2028, 1, 6, 9))
    summary = clients_overdue_summaries(db, [office.client.id])[office.client.id]
    assert summary["overdue_days"] == 1 and summary["overdue_amount"] == 10000
    reconcile_overdue_tasks(db, office.user.organization_id, client_id=office.client.id)
    db.flush()
    task = db.scalars(select(ManagerTask).where(ManagerTask.status == TaskStatus.OPEN)).one()
    assert "05.01.2028" in task.title
    dashboard = get_collector_dashboard(db, office.user)
    office.user.role = UserRole.OWNER
    owner = get_dashboard_summary(db, office.user)
    for result in (dashboard, owner):
        assert result.expected_this_month == 0
        assert result.overdue_amount == result.collectable_by_month_end == 10000


def test_stale_payment_wrong_date_and_role_fail_without_partial_changes(office):
    db, rows = office.db, office.rows
    payload = request(rows[2:])
    payload["rows"][-1]["paid_amount"] = "1000.00"
    assert office.api.post(office.path, json=payload).status_code == 409
    payload = request(rows[2:])
    payload["rows"][-1]["new_due_date"] = "2028-03-30"
    assert office.api.post(office.path, json=payload).status_code == 409
    assert office.api.post(office.path, json={**payload, "day": 32}).status_code == 422
    assert office.api.post(office.path.replace(str(office.client.id), str(uuid4())), json=payload).status_code == 404
    office.user.role = UserRole.OPERATOR
    assert office.api.post(office.path, json=request(rows[2:])).status_code == 403
    assert not db.scalars(select(AuditLog)).all()
    assert all(r.agreed_day is None for r in rows)
    assert rows[2].due_date == date(2028, 1, 30)


@pytest.mark.parametrize("role", [role for role in UserRole if role != UserRole.COLLECTOR])
def test_bulk_reschedule_rejects_all_other_roles_without_writes(office, role):
    office.user.role = role
    office.client.assigned_manager_id = office.user.id
    office.db.commit()
    before = [(row.due_date, row.agreed_day, row.paid_amount) for row in office.rows]
    assert office.api.post(office.path, json=request(office.rows[2:])).status_code == 403
    office.db.expire_all()
    assert [(row.due_date, row.agreed_day, row.paid_amount) for row in office.rows] == before
    assert not office.db.scalars(select(AuditLog)).all()


def test_owner_keeps_existing_manual_editor(office):
    office.user.role = UserRole.OWNER
    response = office.api.patch(f"/{office.rows[3].id}", json={"due_date": "2028-03-10"})
    assert response.status_code == 200, response.text
    office.db.expire_all()
    assert office.rows[3].due_date == date(2028, 3, 10)
    assert office.rows[4].due_date == date(2028, 4, 30)
    assert all(row.agreed_day is None for row in office.rows)


def test_first_installment_and_deferral_require_explicit_confirmation(office):
    db, rows = office.db, office.rows
    first = rows[0]
    first.paid_amount, first.paid_date, first.status = 0, None, PaymentScheduleStatus.PENDING
    first.deferred_until, first.deferral_comment = date(2027, 12, 22), "Отложено"
    db.commit()
    payload = request(rows, include=True)
    assert office.api.post(office.path, json=payload).status_code == 422
    assert first.deferred_until == date(2027, 12, 22)
    payload["replace_deferrals"] = True
    assert office.api.post(office.path, json=payload).status_code == 200
    db.expire_all()
    assert first.deferred_until is None and first.due_date == date(2028, 1, 5)
    assert office.client.contract_date == office.plan.start_date == date(2027, 11, 12)
    assert db.scalar(select(AuditLog.old_value).where(AuditLog.field_name == "deferral_comment")) == "Отложено"
