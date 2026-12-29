from collections import Counter
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import create_engine, event, func, select
from sqlalchemy.orm import Session

from app.api.questionnaires import get_pool_leads, post_pool_pin
from app.core.time import LOCAL_TZ, local_today
from app.models import (
    Base, CivilCase, Client, ClientQuestionnaire, Notification, Organization,
    PoolLeadAssignment, QuestionnaireCall, User,
)
from app.models.enums import EngagementStage, LeadStatus, UserRole
from app.schemas.civil_case import CivilCaseCreate
from app.schemas.user import LeadDistributionUpdate
from app.schemas.questionnaire import (
    DeskMove,
    PoolLeadAccept, PoolLeadCreate, PoolLeadPin, PoolLeadReassign, PoolLeadTransfer,
    QuestionnaireAppointmentRequest, QuestionnaireCallCreate, QuestionnaireAssignRequest, QuestionnaireCreateClientRequest, QuestionnaireUnqualifyRequest,
)
from app.services import questionnaires as leads
from app.services.lead_distribution import get_distribution, save_distribution
from app.services.civil_cases import create_civil_case, to_civil_case_response
from app.services.document_collection import (
    convert_client_to_bankruptcy, record_document_collection_payment,
    revert_client_to_document_collection,
)


@pytest.fixture
def db(monkeypatch):
    engine = create_engine("sqlite://")
    with engine.connect() as conn:
        conn.exec_driver_sql("PRAGMA foreign_keys=ON")
    Base.metadata.create_all(engine)
    # Не запускать внешнюю доставку и её независимую сессию даже после commit.
    notify = leads.notify

    def local_notify(session, **kwargs):
        if kwargs.get("push"):
            current = session.get(ClientQuestionnaire, kwargs["questionnaire_id"])
            assert current.assigned_manager_id in kwargs["recipient_ids"]
            assert current.pool_assigned_at
        kwargs["push"] = False
        notify(session, **kwargs)

    monkeypatch.setattr(leads, "notify", local_notify)
    try:
        with Session(engine, autoflush=False, expire_on_commit=False) as session:
            yield session
    finally:
        engine.dispose()


def staff(db, role, name, org):
    user = User(organization=org, role=role, full_name=name, password_hash="unused")
    db.add(user)
    db.flush()
    return user


@pytest.fixture
def team(db):
    org = Organization(name="Тест")
    return (
        staff(db, UserRole.OPERATOR, "Оператор", org),
        staff(db, UserRole.MANAGER, "А", org),
        staff(db, UserRole.OWNER, "Руководитель", org),
    )


def new_lead(db, operator, phone="+79280001133"):
    return leads.create_pool_lead(db, operator, PoolLeadCreate(
        phone=phone, full_name="Иванов Иван", note="Позвонить", lead_source="  Сайт · форма  ",
    ))


def test_visit_counts_moscow_rollover_and_duplicates(db, team, monkeypatch):
    operator, manager, owner = team
    day = date(2027, 1, 1)
    monkeypatch.setattr(leads, "local_today", lambda: day)
    base = datetime(2026, 12, 31, 21, tzinfo=timezone.utc)
    for phone, minute, source in [("+79280001133", -1, operator), ("+79280001133", 0, operator),
                                  ("89280001133", 1, None), ("+79280001134", 2, None)]:
        db.add(ClientQuestionnaire(
            organization_id=operator.organization_id, created_by_id=manager.id,
            created_at=base - timedelta(days=1), phone=phone, showed_at=base + timedelta(minutes=minute),
            brought_by_id=source.id if source else None,
        ))
    db.commit()
    assert leads.desk_visit_counts(db, operator) == dict(today=2, month=2, own_today=1, own_month=1)
    day = date(2027, 1, 2)
    assert leads.desk_visit_counts(db, owner) == dict(today=0, month=2, own_today=0, own_month=1)
    day = date(2027, 2, 1)
    assert leads.desk_visit_counts(db, operator)["month"] == 0


