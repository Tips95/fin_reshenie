from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from threading import Barrier
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app.api.router import api_router
from app.core.database import get_db
from app.core.security import create_access_token
from app.models import Base, Client, ClientContractNumber, ClientMandatoryPayment, Organization, User
from app.models.enums import (
    ClientStatus, EngagementStage, MandatoryPaymentStatus, MandatoryPaymentType, ProcedureStage, UserRole,
)


@pytest.fixture
def office(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'office.db').as_posix()}")
    Base.metadata.create_all(engine)
    app = FastAPI()
    app.include_router(api_router)

    def session():
        with Session(engine, autoflush=False) as db:
            yield db

    app.dependency_overrides[get_db] = session
    with Session(engine) as db, TestClient(app) as http:
        org, other = Organization(name="Компания"), Organization(name="Другая")

        def person(name, role, company=org):
            user = User(organization=company, role=role, full_name=name, password_hash="unused")
            db.add(user)
            db.flush()
            token = create_access_token(subject=user.id, organization_id=company.id, role=role.value)
            return {"Authorization": f"Bearer {token}"}

        o = SimpleNamespace(
            http=http, engine=engine, owner=person("Руководитель", UserRole.OWNER),
            executor=person("Исполнитель", UserRole.BANKRUPTCY_EXECUTOR),
            civil=person("Гражданские дела", UserRole.EXECUTOR),
            manager=person("Менеджер", UserRole.MANAGER),
            second_manager=person("Иванова", UserRole.MANAGER),
            foreign_owner=person("Сторонний руководитель", UserRole.OWNER, other),
            staff=person("Сбор один", UserRole.CALL_CENTER),
            colleague=person("Сбор два", UserRole.CALL_CENTER),
            outsider=person("Другая компания", UserRole.CALL_CENTER, other),
        )

        def case(name, company=org, paid=True, **kwargs):
            client = Client(organization=company, full_name=name, phone="+70000000000",
                            contract_date=date(2026, 8, 1), engagement_stage=EngagementStage.BANKRUPTCY, **kwargs)
            deposit = ClientMandatoryPayment(client=client, payment_type=MandatoryPaymentType.DEPOSIT,
                                             planned_amount=100, paid_amount=100 if paid else 0,
                                             status=MandatoryPaymentStatus.PAID if paid else MandatoryPaymentStatus.PENDING)
            db.add(deposit)
            db.flush()
            return client.id, deposit.id

        o.client, deposit = case("Романова Мария", paid=False)
        o.paid, _ = case("Клиент с депозитом")
        db.add(ClientContractNumber(client_id=o.paid, number="ЮР-001"))
        o.foreign, _ = case("Другая организация", other)
        case("Архив", archived_at=datetime.now(timezone.utc))
        case("Удалён", is_deleted=True)
        case("Закрыт", procedure_stage=ProcedureStage.COMPLETED)
        case("Отменён", status=ClientStatus.CANCELLED)
        db.commit()
        o.payment = f"/clients/{o.client}/mandatory-payments/{deposit}"
        o.requests = f"/bankruptcy/clients/{o.paid}/requests"
        yield o
    engine.dispose()


@pytest.fixture
def recognition(office):
    o = office
    o.manager_id = o.http.get("/auth/me", headers=o.manager).json()["id"]
    o.card = f"/clients/{o.paid}"
    o.mark = f"/bankruptcy/clients/{o.paid}/recognize"
    with Session(o.engine) as db:
        client = db.get(Client, o.paid)
        client.assigned_manager_id = UUID(o.manager_id)
        client.folder_status = "collecting"
        client.folder_check_on = date(2026, 8, 1)
        payment = ClientMandatoryPayment(
            client=client, payment_type=MandatoryPaymentType.FINANCIAL_MANAGEMENT,
            planned_amount=100, paid_amount=0, status=MandatoryPaymentStatus.PENDING,
        )
        db.add(payment)
        db.flush()
        o.payment_id = payment.id
        o.management = f"{o.card}/mandatory-payments/{payment.id}"
        db.commit()
    return o


def notices(o, recipient=None):
    result = o.http.get("/notifications", headers=recipient or o.manager)
    assert result.status_code == 200, result.text
    return [item for item in result.json()["items"] if item["kind"] == "bankruptcy_recognized"]


