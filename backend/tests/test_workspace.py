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
    AuditLog, Base, CivilCase, Client, ClientQuestionnaire, CollectionEvent,
    InstallmentPlan, ManagerTask, Organization, PaymentSchedule, User,
)
from app.models.enums import (
    CollectionCallResult, EngagementStage, TaskType, UserRole,
)


@pytest.fixture()
def office():
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    app = FastAPI()
    from app.api.clients import router as clients
    app.include_router(clients, prefix="/clients")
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
        assert o.http.get(f"clients/{client.id}/contract-number").status_code in (403, 404, 409)
    o.user = o.users[UserRole.COLLECTOR]
    assert names("тест") == ["Тест А", "Тест В"]
    assert o.http.put(path, json=payload).status_code == 403
    o.user = o.users[UserRole.OPERATOR]
    assert names("тест") == ["Тест Л"]
    o.user = o.users[UserRole.OWNER]
    assert o.http.put(path, json={"contract_number": None}).status_code == 200
    assert names("ЮР-001") == []
    assert o.http.get("today").json() == []
    for role in (UserRole.AGENT, UserRole.INVESTOR):
        o.user = o.users[role]
        assert o.http.post("search", json={"q": "тест"}).status_code == 403


def test_personal_promises(office):
    o = office
    today = local_today()
    collector = o.users[UserRole.COLLECTOR]
    plan = InstallmentPlan(client_id=o.mine.id, total_amount=5000, total_months=1, start_date=today)
    schedule = PaymentSchedule(installment_plan=plan, month_number=1, planned_amount=5000,
                               due_date=today, deferred_until=today + timedelta(days=1),
                               promised_pay_date=today, promised_amount=500, promise_paid_baseline=0)
    o.db.add_all([plan, schedule])
    o.db.flush()
    o.db.add(CollectionEvent(
        client_id=o.mine.id, payment_schedule_id=schedule.id, author_id=collector.id,
        result=CollectionCallResult.PROMISED, promised_pay_date=today,
    ))
    o.db.commit()
    o.user = collector
    assert len(o.http.get("today").json()) == 1
    schedule.paid_amount = 500
    o.db.commit()
    assert o.http.get("today").json() == []


def test_reminders_are_personal_and_do_not_repeat(office):
    from app.services.notifications import list_notifications, mark_read
    from app.services.work_reminders import sync_work_reminders
    from app.models.enums import TaskStatus
    from app.api.notifications import get_unread_count

    o = office
    manager = o.user
    today = local_today()
    task = ManagerTask(organization_id=o.org.id, client_id=o.mine.id, task_type=TaskType.MANUAL,
                       title="Встреча", assigned_manager_id=manager.id, due_date=today)
    lead = ClientQuestionnaire(organization=o.org, full_name="Звонок", assigned_manager_id=manager.id,
                               next_call_at=today, next_call_time="00:00")
    o.db.add_all([task, lead])
    o.db.commit()

    def unread(person):
        sync_work_reminders(o.db, person)
        return [row for row in list_notifications(o.db, person).items if not row.read_at]

    assert {row.kind for row in unread(manager)} == {"work_task", "due_call"}
    assert len(unread(manager)) == 2
    preview = get_unread_count(current_user=manager, db=o.db, preview=True)
    assert preview.count == 2
    assert preview.latest.kind in {"work_task", "due_call"}
    assert not unread(o.other_manager)
    mark_read(o.db, manager, None)
    assert not unread(manager)
    lead.next_call_at = today - timedelta(days=1)
    lead.followup_requested_at = datetime.now(timezone.utc)
    o.db.commit()
    operator = o.users[UserRole.OPERATOR]
    assert not unread(manager)
    assert unread(operator)[0].link == f"/questionnaires?followup={lead.id}"
    lead.next_call_at = today + timedelta(days=1)
    task.status = TaskStatus.DONE
    o.db.commit()
    assert not unread(operator)
    lead.next_call_at = None
    lead.appointment_at = today - timedelta(days=1)
    o.db.commit()
    assert [row.kind for row in unread(operator)] == ["missed_visit"]
    lead.showed_at = datetime.now(timezone.utc)
    o.db.commit()
    assert not unread(operator)


def test_document_and_civil_reminders(office):
    from app.services.notifications import list_notifications
    from app.services.work_reminders import sync_work_reminders

    o = office
    staff = o.users[UserRole.CALL_CENTER]
    executor = o.users[UserRole.EXECUTOR]
    o.mine.folder_status = "problem"
    o.mine.folder_note = "Справка"
    case = CivilCase(organization_id=o.org.id, assigned_executor_id=executor.id, full_name="Клиент",
                     subject="Дело", appeal_date=local_today())
    o.db.add(case)
    o.db.commit()
    for person, link in ((staff, f"/clients/{o.mine.id}"), (executor, f"/civil-cases/{case.id}")):
        sync_work_reminders(o.db, person)
        assert [row.link for row in list_notifications(o.db, person).items] == [link]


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