def test_move_overdue_to_work_and_visit(db, team):
    from app.services.workspace import work_today

    operator, manager, owner = team
    item = new_lead(db, operator)
    tomorrow = local_today() + timedelta(days=1)
    move = DeskMove(stage="working", day=tomorrow, time="14:15")
    with pytest.raises(HTTPException) as exc:
        leads.move_desk_lead(db, manager, item.id, move)
    assert exc.value.status_code == 403
    with pytest.raises(HTTPException):
        leads.move_desk_lead(db, operator, item.id, move)
    item = leads.accept_pool_lead(db, manager, item.id, PoolLeadAccept(outcome="answered", comment="Готов прийти"))
    item.followup_requested_at = datetime.now(timezone.utc) - timedelta(days=3)
    item.appointment_at = local_today() - timedelta(days=1)
    item.appointment_note = "Взять документы"
    item.no_show_count = 1
    db.commit()
    leads.close_second_no_shows(db, operator.organization_id)
    assert item.lead_status == LeadStatus.UNQUALIFIED
    item = leads.move_desk_lead(db, operator, item.id, move)
    assert item.next_call_time == "14:15" and not item.appointment_at
    assert item.appointment_note == "Взять документы" and item.lead_status == LeadStatus.IN_PROGRESS
    assert [row["due"] for row in work_today(db, operator)] == [tomorrow]
    assert item.pool_accepted_at and item.assigned_manager_id == manager.id
    assert leads._open_pool_assignment(db, item.id, manager.id) is not None
    item = leads.move_desk_lead(db, owner, item.id, DeskMove(stage="visit", day=tomorrow))
    assert item.appointment_at == tomorrow and item.followup_by_id == operator.id
    assert not item.next_call_at and not item.next_call_time
    leads.mark_showed(db, manager, item.id)
    with pytest.raises(HTTPException):
        leads.move_desk_lead(db, operator, item.id, move)


def test_desk_results_history_and_payroll(db, team):
    from app.models.payroll import PayrollEntry
    from app.schemas.questionnaire import FollowupResult

    operator, manager, owner = team
    other = staff(db, UserRole.OPERATOR, "Другой", operator.organization)
    lead = ClientQuestionnaire(organization_id=operator.organization_id, created_by_id=manager.id,
                               assigned_manager_id=manager.id, phone="+79280001134", full_name="Иван Иванов")
    db.add(lead)
    db.commit()
    lead = leads.request_call_center_followup(db, manager, lead.id)
    requested = lead.followup_requested_at
    tomorrow = local_today() + timedelta(days=1)
    missed = FollowupResult(result="no_answer", day=tomorrow, time="12:30", requested_at=requested)
    with pytest.raises(HTTPException) as denied:
        leads.record_followup_result(db, manager, lead.id, missed)
    assert denied.value.status_code == 403
    leads.record_followup_result(db, operator, lead.id, missed)
    assert lead.next_call_at == tomorrow and lead.next_call_time == "12:30"
    assert "Не ответил" in leads.list_desk_followups(db, operator)[0].contact_comment
    assert lead.brought_by_id is None and not lead.followup_by_id
    booked = FollowupResult(result="visit", day=tomorrow, requested_at=requested, comment="Придёт с паспортом")
    leads.record_followup_result(db, operator, lead.id, booked)
    assert lead.appointment_confirmed_at and lead.appointment_at == tomorrow and not lead.next_call_at
    assert lead.followup_by_id == operator.id and not lead.brought_by_id
    assert "Дожала до визита" in leads.list_desk_followups(db, owner)[0].contact_comment
    assert leads.call_center_payouts(db, operator).total_amount == 0
    month = local_today().strftime("%Y-%m")
    history = leads.desk_history(db, operator, month)
    assert len(history) == 2 and any("Придёт с паспортом" in row["comment"] for row in history)
    assert len(leads.desk_history(db, owner, month)) == 2
    assert leads.desk_history(db, other, month) == []
    leads.mark_showed(db, manager, lead.id)
    with pytest.raises(HTTPException):
        leads.record_followup_result(db, operator, lead.id, missed)
    assert leads.call_center_payouts(db, operator).total_amount == 500
    paid = PayrollEntry(organization_id=owner.organization_id, employee_id=operator.id,
                        entry_key="operator", label="Колл-центр", period_month=local_today().replace(day=1),
                        amount=300, paid_at=datetime.now(timezone.utc), updated_by=owner.id)
    db.add(paid)
    db.commit()
    assert leads.call_center_payouts(db, operator).paid_by_month == {month: 300}
    assert leads.call_center_payouts(db, other).paid_by_month == {}
    paid.amount = 700
    db.commit()
    assert leads.call_center_payouts(db, owner).paid_by_month == {month: 500}
    paid.cancelled_at = datetime.now(timezone.utc)
    db.commit()
    assert leads.call_center_payouts(db, operator).paid_by_month == {}