def pay_management(o, amount=100):
    result = o.http.post(o.management + "/record", headers=o.owner,
                         json={"amount": amount, "payment_date": "2026-09-11"})
    assert result.status_code == 200, result.text
    return result.json()["payment_records"][0]["id"]


def test_existing_cases_show_progress_without_notifications(recognition):
    o = recognition
    with Session(o.engine) as db:
        payment = db.get(ClientMandatoryPayment, o.payment_id)
        payment.paid_amount = 100
        payment.status = MandatoryPaymentStatus.PAID
        db.commit()
    card = o.http.get(o.card, headers=o.owner).json()
    assert card["folder_status"] == "handed" and card["folder_with_executors"]
    assert card["folder_check_on"] is None
    assert card["procedure_stage"] == "financial_management"
    for view, expected in (("handed", True), ("active", False), ("review", False)):
        rows = o.http.get(f"/clients?collection_view={view}", headers=o.staff).json()["items"]
        assert any(row["id"] == str(o.paid) for row in rows) == expected
    listing = o.http.get("/bankruptcy/clients?recognized=true", headers=o.executor).json()
    assert listing["total"] == 1 and listing["items"][0]["recognized"]
    assert not listing["items"][0]["manager_notice_pending"]
    assert o.http.post(o.mark, headers=o.executor).json()["changed"] is False
    for manager in (None, o.manager_id):
        assert o.http.patch(o.card, headers=o.owner, json={"assigned_manager_id": manager}).status_code == 200
    assert not notices(o)
    assert not pending_contacts(o)
    assert report(o)["total"] == 0


CONTACTS = "/bankruptcy/contacts"


def pending_contacts(o, who=None):
    result = o.http.get(CONTACTS + "/pending", headers=who or o.manager)
    assert result.status_code == 200, result.text
    return result.json()


def report(o, **params):
    result = o.http.get(CONTACTS + "/report", headers=o.owner, params=params)
    assert result.status_code == 200, result.text
    return result.json()


def confirm_url(task):
    return f"{CONTACTS}/{task['contact_id']}/confirm"


def test_reading_does_not_confirm_contact_and_only_assignee_can_confirm(recognition):
    o = recognition
    assert o.http.post(o.mark, headers=o.executor).status_code == 200
    task, = pending_contacts(o)
    assert task["client_id"] == str(o.paid) and task["phone"] == "+70000000000"
    assert task["created_at"].endswith("Z") and task["contract_number"] == "ЮР-001"
    assert o.http.post("/notifications/read", headers=o.manager, json={}).status_code == 200
    assert pending_contacts(o) == [task]
    for who in (o.owner, o.second_manager, o.foreign_owner):
        assert not pending_contacts(o, who)
        assert o.http.post(confirm_url(task), headers=who).status_code == 404
    for who in (o.executor, o.staff, o.civil):
        assert o.http.get(CONTACTS + "/pending", headers=who).status_code == 403
        assert o.http.post(confirm_url(task), headers=who).status_code == 403
    for who in (o.manager, o.staff, o.executor):
        assert o.http.get(CONTACTS + "/report", headers=who).status_code == 403
    assert o.http.get(CONTACTS + "/report", headers=o.foreign_owner).json()["total"] == 0
    pending = report(o, status="pending", q="менеджер")
    assert pending["pending"] == pending["total"] == 1
    assert pending["items"][0]["manager_active"] and pending["items"][0]["client_notified_at"] is None
    for _ in range(2):
        assert o.http.post(confirm_url(task), headers=o.manager).status_code == 204
    assert not pending_contacts(o)
    assert report(o, status="pending")["total"] == 0
    done = report(o, status="confirmed", q="юр-001")
    assert done["confirmed"] == done["total"] == 1
    row, = done["items"]
    assert row["client_notified_at"].endswith("Z") and row["manager_name"] == "Менеджер"
    pay_management(o)
    assert not pending_contacts(o) and report(o)["items"] == [row]
    audit = o.http.get(f"/audit-logs?client_id={o.paid}", headers=o.owner).json()
    assert [r["changed_by_name"] for r in audit if r["field_name"] == "bankruptcy_client_notified"] == ["Менеджер"]