def test_folder_groups_and_permissions(office):
    from app.services.client_list import CollectionViewFilter, query_clients
    from app.services.document_collection import create_document_collection

    o = office
    create_document_collection(o.db, o.mine.id)
    o.db.commit()
    url = f"http://test/clients/{o.mine.id}/folder"
    data = {"status": "problem", "note": "Ждём справку", "check_on": str(local_today())}
    assert o.http.patch(url, json=data).status_code == 403
    o.user = o.users[UserRole.CALL_CENTER]

    def group(view):
        return query_clients(o.db, o.user, collection_view=CollectionViewFilter(view))

    assert o.mine in group("review")
    assert o.http.patch(f"http://test/clients/{o.foreign.id}/folder", json=data).status_code == 404
    assert o.http.patch(url, json={"status": "problem", "note": "  "}).status_code == 422
    response = o.http.patch(url, json=data)
    assert response.status_code == 200 and response.json()["folder_note"] == data["note"]
    assert o.mine in group("problem") and o.mine not in group("review")
    assert o.http.get("today").json()[0]["due"] == str(local_today())
    assert o.http.patch(url, json={"status": "handed"}).status_code == 200
    assert o.mine in group("handed") and o.mine not in group("problem")
    assert o.mine.folder_check_on is None
    assert o.http.patch(url, json={"status": "collecting"}).status_code == 200
    assert o.mine in group("active") and o.mine not in group("handed")
    assert o.mine.engagement_stage == EngagementStage.BANKRUPTCY


def test_payment_stages_and_rollback(office):
    from app.models.enums import MandatoryPaymentStatus, ProcedureStage
    from app.services.client_list import query_clients
    from app.services.funnel import get_funnel_overview
    from app.services.mandatory_payments import create_default_mandatory_payments
    from app.services.procedure import stages_by_client

    o = office
    deposit, management, _ = create_default_mandatory_payments(o.mine.id)
    deposit.planned_amount = 25000
    management.planned_amount = 15000
    o.db.add_all([deposit, management])
    deposit.status = MandatoryPaymentStatus.PARTIAL
    deposit.paid_amount = 10

    def check(stage):
        o.db.commit()
        assert stages_by_client(o.db, [o.mine.id])[o.mine.id] == stage
        assert o.mine in query_clients(o.db, o.user, procedure_stage=stage)
        assert any(row.stage == stage and row.count for row in get_funnel_overview(o.db, o.user).stages)

    check(ProcedureStage.CONTRACT_SIGNED)
    deposit.status = MandatoryPaymentStatus.PAID
    deposit.paid_amount = deposit.planned_amount
    check(ProcedureStage.DEPOSIT)
    management.status = MandatoryPaymentStatus.PAID
    management.paid_amount = management.planned_amount
    check(ProcedureStage.FINANCIAL_MANAGEMENT)
    management.status = MandatoryPaymentStatus.PENDING
    management.paid_amount = 0
    check(ProcedureStage.DEPOSIT)
    deposit.status = MandatoryPaymentStatus.PENDING
    deposit.paid_amount = 0
    check(ProcedureStage.CONTRACT_SIGNED)


def test_folder_migration_preserves_existing_clients():
    script = Path(__file__).parents[1] / "alembic" / "versions" / "b0c1d2e3f31_document_folders.py"
    migration = run_path(str(script))
    engine = create_engine("sqlite://")
    with engine.begin() as connection, Operations.context(MigrationContext.configure(connection)):
        connection.exec_driver_sql("CREATE TABLE clients (id INTEGER PRIMARY KEY)")
        connection.exec_driver_sql("INSERT INTO clients VALUES (1)")
        migration["upgrade"]()
        assert connection.exec_driver_sql("SELECT id, folder_status FROM clients").one() == (1, None)
        migration["downgrade"]()
        assert connection.exec_driver_sql("SELECT * FROM clients").one() == (1,)
    engine.dispose()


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