def test_finish_followup_without_closing_client(db, team):
    from app.schemas.questionnaire import FollowupResult
    from app.services.workspace import work_today

    operator, manager, owner = team
    lead = ClientQuestionnaire(organization_id=operator.organization_id, created_by_id=manager.id,
                               assigned_manager_id=manager.id, lead_status=LeadStatus.CONVERTED,
                               converted_at=datetime.now(timezone.utc) - timedelta(days=1))
    db.add(lead)
    db.commit()
    lead = leads.request_call_center_followup(db, manager, lead.id)
    stamp = lead.followup_requested_at
    leads.record_followup_result(db, operator, lead.id, FollowupResult(
        requested_at=stamp, result="callback", day=local_today() + timedelta(days=1), time="11:00",
    ))
    assert work_today(db, operator)[0]["action"] == "Перезвонить в 11:00"
    done = FollowupResult(requested_at=stamp, result="done", comment="Документы переданы")
    leads.record_followup_result(db, operator, lead.id, done)
    assert lead.lead_status == LeadStatus.CONVERTED and lead.next_call_at is None
    assert not leads.list_desk_followups(db, operator)
    assert not work_today(db, operator)
    with pytest.raises(HTTPException):
        leads.record_followup_result(db, operator, lead.id, done)


def test_office_visit_paid_once_before_conversion(db, team):
    from app.services.payroll import _commissions

    operator, manager, owner = team
    lead = new_lead(db, operator)
    leads.mark_showed(db, manager, lead.id)
    assert leads.call_center_payouts(db, operator).total_amount == 500
    assert leads.call_center_payouts(db, owner).total_amount == 500
    other = staff(db, UserRole.OPERATOR, "Другой оператор", operator.organization)
    assert leads.call_center_payouts(db, other).total_amount == 0
    _, client = leads.create_client_from_questionnaire(
        db, manager, lead.id, QuestionnaireCreateClientRequest(contract_date=local_today()),
    )
    assert leads.call_center_payouts(db, operator).total_amount == 500
    client.engagement_stage = EngagementStage.BANKRUPTCY
    db.commit()
    assert leads.call_center_payouts(db, operator).total_amount == 1500
    lines = _commissions(db, operator.organization_id, local_today().strftime("%Y-%m"),
                         {operator.id: operator.full_name, manager.id: manager.full_name})
    assert {line.employee_id: line.accrued for line in lines} == {manager.id: 9000, operator.id: 1500}


def expire(db, item):
    item.pool_assigned_at = datetime.now(timezone.utc) - timedelta(minutes=21)
    db.commit()
    return leads.pass_expired_pool_leads(db)


@pytest.mark.parametrize("event", ["visit", "booking", "legacy_booking", "legacy_visit"])
def test_visit_or_booking_prevents_automatic_reassignment(db, team, event):
    operator, manager, owner = team
    staff(db, UserRole.MANAGER, "Б", owner.organization)
    item = new_lead(db, operator)
    if event == "visit":
        leads.mark_showed(db, manager, item.id)
    elif event == "booking":
        leads.set_questionnaire_appointment(db, manager, item.id, QuestionnaireAppointmentRequest(
            appointment_at=local_today() + timedelta(days=1), appointment_time="13:10"))
    elif event == "legacy_booking":
        item.appointment_at = local_today()
    else:
        item.showed_at = datetime.now(timezone.utc)
    assert leads.pool_accept_deadline(item) is None
    if not event.startswith("legacy"):
        assert item.pool_accepted_at is not None
    assert expire(db, item) == 0
    assert item.assigned_manager_id == manager.id
    assert item.pool_accepted_at and not item.call_attempts and not item.pool_pass_count
    assignment = db.scalars(select(PoolLeadAssignment)).one()
    assert assignment.accepted_at and not assignment.released_at


@pytest.mark.parametrize("from_card", [True, False])
def test_first_answer_keeps_callback(db, team, from_card):
    operator, manager, _ = team
    item = new_lead(db, operator)
    data = dict(outcome="answered", comment="Просит перезвонить",
                next_call_at=local_today() + timedelta(days=1), next_call_time="14:15")
    if from_card:
        leads.log_questionnaire_call(db, manager, item.id, QuestionnaireCallCreate(**data))
    else:
        leads.accept_pool_lead(db, manager, item.id, PoolLeadAccept(**data))
    assert item.pool_accepted_at and item.call_attempts == 1
    assert item.lead_status == LeadStatus.IN_PROGRESS
    assert item.next_call_at == data["next_call_at"] and item.next_call_time == "14:15"
    assert expire(db, item) == 0