def test_open_contact_follows_assignment_but_completed_contact_keeps_author(recognition):
    o = recognition
    pay_management(o)
    first, = pending_contacts(o)
    assert o.http.patch(o.card, headers=o.owner, json={"assigned_manager_id": None}).status_code == 200
    assert not pending_contacts(o) and not notices(o)
    assert report(o, status="unassigned")["total"] == 1
    second_id = o.http.get("/auth/me", headers=o.second_manager).json()["id"]
    assert o.http.patch(o.card, headers=o.owner, json={"assigned_manager_id": second_id}).status_code == 200
    second, = pending_contacts(o, o.second_manager)
    assert second["contact_id"] != first["contact_id"]
    assert o.http.post(confirm_url(first), headers=o.manager).status_code == 404
    assert o.http.post(confirm_url(second), headers=o.second_manager).status_code == 204
    assert notices(o, o.second_manager)[0]["read_at"]
    assert o.http.patch(o.card, headers=o.owner, json={"assigned_manager_id": o.manager_id}).status_code == 200
    assert not pending_contacts(o)
    assert report(o, q="иванова")["items"][0]["manager_name"] == "Иванова"
    assert report(o, q="менеджер")["total"] == 0


def test_contact_failed_payment_correction_and_replacement(recognition):
    o = recognition
    record = pay_management(o)
    old, = pending_contacts(o)
    assert o.http.delete(o.management + "/records/" + record, headers=o.owner).status_code == 200
    assert not pending_contacts(o) and report(o)["total"] == 0
    assert o.http.post(o.mark, headers=o.executor).status_code == 200
    assert o.http.post(confirm_url(old), headers=o.manager).status_code == 404
    assert pending_contacts(o)[0]["contact_id"] != old["contact_id"]


def test_closing_case_does_not_confirm_or_hide_outstanding_contact(recognition):
    o = recognition
    assert o.http.post(o.mark, headers=o.executor).status_code == 200
    task, = pending_contacts(o)
    assert o.http.patch(o.card, headers=o.owner, json={"procedure_stage": "completed"}).status_code == 200
    assert pending_contacts(o) == [task] and report(o)["pending"] == 1
    assert o.http.post(confirm_url(task), headers=o.manager).status_code == 204
    assert not pending_contacts(o) and report(o)["confirmed"] == 1


def test_two_contacts_and_simultaneous_confirmation(recognition):
    o = recognition
    assert o.http.post(o.mark, headers=o.executor).status_code == 200
    other = {"assigned_manager_id": o.manager_id, "procedure_stage": "financial_management"}
    assert o.http.patch(f"/clients/{o.client}", headers=o.owner, json=other).status_code == 200
    first, second = pending_contacts(o)
    assert first["client_id"] == str(o.paid)
    ready = Barrier(2, timeout=10)

    def confirm(_):
        ready.wait()
        return o.http.post(confirm_url(first), headers=o.manager).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert list(pool.map(confirm, [1, 2])) == [204, 204]
    assert pending_contacts(o) == [second]
    assert report(o, limit=1)["items"][0]["client_id"] == str(o.client)
    assert report(o, limit=1, offset=1)["items"][0]["client_id"] == str(o.paid)
    assert report(o)["pending"] == report(o)["confirmed"] == 1
    audit = o.http.get("/audit-logs?entity_type=bankruptcy", headers=o.owner).json()
    assert sum(r["field_name"] == "bankruptcy_client_notified" for r in audit) == 1


def test_paid_folder_preserves_problem_and_followup(recognition):
    o = recognition
    data = {"status": "problem", "note": "Справка", "check_on": "2026-09-10"}
    result = o.http.patch(o.card + "/folder", headers=o.staff, json=data)
    assert result.status_code == 200 and result.json()["folder_with_executors"]
    assert result.json()["folder_status"] == "problem" and result.json()["folder_check_on"] == data["check_on"]
    assert o.http.patch(o.card + "/folder", headers=o.staff, json={"status": "collecting"}).status_code == 409
    assert o.http.get("/clients?collection_view=problem", headers=o.staff).json()["items"][0]["id"] == str(o.paid)


