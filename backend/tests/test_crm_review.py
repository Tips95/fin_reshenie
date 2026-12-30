"""Cross-screen checks on an isolated company, including retried mutations."""
from datetime import date, timedelta
from decimal import Decimal
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api import audit_logs, civil_cases, dashboard, finance_plan, operating_expenses
from app.api.deps import get_current_active_user
from app.core.database import get_db
from app.core.time import local_today
from app.models import AuditLog, Base, CivilCase, ClientQuestionnaire, OneTimeExpense, Organization, User
from app.models.enums import AuditAction, LeadStatus, UserRole

START = date(2026, 1, 1)
MONTH = "2026-01"
DAY = "2026-01-12"
EXP = "/operating-expenses"
PLAN = "/finance-plan"
PERIOD = {"month": MONTH}


@pytest.fixture()
def office():
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as db:
        owner = User(organization=Organization(name="Тест"), full_name="Руководитель",
                     role=UserRole.OWNER, password_hash="unused")
        db.add(owner)
        db.commit()

        def session():
            with Session(engine, autoflush=False) as conn:
                yield conn

        app = FastAPI()
        for path, module in [(EXP, operating_expenses), (PLAN, finance_plan), ("/dashboard", dashboard),
                             ("/civil-cases", civil_cases), ("/audit-logs", audit_logs)]:
            app.include_router(module.router, prefix=path)
        app.dependency_overrides[get_db] = session
        app.dependency_overrides[get_current_active_user] = lambda: owner
        with TestClient(app) as api:
            yield db, owner, api
    engine.dispose()


def article(api, category="rent"):
    result = api.post(EXP, params={"period_month": MONTH}, json={
        "name": category, "category": category, "amount": "10000",
    })
    assert result.status_code == 201
    return result.json()["id"]


def test_overpayment_does_not_cover_another_article(office):
    _, _, api = office
    rent, _ = article(api), article(api, "utilities")
    assert api.post(f"{EXP}/{rent}/payments", json={
        "amount": 15000, "period_month": START.isoformat(), "payment_date": DAY,
    }).status_code == 201
    summary = api.get("/dashboard/summary", params=PERIOD).json()
    plan = api.get(PLAN, params=PERIOD).json()["period"]
    assert Decimal(summary["expenses_remaining_this_month"]) == Decimal(plan["fixed_pending"]) == 10000
    assert Decimal(summary["expenses_paid_this_month"]) == 15000


def test_group_and_salary_correction(office):
    _, _, api = office
    bad = {"name": "Аренда", "category": "salary", "expense_group": "production", "amount": 100}
    assert api.post(EXP, json=bad).status_code == 422
    salary = article(api, "salary")
    assert api.patch(f"{EXP}/{salary}", json={"expense_group": "production"}).status_code == 422
    assert api.put(f"{PLAN}/salaries/{salary}", json={
        **PERIOD, "employee_id": str(office[1].id), "previous_employee_id": None,
    }).status_code == 204
    payment = api.post(f"{EXP}/{salary}/payments", json={
        "amount": 6000, "period_month": START.isoformat(), "payment_date": DAY,
    }).json()
    edit = EXP + "/payments/" + payment["id"]
    assert api.patch(edit, json={"amount": 9000}).status_code == 200
    assert api.patch(edit, json={"amount": 11000}).status_code == 409
    assert api.patch(edit, json={"amount": 11000, "confirm_overpayment": True}).status_code == 200


def test_one_time_retry_and_intentional_repeat(office):
    db, _, api = office
    data = {"name": "Курьер", "amount": "1250.50", "period_month": START.isoformat(),
            "expense_date": DAY, "operation_id": str(uuid4())}
    path = EXP + "/one-time"
    first = api.post(path, json=data).json()["id"]
    assert api.post(path, json=data).json()["id"] == first
    assert api.post(path, json={**data, "amount": "520"}).status_code == 409
    assert api.post(path, json={**data, "operation_id": str(uuid4())}).json()["id"] != first
    assert api.patch(f"{path}/{first}", json={"name": "Доставка", "amount": "820"}).status_code == 200
    assert api.post(path, json=data).status_code == 409
    assert api.delete(f"{path}/{first}").status_code == 204
    assert api.post(path, json=data).status_code == 409
    assert db.scalar(select(func.count()).select_from(OneTimeExpense)) == 1