def test_percentage_rotation_is_separate_from_open_leads_and_retries(db, team):
    operator, a, owner = team
    old = new_lead(db, operator)
    leads.pin_pool_lead(db, a, old.id)
    b = staff(db, UserRole.MANAGER, "Б", owner.organization)
    c = staff(db, UserRole.HEAD_MANAGER, "В", owner.organization)
    d = staff(db, UserRole.MANAGER, "Г", owner.organization)
    shares = {a.id: 40, b.id: 30, c.id: 20, d.id: 10}
    rule = LeadDistributionUpdate(shares=shares)
    assert get_distribution(db, owner).shares is None
    assert save_distribution(db, owner, rule).shares == shares
    first = new_lead(db, operator, "+79000000011")
    assert first.assigned_manager_id == a.id
    assert expire(db, first) == 1
    assert first.assigned_manager_id == b.id
    assert old.assigned_manager_id == a.id and old.pool_accepted_at
    # Повторное сохранение тех же долей не начинает цикл заново.
    save_distribution(db, owner, rule)
    ids = [a.id]
    for i in range(9):
        lead = new_lead(db, operator, f"+7900000002{i}")
        ids.append(lead.assigned_manager_id)
        lead.lead_status = LeadStatus.UNQUALIFIED
        db.commit()
        db.expire_all()
    assert Counter(ids) == {a.id: 4, b.id: 3, c.id: 2, d.id: 1}
    save_distribution(db, owner, LeadDistributionUpdate(shares={a.id: 0, b.id: 0, c.id: 0, d.id: 100}))
    last = new_lead(db, operator, "+79000000031")
    assert last.assigned_manager_id == d.id and old.assigned_manager_id == a.id
    assert expire(db, last) == 0
    assert last.pool_needs_attention and last.assigned_manager_id is None
    # Ноль запрещает автоматическое назначение, ручной выбор остаётся доступен.
    leads.reassign_pool_lead(db, owner, last.id, PoolLeadReassign(manager_id=a.id))
    assert last.assigned_manager_id == a.id
    assert save_distribution(db, owner, LeadDistributionUpdate(shares=None)).shares is None
    assert new_lead(db, operator, "+79000000032").assigned_manager_id == c.id


def test_percentage_rotation_respects_schedule_pause_and_zero(db, team, monkeypatch):
    operator, a, owner = team
    b = staff(db, UserRole.MANAGER, "Б", owner.organization)
    c = staff(db, UserRole.MANAGER, "В", owner.organization)
    d = staff(db, UserRole.MANAGER, "Г", owner.organization)
    monday = datetime(2026, 12, 14, 9, tzinfo=LOCAL_TZ)
    monkeypatch.setattr(leads, "local_now", lambda: monday)
    a.lead_schedule = dict(days=[1], start="09:00", end="18:00")
    db.commit()
    save_distribution(db, owner, LeadDistributionUpdate(shares={a.id: 60, b.id: 30, c.id: 10, d.id: 0}))
    ids = [new_lead(db, operator, f"+7900000004{i}").assigned_manager_id for i in range(4)]
    assert Counter(ids) == {b.id: 3, c.id: 1}
    b.in_lead_rotation = False
    db.commit()
    assert new_lead(db, operator, "+79000000051").assigned_manager_id == c.id
    c.is_active = False
    db.commit()
    newcomer = staff(db, UserRole.MANAGER, "Д", owner.organization)
    assert get_distribution(db, owner).shares[newcomer.id] == 0
    assert new_lead(db, operator, "+79000000052").pool_needs_attention
    a.lead_schedule = None
    db.commit()
    assert new_lead(db, operator, "+79000000053").assigned_manager_id == a.id