def test_executor_marks_recognition_before_payment(recognition):
    o = recognition
    for who in (o.owner, o.staff, o.manager, o.civil):
        assert o.http.post(o.mark, headers=who).status_code == 403
    for client_id in (o.client, o.foreign):
        assert o.http.post(f"/bankruptcy/clients/{client_id}/recognize", headers=o.executor).status_code == 404
    assert o.http.get("/bankruptcy/clients?recognized=false", headers=o.executor).json()["total"] == 1
    assert o.http.post(o.mark, headers=o.executor).json() == {"changed": True, "manager_notified": True}
    assert o.http.post(o.mark, headers=o.executor).json()["changed"] is False
    assert o.http.get("/bankruptcy/clients?recognized=false", headers=o.executor).json()["total"] == 0
    assert o.http.get(o.card, headers=o.manager).json()["procedure_stage"] == "financial_management"
    with Session(o.engine) as db:
        assert db.get(ClientMandatoryPayment, o.payment_id).paid_amount == 0
    notice, = notices(o)
    assert notice["link"] == o.card and notice["read_at"] is None
    assert "Клиент с депозитом" in notice["body"] and "Поздравьте" in notice["body"]
    assert "прекратить любые переводы денежных средств на карту" in notice["body"]
    assert not notices(o, o.owner) and not notices(o, o.staff)
    record = pay_management(o)
    assert o.http.delete(o.management + "/records/" + record, headers=o.owner).status_code == 200
    assert o.http.get(o.card, headers=o.manager).json()["procedure_stage"] == "financial_management"
    assert len(notices(o)) == 1
    audit = o.http.get(f"/audit-logs?client_id={o.paid}", headers=o.owner).json()
    for field in ("bankruptcy_recognized", "bankruptcy_manager_notice"):
        assert [row["changed_by_name"] for row in audit if row["field_name"] == field] == ["Исполнитель"]


def test_full_management_payment_notifies_once(recognition):
    o = recognition
    with o.engine.begin() as conn:
        conn.execute(text("UPDATE users SET role = 'MANAGER' WHERE id = :id"), {"id": UUID(o.manager_id).hex})
    pay_management(o, 40)
    assert not notices(o)
    assert not o.http.get("/bankruptcy/clients", headers=o.executor).json()["items"][0]["recognized"]
    pay_management(o, 60)
    assert len(notices(o)) == 1
    assert o.http.get("/bankruptcy/clients", headers=o.executor).json()["items"][0]["recognized"]
    assert o.http.post(o.mark, headers=o.executor).json()["changed"] is False
    assert len(notices(o)) == 1


def test_unassigned_client_notifies_on_manager_assignment(recognition):
    o = recognition
    assert o.http.patch(o.card, headers=o.owner, json={"assigned_manager_id": None}).status_code == 200
    assert o.http.post(o.mark, headers=o.executor).json()["manager_notified"] is False
    assert not notices(o)
    assert o.http.get("/bankruptcy/clients", headers=o.executor).json()["items"][0]["manager_notice_pending"]
    for _ in range(2):
        assert o.http.patch(o.card, headers=o.owner, json={"assigned_manager_id": o.manager_id}).status_code == 200
    assert len(notices(o)) == 1
    assert not o.http.get("/bankruptcy/clients", headers=o.executor).json()["items"][0]["manager_notice_pending"]


def test_simultaneous_payment_and_mark(recognition):
    o = recognition
    ready = Barrier(2, timeout=10)

    def submit(manual):
        ready.wait()
        if manual:
            assert o.http.post(o.mark, headers=o.executor).status_code == 200
        else:
            pay_management(o)

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(submit, [True, False]))
    assert len(notices(o)) == 1
    audit = o.http.get(f"/audit-logs?client_id={o.paid}", headers=o.owner).json()
    assert sum(row["field_name"] == "bankruptcy_recognized" for row in audit) == 1


def test_notice_when_manager_account_reactivated(recognition):
    o = recognition
    url = f"/users/{o.manager_id}"
    assert o.http.patch(url, headers=o.owner, json={"is_active": False}).status_code == 200
    assert o.http.post(o.mark, headers=o.executor).json()["manager_notified"] is False
    assert o.http.patch(url, headers=o.owner, json={"is_active": True}).status_code == 200
    events = o.http.get(f"/audit-logs?client_id={o.paid}", headers=o.owner).json()
    assert sum(row["field_name"] == "bankruptcy_manager_notice" for row in events) == 1


