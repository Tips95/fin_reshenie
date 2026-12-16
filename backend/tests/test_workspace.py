from datetime import datetime, timedelta, timezone
from pathlib import Path
from runpy import run_path
from types import SimpleNamespace

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, inspect, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.deps import get_current_active_user
from app.api.workspace import router
from app.core.database import get_db
from app.core.time import local_today
from app.models import (
    AuditLog, Base, CivilCase, Client, ClientQuestionnaire, CollectionEvent, DocumentCollection,
    InstallmentPlan, ManagerTask, Organization, Payment, PaymentSchedule, QuestionnaireCall,
    QuestionnaireComment, User,
)
from app.models.enums import (
    AuditAction, CollectionCallResult, EngagementStage, LeadCallOutcome, TaskType, UserRole,
)


@pytest.fixture()
def office():
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    app = FastAPI()
    app.include_router(router, prefix="/workspace")
    with Session(engine, expire_on_commit=False) as db, TestClient(app, base_url="http://test/workspace/") as http:
        org, other = Organization(name="A"), Organization(name="B")
        db.add_all([org, other])
        users = {
            role: User(organization=org, role=role, full_name=role.value, password_hash="unused")
            for role in UserRole
        }
        db.add_all(users.values())
        db.flush()
        manager = users[UserRole.MANAGER]
        other_manager = User(organization=org, role=UserRole.MANAGER, full_name="Other", password_hash="unused")
        db.add(other_manager)
        db.flush()
        now = datetime.now(timezone.utc)

        def client(name, **kwargs):
            return Client(full_name=f"Тест {name}", phone="+7 (000) 100-20-30", contract_date=local_today(),
                          engagement_stage=EngagementStage.BANKRUPTCY, **kwargs)

        mine = client("А", organization=org, assigned_manager_id=manager.id)
        foreign = client("Б", organization=other)
        hidden = client("В", organization=org, assigned_manager_id=other_manager.id)
        archived = client("Г", organization=org, assigned_manager_id=manager.id, archived_at=now)
        deleted = client("Д", organization=org, assigned_manager_id=manager.id, is_deleted=True)
        db.add_all([mine, foreign, hidden, archived, deleted])
        db.flush()
        lead = ClientQuestionnaire(organization=org, full_name="Тест Л", assigned_manager_id=manager.id,
                                   client_id=mine.id, appointment_at=local_today(), pool_intake=True)
        db.add_all([
            lead,
            ClientQuestionnaire(organization=org, full_name="Тест М", client_id=archived.id,
                                assigned_manager_id=manager.id, appointment_at=local_today()),
            ClientQuestionnaire(organization=org, full_name="Тест Н", archived_at=now, assigned_manager_id=manager.id),
            ClientQuestionnaire(organization=other, full_name="Тест О", pool_intake=True),
        ])
        db.commit()
        ctx = SimpleNamespace(db=db, http=http, users=users, user=manager, org=org, other=other,
                              mine=mine, foreign=foreign, hidden=hidden, archived=archived, lead=lead,
                              other_manager=other_manager, now=now)
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_current_active_user] = lambda: ctx.user
        yield ctx
    engine.dispose()


def test_search_and_contract_access(office):
    o = office

    def names(q):
        response = o.http.post("search", json={"q": q})
        assert response.status_code == 200
        return [row["full_name"] for row in response.json()]

    assert names("тест") == ["Тест А", "Тест Л"]
    assert names("8 000 1002030") == ["Тест А"]
    assert names("%%") == []
    assert o.http.post("search", json={"q": "   "}).status_code == 422
    path = f"clients/{o.mine.id}/contract-number"
    payload = {"contract_number": "  ЮР-001/А  "}
    assert o.http.put(path, json=payload).json() == {"contract_number": "ЮР-001/А"}
    assert names("юр-001/а") == ["Тест А"]
    assert o.db.scalar(select(AuditLog)).field_name == "contract_number"
    for client in (o.foreign, o.hidden, o.archived):
        assert o.http.put(f"clients/{client.id}/contract-number", json=payload).status_code in (403, 404, 409)
        assert o.http.get(f"clients/{client.id}/timeline").status_code in (403, 404, 409)
    o.user = o.users[UserRole.COLLECTOR]
    assert names("тест") == ["Тест А", "Тест В"]
    assert o.http.put(path, json=payload).status_code == 403
    o.user = o.users[UserRole.OPERATOR]
    assert names("тест") == ["Тест Л"]
    assert o.http.get(f"clients/{o.mine.id}/timeline").status_code == 403
    o.user = o.users[UserRole.OWNER]
    assert o.http.put(path, json={"contract_number": None}).status_code == 200
    assert names("ЮР-001") == []
    assert o.http.get("today").json() == []
    for role in (UserRole.AGENT, UserRole.INVESTOR):
        o.user = o.users[role]
        assert o.http.post("search", json={"q": "тест"}).status_code == 403


