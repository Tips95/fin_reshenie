from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.time import local_day_bounds, local_today
from app.models import Base, Client, ClientQuestionnaire, Notification, Organization, User
from app.models.enums import (
    EngagementStage,
    LeadCallOutcome,
    LeadStatus,
    OrganizationType,
    UserRole,
)
from app.schemas.questionnaire import (
    DeskLeadCreate,
    DeskLeadClaim,
    PoolLeadCreate,
    DeskLeadUpdate,
    QuestionnaireAppointmentRequest,
    QuestionnaireAssignRequest,
    QuestionnaireCallCreate,
    QuestionnaireCreate,
    QuestionnaireUpdate,
    QuestionnaireCreateClientRequest,
    QuestionnaireUnqualifyRequest,
    VisitRebookRequest,
    QuestionnaireStageMove,
)
from app.services.questionnaire_defaults import empty_debts
from app.services.questionnaire_pdf import build_questionnaire_pdf, display_or_absent
from app.services.questionnaires import (
    assign_questionnaire,
    confirm_visit,
    create_client_from_questionnaire,
    create_desk_lead,
    create_pool_lead,
    claim_desk_lead,
    create_questionnaire,
    daily_lead_stats,
    get_organization_questionnaire,
    list_questionnaires,
    log_questionnaire_call,
    mark_questionnaire_unqualified,
    mark_showed,
    rebook_visit,
    request_call_center_followup,
    list_desk_followups,
    cancel_call_center_followup,
    move_questionnaire_stage,
    STAGE_UNQUALIFY_REASON,
    OPERATOR_QUEUE_FROM,
    reopen_questionnaire,
    set_questionnaire_appointment,
    to_questionnaire_response,
    update_desk_lead,
    update_questionnaire,
)


@pytest.fixture()
def db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)()
    try:
        yield session
    finally:
        session.close()
        engine.dispose()


def _org_user(
    db,
    org_type: OrganizationType = OrganizationType.BANKRUPTCY,
    *,
    role: UserRole = UserRole.MANAGER,
    email: str = "manager@test.local",
    full_name: str = "Менеджер Тестов",
    organization: Organization | None = None,
):
    if organization is None:
        organization = Organization(name="Решение", organization_type=org_type)
        db.add(organization)
        db.flush()
    user = User(
        organization_id=organization.id,
        full_name=full_name,
        email=email,
        password_hash="x",
        role=role,
    )
    db.add(user)
    db.flush()
    user.organization = organization
    return user


def _client(db, organization_id, *, assigned_manager_id, full_name="Клиент Тестов"):
    client = Client(
        organization_id=organization_id,
        assigned_manager_id=assigned_manager_id,
        full_name=full_name,
        phone="+79280000000",
        contract_date=date(2026, 1, 15),
        debt_amount=Decimal("0.00"),
        engagement_stage=EngagementStage.BANKRUPTCY,
    )
    db.add(client)
    db.flush()
    return client


def _minimal_payload(**overrides):
    payload = QuestionnaireCreate(
        full_name="Иванов Иван",
        phone="+7 928 000-00-00",
    )
    return payload.model_copy(update=overrides)


class TestQuestionnaireDefaults:
    def test_debts_have_four_blank_rows(self):
        assert len(empty_debts()) == 4


class TestQuestionnairePersistence:
    def test_create_does_not_require_client(self, db):
        user = _org_user(db)
        payload = QuestionnaireCreate(
            full_name="Иванов Иван",
            phone="+7 928 000-00-00",
            registration_region="Чеченская Республика",
            service_cost=Decimal("13000.00"),
            fake_income_documents=False,
            is_married=True,
            property_debtor="Квартира, автомобиль",
            property_spouse="Нет",
            has_weapon=False,
        )
        item = create_questionnaire(db, user, payload)
        assert item.client_id is None
        assert item.organization_id == user.organization_id
        assert item.full_name == "Иванов Иван"
        assert item.property_debtor == "Квартира, автомобиль"
        assert item.property_spouse == "Нет"
        assert item.has_weapon is False
        stored = db.get(ClientQuestionnaire, item.id)
        assert stored is not None
        response = to_questionnaire_response(stored)
        assert response.created_by_name == "Менеджер Тестов"
        assert response.property_debtor == "Квартира, автомобиль"
        assert response.has_weapon is False

    def test_married_clears_divorce_and_keeps_spouse_property(self, db):
        user = _org_user(db)
        item = create_questionnaire(
            db,
            user,
            QuestionnaireCreate(
                full_name="Иванов Иван",
                phone="+7 928 000-00-00",
                is_married=True,
                divorce_info="2020",
                property_spouse="Дом",
                income_spouse="40000",
            ),
        )
        assert item.divorce_info is None
        assert item.property_spouse == "Дом"
        assert item.income_spouse == "40000"

    def test_not_married_clears_spouse_fields(self, db):
        user = _org_user(db)
        item = create_questionnaire(
            db,
            user,
            QuestionnaireCreate(
                full_name="Иванов Иван",
                phone="+7 928 000-00-00",
                is_married=False,
                divorce_info="Нет",
                property_spouse="Дом",
                income_spouse="40000",
            ),
        )
        assert item.divorce_info == "Нет"
        assert item.property_spouse is None
        assert item.income_spouse is None

    def test_divorced_keeps_spouse_property(self, db):
        user = _org_user(db)
        item = create_questionnaire(
            db,
            user,
            QuestionnaireCreate(
                full_name="Иванов Иван",
                phone="+7 928 000-00-00",
                is_married=False,
                divorce_info="2021",
                property_spouse="Дом бывшей супруги",
                income_spouse="40000",
            ),
        )
        assert item.divorce_info == "2021"
        assert item.property_spouse == "Дом бывшей супруги"
        assert item.income_spouse is None

    def test_children_can_be_saved_without_registered_marriage(self, db):
        user = _org_user(db)
        item = create_questionnaire(
            db,
            user,
            QuestionnaireCreate(
                full_name="Иванов Иван",
                phone="+7 928 000-00-00",
                is_married=False,
                divorce_info="Нет",
                dependents="двое детей, 5 и 8 лет",
            ),
        )
        assert item.is_married is False
        assert item.dependents == "двое детей, 5 и 8 лет"
        assert item.income_spouse is None
        assert item.property_spouse is None

    def test_existing_clients_table_still_has_no_questionnaire_columns(self, db):
        columns = {column.name for column in Base.metadata.tables["clients"].c}
        assert "questionnaire" not in "".join(columns)
        assert "client_questionnaires" in Base.metadata.tables
        questionnaire_columns = Base.metadata.tables["client_questionnaires"].c
        assert questionnaire_columns["client_id"].nullable is True
        assert "property_debtor" in questionnaire_columns
        assert "has_weapon" in questionnaire_columns