@pytest.mark.parametrize("manual", [False, True])
def test_correction_withdraws_stale_instructions(recognition, manual):
    o = recognition
    if manual:
        assert o.http.patch(o.card, headers=o.owner, json={"procedure_stage": "financial_management"}).status_code == 200
    else:
        record = pay_management(o)
    notice, = notices(o)
    if manual:
        assert o.http.patch(o.card, headers=o.owner, json={"procedure_stage": "court"}).status_code == 200
    else:
        assert o.http.delete(o.management + "/records/" + record, headers=o.owner).status_code == 200
    assert not notices(o)
    latest = o.http.get("/notifications/unread-count?preview=true", headers=o.manager).json()["latest"]
    assert latest["id"] == notice["id"] and latest["kind"] == "bankruptcy_reversed"
    assert "Поздравьте" not in latest["body"]
    assert not o.http.get("/bankruptcy/clients", headers=o.executor).json()["items"][0]["recognized"]


def test_deposit_opens_and_reverses_access(office):
    o = office

    def pay(amount):
        response = o.http.post(o.payment + "/record", headers=o.owner,
                               json={"amount": amount, "payment_date": "2026-09-11"})
        assert response.status_code == 200, response.text
        return response.json()["payment_records"][0]["id"]

    def clients():
        return o.http.get("/bankruptcy/clients", headers=o.executor).json()

    path = f"/bankruptcy/clients/{o.client}/requests"
    assert clients()["total"] == 1
    assert clients()["items"][0]["id"] == str(o.paid)
    pay(25)
    assert o.http.post(path, headers=o.executor, json={"comment": "Справка"}).status_code == 404
    assert clients()["total"] == 1
    record = pay(75)
    assert clients()["total"] == 2
    assert clients()["items"][0]["deposit_date"] == "2026-09-11"
    assert o.http.get("/bankruptcy/clients?q=романова", headers=o.executor).json()["total"] == 1
    assert o.http.get("/bankruptcy/clients?q=юр-001", headers=o.executor).json()["total"] == 1
    assert o.http.post(path, headers=o.executor, json={"comment": "Справка"}).status_code == 201
    change = o.payment + "/records/" + record
    assert o.http.patch(change, headers=o.owner, json={"amount": 65}).status_code == 200
    assert clients()["total"] == 1
    assert o.http.patch(change, headers=o.owner, json={"amount": 75}).status_code == 200
    assert clients()["total"] == 2
    for applicable in (False, True):
        assert o.http.patch(o.payment, headers=o.owner, json={"is_applicable": applicable}).status_code == 200
        assert clients()["total"] == (2 if applicable else 1)
    assert o.http.delete(change, headers=o.owner).status_code == 200
    assert clients()["total"] == 1
    assert o.http.get(path, headers=o.executor).status_code == 404
    assert o.http.get("/bankruptcy/pending", headers=o.staff).json()["comment"] == "Справка"
    audit = o.http.get(f"/audit-logs?client_id={o.client}", headers=o.owner).json()
    assert sum(row["field_name"] == "bankruptcy_handoff" for row in audit) == 6