def test_civil_retry_after_delete_and_grouped_journal(office):
    db, owner, api = office
    case = CivilCase(organization_id=owner.organization_id, full_name="Дело", appeal_date=START,
                     price=30000, subject="Спор", concluding_manager_id=owner.id)
    db.add(case)
    db.commit()
    url = f"/civil-cases/{case.id}/payments"
    data = {"payment_date": DAY, "amount": "7100.25", "operation_id": str(uuid4())}
    payment = api.post(url, json=data).json()["payments"][0]
    assert len(api.post(url, json=data).json()["payments"]) == 1
    assert api.delete(url + "/" + payment["id"]).status_code == 200
    assert api.post(url, json=data).status_code == 409
    assert Decimal(api.get("/dashboard/summary", params=PERIOD).json()["cash_in_this_month"]) == 0
    assert db.scalar(select(func.count()).select_from(AuditLog)) == 4
    events = api.get("/audit-logs/events").json()
    assert events["total"] == 2
    assert all(len(e["details"]) == 1 for e in events["items"])
    assert api.post(url, json={**data, "operation_id": str(uuid4())}).status_code == 200


def test_journal_full_search_and_scope(office):
    db, user, api = office
    db.add_all(AuditLog(organization_id=user.organization_id, changed_by=user.id, entity_type="user",
                        entity_id=user.id, action=AuditAction.UPDATE, field_name="name",
                        new_value=f"Значение-{i:03d}") for i in range(125))
    db.commit()
    assert api.get("/audit-logs/events", params={"q": "значение-000"}).json()["total"] == 1
    assert len(api.get("/audit-logs/events", params={"page": 2, "page_size": 20}).json()["items"]) == 20
    user.role = UserRole.MANAGER
    assert api.get("/audit-logs/events").status_code == 403
    assert api.get("/audit-logs").json() == []


def test_missed_second_visit_included(office):
    db, owner, api = office
    for reason in ("Вторая неявка", "Отказ"):
        db.add(ClientQuestionnaire(organization_id=owner.organization_id, created_by_id=owner.id,
                                   lead_status=LeadStatus.UNQUALIFIED, unqualified_reason=reason,
                                   appointment_at=local_today() - timedelta(days=2)))
    db.commit()
    assert api.get("/dashboard/overview", params=PERIOD).json()["missed"] == 1


def test_history_contains_only_issued_salaries_supplements_and_shares(office):
    db, owner, api = office
    salary = article(api, "salary")
    rent = article(api)
    for item in (salary, rent):
        assert api.post(f"{EXP}/{item}/payments", json={
            "amount": 10000, "period_month": START.isoformat(), "payment_date": DAY,
        }).status_code == 201
    assert api.put(f"{PLAN}/salaries/{salary}", json={
        **PERIOD, "employee_id": str(owner.id), "previous_employee_id": None,
    }).status_code == 204
    assert api.post(PLAN + "/entries", json={
        **PERIOD, "employee_id": str(owner.id), "label": "Премия", "amount": "3000",
    }).status_code == 204
    case = CivilCase(organization_id=owner.organization_id, full_name="Дело", appeal_date=START,
                     price=10000, subject="Спор", concluding_manager_id=owner.id, assigned_executor_id=owner.id)
    db.add(case)
    db.commit()
    sheet = api.get(PLAN + "/payouts", params=PERIOD).json()
    employee = sheet["employees"][0]
    assert api.post(PLAN + "/payouts/confirm", json={
        **PERIOD, "employee_id": employee["id"], "revision": employee["revision"], "amount": employee["outstanding"],
    }).status_code == 204
    rows = api.get(PLAN + "/payouts/history", params=PERIOD).json()
    assert {row["source"] for row in rows} == {"salary", "manual", "civil"}
    assert sum(Decimal(row["amount"]) for row in rows) == 17000
    assert all(row["author"] == owner.full_name and row["date"] for row in rows)
    assert not api.get(PLAN + "/payouts/history?month=2026-02").json()
    owner.role = UserRole.OPERATOR
    assert api.get(PLAN + "/payouts/history", params=PERIOD).status_code == 403