def test_timeline_and_personal_promises(office):
    o = office
    today = local_today()
    collector = o.users[UserRole.COLLECTOR]
    plan = InstallmentPlan(client_id=o.mine.id, total_amount=5000, total_months=1, start_date=today)
    schedule = PaymentSchedule(installment_plan=plan, month_number=1, planned_amount=5000,
                               due_date=today, deferred_until=today + timedelta(days=1),
                               promised_pay_date=today, promised_amount=500, promise_paid_baseline=0)
    o.db.add_all([plan, schedule])
    o.db.flush()
    o.lead.showed_at = o.now
    o.db.add_all([
        QuestionnaireCall(organization_id=o.org.id, questionnaire_id=o.lead.id,
                          outcome=LeadCallOutcome.ANSWERED, comment="Звонок"),
        QuestionnaireComment(organization_id=o.org.id, questionnaire_id=o.lead.id, body="Комментарий"),
        QuestionnaireComment(organization_id=o.other.id, questionnaire_id=o.lead.id, body="Чужой"),
        DocumentCollection(client_id=o.mine.id),
        Payment(client_id=o.mine.id, payment_date=today, amount=50, created_by=o.user.id),
        Payment(client_id=o.mine.id, payment_date=today, amount=99, created_by=o.user.id, is_deleted=True),
        CollectionEvent(client_id=o.mine.id, payment_schedule_id=schedule.id, author_id=collector.id,
                        result=CollectionCallResult.PROMISED, promised_pay_date=today),
        AuditLog(organization_id=o.org.id, entity_type="client", entity_id=o.mine.id,
                 action=AuditAction.UPDATE, changed_by=o.user.id, field_name="phone", old_value="Скрыто"),
    ])
    o.db.commit()
    path = f"clients/{o.mine.id}/timeline"
    response = o.http.get(path)
    assert response.status_code == 200
    assert "Чужой" not in response.text and "Скрыто" not in response.text
    events = response.json()["events"]
    assert [e["at"] for e in events] == sorted((e["at"] for e in events), reverse=True)
    assert {"call", "comment", "visit", "documents", "payment", "audit", "deferral"} <= {e["kind"] for e in events}
    assert len([e for e in events if e["kind"] == "payment"]) == 1
    o.user = collector
    timeline = o.http.get(path).json()
    assert not timeline["can_edit"]
    assert not any(e["kind"] in ("lead", "visit", "comment") for e in timeline["events"])
    assert len(o.http.get("today").json()) == 1
    schedule.paid_amount = 500
    o.db.commit()
    assert o.http.get("today").json() == []


def test_personal_work_and_executor_visibility(office):
    o = office
    for client, manager in ((o.mine, o.user), (o.mine, o.other_manager), (o.archived, o.user), (o.hidden, o.user)):
        o.db.add(ManagerTask(organization_id=o.org.id, client_id=client.id, task_type=TaskType.MANUAL,
                             title="Проверить", assigned_manager_id=manager.id))
    executor = o.users[UserRole.EXECUTOR]
    for manager in (executor, o.other_manager):
        o.db.add(CivilCase(organization_id=o.org.id, assigned_executor_id=manager.id, full_name="Тест Дело",
                           subject="Пример", appeal_date=local_today()))
    o.db.commit()
    assert [item["action"] for item in o.http.get("today").json()] == ["Визит", "Проверить"]
    o.org.feature_tasks = False
    o.db.commit()
    assert len(o.http.get("today").json()) == 1
    o.user = executor
    matches = o.http.post("search", json={"q": "Тест"}).json()
    assert len(matches) == 1 and matches[0]["kind"] == "civil-cases"
    assert [row["href"] for row in o.http.get("today").json()] == [matches[0]["href"]]


def test_draft_isolation_restore_clear_and_stale_saves(office):
    o = office
    path = f"drafts/{o.user.id}/questionnaires/"
    payload = {"data": {"phone": "+7", "notes": "Черновик", "debts": [{"debt_amount": ""}]}}
    assert o.http.get(path + "new").json() is None
    saved = o.http.put(path + "new", json=payload)
    assert saved.status_code == 200
    assert o.http.get(path + "new").json()["data"] == payload["data"]
    assert o.http.put(path + "new", json=payload).status_code == 409
    assert o.http.get(path + str(o.lead.id)).json() is None
    assert o.http.put(path + str(o.lead.id), json=payload).status_code == 200
    o.user = o.other_manager
    assert o.http.get(path + "new").status_code == 403
    assert o.http.get(f"drafts/{o.user.id}/questionnaires/new").json() is None
    assert o.http.get(f"drafts/{o.user.id}/questionnaires/{o.lead.id}").status_code == 404
    o.user = o.users[UserRole.MANAGER]
    old = saved.json()["version"]
    updated = o.http.put(path + "new", json={"version": old, "data": {"notes": "Другая вкладка"}})
    assert o.http.delete(path + "new", params={"version": old}).status_code == 409
    assert o.http.delete(path + "new", params={"version": updated.json()["version"]}).status_code == 204
    assert o.http.get(path + "new").json() is None
    assert o.http.put(path + "new", json={"data": {"client_id": str(o.mine.id)}}).status_code == 422


def test_workspace_migration_roundtrip():
    script = Path(__file__).parents[1] / "alembic" / "versions" / "z8a9b0c1d29_workspace.py"
    migration = run_path(str(script))
    assert migration["down_revision"] == "y7z8a9b0c28"
    engine = create_engine("sqlite://")
    with engine.begin() as connection, Operations.context(MigrationContext.configure(connection)):
        migration["upgrade"]()
        assert set(inspect(connection).get_table_names()) == {"workspace_drafts", "client_contract_numbers"}
        migration["downgrade"]()
        assert not inspect(connection).get_table_names()
    engine.dispose()