@pytest.mark.parametrize("count", [1, 2, 3])
def test_timeout_is_final_once_per_person_per_round(db, team, count):
    operator, first, owner = team
    managers = [first] + [staff(db, UserRole.MANAGER, n, owner.organization) for n in "БВ"[:count-1]]
    head = staff(db, UserRole.HEAD_MANAGER, "Начальник", owner.organization)
    head.in_lead_rotation = False
    db.flush()
    item = new_lead(db, operator)
    for i, person in enumerate(managers):
        assert item.assigned_manager_id == person.id
        assert expire(db, item) == int(i < count - 1)
    assert item.pool_needs_attention and item.assigned_manager_id is None
    assert item.pool_pass_count == count - 1 and leads.pool_accept_deadline(item) is None
    assert leads.pass_expired_pool_leads(db) == 0
    assert leads.pass_expired_pool_leads(db) == 0
    history = db.scalars(select(PoolLeadAssignment)).all()
    assert len(history) == count
    assert all(row.release_reason == "timeout" and row.released_at and not row.accepted_at for row in history)
    alerts = db.scalars(select(Notification.recipient_id).where(Notification.kind == "pool_attention")).all()
    assert len(alerts) == 3 and set(alerts) == {operator.id, head.id, owner.id}
    from app.services.notifications import list_notifications
    for recipient in (owner, head, operator):
        messages = [row for row in list_notifications(db, recipient).items
                    if row.kind in {"pool_timeout", "pool_attention"}]
        assert len(messages) == count
        assert all(any(person.full_name in row.title for row in messages) for person in managers)
        link = "/questionnaires?pool=" if recipient == operator else "/leads?lead_id="
        assert all(row.link == link + str(item.id) for row in messages)
    for person in managers:
        messages = list_notifications(db, person).items
        assert any("Время принятия" in row.title for row in messages)
    stats = leads.pool_manager_stats(db, owner)
    assert sum(row.missed for row in stats) == count
    assert sum(row.received for row in stats) == count
    item = leads.reassign_pool_lead(db, owner, item.id, PoolLeadReassign(manager_id=first.id))
    assert item.pool_round == 1 and not item.pool_needs_attention
    assert expire(db, item) == int(count > 1)
    if count > 1:
        assert item.assigned_manager_id == managers[1].id
    assert len(db.scalars(select(PoolLeadAssignment)).all()) == count + 1 + int(count > 1)


def test_accept_during_another_call_stops_timer_without_logging_a_call(db, team):
    operator, manager, owner = team
    first = new_lead(db, operator)
    leads.pin_pool_lead(db, manager, first.id)
    second = new_lead(db, operator, "+79280001134")
    staff(db, UserRole.MANAGER, "Б", owner.organization)
    with pytest.raises(HTTPException) as stale:
        post_pool_pin(second.id, PoolLeadPin(), owner, db)
    assert stale.value.status_code == 409
    accepted = post_pool_pin(second.id, PoolLeadPin(), manager, db)
    assert accepted.pool_accept_deadline is None
    accepted_at = second.pool_accepted_at
    assert accepted_at and accepted.lead_status == LeadStatus.IN_PROGRESS
    assert leads.pin_pool_lead(db, manager, second.id).pool_accepted_at == accepted_at
    assert expire(db, second) == 0
    assert second.assigned_manager_id == first.assigned_manager_id == manager.id
    assert second.last_call_at is None and not second.call_attempts
    assert not db.scalar(select(QuestionnaireCall).where(QuestionnaireCall.questionnaire_id == second.id))
    assert db.scalar(select(PoolLeadAssignment.accepted_at).where(PoolLeadAssignment.questionnaire_id == second.id))
    saved = leads.log_questionnaire_call(db, manager, second.id,
        QuestionnaireCallCreate(outcome="answered", comment="Уточнили ситуацию"))
    assert saved.call_attempts == 1 and saved.pool_accepted_at == accepted_at


def test_pin_keeps_the_lead_with_its_manager(db, team):
    operator, manager, owner = team
    other = staff(db, UserRole.MANAGER, "Б", owner.organization)
    item = new_lead(db, operator)
    assert item.assigned_manager_id == manager.id
    item = leads.pin_pool_lead(db, manager, item.id)
    assert item.pool_accepted_at and leads.pool_accept_deadline(item) is None
    assert expire(db, item) == 0 and item.assigned_manager_id == manager.id
    with pytest.raises(HTTPException) as error:
        leads.pin_pool_lead(db, other, item.id, other.id)
    assert error.value.status_code == 404
    item = leads.pin_pool_lead(db, owner, item.id, PoolLeadPin(manager_id=other.id).manager_id)
    assert item.assigned_manager_id == other.id and item.pool_accepted_at
    assert expire(db, item) == 0 and item.assigned_manager_id == other.id
    again = leads.pin_pool_lead(db, other, item.id)
    assert again.assigned_manager_id == other.id and again.pool_accepted_at