class TestQuestionnaireVisibility:
    def test_manager_list_hides_other_manager_questionnaires(self, db):
        first = _org_user(db, email="first@test.local", full_name="Первый")
        second = _org_user(
            db,
            email="second@test.local",
            full_name="Второй",
            organization=first.organization,
        )
        mine = create_questionnaire(
            db, first, _minimal_payload(full_name="Мой клиент", phone="+7 928 111-11-11")
        )
        create_questionnaire(
            db, second, _minimal_payload(full_name="Чужой клиент", phone="+7 928 222-22-22")
        )

        ids = {item.id for item in list_questionnaires(db, first)}
        assert ids == {mine.id}

    def test_owner_list_includes_all_questionnaires(self, db):
        owner = _org_user(
            db,
            role=UserRole.OWNER,
            email="owner@test.local",
            full_name="Руководитель",
        )
        first = _org_user(
            db,
            email="first@test.local",
            full_name="Первый",
            organization=owner.organization,
        )
        second = _org_user(
            db,
            email="second@test.local",
            full_name="Второй",
            organization=owner.organization,
        )
        one = create_questionnaire(
            db, first, _minimal_payload(full_name="Клиент А", phone="+7 928 111-11-11")
        )
        two = create_questionnaire(
            db, second, _minimal_payload(full_name="Клиент Б", phone="+7 928 222-22-22")
        )

        ids = {item.id for item in list_questionnaires(db, owner)}
        assert ids == {one.id, two.id}

    def test_call_center_list_includes_all_questionnaires(self, db):
        staff = _org_user(
            db,
            role=UserRole.CALL_CENTER,
            email="collection@test.local",
            full_name="Сбор документов",
        )
        first = _org_user(
            db,
            email="first@test.local",
            full_name="Первый",
            organization=staff.organization,
        )
        second = _org_user(
            db,
            email="second@test.local",
            full_name="Второй",
            organization=staff.organization,
        )
        one = create_questionnaire(
            db, first, _minimal_payload(full_name="Клиент А", phone="+7 928 111-11-11")
        )
        two = create_questionnaire(
            db, second, _minimal_payload(full_name="Клиент Б", phone="+7 928 222-22-22")
        )

        ids = {item.id for item in list_questionnaires(db, staff)}
        assert ids == {one.id, two.id}
        loaded = get_organization_questionnaire(db, questionnaire_id=one.id, user=staff)
        assert loaded.id == one.id

    def test_operator_list_hides_leads_before_queue_cutoff(self, db):
        operator = _org_user(
            db,
            role=UserRole.OPERATOR,
            email="op-cutoff@test.local",
            full_name="Оператор",
        )
        manager = _org_user(
            db,
            email="mgr-cutoff@test.local",
            full_name="Менеджер",
            organization=operator.organization,
        )
        fresh = create_questionnaire(
            db, manager, _minimal_payload(full_name="Свежий лид", phone="+7 928 311-11-11")
        )
        old = create_questionnaire(
            db, manager, _minimal_payload(full_name="Старый лид", phone="+7 928 322-22-22")
        )
        day_start, _ = local_day_bounds(OPERATOR_QUEUE_FROM)
        old_row = db.get(ClientQuestionnaire, old.id)
        fresh_row = db.get(ClientQuestionnaire, fresh.id)
        assert old_row is not None and fresh_row is not None
        old_row.created_at = day_start - timedelta(hours=1)
        fresh_row.created_at = day_start
        db.commit()

        op_ids = {item.id for item in list_questionnaires(db, operator)}
        assert fresh.id in op_ids
        assert old.id not in op_ids

        mgr_ids = {item.id for item in list_questionnaires(db, manager)}
        assert {fresh.id, old.id} <= mgr_ids

        with pytest.raises(HTTPException) as denied:
            get_organization_questionnaire(db, questionnaire_id=old.id, user=operator)
        assert denied.value.status_code == 404
        assert get_organization_questionnaire(db, questionnaire_id=fresh.id, user=operator).id == fresh.id

        request_call_center_followup(db, manager, old.id)
        assert [row.id for row in list_desk_followups(db, operator)] == [old.id]
        assert get_organization_questionnaire(db, questionnaire_id=old.id, user=operator).id == old.id
        assert old.id in {row.id for row in list_questionnaires(db, operator)}
        cancel_call_center_followup(db, manager, old.id)
        assert not list_desk_followups(db, operator)
        with pytest.raises(HTTPException) as revoked:
            get_organization_questionnaire(db, questionnaire_id=old.id, user=operator)
        assert revoked.value.status_code == 404

    def test_operator_claims_only_matched_repeat_inquiry_without_changing_sales(self, db):
        manager = _org_user(db)
        operator = _org_user(db, role=UserRole.OPERATOR, email="op@test.local", organization=manager.organization)
        other = _org_user(db, role=UserRole.OPERATOR, email="other@test.local", organization=manager.organization)
        foreign = _org_user(db, role=UserRole.OPERATOR, email="foreign@test.local")
        day = local_today() + timedelta(days=1)
        item = create_questionnaire(db, manager, _minimal_payload(notes="Первая запись", appointment_at=day))
        start, _ = local_day_bounds(OPERATOR_QUEUE_FROM)
        item.created_at = start - timedelta(days=5)
        db.commit()
        assert not list_questionnaires(db, operator)
        phone = "+79280000000"
        with pytest.raises(HTTPException) as duplicate:
            create_pool_lead(db, operator, PoolLeadCreate(phone=phone, full_name="Иванов Иван", note="Повторно"))
        assert duplicate.value.status_code == 409
        assert duplicate.value.detail["desk_claim_id"] == str(item.id)
        assert "questionnaire_id" not in duplicate.value.detail
        for person, number in [(operator, "+79281112233"), (foreign, phone), (manager, phone)]:
            with pytest.raises(HTTPException) as rejected:
                claim_desk_lead(db, person, item.id, DeskLeadClaim(phone=number))
            assert rejected.value.status_code in (403, 404)
        saved = claim_desk_lead(db, operator, item.id, DeskLeadClaim(phone=phone, comment="Повторно"))
        assert saved.assigned_manager_id == manager.id and saved.created_by_id == manager.id
        assert saved.desk_owner_id == operator.id and saved.notes == "Первая запись"
        assert saved.appointment_at == day and saved.followup_requested_at is None
        assert saved.followup_by_id is None and saved.brought_by_id is None
        assert saved.comments[0].body == "Повторно" and saved.comments[0].author_id == operator.id
        assert [row.id for row in list_questionnaires(db, operator)] == [item.id]
        assert not list_questionnaires(db, other)
        with pytest.raises(HTTPException) as taken:
            claim_desk_lead(db, other, item.id, DeskLeadClaim(phone=phone))
        assert taken.value.status_code == 409
        edited = update_desk_lead(db, operator, saved.id, DeskLeadUpdate(
            full_name="Иванов Иван", phone=phone, situation="Уточнение"))
        assert edited.notes == "Уточнение" and edited.assigned_manager_id == manager.id
        assert len(list_questionnaires(db, manager)) == 1

    def test_manager_cannot_open_other_manager_questionnaire(self, db):
        first = _org_user(db, email="first@test.local")
        second = _org_user(
            db,
            email="second@test.local",
            organization=first.organization,
        )
        foreign = create_questionnaire(db, first, _minimal_payload())

        with pytest.raises(HTTPException) as error:
            get_organization_questionnaire(db, questionnaire_id=foreign.id, user=second)
        assert error.value.status_code == 404

    def test_manager_sees_questionnaire_of_assigned_client(self, db):
        manager = _org_user(db, email="manager@test.local")
        owner = _org_user(
            db,
            role=UserRole.OWNER,
            email="owner@test.local",
            full_name="Руководитель",
            organization=manager.organization,
        )
        client = _client(db, manager.organization_id, assigned_manager_id=manager.id)
        item = create_questionnaire(
            db,
            owner,
            _minimal_payload(client_id=client.id, full_name="Закреплённый клиент"),
        )

        ids = {row.id for row in list_questionnaires(db, manager)}
        assert item.id in ids
        loaded = get_organization_questionnaire(db, questionnaire_id=item.id, user=manager)
        assert loaded.id == item.id

    def test_manager_cannot_bind_other_manager_client(self, db):
        first = _org_user(db, email="first@test.local")
        second = _org_user(
            db,
            email="second@test.local",
            organization=first.organization,
        )
        client = _client(db, first.organization_id, assigned_manager_id=first.id)

        with pytest.raises(HTTPException) as error:
            create_questionnaire(db, second, _minimal_payload(client_id=client.id))
        assert error.value.status_code == 403