def test_every_comment_requires_a_separate_team_receipt(office):
    o = office
    for invalid in ("   ", "а" * 2001):
        assert o.http.post(o.requests, headers=o.executor, json={"comment": invalid}).status_code == 422
    first, second = [
        o.http.post(o.requests, headers=o.executor, json={"comment": comment}).json()["id"]
        for comment in ("  Нужна справка  ", "Паспорт")
    ]

    def pending(who):
        return o.http.get("/bankruptcy/pending", headers=who).json()

    assert pending(o.staff)["total_pending"] == 2
    assert pending(o.staff)["contract_number"] == "ЮР-001"
    assert pending(o.staff)["comment"] == "Нужна справка"
    assert pending(o.outsider) is None
    assert o.http.post("/notifications/read", headers=o.staff, json={}).status_code == 200
    assert pending(o.colleague)["id"] == first
    url = f"/bankruptcy/requests/{first}/accept"
    for who in (o.owner, o.executor, o.manager, o.civil):
        assert o.http.post(url, headers=who).status_code == 403
    assert o.http.post(url, headers=o.outsider).status_code == 404
    assert o.http.post(url, headers=o.staff).status_code == 204
    assert o.http.post(url, headers=o.colleague).status_code == 204
    assert pending(o.staff)["id"] == second
    queue = "/bankruptcy/clients?pending_only=true"
    assert o.http.get(queue, headers=o.executor).json()["items"][0]["pending_requests"] == 1
    assert o.http.post(f"/bankruptcy/requests/{second}/accept", headers=o.colleague).status_code == 204
    assert pending(o.staff) is None
    assert o.http.get(queue, headers=o.owner).json()["total"] == 0
    for who in (o.executor, o.owner, o.staff):
        rows = o.http.get(o.requests, headers=who).json()
        assert [row["accepted_by"] for row in rows] == ["Сбор два", "Сбор один"]
        assert all(row["accepted_at"].endswith("Z") and row["author"] == "Исполнитель" for row in rows)
    audit = o.http.get(f"/audit-logs?client_id={o.paid}", headers=o.owner).json()
    assert [row["changed_by_name"] for row in audit] == ["Сбор два", "Сбор один", "Исполнитель", "Исполнитель"]
    assert all(row["entity_label"] == "Банкротство" for row in audit)
    assert all(row["changed_at"].endswith("Z") for row in audit)
    assert all("Нужна справка" in audit[i]["new_value"] for i in (1, 3))
    assert o.http.get("/audit-logs?entity_type=bankruptcy", headers=o.manager).json() == []


def test_concurrent_receipts_log_only_the_first_employee(office):
    o = office
    request = o.http.post(o.requests, headers=o.executor, json={"comment": "Выписка"}).json()
    ready = Barrier(2, timeout=10)

    def confirm(headers):
        ready.wait()
        return o.http.post(f"/bankruptcy/requests/{request['id']}/accept", headers=headers).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert list(pool.map(confirm, [o.staff, o.colleague])) == [204, 204]
    audit = o.http.get("/audit-logs/recent", headers=o.owner).json()
    assert [row["field_name"] for row in audit] == ["bankruptcy_accepted", "bankruptcy_documents"]
    history = o.http.get(o.requests, headers=o.executor).json()
    assert history[0]["accepted_by"] == audit[0]["changed_by_name"]


def test_isolated_role_and_tenant(office):
    o = office
    for who in (o.owner, o.manager, o.staff, o.civil):
        assert o.http.post(o.requests, headers=who, json={"comment": "Справка"}).status_code == 403
    for who in (o.civil, o.manager):
        assert o.http.get("/bankruptcy/clients", headers=who).status_code == 403
    assert o.http.get("/bankruptcy/clients", headers=o.outsider).json()["total"] == 1
    assert o.http.get(o.requests, headers=o.outsider).status_code == 404
    foreign = f"/bankruptcy/clients/{o.foreign}/requests"
    assert o.http.post(foreign, headers=o.executor, json={"comment": "Справка"}).status_code == 404
    for url in ("/clients", f"/clients/{o.paid}/detail", "/users", "/audit-logs", "/notifications",
                "/civil-cases", "/questionnaires", "/bankruptcy/pending", "/workspace/today"):
        assert o.http.get(url, headers=o.executor).status_code == 403, url
    assert o.http.get("/auth/me", headers=o.executor).json()["role"] == "bankruptcy_executor"
    response = o.http.post("/users", headers=o.owner, json={
        "role": "bankruptcy_executor", "full_name": "Иванова Мария",
        "email": "executor@example.org", "password": "test-1234",
    })
    assert response.status_code == 201, response.text
    assert response.json()["role"] == "bankruptcy_executor"
    employee = response.json()["id"]
    assert o.http.patch(f"/users/{employee}", headers=o.owner, json={"role": "executor"}).status_code == 200
    assert o.http.patch(f"/users/{employee}", headers=o.owner, json={"role": "bankruptcy_executor"}).status_code == 200
    changes = o.http.get(f"/audit-logs?entity_type=user&entity_id={employee}", headers=o.owner).json()
    assert [row["new_value"] for row in changes] == ["bankruptcy_executor", "executor", "bankruptcy_executor"]
    assert all(row["entity_label"] == "Сотрудник · Иванова Мария" for row in changes)