def test_schedule_and_manual_owner(db, team, monkeypatch):
    operator, manager, owner = team
    monday = datetime(2026, 12, 14, 9, tzinfo=LOCAL_TZ)
    monkeypatch.setattr(leads, "local_now", lambda: monday)
    schedule = dict(days=[0], start="09:00", end="18:00")
    manager.lead_schedule = {**schedule, "away_until": monday.date().isoformat()}
    db.flush()
    item = new_lead(db, operator)
    assert item.assigned_manager_id is None and item.pool_needs_attention
    manager.lead_schedule = schedule
    db.flush()
    assert leads.next_pool_assignee(db, owner.organization_id) == manager
    assert not leads._on_shift(manager, monday.replace(hour=18))
    assert not leads._on_shift(manager, monday + timedelta(days=1))
    item = leads.reassign_pool_lead(db, owner, item.id, PoolLeadReassign(manager_id=manager.id))
    item = leads.transfer_pool_lead(db, manager, item.id, PoolLeadTransfer(target="owner"))
    assert item.assigned_manager_id == owner.id and leads.pool_accept_deadline(item) is None
    assert expire(db, item) == 0 and not item.pool_needs_attention


def test_manual_assign_close_and_reopen_keep_separate_history(db, team):
    operator, manager, owner = team
    item = new_lead(db, operator)
    assert expire(db, item) == 0
    item = leads.assign_questionnaire(db, owner, item.id, QuestionnaireAssignRequest(manager_id=manager.id))
    assert not item.pool_needs_attention and item.pool_accepted_at and leads.pool_accept_deadline(item) is None
    item = leads.mark_questionnaire_unqualified(db, manager, item.id, QuestionnaireUnqualifyRequest(reason="Отказ"))
    assert get_pool_leads(owner, db) == []
    assert item.unqualified_reason == "Отказ" and not leads.pool_accept_deadline(item)
    item = leads.reopen_questionnaire(db, owner, item.id)
    assert leads.pool_accept_deadline(item)
    history = db.scalars(select(PoolLeadAssignment).order_by(PoolLeadAssignment.pool_round)).all()
    assert [row.release_reason for row in history] == ["timeout", "unqualified", None]


def test_daily_pool_keeps_accepted_and_closed_leads_in_their_moscow_day(db, team):
    operator, manager, owner = team
    previous = new_lead(db, operator)
    leads.pin_pool_lead(db, manager, previous.id)
    leads.mark_questionnaire_unqualified(db, manager, previous.id, QuestionnaireUnqualifyRequest(reason="Отказ"))
    accepted = new_lead(db, operator, "+79280001134")
    leads.pin_pool_lead(db, manager, accepted.id)
    pending = new_lead(db, operator, "+79280001135")
    boundary = datetime(2026, 12, 27, 21, tzinfo=timezone.utc)
    previous.created_at = boundary - timedelta(seconds=1)
    accepted.created_at = boundary
    pending.created_at = boundary + timedelta(seconds=1)
    db.commit()
    day = date(2026, 12, 28)
    rows = get_pool_leads(manager, db, active_only=True, created_on=day)
    assert [row.id for row in rows] == [pending.id, accepted.id]
    assert not rows[0].pool_accepted_at and rows[1].pool_accepted_at and not rows[1].call_attempts
    assert not get_pool_leads(owner, db, closed_only=True, created_on=day)
    closed = get_pool_leads(owner, db, closed_only=True, created_on=day - timedelta(days=1))
    assert len(closed) == 1 and closed[0].id == previous.id and closed[0].pool_accepted_at
    stranger = staff(db, UserRole.MANAGER, "Другой", owner.organization)
    assert not get_pool_leads(stranger, db, closed_only=True)
    assert not get_pool_leads(stranger, db, active_only=True, created_on=day)


def test_pool_list_one_read_no_deadline_processing_and_callback(db, team):
    operator, manager, owner = team
    item = new_lead(db, operator)
    item.pool_assigned_at = datetime.now(timezone.utc) - timedelta(hours=1)
    db.commit()
    statements = []

    def capture(_conn, _cursor, statement, *_args):
        statements.append(statement)

    event.listen(db.bind, "before_cursor_execute", capture)
    try:
        rows = get_pool_leads(owner, db, active_only=True)
    finally:
        event.remove(db.bind, "before_cursor_execute", capture)
    assert len(statements) == 1 and statements[0].startswith("SELECT")
    assert "questionnaire_comments" not in statements[0] and "client_questionnaires.debts" not in statements[0]
    assert rows[0].lead_source == "Сайт · форма" and rows[0].pool_accept_deadline
    day = local_today() + timedelta(days=3)
    item.pool_assigned_at = datetime.now(timezone.utc)
    db.commit()
    accepted = leads.accept_pool_lead(db, manager, item.id, PoolLeadAccept(
        outcome="no_answer", next_call_at=day.isoformat(), next_call_time="09:05", comment="занято",
    ))
    response = leads.to_questionnaire_response(accepted).model_dump(mode="json")
    assert response["next_call_time"] == "09:05" and response["next_call_at"] == day.isoformat()
    assert response["calls"][0]["outcome"] == response["contact_outcome"] == "no_answer"
    brief = get_pool_leads(manager, db)[0]
    assert brief.next_call_at == day and brief.next_call_time == "09:05"
    assert brief.contact_outcome == "no_answer" and brief.contact_comment == "занято"
    assert brief.pool_accept_deadline is None
    assert get_pool_leads(owner, db, limit=1, offset=1) == []
    with pytest.raises(ValidationError):
        PoolLeadAccept(outcome="no_answer", next_call_time="24:05")
    with pytest.raises(ValidationError):
        PoolLeadAccept(outcome="answered")
    with pytest.raises(ValidationError):
        PoolLeadCreate(phone=item.phone, full_name=item.full_name, note="x", lead_source="x" * 101)