class TestLeadPipeline:
    def test_lead_saves_with_phone_only(self, db):
        user = _org_user(db)
        item = create_questionnaire(db, user, QuestionnaireCreate(phone="+7 928 000-00-00"))
        assert item.full_name == ""
        assert item.lead_status == LeadStatus.NEW
        assert item.assigned_manager_id == user.id
        assert item.call_attempts == 0

    def test_cannot_create_duplicate_lead_by_phone(self, db):
        user = _org_user(db)
        first = create_questionnaire(db, user, _minimal_payload(phone="+7 928 111-22-33"))
        with pytest.raises(HTTPException) as error:
            create_questionnaire(db, user, _minimal_payload(phone="+79281112233", full_name="Другое имя"))
        assert error.value.status_code == 409
        detail = error.value.detail
        assert isinstance(detail, dict)
        assert detail["code"] == "duplicate_questionnaire"
        assert detail["questionnaire_id"] == str(first.id)

    def test_duplicate_of_other_manager_lead_does_not_link_to_it(self, db):
        owner = _org_user(db, email="owner-lead@test.local")
        other = _org_user(db, email="other-lead@test.local", organization=owner.organization)
        create_questionnaire(db, owner, _minimal_payload(phone="+7 928 111-22-33"))
        with pytest.raises(HTTPException) as error:
            create_questionnaire(db, other, _minimal_payload(phone="+79281112233"))
        assert error.value.status_code == 409
        detail = error.value.detail
        assert "questionnaire_id" not in detail
        assert owner.full_name in detail["message"]

    def test_lead_without_phone_is_rejected(self):
        with pytest.raises(ValidationError):
            QuestionnaireCreate(full_name="Иванов Иван", phone="   ")

    def test_no_answer_queues_lead_for_a_later_call(self, db):
        user = _org_user(db)
        item = create_questionnaire(db, user, _minimal_payload())
        future_call = local_today() + timedelta(days=5)
        item = log_questionnaire_call(
            db,
            user,
            item.id,
            QuestionnaireCallCreate(
                outcome=LeadCallOutcome.NO_ANSWER,
                next_call_at=future_call,
                comment="Сбросил",
            ),
        )
        assert item.lead_status == LeadStatus.NO_ANSWER
        assert item.next_call_at == future_call
        assert item.call_attempts == 1
        assert item.last_call_at is not None

        due = list_questionnaires(db, user, due_only=True)
        assert [row.id for row in due] == []

        item = log_questionnaire_call(
            db, user, item.id, QuestionnaireCallCreate(outcome=LeadCallOutcome.NO_ANSWER)
        )
        assert item.next_call_at == local_today() + timedelta(days=1)
        assert item.call_attempts == 2
        assert list_questionnaires(db, user, due_only=True) == []

    def test_appointment_on_create_and_due_filter(self, db):
        user = _org_user(db)
        visit = local_today()
        item = create_questionnaire(
            db,
            user,
            _minimal_payload(
                appointment_at=visit,
                appointment_note="Подойдёт после обеда",
            ),
        )
        assert item.appointment_at == visit
        assert item.appointment_note == "Подойдёт после обеда"
        assert item.lead_status == LeadStatus.IN_PROGRESS
        assert [row.id for row in list_questionnaires(db, user, appointment_due=True)] == [item.id]
        item.appointment_at = visit - timedelta(days=1)
        db.commit()
        assert list_questionnaires(db, user, appointment_due=True) == []
        item.appointment_at = visit
        item.showed_at = datetime.now(timezone.utc)
        db.commit()
        assert list_questionnaires(db, user, appointment_due=True) == []
        item.showed_at = None
        db.commit()

        item = set_questionnaire_appointment(
            db,
            user,
            item.id,
            QuestionnaireAppointmentRequest(appointment_at=date(2099, 1, 15), appointment_note=None),
        )
        assert item.appointment_at == date(2099, 1, 15)
        assert item.lead_status == LeadStatus.IN_PROGRESS
        assert list_questionnaires(db, user, appointment_due=True) == []

        item = set_questionnaire_appointment(
            db,
            user,
            item.id,
            QuestionnaireAppointmentRequest(appointment_at=None, appointment_note=None),
        )
        assert item.appointment_at is None
        response = to_questionnaire_response(item)
        assert response.appointment_at is None

    def test_answered_call_returns_lead_to_work(self, db):
        user = _org_user(db)
        item = create_questionnaire(db, user, _minimal_payload())
        log_questionnaire_call(
            db, user, item.id, QuestionnaireCallCreate(outcome=LeadCallOutcome.NO_ANSWER)
        )
        item = log_questionnaire_call(
            db,
            user,
            item.id,
            QuestionnaireCallCreate(outcome=LeadCallOutcome.ANSWERED, comment="Согласен встретиться"),
        )
        assert item.lead_status == LeadStatus.IN_PROGRESS
        assert item.next_call_at is None

        response = to_questionnaire_response(item)
        assert [call.outcome for call in response.calls] == [
            LeadCallOutcome.ANSWERED,
            LeadCallOutcome.NO_ANSWER,
        ]
        assert response.calls[0].comment == "Согласен встретиться"
        assert response.calls[0].created_by_name == "Менеджер Тестов"

    def test_unqualified_lead_keeps_its_reason_until_reopened(self, db):
        user = _org_user(db)
        item = create_questionnaire(db, user, _minimal_payload())
        item = mark_questionnaire_unqualified(
            db,
            user,
            item.id,
            QuestionnaireUnqualifyRequest(reason="Долг 90 тысяч, банкротство не окупится"),
        )
        assert item.lead_status == LeadStatus.UNQUALIFIED
        assert item.unqualified_reason == "Долг 90 тысяч, банкротство не окупится"
        assert item.unqualified_by_id == user.id
        assert item.next_call_at is None

        item = reopen_questionnaire(db, user, item.id)
        assert item.lead_status == LeadStatus.NEW
        assert item.unqualified_reason is None

    def test_unqualify_reason_cannot_be_blank(self):
        with pytest.raises(ValidationError):
            QuestionnaireUnqualifyRequest(reason="   ")

    def test_converted_lead_cannot_be_marked_unqualified(self, db):
        user = _org_user(db)
        item = create_questionnaire(
            db, user, _minimal_payload(full_name="Иванов Иван Иванович")
        )
        item, _client = create_client_from_questionnaire(
            db, user, item.id, QuestionnaireCreateClientRequest()
        )
        assert item.lead_status == LeadStatus.CONVERTED
        assert item.converted_by_id == user.id

        with pytest.raises(HTTPException) as error:
            mark_questionnaire_unqualified(
                db, user, item.id, QuestionnaireUnqualifyRequest(reason="Передумал")
            )
        assert error.value.status_code == 409

    def test_head_manager_sees_every_lead(self, db):
        head = _org_user(
            db,
            role=UserRole.HEAD_MANAGER,
            email="head@test.local",
            full_name="Начальник Отдела",
        )
        manager = _org_user(
            db,
            email="manager@test.local",
            full_name="Менеджер Тестов",
            organization=head.organization,
        )
        foreign = create_questionnaire(db, manager, _minimal_payload(full_name="Чужой лид"))
        assert foreign.id in {row.id for row in list_questionnaires(db, head)}
        assert get_organization_questionnaire(db, questionnaire_id=foreign.id, user=head).id == foreign.id

    def test_head_manager_conversion_assigns_the_client_to_him(self, db):
        head = _org_user(
            db,
            role=UserRole.HEAD_MANAGER,
            email="head-close@test.local",
            full_name="Шамиль Начальник",
        )
        item = create_questionnaire(
            db,
            head,
            _minimal_payload(full_name="Иванов Иван Иванович", phone="+7 928 333-33-33"),
        )
        _, client = create_client_from_questionnaire(
            db, head, item.id, QuestionnaireCreateClientRequest()
        )
        assert client.assigned_manager_id == head.id

    def test_backfill_links_unassigned_client_to_department_head(self, db):
        from app.models.audit_log import AuditLog
        from app.models.enums import AuditAction
        from app.services.client_assignment import backfill_unassigned_client_managers

        head = _org_user(
            db,
            role=UserRole.HEAD_MANAGER,
            email="head-backfill@test.local",
            full_name="Шамиль Начальник",
        )
        item = create_questionnaire(
            db,
            head,
            _minimal_payload(full_name="Петров Пётр Петрович", phone="+7 928 444-44-44"),
        )
        _, client = create_client_from_questionnaire(
            db, head, item.id, QuestionnaireCreateClientRequest()
        )
        client.assigned_manager_id = None
        direct = Client(
            organization_id=head.organization_id,
            assigned_manager_id=None,
            full_name="Сидоров Сидор Сидорович",
            phone="+79285555555",
            contract_date=date(2026, 11, 1),
            debt_amount=Decimal("0.00"),
            engagement_stage=EngagementStage.BANKRUPTCY,
        )
        db.add(direct)
        db.flush()
        db.add(
            AuditLog(
                organization_id=head.organization_id,
                entity_type="client",
                entity_id=direct.id,
                action=AuditAction.CREATE,
                changed_by=head.id,
            )
        )
        kept = Client(
            organization_id=head.organization_id,
            assigned_manager_id=head.id,
            full_name="Орлов Орёл Орлович",
            phone="+79286666666",
            contract_date=date(2026, 11, 2),
            debt_amount=Decimal("0.00"),
            engagement_stage=EngagementStage.BANKRUPTCY,
        )
        db.add(kept)
        db.commit()
        db.refresh(client)
        assert client.assigned_manager_id is None

        updated = backfill_unassigned_client_managers(db.connection())
        db.expire_all()

        assert updated == 2
        assert db.get(Client, client.id).assigned_manager_id == head.id
        assert db.get(Client, direct.id).assigned_manager_id == head.id
        assert db.get(Client, kept.id).assigned_manager_id == head.id

    def test_only_supervisors_reassign_leads(self, db):
        head = _org_user(
            db,
            role=UserRole.HEAD_MANAGER,
            email="head@test.local",
            full_name="Начальник Отдела",
        )
        first = _org_user(
            db, email="first@test.local", full_name="Первый Менеджер", organization=head.organization
        )
        second = _org_user(
            db, email="second@test.local", full_name="Второй Менеджер", organization=head.organization
        )
        item = create_questionnaire(db, first, _minimal_payload())

        with pytest.raises(HTTPException) as error:
            assign_questionnaire(db, first, item.id, QuestionnaireAssignRequest(manager_id=second.id))
        assert error.value.status_code == 403

        item = assign_questionnaire(
            db, head, item.id, QuestionnaireAssignRequest(manager_id=second.id)
        )
        assert item.assigned_manager_id == second.id
        assert item.id in {row.id for row in list_questionnaires(db, second)}

    def test_daily_stats_split_work_by_manager(self, db):
        head = _org_user(
            db,
            role=UserRole.HEAD_MANAGER,
            email="head@test.local",
            full_name="Начальник Отдела",
        )
        first = _org_user(
            db, email="first@test.local", full_name="Алиев Алий", organization=head.organization
        )
        second = _org_user(
            db, email="second@test.local", full_name="Борисов Борис", organization=head.organization
        )

        one = create_questionnaire(
            db, first, _minimal_payload(full_name="Иванов Иван Иванович", phone="+7 928 111-11-11")
        )
        log_questionnaire_call(
            db, first, one.id, QuestionnaireCallCreate(outcome=LeadCallOutcome.NO_ANSWER)
        )
        log_questionnaire_call(
            db, first, one.id, QuestionnaireCallCreate(outcome=LeadCallOutcome.ANSWERED)
        )
        create_client_from_questionnaire(db, first, one.id, QuestionnaireCreateClientRequest())

        two = create_questionnaire(
            db, second, _minimal_payload(full_name="Петров Пётр", phone="+7 928 222-22-22")
        )
        log_questionnaire_call(
            db, second, two.id, QuestionnaireCallCreate(outcome=LeadCallOutcome.ANSWERED)
        )
        mark_questionnaire_unqualified(
            db, second, two.id, QuestionnaireUnqualifyRequest(reason="Не тот регион")
        )

        stats = daily_lead_stats(db, head)
        by_name = {row.manager_name: row for row in stats.rows}
        assert by_name["Алиев Алий"].leads_added == 1
        assert by_name["Алиев Алий"].calls_total == 2
        assert by_name["Алиев Алий"].calls_answered == 1
        assert by_name["Алиев Алий"].calls_no_answer == 1
        assert by_name["Алиев Алий"].converted == 1
        assert by_name["Борисов Борис"].unqualified == 1
        assert stats.totals.calls_total == 3
        assert stats.totals.leads_added == 2

        own = daily_lead_stats(db, second)
        assert [row.manager_name for row in own.rows] == ["Борисов Борис"]
        assert own.totals.calls_total == 1

    def test_lead_counts_by_day_for_supervisors(self, db):
        from datetime import timedelta

        from app.core.time import local_today
        from app.services.questionnaires import lead_counts_by_day
        from fastapi import HTTPException

        head = _org_user(
            db,
            role=UserRole.HEAD_MANAGER,
            email="head-days@test.local",
            full_name="Начальник Отдела",
        )
        first = _org_user(
            db,
            email="first-days@test.local",
            full_name="Алиев Алий",
            organization=head.organization,
        )
        second = _org_user(
            db,
            email="second-days@test.local",
            full_name="Борисов Борис",
            organization=head.organization,
        )
        create_questionnaire(db, first, _minimal_payload(full_name="Один", phone="+7 928 111-11-11"))
        create_questionnaire(db, first, _minimal_payload(full_name="Два", phone="+7 928 222-22-22"))
        create_questionnaire(db, second, _minimal_payload(full_name="Три", phone="+7 928 333-33-33"))

        today = local_today()
        counts = lead_counts_by_day(db, head, date_from=today, date_to=today)
        assert counts.totals == 3
        assert counts.rows[0].day == today
        assert counts.rows[0].leads_added == 3
        by_name = {row.manager_name: row.leads_added for row in counts.rows[0].by_manager}
        assert by_name["Алиев Алий"] == 2
        assert by_name["Борисов Борис"] == 1

        filtered = lead_counts_by_day(
            db, head, date_from=today, date_to=today, manager_id=first.id
        )
        assert filtered.totals == 2

        with pytest.raises(HTTPException) as forbidden:
            lead_counts_by_day(db, first, date_from=today, date_to=today)
        assert forbidden.value.status_code == 403

        with pytest.raises(HTTPException) as too_long:
            lead_counts_by_day(
                db,
                head,
                date_from=today - timedelta(days=100),
                date_to=today,
            )
        assert too_long.value.status_code == 422

    def test_list_filters_by_created_on(self, db):
        from datetime import timedelta

        from app.core.time import local_today

        head = _org_user(
            db,
            role=UserRole.HEAD_MANAGER,
            email="head-created-on@test.local",
            full_name="Начальник",
        )
        manager = _org_user(
            db,
            email="mgr-created-on@test.local",
            full_name="Менеджер",
            organization=head.organization,
        )
        today_item = create_questionnaire(db, manager, _minimal_payload(full_name="Сегодняшний"))
        today = local_today()
        rows = list_questionnaires(db, head, created_on=today)
        assert {item.id for item in rows} == {today_item.id}
        rows_by_author = list_questionnaires(
            db, head, created_on=today, created_by_id=manager.id
        )
        assert {item.id for item in rows_by_author} == {today_item.id}
        empty = list_questionnaires(db, head, created_on=today - timedelta(days=40))
        assert empty == []

    def test_operator_books_visit_and_assigns_manager(self, db):
        from app.services.notifications import list_notifications, today_appointment_count

        operator = _org_user(
            db,
            role=UserRole.OPERATOR,
            email="desk@test.local",
            full_name="Оператор Колл-центра",
        )
        author = _org_user(
            db,
            email="author@test.local",
            full_name="Автор Лида",
            organization=operator.organization,
        )
        manager = _org_user(
            db,
            email="desk-manager@test.local",
            full_name="Менеджер Приёма",
            organization=operator.organization,
        )
        item = create_questionnaire(
            db,
            author,
            _minimal_payload(full_name="Сидорова Анна", phone="+7 928 777-77-77"),
        )
        assert item.id in {row.id for row in list_questionnaires(db, operator)}

        with pytest.raises(HTTPException) as denied:
            assign_questionnaire(
                db, author, item.id, QuestionnaireAssignRequest(manager_id=manager.id)
            )
        assert denied.value.status_code == 403

        item = assign_questionnaire(
            db, operator, item.id, QuestionnaireAssignRequest(manager_id=manager.id)
        )
        assert item.assigned_manager_id == manager.id
        assert item.followup_by_id == operator.id
        assert item.id in {row.id for row in list_questionnaires(db, operator)}
        assigned = list_notifications(db, manager)
        assert [note.kind for note in assigned.items] == ["lead_assigned"]

        item = set_questionnaire_appointment(
            db,
            operator,
            item.id,
            QuestionnaireAppointmentRequest(
                appointment_at=local_today(),
                appointment_note="После обеда",
            ),
        )
        assert today_appointment_count(db, operator) == 1
        # Даже старые записи без времени видны менеджеру до подтверждения.
        assert today_appointment_count(db, manager) == 1
        desk = list_notifications(db, operator)
        assert len(desk.today_appointments) == 1
        assert desk.today_appointments[0].full_name == "Сидорова Анна"
        assert desk.today_appointments[0].assigned_manager_name == "Менеджер Приёма"
        assert desk.today_appointments[0].appointment_note == "После обеда"

        manager_notes = list_notifications(db, manager)
        assert "lead_appointment" not in [note.kind for note in manager_notes.items]

        item = confirm_visit(db, operator, item.id)
        assert item.appointment_confirmed_at is not None
        manager_notes = list_notifications(db, manager)
        assert "lead_appointment" in [note.kind for note in manager_notes.items]
        assert today_appointment_count(db, manager) == 1
        assert list_notifications(db, operator).today_appointments[0].needs_confirm is False

        set_questionnaire_appointment(
            db,
            operator,
            item.id,
            QuestionnaireAppointmentRequest(appointment_at=date(2099, 5, 1), appointment_note=None),
        )
        assert today_appointment_count(db, operator) == 0
        assert list_notifications(db, operator).today_appointments == []

    def test_desk_lead_books_without_bankruptcy_form(self, db):
        operator = _org_user(
            db,
            role=UserRole.OPERATOR,
            email="desk-form@test.local",
            full_name="Оператор Формы",
        )
        manager = _org_user(
            db,
            email="desk-form-manager@test.local",
            full_name="Менеджер Приёма",
            organization=operator.organization,
        )
        office = _org_user(
            db,
            email="desk-form-office@test.local",
            full_name="Офис Менеджер",
            organization=operator.organization,
        )
        with pytest.raises(HTTPException) as denied:
            create_desk_lead(
                db,
                office,
                DeskLeadCreate(
                    phone="+79286666666",
                    situation="Долги по кредитам",
                    disposition="no_answer",
                ),
            )
        assert denied.value.status_code == 403

        item = create_desk_lead(
            db,
            operator,
            DeskLeadCreate(
                phone="+79286666666",
                full_name="Ахмад",
                situation="Кредиты на 800 тысяч, может прийти в четверг",
                disposition="booked",
                appointment_at=local_today(),
                appointment_note="После обеда",
                manager_id=manager.id,
            ),
        )
        assert item.lead_status == LeadStatus.IN_PROGRESS
        assert item.notes.startswith("Кредиты")
        assert item.appointment_at == local_today()
        assert item.assigned_manager_id == manager.id
        assert item.followup_by_id == operator.id
        assert item.call_attempts == 1
        assert item.debts  # пустые строки анкеты остаются, колл-центр их не заполняет
        assert item.id in {row.id for row in list_questionnaires(db, operator)}

        item = update_desk_lead(
            db,
            operator,
            item.id,
            DeskLeadUpdate(
                phone="+79286666666",
                full_name="Ахмад",
                situation="Кредиты на 800 тысяч, паспорт с собой",
            ),
        )
        assert item.notes == "Кредиты на 800 тысяч, паспорт с собой"
        assert to_questionnaire_response(item).notes == item.notes

        callback = create_desk_lead(
            db,
            operator,
            DeskLeadCreate(
                phone="+79287770000",
                situation="Подумает до пятницы",
                disposition="callback",
                next_call_at=local_today() + timedelta(days=2),
            ),
        )
        assert callback.lead_status == LeadStatus.IN_PROGRESS
        assert callback.next_call_at == local_today() + timedelta(days=2)
        assert callback.appointment_at is None

        lost = create_desk_lead(
            db,
            operator,
            DeskLeadCreate(
                phone="+79287771111",
                situation="Долг меньше порога",
                disposition="not_fit",
                reason="Сумма долга слишком маленькая",
            ),
        )
        assert lost.lead_status == LeadStatus.UNQUALIFIED

    def test_manager_can_mark_showed_without_appointment_or_contract(self, db):
        manager = _org_user(db, email="walkin-manager@test.local", full_name="Менеджер")
        item = create_questionnaire(
            db,
            manager,
            QuestionnaireCreate(full_name="Визит Без Записи", phone="+79280001234"),
        )
        assert item.appointment_at is None
        assert item.client_id is None
        marked = mark_showed(db, manager, item.id)
        assert marked.showed_at is not None
        assert marked.appointment_at == local_today()
        assert marked.client_id is None
        assert marked.lead_status != LeadStatus.CONVERTED

    def test_direct_and_confirmed_bookings_credit_only_actual_visits(self, db):
        from app.models.client import MANAGER_COMMISSION_FOR_CALL_CENTER_CLIENT
        from app.services.questionnaires import call_center_payouts
        from app.services.manager_first_commissions import (
            get_manager_first_commissions_overview,
            office_manager_commission,
        )

        operator = _org_user(db, role=UserRole.OPERATOR, email="fee-op@test.local", full_name="Оператор")
        manager = _org_user(
            db,
            email="fee-manager@test.local",
            full_name="Менеджер Сбора",
            organization=operator.organization,
        )
        plain = create_desk_lead(
            db,
            operator,
            DeskLeadCreate(
                phone="+79280001122",
                full_name="Петров Пётр Петрович",
                situation="Кредиты",
                disposition="booked",
                appointment_at=local_today(),
                manager_id=manager.id,
            ),
        )
        assert plain.appointment_confirmed_at is None
        assert call_center_payouts(db, operator).total_amount == 0
        plain = mark_showed(db, manager, plain.id)
        assert plain.showed_at is not None
        assert plain.brought_by_id == operator.id
        mark_showed(db, manager, plain.id)
        assert call_center_payouts(db, operator).total_amount == 500

        item = create_desk_lead(
            db,
            operator,
            DeskLeadCreate(
                phone="+79280001123",
                full_name="Петров Пётр Петрович",
                situation="Кредиты, дожим",
                disposition="booked",
                appointment_at=local_today(),
                manager_id=manager.id,
            ),
        )
        item = confirm_visit(db, operator, item.id)
        item = mark_showed(db, manager, item.id)
        assert item.brought_by_id == operator.id

        item, client = create_client_from_questionnaire(
            db,
            manager,
            item.id,
            QuestionnaireCreateClientRequest(contract_date=local_today()),
        )
        assert client.brought_by_id == operator.id
        client.engagement_stage = EngagementStage.BANKRUPTCY
        db.commit()
        assert office_manager_commission(client) == MANAGER_COMMISSION_FOR_CALL_CENTER_CLIENT
        overview = get_manager_first_commissions_overview(
            db, manager, month=local_today().strftime("%Y-%m")
        )
        amounts = [row.amount for group in overview.managers for row in group.clients]
        assert MANAGER_COMMISSION_FOR_CALL_CENTER_CLIENT in amounts
        assert amounts[0] == MANAGER_COMMISSION_FOR_CALL_CENTER_CLIENT
        assert overview.managers[0].clients[0].call_center_fee == Decimal("1000.00")
        assert amounts[0] == 9000
        from app.services.payroll import _commissions

        assert call_center_payouts(db, operator).total_amount == 2000
        lines = _commissions(db, operator.organization_id, local_today().strftime("%Y-%m"),
                             {operator.id: operator.full_name, manager.id: manager.full_name})
        assert {line.employee_id: line.accrued for line in lines} == {manager.id: 9000, operator.id: 2000}

    def test_owner_confirm_keeps_call_center_credit(self, db):
        operator = _org_user(db, role=UserRole.OPERATOR, email="own-op@test.local", full_name="Оператор")
        owner = _org_user(
            db,
            role=UserRole.OWNER,
            email="own-owner@test.local",
            full_name="Руководитель",
            organization=operator.organization,
        )
        manager = _org_user(
            db,
            email="own-manager@test.local",
            full_name="Менеджер",
            organization=operator.organization,
        )
        item = create_desk_lead(
            db,
            operator,
            DeskLeadCreate(
                phone="+79280004455",
                full_name="Контроль Явки",
                situation="Кредиты",
                disposition="booked",
                appointment_at=local_today(),
                manager_id=manager.id,
            ),
        )
        item = confirm_visit(db, owner, item.id)
        assert item.followup_by_id == operator.id
        assert item.appointment_confirmed_at is not None
        item = mark_showed(db, owner, item.id)
        assert item.brought_by_id == operator.id
        from app.services.questionnaires import call_center_payouts

        assert call_center_payouts(db, owner).total_amount == 500
        mark_showed(db, owner, item.id)
        assert call_center_payouts(db, operator).total_amount == 500
        with pytest.raises(HTTPException) as denied:
            confirm_visit(db, manager, item.id)
        assert denied.value.status_code == 403

    def test_manager_sends_lead_to_call_center_followup(self, db):
        operator = _org_user(db, role=UserRole.OPERATOR, email="push-op@test.local", full_name="Оператор")
        manager = _org_user(
            db,
            email="push-manager@test.local",
            full_name="Менеджер",
            organization=operator.organization,
        )
        item = create_questionnaire(
            db,
            manager,
            QuestionnaireCreate(full_name="Сидоров Сидор", phone="+79280007788"),
        )
        assert item.brought_by_id is None
        item = request_call_center_followup(db, manager, item.id)
        assert item.followup_requested_at is not None
        assert item.brought_by_id is None
        assert item.lead_status == LeadStatus.IN_PROGRESS
        visible = list_questionnaires(db, operator)
        handed = next(row for row in visible if row.id == item.id)
        assert handed.followup_requested_at is not None
        note = db.scalar(
            select(Notification).where(
                Notification.recipient_id == operator.id,
                Notification.kind == "lead_followup",
            )
        )
        assert note is not None
        assert note.questionnaire_id == item.id
        assert note.link == f"/questionnaires?followup={item.id}"
        from app.services.notifications import list_notifications
        from app.api.questionnaires import get_desk_followups

        note.link = f"/questionnaires/{item.id}"
        db.commit()
        assert list_notifications(db, operator).items[0].link == f"/questionnaires?followup={item.id}"
        assert get_desk_followups(current_user=operator, db=db)[0].id == item.id
        with pytest.raises(HTTPException) as denied:
            request_call_center_followup(db, operator, item.id)
        assert denied.value.status_code == 403

    def test_manager_can_cancel_call_center_followup(self, db):
        operator = _org_user(db, role=UserRole.OPERATOR, email="cancel-op@test.local", full_name="Оператор")
        manager = _org_user(
            db,
            email="cancel-manager@test.local",
            full_name="Менеджер",
            organization=operator.organization,
        )
        item = create_questionnaire(
            db,
            manager,
            QuestionnaireCreate(full_name="Котов Кот", phone="+79280005544"),
        )
        item = request_call_center_followup(db, manager, item.id)
        assert item.followup_requested_at is not None
        cancelled = cancel_call_center_followup(db, manager, item.id)
        assert cancelled.followup_requested_at is None
        visible = list_questionnaires(db, operator)
        row = next(row for row in visible if row.id == item.id)
        assert row.followup_requested_at is None
        again = cancel_call_center_followup(db, manager, item.id)
        assert again.followup_requested_at is None
        with pytest.raises(HTTPException) as denied:
            cancel_call_center_followup(db, operator, item.id)
        assert denied.value.status_code == 403

    def test_existing_client_anketa_can_be_sent_to_followup(self, db):
        operator = _org_user(db, role=UserRole.OPERATOR, email="old-op@test.local", full_name="Оператор")
        manager = _org_user(
            db,
            email="old-manager@test.local",
            full_name="Менеджер",
            organization=operator.organization,
        )
        item = create_questionnaire(
            db,
            manager,
            QuestionnaireCreate(full_name="Орлов Олег Петрович", phone="+79280006677"),
        )
        item, _client = create_client_from_questionnaire(
            db,
            manager,
            item.id,
            QuestionnaireCreateClientRequest(),
        )
        assert item.lead_status == LeadStatus.CONVERTED
        item = request_call_center_followup(db, manager, item.id)
        assert item.id in {row.id for row in list_desk_followups(db, operator)}
        assert item.lead_status == LeadStatus.CONVERTED
        assert item.followup_requested_at is not None
        assert item.brought_by_id is None
        visible = list_questionnaires(db, operator)
        handed = next(row for row in visible if row.id == item.id)
        assert handed.followup_requested_at is not None

    def test_kanban_stage_moves_instant(self, db):
        operator = _org_user(db, role=UserRole.OPERATOR, email="kanban-op@test.local", full_name="Оператор")
        manager = _org_user(
            db,
            email="kanban-manager@test.local",
            full_name="Менеджер",
            organization=operator.organization,
        )
        item = create_questionnaire(
            db,
            manager,
            QuestionnaireCreate(full_name="Канбан Клиент", phone="+79280009900"),
        )
        booked = move_questionnaire_stage(
            db, operator, item.id, QuestionnaireStageMove(stage="booked")
        )
        assert booked.lead_status == LeadStatus.IN_PROGRESS
        assert booked.appointment_at == local_today() + timedelta(days=1)
        assert booked.assigned_manager_id == manager.id
        assert booked.followup_by_id == operator.id
        assert booked.brought_by_id is None

        lost = move_questionnaire_stage(
            db, operator, booked.id, QuestionnaireStageMove(stage="lost")
        )
        assert lost.lead_status == LeadStatus.UNQUALIFIED
        assert lost.unqualified_reason == STAGE_UNQUALIFY_REASON
        assert lost.appointment_at is None

        talk = move_questionnaire_stage(
            db, operator, lost.id, QuestionnaireStageMove(stage="talk")
        )
        assert talk.lead_status == LeadStatus.IN_PROGRESS
        assert talk.unqualified_reason is None

        converted, _client = create_client_from_questionnaire(
            db,
            manager,
            talk.id,
            QuestionnaireCreateClientRequest(),
        )
        with pytest.raises(HTTPException) as blocked:
            move_questionnaire_stage(
                db, operator, converted.id, QuestionnaireStageMove(stage="callback")
            )
        assert blocked.value.status_code == 409

    def test_rebook_then_second_miss_closes(self, db):
        operator = _org_user(db, role=UserRole.OPERATOR, email="miss-op@test.local", full_name="Оператор")
        manager = _org_user(
            db,
            email="miss-manager@test.local",
            full_name="Менеджер",
            organization=operator.organization,
        )
        item = create_desk_lead(
            db,
            operator,
            DeskLeadCreate(
                phone="+79280002233",
                full_name="Орлов Олег",
                situation="Долги",
                disposition="booked",
                appointment_at=local_today() - timedelta(days=1),
                manager_id=manager.id,
            ),
        )
        item = rebook_visit(
            db,
            operator,
            item.id,
            VisitRebookRequest(
                appointment_at=local_today() + timedelta(days=1),
                manager_id=manager.id,
                appointment_note="Паспорт",
            ),
        )
        assert item.no_show_count == 1
        assert item.appointment_confirmed_at is None
        stored = db.get(ClientQuestionnaire, item.id)
        stored.appointment_at = local_today() - timedelta(days=1)
        db.commit()
        rows = list_questionnaires(db, operator)
        closed = next(row for row in rows if row.id == item.id)
        assert closed.lead_status == LeadStatus.UNQUALIFIED
        assert closed.unqualified_reason == "Вторая неявка"

    def test_only_consecutive_unanswered_calls_close_and_reopen_starts_over(self, db):
        manager = _org_user(db)
        item = create_questionnaire(db, manager, _minimal_payload())

        def call(outcome):
            return log_questionnaire_call(db, manager, item.id, QuestionnaireCallCreate(outcome=outcome))

        for _ in range(3):
            call("answered")
        for _ in range(3):
            assert call("no_answer").lead_status == LeadStatus.NO_ANSWER
        assert call("answered").no_answer_streak == 0
        for _ in range(3):
            assert call("no_answer").lead_status == LeadStatus.NO_ANSWER
        item.no_answer_streak = None  # существующая анкета после миграции
        db.commit()
        assert call("no_answer").lead_status == LeadStatus.UNQUALIFIED
        assert item.call_attempts == 11
        reopen_questionnaire(db, manager, item.id)
        assert call("no_answer").lead_status == LeadStatus.NO_ANSWER
        assert item.no_answer_streak == 1 and item.call_attempts == 12

    def test_answered_call_can_be_due(self, db):
        user = _org_user(db)
        item = create_questionnaire(db, user, _minimal_payload())
        log_questionnaire_call(db, user, item.id, QuestionnaireCallCreate(
            outcome="answered", next_call_at=local_today(), next_call_time="14:30"))
        assert item.lead_status == LeadStatus.IN_PROGRESS
        assert list_questionnaires(db, user, due_only=True) == [item]
        item.next_call_at = local_today() + timedelta(days=1)
        db.commit()
        assert not list_questionnaires(db, user, due_only=True)
        item.next_call_at = local_today()
        item.lead_status = LeadStatus.CONVERTED
        db.commit()
        assert not list_questionnaires(db, user, due_only=True)

    def test_phone_change_cannot_duplicate_another_questionnaire(self, db):
        manager = _org_user(db)
        create_questionnaire(db, manager, _minimal_payload())
        item = create_questionnaire(db, manager, _minimal_payload(phone="+79280000002"))
        with pytest.raises(HTTPException) as exc:
            update_questionnaire(db, manager, item.id, QuestionnaireUpdate(phone="8 (928) 000-00-00"))
        assert exc.value.status_code == 409
        assert item.phone == "+79280000002" and item.full_name == "Иванов Иван"
        update_questionnaire(db, manager, item.id, QuestionnaireUpdate(phone="+7 (928) 000-00-02"))
        update_questionnaire(db, manager, item.id, QuestionnaireUpdate(phone="+79280000003"))
        assert item.phone == "+79280000003"

    def test_new_questionnaire_requires_time_and_edits_preserve_booking(self, db):
        from app.api.questionnaires import post_questionnaire

        manager = _org_user(db)
        day = local_today() + timedelta(days=1)
        with pytest.raises(HTTPException) as exc:
            post_questionnaire(_minimal_payload(appointment_at=day), manager, db)
        assert exc.value.status_code == 422
        item = post_questionnaire(_minimal_payload(appointment_at=day, appointment_time="15:10",
                                  appointment_kind="civil", appointment_note="Документы"), manager, db)
        saved = update_questionnaire(db, manager, item.id, QuestionnaireUpdate(phone=item.phone, notes="Обновлено"))
        assert saved.appointment_at == day and saved.appointment_time == "15:10"
        assert saved.appointment_kind == "civil" and saved.appointment_note == "Документы"

    def test_cancelled_desk_booking_does_not_credit_walk_in(self, db):
        manager = _org_user(db)
        operator = _org_user(db, role=UserRole.OPERATOR, organization=manager.organization, email="op@test.local")
        item = create_desk_lead(db, operator, DeskLeadCreate(
            phone="+79280000005", situation="Вопрос", disposition="booked",
            appointment_at=local_today(), manager_id=manager.id,
        ))
        set_questionnaire_appointment(db, manager, item.id, QuestionnaireAppointmentRequest())
        assert item.appointment_booked_by_id is None
        assert mark_showed(db, manager, item.id).brought_by_id is None

    def test_fourth_no_answer_closes_lead(self, db):
        operator = _org_user(db, role=UserRole.OPERATOR, email="na-op@test.local", full_name="Оператор")
        item = create_questionnaire(
            db,
            operator,
            _minimal_payload(full_name="Тихий", phone="+7 928 000-33-44"),
        )
        for _ in range(3):
            item = log_questionnaire_call(
                db,
                operator,
                item.id,
                QuestionnaireCallCreate(outcome=LeadCallOutcome.NO_ANSWER),
            )
            assert item.lead_status == LeadStatus.NO_ANSWER
        item = log_questionnaire_call(
            db,
            operator,
            item.id,
            QuestionnaireCallCreate(outcome=LeadCallOutcome.NO_ANSWER),
        )
        assert item.lead_status == LeadStatus.UNQUALIFIED
        assert item.call_attempts == 4


class TestQuestionnairePdf:
    def test_empty_property_prints_absent(self):
        assert display_or_absent(None) == "Отсутствует"
        assert display_or_absent("   ") == "Отсутствует"
        assert display_or_absent("Квартира") == "Квартира"

    def test_pdf_starts_with_header_and_contains_name(self, db):
        user = _org_user(db)
        item = create_questionnaire(
            db,
            user,
            QuestionnaireCreate(full_name="Петров Пётр", phone="+7 928 111-22-33"),
        )
        content = build_questionnaire_pdf(item)
        assert content.startswith(b"%PDF")
        assert len(content) > 1000