def test_timed_lead_reminder_midnight_reassignment_and_cancel(office, monkeypatch):
    from app.core.time import LOCAL_TZ
    from app.models.notification import Notification
    from app.models.push_subscription import PushDelivery, PushSubscription
    from app.schemas.questionnaire import QuestionnaireCreate, QuestionnaireAppointmentRequest
    from app.services import appointment_reminders as reminders
    from app.services.questionnaires import create_questionnaire, set_questionnaire_appointment, to_questionnaire_response

    o = office
    day = local_today() + timedelta(days=2)
    start = datetime.combine(day, datetime.min.time(), LOCAL_TZ) + timedelta(minutes=20)
    clock = start - timedelta(minutes=61)
    monkeypatch.setattr(reminders, "local_now", lambda: clock)
    o.db.add(PushSubscription(user_id=o.user.id, endpoint="https://example.test", p256dh="x",
                              auth="x", created_at=clock))
    item = create_questionnaire(o.db, o.user, QuestionnaireCreate(
        full_name="Ирина", phone="+79999991122", notes="Вопрос", appointment_at=day,
        appointment_time="00:20", appointment_kind="civil"))
    assert to_questionnaire_response(item).appointment_time == "00:20"
    assert item.assigned_manager_id == o.user.id
    events = select(Notification).where(Notification.kind == reminders.KIND, Notification.read_at.is_(None))
    reminders.sync_appointments(o.db)
    assert not o.db.scalar(events)
    clock += timedelta(minutes=1)
    reminders.sync_appointments(o.db)
    reminders.sync_appointments(o.db, o.user.id)
    assert o.db.scalars(events).one().recipient_id == o.user.id
    job = o.db.scalars(select(PushDelivery)).one()
    assert reminders.current_push_link(o.db, job) == f"/questionnaires/{item.id}"
    # Чтение не создаёт дублей, отмена и новая запись на то же время повторяют напоминание.
    o.db.scalars(events).one().read_at = clock
    o.db.commit()
    reminders.sync_appointments(o.db)
    assert not o.db.scalar(events)
    set_questionnaire_appointment(o.db, o.user, item.id, QuestionnaireAppointmentRequest())
    reminders.sync_appointments(o.db)
    assert job.state == "cancelled" and job.next_attempt_at is None
    set_questionnaire_appointment(o.db, o.user, item.id, QuestionnaireAppointmentRequest(
        appointment_at=day, appointment_time="00:20", appointment_note="Новая запись"))
    reminders.sync_appointments(o.db)
    reminders.sync_appointments(o.db)
    assert "Новая запись" in o.db.scalars(events).one().body
    assert len(o.db.scalars(select(PushDelivery)).all()) == 2
    job = o.db.scalars(select(PushDelivery).where(PushDelivery.state == "queued")).one()
    set_questionnaire_appointment(o.db, o.user, item.id, QuestionnaireAppointmentRequest(
        appointment_at=day, appointment_time="00:25"))
    assert not reminders.current_push_link(o.db, job)
    reminders.sync_appointments(o.db)
    assert not o.db.scalar(events)
    item.assigned_manager_id = o.other_manager.id
    o.db.commit()
    clock += timedelta(minutes=5)
    reminders.sync_appointments(o.db)
    assert o.db.scalars(events).one().recipient_id == o.other_manager.id
    set_questionnaire_appointment(o.db, o.other_manager, item.id, QuestionnaireAppointmentRequest())
    reminders.sync_appointments(o.db)
    assert not o.db.scalar(events)


def test_timed_civil_case_reminder(office, monkeypatch):
    from app.core.time import LOCAL_TZ
    from app.models.notification import Notification
    from app.services import appointment_reminders as reminders
    from app.services.notifications import list_today_appointments, today_appointment_count
    from app.schemas.civil_case import CivilCaseUpdate
    from app.services.civil_cases import update_civil_case, to_civil_case_response

    o = office
    day = local_today() + timedelta(days=1)
    now = datetime.combine(day, datetime.min.time(), LOCAL_TZ) + timedelta(hours=10)
    monkeypatch.setattr(reminders, "local_now", lambda: now)
    monkeypatch.setattr("app.services.notifications.local_today", lambda: day)
    case = CivilCase(organization_id=o.org.id, concluding_manager_id=o.user.id, appeal_date=day,
                     full_name="Иван Петров", subject="Спор", phone="+79999991111")
    o.db.add(case)
    o.db.commit()
    case = update_civil_case(o.db, o.user, case.id, CivilCaseUpdate(
        appointment_at=day, appointment_time="10:30", appointment_note="Документы"))
    assert to_civil_case_response(case).appointment_time == "10:30"
    assert today_appointment_count(o.db, o.user) == 1
    assert list_today_appointments(o.db, o.user)[0].link == f"/civil-cases/{case.id}"
    assert not list_today_appointments(o.db, o.other_manager)
    reminders.sync_appointments(o.db)
    notice = o.db.scalars(select(Notification).where(Notification.kind == reminders.KIND)).one()
    assert notice.recipient_id == o.user.id
    assert notice.link == f"/civil-cases/{case.id}"
    now += timedelta(minutes=30)
    reminders.sync_appointments(o.db)
    assert notice.read_at