def civil_payload(item, **overrides):
    values = dict(questionnaire_id=item.id, full_name=item.full_name, phone=item.phone,
                  appeal_date=local_today(), price=100_000, subject="Спор о долге")
    return CivilCaseCreate(**{**values, **overrides})


def test_civil_failure_after_flush_leaves_assignment_open(db, team, monkeypatch):
    operator, manager, _owner = team
    item = new_lead(db, operator)

    def fail_audit(*args, **kwargs):
        raise RuntimeError("audit unavailable")

    monkeypatch.setattr("app.services.civil_cases.log_audit", fail_audit)
    with pytest.raises(RuntimeError, match="audit unavailable"):
        create_civil_case(db, manager, civil_payload(item))
    db.rollback()
    assert db.scalar(select(func.count(CivilCase.id))) == 0
    assert item.lead_status == LeadStatus.NEW and leads.pool_accept_deadline(item)
    assert db.scalar(select(PoolLeadAssignment)).released_at is None
    assert leads.call_center_payouts(db, operator).total_amount == 0


def test_civil_case_conversion_atomic_unique_and_distinct(db, team):
    operator, manager, owner = team
    item = new_lead(db, operator)
    for invalid in [dict(assigned_executor_id=uuid4()), dict(phone="+79284445566")]:
        with pytest.raises(HTTPException) as error:
            create_civil_case(db, manager, civil_payload(item, **invalid))
        assert error.value.status_code == 422
        assert item.lead_status == LeadStatus.NEW and leads.pool_accept_deadline(item)
    other = staff(db, UserRole.MANAGER, "Другой", owner.organization)
    outsider = staff(db, UserRole.OWNER, "Чужой", Organization(name="Другая"))
    for user in [other, outsider]:
        with pytest.raises(HTTPException) as error:
            create_civil_case(db, user, civil_payload(item))
        assert error.value.status_code == 404
    case = create_civil_case(db, manager, civil_payload(item))
    assert item.civil_case_id == case.id
    response = to_civil_case_response(case)
    assert response.questionnaire_id == item.id and response.brought_by_id == operator.id
    assert response.call_center_fee == Decimal("5000.00")
    brief = get_pool_leads(owner, db)[0]
    assert brief.civil_case_id == case.id and brief.client_id is None
    assert brief.lead_status == LeadStatus.CONVERTED and brief.pool_accept_deadline is None
    assert brief.pool_accepted_at and not brief.showed_at and not brief.call_attempts
    assert not get_pool_leads(owner, db, active_only=True)
    assert expire(db, item) == 0
    history = db.scalar(select(PoolLeadAssignment))
    assert history.release_reason == "civil_case" and history.released_at and history.accepted_at
    with pytest.raises(HTTPException) as error:
        create_civil_case(db, manager, civil_payload(item))
    assert error.value.status_code == 409
    with pytest.raises(HTTPException):
        leads.create_client_from_questionnaire(db, manager, item.id, QuestionnaireCreateClientRequest(visit_kind="office"))
    assert db.scalar(select(func.count(CivilCase.id))) == 1
    payout = leads.call_center_payouts(db, operator)
    assert payout.total_amount == 5000 and len(payout.items) == 1
    separate = create_civil_case(db, manager, civil_payload(item, questionnaire_id=None, phone="+79281112233"))
    assert separate.questionnaire_id is None and separate.brought_by_id is None
    assert sum(row.contracts for row in leads.pool_manager_stats(db, owner)) == 0


@pytest.mark.parametrize("kind", ["remote", "office", "confirmed"])
def test_visit_and_contract_dates_do_not_move(db, team, kind):
    operator, manager, owner = team
    item = new_lead(db, operator)
    with pytest.raises(HTTPException) as error:
        leads.create_client_from_questionnaire(db, manager, item.id, QuestionnaireCreateClientRequest())
    assert error.value.status_code == 422 and not item.showed_at and not item.pool_accepted_at
    if kind == "confirmed":
        item = leads.mark_showed(db, manager, item.id)
    item, client = leads.create_client_from_questionnaire(
        db, manager, item.id,
        QuestionnaireCreateClientRequest(visit_kind=None if kind == "confirmed" else kind,
                                         contract_date=date(2026, 10, 1)),
    )
    office = kind != "remote"
    assert bool(item.showed_at) == office and not item.call_attempts
    assert item.visit_kind == ("office" if office else "remote")
    assert client.brought_by_id == operator.id and item.converted_by_id == manager.id
    assert db.scalar(select(PoolLeadAssignment.release_reason)) == "client"
    if office:
        item.showed_at = datetime(2026, 11, 29, 22, tzinfo=timezone.utc)
        db.commit()
    before = leads.call_center_payouts(db, operator)
    assert before.total_amount == (500 if office else 0)
    contract = date(2026, 12, 15)
    record_document_collection_payment(db, client, payment_date=contract)
    db.flush()
    convert_client_to_bankruptcy(db, client, debt_amount=Decimal("40000"), contract_date=contract)
    db.commit()
    expected = [("pool_client", date(2026, 11, 30))] if office else []
    expected.append(("pool_contract", contract))
    after = leads.call_center_payouts(db, operator)
    assert [(row.kind, row.happened_on) for row in after.items] == expected
    assert after.total_amount == before.total_amount + 1000
    stats = leads.pool_manager_stats(db, owner)[0]
    assert stats.office == int(office) and stats.contracts == 1
    revert_client_to_document_collection(db, client)
    db.commit()
    assert leads.call_center_payouts(db, operator) == before
    convert_client_to_bankruptcy(db, client, debt_amount=Decimal("40000"), contract_date=date(2027, 1, 2))
    db.commit()
    assert leads.call_center_payouts(db, operator) == after


@pytest.mark.parametrize("remove", [leads.delete_pool_lead, leads.delete_questionnaire])
def test_archive_preserves_history_and_allows_corrected_intake(db, team, remove):
    operator, manager, owner = team
    item = new_lead(db, operator)
    with pytest.raises(HTTPException) as rejected:
        leads.accept_pool_lead(db, manager, item.id, PoolLeadAccept(outcome="no_answer"))
    assert rejected.value.status_code == 422 and not item.pool_accepted_at
    item = leads.accept_pool_lead(db, manager, item.id, PoolLeadAccept(
        outcome="no_answer", next_call_at=local_today() + timedelta(days=1), next_call_time="11:00",
    ))
    assert item.next_call_at == local_today() + timedelta(days=1)
    remove(db, owner, item.id, reason="Дубль из CRM")
    db.expire_all()
    assert not get_pool_leads(owner, db) and not leads.list_questionnaires(db, owner)
    archived = db.get(ClientQuestionnaire, item.id)
    assert archived.archived_at and archived.unqualified_reason == "Дубль из CRM"
    assert archived.unqualified_by_id == owner.id and archived.next_call_at is None
    assert db.scalar(select(func.count(QuestionnaireCall.id))) == 1
    assignment = db.scalar(select(PoolLeadAssignment))
    assert assignment.accepted_at and assignment.released_at and assignment.release_reason == "archived"
    assert new_lead(db, operator).id != item.id


def test_legacy_non_pool_fee(db, team):
    operator, manager, _owner = team
    db.add(Client(
        organization_id=operator.organization_id, assigned_manager_id=manager.id,
        full_name="Петров Иван", phone="+79280001144", brought_by_id=operator.id,
        contract_date=date(2026, 4, 10), engagement_stage=EngagementStage.BANKRUPTCY,
    ))
    db.commit()
    payout = leads.call_center_payouts(db, operator)
    assert payout.total_amount == 3000 and payout.items[0].kind == "bankruptcy"
    from app.services.manager_first_commissions import office_manager_commission

    client = db.scalar(select(Client).where(Client.brought_by_id == operator.id))
    for day, manager_fee, operator_fee in [(15, 7000, 3000), (16, 9000, 1000)]:
        client.contract_date = date(2026, 12, day)
        db.commit()
        assert office_manager_commission(client) == manager_fee
        assert leads.call_center_payouts(db, operator).total_amount == operator_fee
