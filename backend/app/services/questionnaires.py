from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from uuid import UUID
from urllib.parse import quote

from fastapi import HTTPException, status
from pydantic import ValidationError
from sqlalchemy import exists, func, or_, select, update
from sqlalchemy.orm import Session, defer, joinedload, selectinload, with_expression

from app.core.time import local_day_bounds, local_now, local_today, to_local_date
from app.models.client import (
    CALL_CENTER_RATES_FROM,
    call_center_contract_fee,
    CALL_CENTER_POOL_CLIENT_FEE,
    CALL_CENTER_POOL_CONTRACT_FEE,
    CIVIL_CALL_CENTER_SHARE,
    Client,
)
from app.models.civil_case import CivilCase
from app.models.client_questionnaire import (
    ClientQuestionnaire,
    PoolLeadAssignment,
    QuestionnaireCall,
    QuestionnaireComment,
)
from app.models.enums import (
    AuditAction,
    ClientStatus,
    EngagementStage,
    LeadCallOutcome,
    LeadStatus,
    OrganizationType,
    UserRole,
)
from app.models.user import User
from app.models.payroll import PayrollEntry
from app.services.phone import normalize_phone, month_bounds
from app.schemas.questionnaire import (
    DeskMove,
    FollowupResult,
    DeskLeadCreate,
    DeskLeadClaim,
    DeskLeadUpdate,
    PoolLeadAccept,
    PoolLeadCreate,
    PoolLeadReassign,
    PoolLeadTransfer,
    LeadCountsByDayResponse,
    LeadDayCountManager,
    LeadDayCountRow,
    LeadStatsResponse,
    LeadStatsRow,
    CallCenterPayoutItem,
    CallCenterPayouts,
    PoolManagerStat,
    QuestionnaireAppointmentRequest,
    QuestionnaireAssignRequest,
    VisitRebookRequest,
    QuestionnaireBase,
    QuestionnaireBrief,
    QuestionnaireCallCreate,
    QuestionnaireCallResponse,
    QuestionnaireCommentCreate,
    QuestionnaireCommentResponse,
    QuestionnaireCreate,
    QuestionnaireCreateClientRequest,
    QuestionnaireManagerOption,
    QuestionnaireResponse,
    QuestionnaireStageMove,
    QuestionnaireUnqualifyRequest,
    QuestionnaireUpdate,
)
from app.services.lead_distribution import (
    POOL_ASSIGN_ROLES,
    distribution_for_update,
    on_shift as _on_shift,
    pool_managers,
    weighted_assignee,
)
from app.services.access import ensure_client_read_access, ensure_client_write_access
from app.services.agent_ranking import sync_agent_ranking_for_client
from app.services.agents import active_curator_id
from app.services.audit import log_audit
from app.services.client_duplicates import (
    INCOMPLETE_PHONE_MESSAGE,
    duplicate_client_payload,
    find_existing_client,
    phone_has_minimum_digits,
    phones_equivalent,
)
from app.services.document_collection import create_document_collection
from app.services.funnel import try_ensure_first_payment_task_for_manager_client
from app.services.notifications import (
    followup_link,
    lead_title,
    notify,
    notify_agent_about_lead,
    notify_office_about_agent_lead,
    preview,
)
from app.services.operator_visits import credited_visits
from app.services.questionnaire_defaults import empty_assets, empty_debts, empty_documents
from app.services.appointment_reminders import validate_appointment
from app.services.validation import FULL_NAME_RE, validate_full_name, validate_phone_required


def _no_registered_marriage_history(divorce_info: str | None) -> bool:
    text = (divorce_info or "").strip().lower()
    return not text or text in {
        "нет",
        "отсутствует",
        "не состоял",
        "не состояла",
        "не был",
        "не была",
    }


def _family_logic_fields(payload: QuestionnaireBase) -> dict[str, object]:
    if payload.is_married is True:
        return {
            "divorce_info": None,
            "income_spouse": payload.income_spouse,
            "property_spouse": payload.property_spouse,
        }
    if payload.is_married is False:
        divorced = not _no_registered_marriage_history(payload.divorce_info)
        return {
            "divorce_info": payload.divorce_info,
            "income_spouse": None,
            "property_spouse": payload.property_spouse if divorced else None,
        }
    return {
        "divorce_info": payload.divorce_info,
        "income_spouse": payload.income_spouse,
        "property_spouse": payload.property_spouse,
    }


LEAD_SUPERVISOR_ROLES = {UserRole.OWNER, UserRole.HEAD_MANAGER}
LEAD_OWNER_ROLES = {UserRole.MANAGER, UserRole.HEAD_MANAGER}
# Руководитель, начальник отдела и колл-центр закрепляют лида за менеджером.
LEAD_ASSIGN_ROLES = LEAD_SUPERVISOR_ROLES | {UserRole.OPERATOR}
LEAD_STATS_ROLES = [UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OWNER, UserRole.AGENT]
# Старый бэклог без примечаний колл-центру не показываем — работаем с лидами с этой даты.
OPERATOR_QUEUE_FROM = date(2026, 12, 1)


def ensure_bankruptcy_org(user: User) -> None:
    organization = user.organization
    if organization is None or organization.organization_type != OrganizationType.BANKRUPTCY:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Анкеты доступны только в юридическом контуре",
        )


AGENT_DUPLICATE_MESSAGE = (
    "Клиент с этим телефоном уже есть в базе компании — повторно завести его нельзя."
)


def _operator_queue_visible(item: ClientQuestionnaire) -> bool:
    return any(value is not None and to_local_date(value) >= OPERATOR_QUEUE_FROM
               for value in (item.created_at, item.followup_requested_at))


def manager_can_access_questionnaire(item: ClientQuestionnaire, user: User) -> bool:
    """Менеджер видит свои лиды, анкеты закреплённых за ним клиентов и лиды своих
    удалённых менеджеров (куратор удалённых менеджеров — лиды всех агентов). Агент — только тех, кого привёл сам. Руководитель,
    начальник отдела и сотрудник сбора документов видят все анкеты организации.
    Колл-центр — новые анкеты и явно переданные на дожим с OPERATOR_QUEUE_FROM."""
    if user.role == UserRole.AGENT:
        return item.source_agent_id == user.id
    if user.role == UserRole.OPERATOR:
        return item.desk_owner_id == user.id or _operator_queue_visible(item)
    if user.role != UserRole.MANAGER:
        return True
    if item.created_by_id == user.id or item.assigned_manager_id == user.id:
        return True
    if user.is_agent_curator and item.source_agent_id is not None:
        return True
    agent = item.source_agent
    if agent is not None and agent.curator_id == user.id:
        return True
    client = item.client
    return client is not None and client.assigned_manager_id == user.id


def _apply_questionnaire_visibility_filter(stmt, user: User):
    if user.role == UserRole.AGENT:
        return stmt.where(ClientQuestionnaire.source_agent_id == user.id)
    if user.role == UserRole.OPERATOR:
        day_start, _ = local_day_bounds(OPERATOR_QUEUE_FROM)
        return stmt.where(or_(ClientQuestionnaire.desk_owner_id == user.id,
                              ClientQuestionnaire.created_at >= day_start,
                              ClientQuestionnaire.followup_requested_at >= day_start))
    if user.role != UserRole.MANAGER:
        return stmt
    assigned_to_manager = exists(
        select(Client.id).where(
            Client.id == ClientQuestionnaire.client_id,
            Client.assigned_manager_id == user.id,
        )
    )
    curated_agent = (
        ClientQuestionnaire.source_agent_id.is_not(None)
        if user.is_agent_curator
        else exists(
            select(User.id).where(
                User.id == ClientQuestionnaire.source_agent_id,
                User.curator_id == user.id,
            )
        )
    )
    return stmt.where(
        or_(
            ClientQuestionnaire.created_by_id == user.id,
            ClientQuestionnaire.assigned_manager_id == user.id,
            assigned_to_manager,
            curated_agent,
        )
    )


def _questionnaire_load_options():
    return (
        joinedload(ClientQuestionnaire.created_by),
        joinedload(ClientQuestionnaire.assigned_manager),
        joinedload(ClientQuestionnaire.source_agent),
        joinedload(ClientQuestionnaire.client),
        selectinload(ClientQuestionnaire.calls).joinedload(QuestionnaireCall.created_by),
        selectinload(ClientQuestionnaire.comments).joinedload(QuestionnaireComment.author),
    )


MAX_NO_ANSWER = 4
SECOND_NO_SHOW_REASON = "Вторая неявка"
NO_ANSWER_LIMIT_REASON = "Не дозвонились за 4 попытки"
_OPEN_VISIT_STATUSES = (
    LeadStatus.NEW,
    LeadStatus.IN_PROGRESS,
    LeadStatus.NO_ANSWER,
)


def close_second_no_shows(db: Session, organization_id: UUID) -> None:
    """Вторая сорванная дата закрывает лид сама, когда очередь открывают утром."""
    today = local_today()
    rows = list(
        db.scalars(
            select(ClientQuestionnaire).with_for_update(skip_locked=True).where(
                ClientQuestionnaire.organization_id == organization_id,
                ClientQuestionnaire.lead_status.in_(_OPEN_VISIT_STATUSES),
                ClientQuestionnaire.appointment_at.is_not(None),
                ClientQuestionnaire.appointment_at < today,
                ClientQuestionnaire.showed_at.is_(None),
                ClientQuestionnaire.no_show_count >= 1,
            )
        )
    )
    if not rows:
        return
    now = datetime.now(timezone.utc)
    for item in rows:
        item.lead_status = LeadStatus.UNQUALIFIED
        item.unqualified_reason = SECOND_NO_SHOW_REASON
        item.unqualified_at = now
        _stop_lost_lead(db, item, now)
    db.commit()


def get_organization_questionnaire(
    db: Session,
    *,
    questionnaire_id: UUID,
    user: User,
    for_update: bool = False,
) -> ClientQuestionnaire:
    if not for_update:
        close_second_no_shows(db, user.organization_id)
    stmt = (
        select(ClientQuestionnaire)
        .options(*_questionnaire_load_options())
        # Журнал звонков дописывается отдельными вставками, поэтому коллекцию
        # нужно перечитывать, а не брать из identity map.
        .execution_options(populate_existing=True)
        .where(
            ClientQuestionnaire.id == questionnaire_id,
            ClientQuestionnaire.organization_id == user.organization_id,
            ClientQuestionnaire.archived_at.is_(None),
        )
    )
    if for_update:
        stmt = stmt.with_for_update(of=ClientQuestionnaire)
    item = db.scalar(stmt)
    if item is None or not manager_can_access_questionnaire(item, user):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Анкета не найдена")
    return item


def list_questionnaires(
    db: Session,
    user: User,
    *,
    client_id: UUID | None = None,
    search: str | None = None,
    lead_status: LeadStatus | None = None,
    manager_id: UUID | None = None,
    created_by_id: UUID | None = None,
    created_on: date | None = None,
    due_only: bool = False,
    appointment_due: bool = False,
    page: int | None = None,
    page_size: int | None = None,
) -> list[ClientQuestionnaire]:
    close_second_no_shows(db, user.organization_id)
    stmt = (
        select(ClientQuestionnaire)
        .options(*_questionnaire_load_options())
        .where(
            ClientQuestionnaire.organization_id == user.organization_id,
            ClientQuestionnaire.archived_at.is_(None),
        )
        .order_by(ClientQuestionnaire.created_at.desc())
    )
    stmt = _apply_questionnaire_visibility_filter(stmt, user)
    if client_id is not None:
        stmt = stmt.where(ClientQuestionnaire.client_id == client_id)
    if lead_status is not None:
        stmt = stmt.where(ClientQuestionnaire.lead_status == lead_status)
    if manager_id is not None:
        stmt = stmt.where(
            or_(
                ClientQuestionnaire.assigned_manager_id == manager_id,
                ClientQuestionnaire.created_by_id == manager_id,
            )
        )
    if created_by_id is not None:
        stmt = stmt.where(ClientQuestionnaire.created_by_id == created_by_id)
    if created_on is not None:
        day_start, day_end = local_day_bounds(created_on)
        stmt = stmt.where(
            ClientQuestionnaire.created_at >= day_start,
            ClientQuestionnaire.created_at < day_end,
        )
    if due_only:
        stmt = stmt.where(
            ClientQuestionnaire.lead_status.in_(_OPEN_VISIT_STATUSES),
            ClientQuestionnaire.next_call_at <= local_today(),
        )
    if appointment_due:
        stmt = stmt.where(
            ClientQuestionnaire.appointment_at == local_today(),
            ClientQuestionnaire.showed_at.is_(None),
            ClientQuestionnaire.lead_status.notin_(
                [LeadStatus.CONVERTED, LeadStatus.UNQUALIFIED]
            ),
        )
    if search:
        term = f"%{search.strip()}%"
        stmt = stmt.where(
            or_(
                ClientQuestionnaire.full_name.ilike(term),
                ClientQuestionnaire.phone.ilike(term),
            )
        )
    if page is not None and page_size is not None:
        offset = max(page - 1, 0) * page_size
        stmt = stmt.offset(offset).limit(page_size)
    return list(db.scalars(stmt).unique())


def _maybe_bind_client(
    db: Session,
    user: User,
    client_id: UUID | None,
) -> UUID | None:
    if client_id is None:
        return None
    if user.role == UserRole.CALL_CENTER:
        client = ensure_client_read_access(db, user, client_id)
    else:
        client = ensure_client_write_access(db, user, client_id)
    return client.id


def find_existing_questionnaire_by_phone(
    db: Session,
    *,
    organization_id: UUID,
    phone: str,
    exclude_id: UUID | None = None,
) -> ClientQuestionnaire | None:
    """Один номер — один лид в организации. Сравнение по последним 10 цифрам."""
    if not phone_has_minimum_digits(phone):
        return None
    if db.get_bind().dialect.name == "postgresql":
        # Вторая одновременная запись того же номера дождётся первой проверки и сохранения.
        db.execute(select(func.pg_advisory_xact_lock(
            func.hashtext(str(organization_id)), func.hashtext(normalize_phone(phone)[-10:]),
        )))
    # Только id и телефон: целые анкеты с JSON кредиторов и документов на
    # больших базах грузились десятки секунд, и сохранение лида «висело».
    stmt = select(ClientQuestionnaire.id, ClientQuestionnaire.phone).where(
        ClientQuestionnaire.organization_id == organization_id,
        ClientQuestionnaire.archived_at.is_(None),
    )
    if exclude_id is not None:
        stmt = stmt.where(ClientQuestionnaire.id != exclude_id)
    for item_id, item_phone in db.execute(stmt):
        if phones_equivalent(item_phone, phone):
            return db.get(ClientQuestionnaire, item_id)
    return None


def duplicate_questionnaire_payload(item: ClientQuestionnaire, user: User) -> dict[str, str]:
    title = (item.full_name or "").strip() or item.phone
    if user.role == UserRole.OPERATOR and _can_claim_desk_lead(item, user):
        result = {
            "code": "duplicate_questionnaire", "desk_claim_id": str(item.id),
            "message": f"Повторное обращение · {title}",
            "full_name": item.full_name or "", "phone": item.phone,
            "manager_name": item.assigned_manager.full_name if item.assigned_manager else "",
        }
        if manager_can_access_questionnaire(item, user):
            result["questionnaire_id"] = str(item.id)
        return result
    if not manager_can_access_questionnaire(item, user):
        # Без questionnaire_id: иначе форма уходит на чужую карточку, а там 404.
        owner = item.assigned_manager or item.created_by
        owner_hint = f" Он закреплён за менеджером {owner.full_name}." if owner else ""
        return {
            "code": "duplicate_questionnaire",
            "message": (
                f"Лид с этим телефоном уже есть: {title}.{owner_hint} "
                "Повторно создавать не нужно — обратитесь к руководителю."
            ),
            "full_name": item.full_name or "",
            "phone": item.phone,
        }
    return {
        "code": "duplicate_questionnaire",
        "message": (
            f"Лид с этим телефоном уже есть: {title}. "
            "Откройте существующую карточку — повторно создавать не нужно."
        ),
        "questionnaire_id": str(item.id),
        "full_name": item.full_name or "",
        "phone": item.phone,
    }


def _set_visit_fields(item, payload, user: User):
    previous = (item.appointment_at, item.appointment_time)
    if (item.appointment_at, item.appointment_time) != (payload.appointment_at, payload.appointment_time):
        validate_appointment(payload.appointment_at, payload.appointment_time)
    if item.appointment_at != payload.appointment_at or "appointment_time" in payload.model_fields_set:
        item.appointment_time = payload.appointment_time if payload.appointment_at else None
    if "appointment_kind" in payload.model_fields_set:
        item.appointment_kind = payload.appointment_kind
    item.appointment_at = payload.appointment_at
    item.appointment_note = payload.appointment_note
    if previous != (item.appointment_at, item.appointment_time):
        item.appointment_confirmed_at = None
        item.appointment_booked_by_id = user.id if item.appointment_at and user.role == UserRole.OPERATOR else None


def create_questionnaire(
    db: Session,
    user: User,
    payload: QuestionnaireCreate,
) -> ClientQuestionnaire:
    if not phone_has_minimum_digits(payload.phone):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=INCOMPLETE_PHONE_MESSAGE,
        )
    validate_appointment(payload.appointment_at, payload.appointment_time)
    is_agent = user.role == UserRole.AGENT
    if is_agent and not payload.pd_consent:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Подтвердите, что клиент согласен на обработку персональных данных",
        )
    existing = find_existing_questionnaire_by_phone(
        db,
        organization_id=user.organization_id,
        phone=payload.phone,
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            # Агенту не раскрываем, чей это лид и как зовут клиента.
            detail=AGENT_DUPLICATE_MESSAGE if is_agent else duplicate_questionnaire_payload(existing, user),
        )
    if is_agent and find_existing_client(
        db,
        organization_id=user.organization_id,
        phone=payload.phone,
        full_name="",
    ):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=AGENT_DUPLICATE_MESSAGE)

    if is_agent:
        client_id = None
        assigned_manager_id = active_curator_id(user)
    else:
        client_id = _maybe_bind_client(db, user, payload.client_id)
        assigned_manager_id = user.id if user.role in LEAD_OWNER_ROLES or (user.role == UserRole.OWNER and payload.appointment_at) else None
    item = ClientQuestionnaire(
        organization_id=user.organization_id,
        client_id=client_id,
        created_by_id=user.id,
        assigned_manager_id=assigned_manager_id,
        source_agent_id=user.id if is_agent else None,
        pd_consent_at=datetime.now(timezone.utc) if payload.pd_consent else None,
        lead_status=LeadStatus.IN_PROGRESS if payload.appointment_at else LeadStatus.NEW,
        full_name=payload.full_name,
        service_cost=payload.service_cost,
        installment_mode=payload.installment_mode or "auto",
        installment_schedule=[
            row.model_dump(mode="json") for row in payload.installment_schedule
        ],
        phone=payload.phone,
        registration_region=payload.registration_region,
        fake_income_documents=payload.fake_income_documents,
        bank_accounts=payload.bank_accounts,
        has_guarantee_or_collateral=payload.has_guarantee_or_collateral,
        is_married=payload.is_married,
        dependents=payload.dependents,
        income_debtor=payload.income_debtor,
        **_family_logic_fields(payload),
        income_destination=payload.income_destination,
        has_property_encumbrance=payload.has_property_encumbrance,
        property_encumbrance_details=payload.property_encumbrance_details,
        has_recent_property_deals=payload.has_recent_property_deals,
        recent_property_deals_details=payload.recent_property_deals_details,
        property_debtor=payload.property_debtor,
        has_weapon=payload.has_weapon,
        weapon_details=payload.weapon_details,
        notes=payload.notes,
        filled_date=payload.filled_date or date.today(),
        appointment_at=payload.appointment_at,
        appointment_time=payload.appointment_time if payload.appointment_at else None,
        appointment_kind=payload.appointment_kind,
        appointment_note=payload.appointment_note,
        debts=[row.model_dump(mode="json") for row in payload.debts] or empty_debts(),
        assets=(
            [row.model_dump(mode="json") for row in payload.assets]
            if payload.assets is not None
            else empty_assets()
        ),
        documents=(
            [row.model_dump(mode="json") for row in payload.documents]
            if payload.documents is not None
            else empty_documents()
        ),
    )
    db.add(item)
    db.flush()
    log_audit(
        db,
        user=user,
        entity_type="client_questionnaire",
        entity_id=item.id,
        action=AuditAction.CREATE,
        field_name="full_name",
        new_value=item.full_name,
    )
    if is_agent:
        notify_office_about_agent_lead(
            db,
            item,
            agent=user,
            curator_id=assigned_manager_id,
            kind="agent_lead_created",
            title="Новый клиент от удалённого менеджера",
        )
    db.commit()
    db.refresh(item)
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def _desk_name(value: str) -> str:
    name = " ".join(value.strip().split())
    if not name:
        return ""
    if any(ch.isdigit() for ch in name) or not FULL_NAME_RE.match(name):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Имя — только буквы",
        )
    return name


def _desk_phone(value: str) -> str:
    try:
        phone = validate_phone_required(value)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    return phone


def _desk_manager(db: Session, user: User, manager_id: UUID | None) -> User | None:
    if manager_id is None:
        return None
    manager = db.scalar(
        select(User).where(
            User.id == manager_id,
            User.organization_id == user.organization_id,
            User.is_active.is_(True),
        )
    )
    if manager is None or manager.role not in LEAD_OWNER_ROLES | {UserRole.OWNER}:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Клиента можно закрепить только за менеджером",
        )
    return manager


def _ensure_operator(user: User) -> None:
    if user.role not in {UserRole.OPERATOR, UserRole.OWNER}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Короткую карточку ведёт колл-центр, контроль процесса — у руководителя",
        )


def _remember_operator(item: ClientQuestionnaire, user: User) -> None:
    """Сохраняем оператора, даже если явку поправил руководитель."""
    if user.role == UserRole.OPERATOR:
        item.followup_by_id = user.id
        return
    if item.followup_by_id is not None:
        return
    creator = item.created_by
    if creator is not None and creator.role == UserRole.OPERATOR:
        item.followup_by_id = creator.id


def create_desk_lead(db: Session, user: User, payload: DeskLeadCreate) -> ClientQuestionnaire:
    """Один исход звонка — одна карточка: без анкеты, сразу в нужную колонку воронки."""
    _ensure_operator(user)
    phone = _desk_phone(payload.phone)
    name = _desk_name(payload.full_name)
    existing = find_existing_questionnaire_by_phone(
        db,
        organization_id=user.organization_id,
        phone=phone,
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=duplicate_questionnaire_payload(existing, user),
        )

    manager = _desk_manager(db, user, payload.manager_id)
    now = datetime.now(timezone.utc)
    appointment_at = None
    appointment_note = None
    next_call_at = None
    status_value = LeadStatus.NEW
    outcome = LeadCallOutcome.ANSWERED
    unqualified_reason = None
    call_comment = payload.situation

    if payload.disposition == "booked":
        validate_appointment(payload.appointment_at, payload.appointment_time)
        appointment_at = payload.appointment_at
        appointment_note = payload.appointment_note
        status_value = LeadStatus.IN_PROGRESS
        call_comment = "Записан на приём"
    elif payload.disposition == "callback":
        next_call_at = payload.next_call_at
        status_value = LeadStatus.IN_PROGRESS
        call_comment = "Перезвонить"
    elif payload.disposition == "no_answer":
        next_call_at = payload.next_call_at or (local_today() + timedelta(days=1))
        status_value = LeadStatus.NO_ANSWER
        outcome = LeadCallOutcome.NO_ANSWER
        call_comment = "Не дозвонились"
    else:
        status_value = LeadStatus.UNQUALIFIED
        unqualified_reason = payload.reason
        call_comment = payload.reason or "Не подходит"

    item = ClientQuestionnaire(
        organization_id=user.organization_id,
        created_by_id=user.id,
        assigned_manager_id=manager.id if manager is not None else None,
        lead_status=status_value,
        full_name=name,
        phone=phone,
        notes=payload.situation,
        filled_date=local_today(),
        appointment_at=appointment_at,
        appointment_booked_by_id=user.id if appointment_at and user.role == UserRole.OPERATOR else None,
        appointment_time=payload.appointment_time if appointment_at else None,
        appointment_kind=payload.appointment_kind,
        appointment_note=appointment_note,
        next_call_at=next_call_at,
        call_attempts=1,
        no_answer_streak=int(outcome == LeadCallOutcome.NO_ANSWER),
        last_call_at=now,
        unqualified_reason=unqualified_reason,
        unqualified_at=now if unqualified_reason else None,
        unqualified_by_id=user.id if unqualified_reason else None,
        debts=empty_debts(),
        assets=empty_assets(),
        documents=empty_documents(),
    )
    # Свой заведённый лид остаётся «её» для выплат и вкладки «Мои», даже после передачи менеджеру.
    _remember_operator(item, user)
    db.add(item)
    db.flush()
    db.add(
        QuestionnaireCall(
            organization_id=item.organization_id,
            questionnaire_id=item.id,
            created_by_id=user.id,
            outcome=outcome,
            comment=call_comment,
        )
    )
    log_audit(
        db,
        user=user,
        entity_type="client_questionnaire",
        entity_id=item.id,
        action=AuditAction.CREATE,
        field_name="phone",
        new_value=item.phone,
    )
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


POOL_ACCEPT_MINUTES = 20
POOL_ACCEPT_WINDOW = timedelta(minutes=POOL_ACCEPT_MINUTES)


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def pool_accept_deadline(item: ClientQuestionnaire) -> datetime | None:
    """20 минут есть только у менеджера и начальника отдела. У руководителя лид остаётся."""
    if not item.pool_intake or item.pool_assigned_at is None or item.pool_accepted_at is not None:
        return None
    if item.appointment_at or item.showed_at or item.pool_needs_attention or item.lead_status in {LeadStatus.CONVERTED, LeadStatus.UNQUALIFIED}:
        return None
    manager = item.assigned_manager
    if manager is None or manager.role not in POOL_ASSIGN_ROLES:
        return None
    return _as_utc(item.pool_assigned_at) + POOL_ACCEPT_WINDOW


def next_pool_assignee(
    db: Session,
    organization_id: UUID,
    *,
    exclude_ids: set[UUID] | None = None,
    required: bool = True,
) -> User | None:
    """Выбирает по долям руководителя или по числу открытых лидов."""
    rule = distribution_for_update(db, organization_id)
    now = local_now()
    people = [
        person for person in db.scalars(pool_managers(organization_id).where(User.in_lead_rotation.is_(True)))
        if (not exclude_ids or person.id not in exclude_ids) and _on_shift(person, now)
    ]
    if rule:
        selected = weighted_assignee(db, rule, people, retry=bool(exclude_ids))
        if selected:
            return selected
    if rule or not people:
        if required:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Нет доступных менеджеров. Проверьте доли и графики в разделе «Команда».",
            )
        return None
    counts = {
        manager_id: count
        for manager_id, count in db.execute(
            select(ClientQuestionnaire.assigned_manager_id, func.count())
            .where(
                ClientQuestionnaire.organization_id == organization_id,
                ClientQuestionnaire.pool_intake.is_(True),
                ClientQuestionnaire.lead_status.notin_(
                    (LeadStatus.CONVERTED, LeadStatus.UNQUALIFIED)
                ),
                ClientQuestionnaire.assigned_manager_id.is_not(None),
                ClientQuestionnaire.pool_needs_attention.is_(False),
            )
            .group_by(ClientQuestionnaire.assigned_manager_id)
        )
    }
    people.sort(
        key=lambda person: (
            counts.get(person.id, 0),
            person.full_name.casefold(),
            str(person.id),
        )
    )
    return people[0]


def _open_pool_assignment(db: Session, questionnaire_id: UUID, manager_id: UUID) -> PoolLeadAssignment | None:
    return db.scalar(
        select(PoolLeadAssignment)
        .where(
            PoolLeadAssignment.questionnaire_id == questionnaire_id,
            PoolLeadAssignment.manager_id == manager_id,
            PoolLeadAssignment.released_at.is_(None),
        )
        .order_by(PoolLeadAssignment.assigned_at.desc())
    )


def _start_pool_assignment(
    db: Session,
    item: ClientQuestionnaire,
    manager_id: UUID,
    assigned_at: datetime,
    accepted_at: datetime | None = None,
) -> None:
    db.add(
        PoolLeadAssignment(
            organization_id=item.organization_id,
            questionnaire_id=item.id,
            pool_round=item.pool_round,
            manager_id=manager_id,
            assigned_at=assigned_at,
            accepted_at=accepted_at,
        )
    )


def _release_pool_assignment(
    db: Session,
    item: ClientQuestionnaire,
    manager_id: UUID | None,
    reason: str,
    released_at: datetime,
) -> None:
    if manager_id is None or item.pool_needs_attention:
        return
    row = _open_pool_assignment(db, item.id, manager_id)
    if row is None:
        db.add(
            PoolLeadAssignment(
                organization_id=item.organization_id,
                questionnaire_id=item.id,
                pool_round=item.pool_round,
                manager_id=manager_id,
                assigned_at=item.pool_assigned_at or released_at,
                accepted_at=item.pool_accepted_at,
                released_at=released_at,
                release_reason=reason,
            )
        )
        return
    row.released_at = released_at
    row.release_reason = reason
    row.accepted_at = row.accepted_at or item.pool_accepted_at


def _mark_pool_assignment_accepted(db: Session, item: ClientQuestionnaire, accepted_at: datetime) -> None:
    if item.assigned_manager_id is None:
        return
    row = _open_pool_assignment(db, item.id, item.assigned_manager_id)
    if row is None:
        db.add(
            PoolLeadAssignment(
                organization_id=item.organization_id,
                questionnaire_id=item.id,
                pool_round=item.pool_round,
                manager_id=item.assigned_manager_id,
                assigned_at=item.pool_assigned_at or accepted_at,
                accepted_at=accepted_at,
            )
        )
        return
    if row.accepted_at is None:
        row.accepted_at = accepted_at


def _pin_visit(db: Session, item: ClientQuestionnaire) -> None:
    """Запись и фактический визит останавливают таймер без фиктивного звонка."""
    if (not item.pool_intake or item.pool_accepted_at or item.pool_needs_attention
            or not item.assigned_manager_id or not (item.appointment_at or item.showed_at)
            or item.lead_status not in _OPEN_VISIT_STATUSES):
        return
    now = datetime.now(timezone.utc)
    item.pool_accepted_at = now
    if item.lead_status == LeadStatus.NEW:
        item.lead_status = LeadStatus.IN_PROGRESS
    _mark_pool_assignment_accepted(db, item, now)


def _stop_lost_lead(db: Session, item: ClientQuestionnaire, now: datetime) -> None:
    item.next_call_at = None
    item.next_call_time = None
    if item.pool_intake:
        _release_pool_assignment(db, item, item.assigned_manager_id, "unqualified", now)
        item.pool_needs_attention = False


def _restart_lost_pool_lead(db: Session, item: ClientQuestionnaire) -> None:
    if item.lead_status != LeadStatus.UNQUALIFIED:
        return
    item.no_answer_streak = 0
    if not item.pool_intake:
        return
    item.pool_round += 1
    item.pool_accepted_at = None
    if item.assigned_manager_id is None:
        item.pool_needs_attention = True
        _notify_pool_attention(db, item)
    else:
        item.pool_assigned_at = datetime.now(timezone.utc)
        if item.showed_at:
            item.pool_accepted_at = item.pool_assigned_at
        _start_pool_assignment(db, item, item.assigned_manager_id, item.pool_assigned_at, item.pool_accepted_at)
        db.flush()


def _notify_pool_attention(db: Session, item: ClientQuestionnaire, missed: User | None = None) -> None:
    recipients = db.scalars(
        select(User.id).where(
            User.organization_id == item.organization_id,
            User.deleted_at.is_(None),
            User.is_active.is_(True),
            User.role.in_(LEAD_ASSIGN_ROLES),
        )
    )
    notify(
        db,
        recipient_ids=recipients,
        organization_id=item.organization_id,
        kind="pool_attention",
        title=(f"{missed.full_name} пропустил(а) лид" if missed else f"Нужен ответственный: {item.full_name}")[:255],
        body=(f"{item.full_name or item.phone} · за {POOL_ACCEPT_MINUTES} минут лид не принят. Назначьте вручную."
              if missed else "Нет доступного менеджера. Назначьте вручную."),
        link="/questionnaires",
        questionnaire_id=item.id,
    )


def create_pool_lead(db: Session, user: User, payload: PoolLeadCreate) -> ClientQuestionnaire:
    """Колл-центр пишет телефон, имя и заметку. Менеджера назначает раздача."""
    _ensure_operator(user)
    phone = _desk_phone(payload.phone)
    try:
        name = validate_full_name(payload.full_name)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    note = payload.note.strip()
    existing = find_existing_questionnaire_by_phone(
        db,
        organization_id=user.organization_id,
        phone=phone,
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=duplicate_questionnaire_payload(existing, user),
        )
    assignee = next_pool_assignee(db, user.organization_id, required=False)
    item = ClientQuestionnaire(
        organization_id=user.organization_id,
        created_by_id=user.id,
        assigned_manager_id=assignee.id if assignee else None,
        lead_source=payload.lead_source,
        lead_status=LeadStatus.NEW,
        full_name=name,
        phone=phone,
        notes=note,
        filled_date=local_today(),
        pool_intake=True,
        pool_assigned_at=datetime.now(timezone.utc) if assignee else None,
        pool_needs_attention=assignee is None,
        debts=empty_debts(),
        assets=empty_assets(),
        documents=empty_documents(),
    )
    db.add(item)
    db.flush()
    if assignee is None:
        _notify_pool_attention(db, item)
    else:
        _start_pool_assignment(db, item, assignee.id, item.pool_assigned_at)
        notify(
            db,
            recipient_ids=(assignee.id,),
            organization_id=item.organization_id,
            kind="pool_lead",
            title=f"Новый лид: {item.full_name}"[:255],
            body=note,
            link=f"/leads?lead_id={item.id}",
            questionnaire_id=item.id,
            actor=user,
            push=True,
        )
    log_audit(
        db,
        user=user,
        entity_type="client_questionnaire",
        entity_id=item.id,
        action=AuditAction.CREATE,
        field_name="pool_intake",
        new_value=assignee.full_name if assignee else "Нужен ответственный",
    )
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def list_pool_leads(
    db: Session,
    user: User,
    *,
    active_only: bool = False,
    closed_only: bool = False,
    created_on: date | None = None,
    limit: int | None = None,
    offset: int = 0,
) -> list[ClientQuestionnaire]:
    if user.role not in {
        UserRole.OPERATOR,
        UserRole.MANAGER,
        UserRole.HEAD_MANAGER,
        UserRole.OWNER,
    }:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Нет доступа к лидам")
    latest_call = (
        select(QuestionnaireCall.id)
        .where(QuestionnaireCall.questionnaire_id == ClientQuestionnaire.id)
        .order_by(QuestionnaireCall.created_at.desc(), QuestionnaireCall.id.desc())
        .limit(1)
        .correlate(ClientQuestionnaire)
        .scalar_subquery()
    )
    stmt = (
        select(ClientQuestionnaire)
        .outerjoin(QuestionnaireCall, QuestionnaireCall.id == latest_call)
        .options(
            defer(ClientQuestionnaire.debts),
            defer(ClientQuestionnaire.assets),
            defer(ClientQuestionnaire.documents),
            defer(ClientQuestionnaire.installment_schedule),
            joinedload(ClientQuestionnaire.created_by).load_only(User.full_name),
            joinedload(ClientQuestionnaire.assigned_manager).load_only(User.full_name, User.role),
            joinedload(ClientQuestionnaire.source_agent).load_only(User.full_name),
            with_expression(ClientQuestionnaire.contact_outcome, QuestionnaireCall.outcome),
            with_expression(ClientQuestionnaire.contact_comment, QuestionnaireCall.comment),
        )
        .execution_options(populate_existing=True)
        .where(
            ClientQuestionnaire.organization_id == user.organization_id,
            ClientQuestionnaire.pool_intake.is_(True),
            ClientQuestionnaire.archived_at.is_(None),
        )
        .order_by(ClientQuestionnaire.created_at.desc(), ClientQuestionnaire.id.desc())
    )
    if created_on is not None:
        start, end = local_day_bounds(created_on)
        stmt = stmt.where(ClientQuestionnaire.created_at >= start, ClientQuestionnaire.created_at < end)
    closed = or_(
        ClientQuestionnaire.lead_status.in_((LeadStatus.CONVERTED, LeadStatus.UNQUALIFIED)),
        ClientQuestionnaire.client_id.is_not(None),
        ClientQuestionnaire.civil_case_id.is_not(None),
    )
    if closed_only:
        stmt = stmt.where(closed)
    elif active_only:
        stmt = stmt.where(~closed)
    else:
        stmt = stmt.where(ClientQuestionnaire.lead_status != LeadStatus.UNQUALIFIED)
    if user.role == UserRole.MANAGER:
        stmt = stmt.where(ClientQuestionnaire.assigned_manager_id == user.id)
    return list(db.scalars(stmt.offset(offset).limit(limit)).all())


def pool_manager_stats(db: Session, user: User) -> list[PoolManagerStat]:
    """Кто сколько лидов получил, за сколько принял, сколько довёл до офиса и договора."""
    if user.role not in {UserRole.OWNER, UserRole.HEAD_MANAGER, UserRole.OPERATOR}:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Нет доступа к эффективности")
    people = list(
        db.scalars(
            select(User).where(
                User.organization_id == user.organization_id,
                User.deleted_at.is_(None),
                User.role.in_(POOL_ASSIGN_ROLES),
            )
        )
    )
    assignments = list(
        db.scalars(
            select(PoolLeadAssignment)
            .join(
                ClientQuestionnaire,
                ClientQuestionnaire.id == PoolLeadAssignment.questionnaire_id,
            )
            .where(PoolLeadAssignment.organization_id == user.organization_id)
        )
    )
    outcomes = list(
        db.execute(
            select(ClientQuestionnaire.assigned_manager_id, Client.engagement_stage, ClientQuestionnaire.showed_at)
            .join(Client, Client.id == ClientQuestionnaire.client_id)
            .where(
                ClientQuestionnaire.organization_id == user.organization_id,
                ClientQuestionnaire.pool_intake.is_(True),
                ClientQuestionnaire.client_id.is_not(None),
                Client.is_deleted.is_(False),
                Client.status != ClientStatus.CANCELLED,
            )
        )
    )
    by_manager: dict[UUID, dict[str, object]] = {}

    def bucket(manager_id: UUID) -> dict[str, object]:
        row = by_manager.get(manager_id)
        if row is None:
            row = {"received": 0, "accepted": 0, "missed": 0, "seconds": [], "office": 0, "contracts": 0}
            by_manager[manager_id] = row
        return row

    for assignment in assignments:
        slot = bucket(assignment.manager_id)
        slot["received"] = int(slot["received"]) + 1
        if assignment.accepted_at is not None:
            slot["accepted"] = int(slot["accepted"]) + 1
            seconds = (_as_utc(assignment.accepted_at) - _as_utc(assignment.assigned_at)).total_seconds()
            if seconds >= 0:
                cast_seconds = slot["seconds"]
                assert isinstance(cast_seconds, list)
                cast_seconds.append(seconds)
        elif assignment.release_reason == "timeout":
            slot["missed"] = int(slot["missed"]) + 1
    for manager_id, stage, showed_at in outcomes:
        if manager_id is None:
            continue
        slot = bucket(manager_id)
        if showed_at is not None:
            slot["office"] = int(slot["office"]) + 1
        if stage == EngagementStage.BANKRUPTCY:
            slot["contracts"] = int(slot["contracts"]) + 1

    names = {person.id: person for person in people}
    for manager_id in by_manager:
        if manager_id not in names:
            extra = db.get(User, manager_id)
            if extra is not None and extra.organization_id == user.organization_id:
                names[manager_id] = extra
    stats: list[PoolManagerStat] = []
    for manager_id, person in names.items():
        if person.role not in POOL_ASSIGN_ROLES and manager_id not in by_manager:
            continue
        slot = by_manager.get(manager_id) or {
            "received": 0,
            "accepted": 0,
            "missed": 0,
            "seconds": [],
            "office": 0,
            "contracts": 0,
        }
        seconds = slot["seconds"]
        assert isinstance(seconds, list)
        avg = round(sum(seconds) / len(seconds) / 60, 1) if seconds else None
        stats.append(
            PoolManagerStat(
                manager_id=person.id,
                manager_name=person.full_name,
                role=person.role.value,
                received=int(slot["received"]),
                accepted=int(slot["accepted"]),
                missed=int(slot["missed"]),
                avg_accept_minutes=avg,
                office=int(slot["office"]),
                contracts=int(slot["contracts"]),
            )
        )
    stats.sort(
        key=lambda row: (-row.contracts, -row.office, -row.accepted, row.manager_name.casefold())
    )
    return stats


def pass_expired_pool_leads(db: Session) -> int:
    """Каждый таймаут учитываем один раз; возвращаем число фактических передач."""
    now = datetime.now(timezone.utc)
    deadline = now - POOL_ACCEPT_WINDOW
    items = list(
        db.scalars(
            select(ClientQuestionnaire)
            .where(
                ClientQuestionnaire.pool_intake.is_(True),
                ClientQuestionnaire.pool_accepted_at.is_(None),
                ClientQuestionnaire.pool_needs_attention.is_(False),
                ClientQuestionnaire.pool_assigned_at <= deadline,
                ClientQuestionnaire.archived_at.is_(None),
                ClientQuestionnaire.client_id.is_(None),
                ClientQuestionnaire.assigned_manager.has(User.role.in_(POOL_ASSIGN_ROLES)),
                ClientQuestionnaire.lead_status.notin_(
                    (LeadStatus.CONVERTED, LeadStatus.UNQUALIFIED)
                ),
            )
            .order_by(ClientQuestionnaire.pool_assigned_at, ClientQuestionnaire.id)
            .with_for_update(skip_locked=True)
            .execution_options(populate_existing=True)
        )
    )
    moved = 0
    timed_out = 0
    pinned = False
    supervisors: dict[UUID, list[UUID]] = {}
    for item in items:
        if item.appointment_at or item.showed_at:
            # В том числе записи, сделанные до исправления таймера.
            _pin_visit(db, item)
            pinned = True
            continue
        previous = db.get(User, item.assigned_manager_id)
        if previous is None or previous.role not in POOL_ASSIGN_ROLES:
            continue
        missed = set(db.scalars(
            select(PoolLeadAssignment.manager_id).where(
                PoolLeadAssignment.questionnaire_id == item.id,
                PoolLeadAssignment.pool_round == item.pool_round,
                PoolLeadAssignment.release_reason == "timeout",
            )
        ))
        nxt = next_pool_assignee(
            db,
            item.organization_id,
            exclude_ids=missed | {previous.id},
            required=False,
        )
        result = db.execute(
            update(ClientQuestionnaire)
            .where(
                ClientQuestionnaire.id == item.id,
                ClientQuestionnaire.assigned_manager_id == previous.id,
                ClientQuestionnaire.pool_assigned_at == item.pool_assigned_at,
                ClientQuestionnaire.pool_accepted_at.is_(None),
                ClientQuestionnaire.appointment_at.is_(None),
                ClientQuestionnaire.showed_at.is_(None),
                ClientQuestionnaire.pool_needs_attention.is_(False),
                ClientQuestionnaire.lead_status.in_(_OPEN_VISIT_STATUSES),
                ClientQuestionnaire.client_id.is_(None),
            )
            .values(
                assigned_manager_id=nxt.id if nxt else None,
                pool_assigned_at=now if nxt else None,
                pool_needs_attention=nxt is None,
                pool_pass_count=ClientQuestionnaire.pool_pass_count + int(nxt is not None),
                lead_status=LeadStatus.NEW,
            )
            # Для закрытия исходной записи нужны прежние manager_id и assigned_at.
            .execution_options(synchronize_session=False)
        )
        if result.rowcount != 1:
            continue
        timed_out += 1
        _release_pool_assignment(db, item, previous.id, "timeout", now)
        log_audit(
            db,
            user=previous,
            entity_type="client_questionnaire",
            entity_id=item.id,
            action=AuditAction.UPDATE,
            field_name="assigned_manager_id",
            old_value=previous.full_name,
            new_value=f"{nxt.full_name} · {POOL_ACCEPT_MINUTES} минут без принятия" if nxt else "Нужен ответственный",
        )
        notify(
            db, recipient_ids=(previous.id,), organization_id=item.organization_id,
            kind="pool_lead", title=f"Время принятия истекло · {item.full_name}"[:255],
            body=f"Лид не принят за {POOL_ACCEPT_MINUTES} минут и снят с вас.",
            link="/leads", questionnaire_id=item.id, collapse=True,
        )
        if nxt is None:
            _notify_pool_attention(db, item, previous)
            continue
        # Уведомления читают текущее назначение через db.get в той же сессии.
        db.refresh(item, attribute_names=["assigned_manager_id", "pool_assigned_at", "lead_status"])
        _start_pool_assignment(db, item, nxt.id, now)
        if item.organization_id not in supervisors:
            supervisors[item.organization_id] = list(
                db.scalars(
                    select(User.id).where(
                        User.organization_id == item.organization_id,
                        User.deleted_at.is_(None),
                        User.is_active.is_(True),
                        User.role.in_(LEAD_ASSIGN_ROLES),
                    )
                )
            )
        notify(
            db,
            recipient_ids=(nxt.id,),
            organization_id=item.organization_id,
            kind="pool_lead",
            title=f"Новый лид: {item.full_name}"[:255],
            body=f"Предыдущий менеджер не принял его за {POOL_ACCEPT_MINUTES} минут",
            link=f"/leads?lead_id={item.id}",
            questionnaire_id=item.id,
            push=True,
        )
        notify(
            db,
            recipient_ids=supervisors[item.organization_id],
            organization_id=item.organization_id,
            kind="pool_timeout",
            title=f"Пропуск лида · {previous.full_name}"[:255],
            body=f"{item.full_name or item.phone} · за {POOL_ACCEPT_MINUTES} минут лид не принят. Теперь у {nxt.full_name}.",
            link=f"/leads?lead_id={item.id}",
            questionnaire_id=item.id,
        )
        moved += 1
    if timed_out or pinned:
        db.commit()
        db.expire_all()
    return moved


def _count_call(item: ClientQuestionnaire, outcome: LeadCallOutcome, now: datetime) -> None:
    streak = item.no_answer_streak
    if streak is None:
        streak = 0
        # История загружена от последнего звонка к первому. Общий счётчик
        # включает и успешные разговоры, по нему закрывать лид нельзя.
        for call in item.calls[:MAX_NO_ANSWER - 1]:
            if call.outcome != LeadCallOutcome.NO_ANSWER:
                break
            streak += 1
    item.no_answer_streak = streak + 1 if outcome == LeadCallOutcome.NO_ANSWER else 0
    item.call_attempts = (item.call_attempts or 0) + 1
    item.last_call_at = now


def _check_pool_callback(payload: PoolLeadAccept | QuestionnaireCallCreate) -> None:
    if payload.outcome != LeadCallOutcome.NO_ANSWER and not (payload.next_call_at or payload.next_call_time):
        return
    if not payload.next_call_at or not payload.next_call_time:
        raise HTTPException(422, "Укажите дату и время следующего звонка по Москве")
    now = local_now()
    if (payload.next_call_at, payload.next_call_time) <= (now.date(), now.strftime("%H:%M")):
        raise HTTPException(422, "Выберите будущее время для перезвона по Москве")


def accept_pool_lead(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: PoolLeadAccept,
) -> ClientQuestionnaire:
    if user.role not in {UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OWNER}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Принять лид может менеджер, которому он назначен",
        )
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    _ensure_open_pool_lead(item)
    if item.assigned_manager_id != user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Лид уже у другого менеджера",
        )
    if item.pool_accepted_at is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Лид уже принят в работу",
        )
    now = datetime.now(timezone.utc)
    reached = payload.outcome == LeadCallOutcome.ANSWERED
    _check_pool_callback(payload)
    db.add(
        QuestionnaireCall(
            organization_id=item.organization_id,
            questionnaire_id=item.id,
            created_by_id=user.id,
            outcome=payload.outcome,
            comment=payload.comment,
        )
    )
    _count_call(item, payload.outcome, now)
    item.pool_accepted_at = now
    _mark_pool_assignment_accepted(db, item, now)
    item.next_call_at = payload.next_call_at
    item.next_call_time = payload.next_call_time
    if reached:
        if item.lead_status in {LeadStatus.NEW, LeadStatus.NO_ANSWER}:
            item.lead_status = LeadStatus.IN_PROGRESS
    else:
        item.lead_status = LeadStatus.NO_ANSWER
    outcome_label = "Дозвонился" if reached else "Не дозвонился"
    log_audit(
        db,
        user=user,
        entity_type="client_questionnaire",
        entity_id=item.id,
        action=AuditAction.UPDATE,
        field_name="pool_accepted_at",
        new_value=f"{outcome_label}: {payload.comment}" if payload.comment else outcome_label,
    )
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


async def watch_pool_deadlines() -> None:
    """Фоновая проверка: лид не должен висеть дольше 20 минут без принятия."""
    import asyncio

    from app.core.database import SessionLocal

    while True:
        try:
            await asyncio.sleep(15)
        except asyncio.CancelledError:
            raise
        db = SessionLocal()
        try:
            pass_expired_pool_leads(db)
        except Exception as exc:
            db.rollback()
            print(f"WARN: pool deadline check failed: {exc}")
        finally:
            db.close()


def _ensure_open_pool_lead(item: ClientQuestionnaire) -> None:
    if not item.pool_intake:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Это не лид из раздачи",
        )
    if item.lead_status in {LeadStatus.CONVERTED, LeadStatus.UNQUALIFIED} or item.client_id is not None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Этот лид уже закрыт",
        )


def _move_pool_lead(
    db: Session,
    user: User,
    item: ClientQuestionnaire,
    recipient: User,
    *,
    sticky: bool = False,
) -> None:
    """Отдаёт лид другому человеку. Без закрепления снова даёт 20 минут на принятие."""
    now = datetime.now(timezone.utc)
    _release_pool_assignment(db, item, item.assigned_manager_id, "transfer", now)
    item.pool_round += 1
    item.pool_needs_attention = False
    item.assigned_manager_id = recipient.id
    item.pool_assigned_at = now
    sticky = sticky or bool(item.appointment_at or item.showed_at)
    item.pool_accepted_at = now if sticky else None
    item.lead_status = LeadStatus.IN_PROGRESS if item.appointment_at or item.showed_at else LeadStatus.NEW
    item.next_call_at = None
    item.next_call_time = None
    _start_pool_assignment(db, item, recipient.id, now, accepted_at=item.pool_accepted_at)
    notify(
        db,
        recipient_ids=(recipient.id,),
        organization_id=item.organization_id,
        kind="pool_lead",
        title=f"Вам передали лид: {item.full_name}"[:255],
        body="Лид закреплён за вами и не уйдёт по таймеру" if sticky else item.notes,
        link=f"/leads?lead_id={item.id}",
        questionnaire_id=item.id,
        actor=user,
        collapse=True,
        push=True,
    )
    log_audit(
        db,
        user=user,
        entity_type="client_questionnaire",
        entity_id=item.id,
        action=AuditAction.UPDATE,
        field_name="assigned_manager_id",
        new_value=f"{recipient.full_name} · закреплён" if sticky else recipient.full_name,
    )


def transfer_pool_lead(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: PoolLeadTransfer,
) -> ClientQuestionnaire:
    if user.role not in {UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OWNER}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Передать лид может менеджер или руководитель",
        )
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    _ensure_open_pool_lead(item)
    if user.role == UserRole.MANAGER and item.assigned_manager_id != user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Этот лид закреплён за другим менеджером",
        )
    target_role = UserRole.OWNER if payload.target == "owner" else UserRole.HEAD_MANAGER
    candidates = db.scalars(
        select(User)
        .where(
            User.organization_id == user.organization_id,
            User.deleted_at.is_(None),
            User.is_active.is_(True),
            User.role == target_role,
        )
        .order_by(User.full_name.asc(), User.id)
    )
    now = local_now()
    recipient = next((person for person in candidates if target_role == UserRole.OWNER or _on_shift(person, now)), None)
    if recipient is None:
        missing = "руководителя" if payload.target == "owner" else "начальника отдела"
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Нет активного {missing}",
        )
    _move_pool_lead(db, user, item, recipient)
    db.commit()
    # Отдавший менеджер теряет доступ сразу после передачи, но должен получить
    # подтверждение уже выполненной операции без повторной проверки видимости.
    db.refresh(item)
    return item


def reassign_pool_lead(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: PoolLeadReassign,
) -> ClientQuestionnaire:
    if user.role not in LEAD_SUPERVISOR_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Передавать лид между менеджерами может руководитель или начальник отдела",
        )
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    _ensure_open_pool_lead(item)
    recipient = db.scalar(
        select(User).where(
            User.id == payload.manager_id,
            User.organization_id == user.organization_id,
            User.deleted_at.is_(None),
            User.is_active.is_(True),
        )
    )
    if recipient is None or recipient.role not in LEAD_OWNER_ROLES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Выберите менеджера или начальника отдела",
        )
    if recipient.id == item.assigned_manager_id:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Лид уже у этого менеджера",
        )
    _move_pool_lead(db, user, item, recipient)
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def pin_pool_lead(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    manager_id: UUID | None = None,
) -> ClientQuestionnaire:
    """Оставляет лид у менеджера: 20 минут больше не передают его дальше."""
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    _ensure_open_pool_lead(item)
    if manager_id is None and item.assigned_manager_id != user.id:
        raise HTTPException(409, "Назначение изменилось. Обновите список входящих.")
    target_id = manager_id or item.assigned_manager_id
    if target_id is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Выберите менеджера",
        )
    if user.role in LEAD_ASSIGN_ROLES:
        recipient = _desk_manager(db, user, target_id)
    elif target_id == user.id and item.assigned_manager_id == user.id and user.role in {
        UserRole.MANAGER,
        UserRole.HEAD_MANAGER,
        UserRole.OWNER,
    }:
        recipient = user
    else:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Закрепить можно только свой лид",
        )
    if recipient is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Выберите менеджера",
        )
    if recipient.id != item.assigned_manager_id:
        _move_pool_lead(db, user, item, recipient, sticky=True)
    elif item.pool_accepted_at is None:
        now = datetime.now(timezone.utc)
        item.pool_accepted_at = now
        if recipient.id == user.id and item.lead_status == LeadStatus.NEW:
            item.lead_status = LeadStatus.IN_PROGRESS
        _mark_pool_assignment_accepted(db, item, now)
        log_audit(
            db,
            user=user,
            entity_type="client_questionnaire",
            entity_id=item.id,
            action=AuditAction.UPDATE,
            field_name="pool_accepted_at",
            new_value="Закреплён",
        )
    db.commit()
    if recipient.id == user.id:
        db.refresh(item)
        return item
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def delete_pool_lead(db: Session, user: User, questionnaire_id: UUID, reason: str | None = None) -> None:
    if user.role not in LEAD_SUPERVISOR_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Удалять лиды может руководитель или начальник отдела",
        )
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    _ensure_open_pool_lead(item)
    _archive_lead(db, user, item, reason)


def _archive_lead(db: Session, user: User, item: ClientQuestionnaire, reason: str | None) -> None:
    now = datetime.now(timezone.utc)
    if item.pool_intake and item.lead_status != LeadStatus.UNQUALIFIED:
        _release_pool_assignment(db, item, item.assigned_manager_id, "archived", now)
    item.archived_at = now
    item.pool_needs_attention = False
    item.lead_status = LeadStatus.UNQUALIFIED
    item.unqualified_by_id = user.id
    item.unqualified_at = now
    item.unqualified_reason = (reason or "").strip() or item.unqualified_reason or "Архивировано руководителем"
    item.next_call_at = None
    item.next_call_time = None
    log_audit(
        db,
        user=user,
        entity_type="client_questionnaire",
        entity_id=item.id,
        action=AuditAction.DELETE,
        field_name="full_name",
        old_value=item.full_name,
        new_value=item.unqualified_reason,
    )
    db.commit()


def _can_claim_desk_lead(item: ClientQuestionnaire, user: User) -> bool:
    return (
        item.organization_id == user.organization_id and item.archived_at is None
        and item.lead_status in _OPEN_VISIT_STATUSES and not item.showed_at
        and not item.client_id and not item.civil_case_id
        and item.desk_owner_id in (None, user.id)
    )


def claim_desk_lead(db: Session, user: User, questionnaire_id: UUID, payload: DeskLeadClaim) -> ClientQuestionnaire:
    if user.role != UserRole.OPERATOR:
        raise HTTPException(403, "Взять лид на сопровождение может только колл-центр")
    phone = _desk_phone(payload.phone)
    # A repeat inquiry may predate the desk cutoff. Require both the matched ID and the phone.
    item = db.scalar(select(ClientQuestionnaire).where(
        ClientQuestionnaire.organization_id == user.organization_id,
        ClientQuestionnaire.id == questionnaire_id, ClientQuestionnaire.archived_at.is_(None),
    ).with_for_update(of=ClientQuestionnaire).execution_options(populate_existing=True))
    if item is None or not phones_equivalent(item.phone, phone):
        raise HTTPException(404, "Проверьте номер и повторите поиск клиента")
    if not _can_claim_desk_lead(item, user):
        raise HTTPException(409, "Лид уже закрыт или закреплён за другим оператором")
    if item.desk_owner_id is None:
        item.desk_owner_id = user.id
        log_audit(db, user=user, entity_type="client_questionnaire", entity_id=item.id,
                  action=AuditAction.UPDATE, field_name="desk_owner_id", new_value=user.id)
    comment = payload.comment.strip()
    if comment:
        db.add(QuestionnaireComment(organization_id=item.organization_id, questionnaire_id=item.id,
                                    author_id=user.id, body=comment))
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def update_desk_lead(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: DeskLeadUpdate,
) -> ClientQuestionnaire:
    """Правит только телефон, имя и ситуацию. Поля анкеты не трогает."""
    _ensure_operator(user)
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user)
    _ensure_lead_open(item)
    phone = _desk_phone(payload.phone)
    existing = find_existing_questionnaire_by_phone(
        db,
        organization_id=user.organization_id,
        phone=phone,
        exclude_id=item.id,
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=duplicate_questionnaire_payload(existing, user),
        )
    item.phone = phone
    item.full_name = _desk_name(payload.full_name)
    item.notes = payload.situation
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def _ensure_followup_actor(user: User) -> None:
    if user.role not in {UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OWNER}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="На дожим передаёт менеджер или руководитель",
        )


def list_desk_followups(db: Session, user: User) -> list[ClientQuestionnaire]:
    """Запрос по готовой анкете допустим, но конверсия после запроса завершает дожим."""
    _ensure_operator(user)
    q = ClientQuestionnaire
    latest = select(QuestionnaireCall.id).join(User, User.id == QuestionnaireCall.created_by_id).where(
        QuestionnaireCall.questionnaire_id == q.id,
        QuestionnaireCall.created_at >= q.followup_requested_at,
        User.role == UserRole.OPERATOR,
    ).order_by(
        QuestionnaireCall.created_at.desc(), QuestionnaireCall.id.desc()
    ).limit(1).correlate(q).scalar_subquery()
    stmt = select(q).outerjoin(QuestionnaireCall, QuestionnaireCall.id == latest).options(
        with_expression(q.contact_comment, QuestionnaireCall.comment),
        with_expression(q.contact_outcome, QuestionnaireCall.outcome),
        defer(q.debts), defer(q.assets), defer(q.documents), defer(q.installment_schedule),
        joinedload(q.created_by).load_only(User.full_name),
        joinedload(q.assigned_manager).load_only(User.full_name, User.role),
        joinedload(q.source_agent).load_only(User.full_name),
    ).where(
        q.organization_id == user.organization_id,
        q.archived_at.is_(None), q.showed_at.is_(None),
        q.followup_requested_at.is_not(None), q.lead_status != LeadStatus.UNQUALIFIED,
        or_(q.converted_at.is_(None), q.followup_requested_at > q.converted_at),
    ).order_by(q.followup_requested_at.desc(), q.id.desc())
    return list(db.scalars(_apply_questionnaire_visibility_filter(stmt, user).execution_options(populate_existing=True)))


def request_call_center_followup(
    db: Session,
    user: User,
    questionnaire_id: UUID,
) -> ClientQuestionnaire:
    """Менеджер отдаёт лид на дожим. Колл-центр видит его в своей очереди."""
    _ensure_followup_actor(user)
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user)
    if item.lead_status == LeadStatus.UNQUALIFIED:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Лид закрыт")
    if item.showed_at is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Клиент уже пришёл")
    if (item.followup_requested_at is not None
            and to_local_date(item.followup_requested_at) >= OPERATOR_QUEUE_FROM
            and (not item.converted_at or _as_utc(item.followup_requested_at) > _as_utc(item.converted_at))):
        return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)
    item.followup_requested_at = datetime.now(timezone.utc)
    if item.lead_status == LeadStatus.NEW:
        item.lead_status = LeadStatus.IN_PROGRESS
    operators = db.scalars(
        select(User.id).where(
            User.organization_id == user.organization_id,
            User.role == UserRole.OPERATOR,
            User.is_active.is_(True),
            User.deleted_at.is_(None),
        )
    ).all()
    notify(
        db,
        recipient_ids=operators,
        organization_id=item.organization_id,
        kind="lead_followup",
        title=f"{(item.full_name or '').strip() or item.phone} на дожим",
        body="Менеджер передал лид. Нужно дожать до визита.",
        link=followup_link(item.id),
        questionnaire_id=item.id,
        actor=user,
        collapse=True,
    )
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def cancel_call_center_followup(
    db: Session,
    user: User,
    questionnaire_id: UUID,
) -> ClientQuestionnaire:
    """Снимает пометку дожима — лид уходит из очереди колл-центра."""
    _ensure_followup_actor(user)
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user)
    if item.followup_requested_at is None:
        return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)
    item.followup_requested_at = None
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def desk_history(db: Session, user: User, month: str) -> list[dict]:
    _ensure_operator(user)
    first, last = month_bounds(month)
    start, _ = local_day_bounds(first)
    _, end = local_day_bounds(last)
    call = QuestionnaireCall
    q = ClientQuestionnaire
    stmt = (
        select(call.id, call.questionnaire_id, call.created_at, call.outcome, call.comment,
               User.full_name.label("operator_name"), q.full_name, q.phone)
        .join(q, q.id == call.questionnaire_id)
        .join(User, User.id == call.created_by_id)
        .where(call.organization_id == user.organization_id, q.organization_id == user.organization_id,
               User.organization_id == user.organization_id, q.archived_at.is_(None),
               call.created_at >= start, call.created_at < end)
        .order_by(call.created_at.desc(), call.id.desc())
    )
    if user.role == UserRole.OPERATOR:
        stmt = stmt.where(call.created_by_id == user.id)
    else:
        stmt = stmt.where(User.role == UserRole.OPERATOR)
    return [dict(row) for row in db.execute(_apply_questionnaire_visibility_filter(stmt, user)).mappings()]


def record_followup_result(db: Session, user: User, questionnaire_id: UUID, payload: FollowupResult) -> None:
    if user.role != UserRole.OPERATOR:
        raise HTTPException(403, "Результат записывает оператор")
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    if (not item.followup_requested_at or _as_utc(item.followup_requested_at) != _as_utc(payload.requested_at)
            or item.showed_at or item.lead_status == LeadStatus.UNQUALIFIED
            or (item.converted_at and _as_utc(item.converted_at) >= _as_utc(item.followup_requested_at))):
        raise HTTPException(409, "Дожим уже изменён или завершён. Обновите список.")
    if item.pool_intake and not item.pool_accepted_at and item.lead_status != LeadStatus.CONVERTED:
        raise HTTPException(409, "Сначала менеджер должен принять заявку")
    now = local_now()
    result = payload.result
    note = payload.comment.strip()
    if result in ("answered", "done") and not note:
        raise HTTPException(422, "Кратко опишите итог разговора")
    label = {"answered": "Дозвонилась", "no_answer": "Не ответил", "callback": "Перезвонить",
             "visit": "Дожала до визита", "done": "Дожим завершён"}[result]
    if result in ("callback", "no_answer"):
        if not payload.day or not payload.time or (payload.day, payload.time) <= (now.date(), now.strftime("%H:%M")):
            raise HTTPException(422, "Укажите будущее время звонка")
        if item.appointment_at and item.appointment_at < now.date():
            item.appointment_at = item.appointment_time = None
            item.appointment_confirmed_at = None
            item.appointment_booked_by_id = None
        item.next_call_at = payload.day
        item.next_call_time = payload.time
        label += f" · звонок {payload.day:%d.%m.%Y} в {payload.time} МСК"
    elif result == "visit":
        if item.client_id or item.civil_case_id or item.lead_status == LeadStatus.CONVERTED:
            raise HTTPException(409, "Клиент уже оформлен. Сохраните итог разговора без новой записи.")
        if not payload.day or payload.day < now.date():
            raise HTTPException(422, "Укажите дату визита начиная с сегодня")
        manager = _desk_manager(db, user, item.assigned_manager_id or payload.manager_id)
        if not manager:
            raise HTTPException(422, "Выберите менеджера")
        if item.appointment_at and item.appointment_at < now.date():
            item.no_show_count = (item.no_show_count or 0) + 1
        item.assigned_manager_id = manager.id
        validate_appointment(payload.day, payload.time)
        item.appointment_at = payload.day
        item.appointment_time = payload.time
        item.appointment_confirmed_at = now.astimezone(timezone.utc)
        item.appointment_booked_by_id = user.id
        item.lead_status = LeadStatus.IN_PROGRESS
        item.next_call_at = item.next_call_time = None
        _remember_operator(item, user)
        _notify_assigned_manager_about_appointment(db, item, user)
        label += f" · {payload.day:%d.%m.%Y}"
    elif result == "done":
        item.followup_requested_at = None
        item.next_call_at = item.next_call_time = None
    elif item.next_call_at and (item.next_call_at, item.next_call_time or "") <= (now.date(), now.strftime("%H:%M")):
        item.next_call_at = item.next_call_time = None
    outcome = LeadCallOutcome.NO_ANSWER if result == "no_answer" else LeadCallOutcome.ANSWERED
    db.add(QuestionnaireCall(
        organization_id=user.organization_id, questionnaire_id=item.id, created_by_id=user.id,
        outcome=outcome,
        created_at=now.astimezone(timezone.utc),
        comment=label + (f" — {note}" if note else ""),
    ))
    _count_call(item, outcome, now.astimezone(timezone.utc))
    log_audit(db, user=user, entity_type="client_questionnaire", entity_id=item.id,
              action=AuditAction.UPDATE, field_name="followup_result", new_value=result)
    db.commit()


def confirm_visit(db: Session, user: User, questionnaire_id: UUID) -> ClientQuestionnaire:
    """Колл-центр дозвонилась: человек идёт. Менеджер узнаёт только сейчас."""
    _ensure_operator(user)
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user)
    _ensure_lead_open(item)
    if item.lead_status == LeadStatus.UNQUALIFIED:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Лид закрыт")
    if item.appointment_at is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Сначала запишите на приём")
    if item.showed_at is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Клиент уже пришёл")
    if item.appointment_at < local_today():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Дата уже прошла — перезапишите после неявки",
        )
    item.appointment_confirmed_at = datetime.now(timezone.utc)
    _remember_operator(item, user)
    if item.appointment_at is not None and item.assigned_manager_id is not None:
        note = f" · {item.appointment_note}" if item.appointment_note else ""
        notify(
            db,
            recipient_ids=(item.assigned_manager_id,),
            organization_id=item.organization_id,
            kind="lead_appointment",
            title=f"{lead_title(item)} подтвердил визит",
            body=f"{item.appointment_at:%d.%m.%Y}{' · ' + item.appointment_time + ' МСК' if item.appointment_time else ''}{note}",
            link=f"/questionnaires/{item.id}",
            questionnaire_id=item.id,
            actor=user,
        )
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def mark_showed(db: Session, user: User, questionnaire_id: UUID) -> ClientQuestionnaire:
    """Менеджер в офисе отмечает явку — даже без договора. Признак колл-центра ставится только здесь."""
    if user.role not in {UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OWNER}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Явку отмечает менеджер офиса",
        )
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    _ensure_lead_open(item)
    if item.lead_status == LeadStatus.UNQUALIFIED:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Лид закрыт")
    if item.showed_at is not None:
        _pin_visit(db, item)
        db.commit()
        return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)
    if user.role == UserRole.MANAGER and item.assigned_manager_id not in (None, user.id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Явку отмечает менеджер, к которому запись",
        )
    # Пришёл без записи в системе — фиксируем сегодняшний визит.
    if item.appointment_at is None:
        item.appointment_at = local_today()
    item.showed_at = datetime.now(timezone.utc)
    _pin_visit(db, item)
    log_audit(
        db, user=user, entity_type="client_questionnaire", entity_id=item.id,
        action=AuditAction.UPDATE, field_name="showed_at", new_value=item.showed_at,
    )
    if item.appointment_confirmed_at is not None or (item.no_show_count or 0) > 0:
        item.brought_by_id = item.followup_by_id
    if not item.brought_by_id and item.appointment_booked_by_id:
        item.brought_by_id = item.appointment_booked_by_id
    if item.pool_intake and not item.brought_by_id and item.created_by and item.created_by.role == UserRole.OPERATOR:
        item.brought_by_id = item.created_by_id
    if item.brought_by_id:
        notify(db, recipient_ids=(item.brought_by_id,), organization_id=item.organization_id,
               kind="desk_visit", title=f"Визит отмечен · {lead_title(item)}"[:255],
               body=f"{user.full_name} отметил(а) приход клиента в офис.",
               link=f"/questionnaires?lead={item.id}", questionnaire_id=item.id, actor=user)
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def rebook_visit(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: VisitRebookRequest,
) -> ClientQuestionnaire:
    """Одна новая дата после неявки. Вторая неявка лид закрывает."""
    _ensure_operator(user)
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    _ensure_lead_open(item)
    if item.showed_at is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Клиент уже пришёл")
    if item.appointment_at is None or item.appointment_at >= local_today():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Перезапись только после неявки",
        )
    if (item.no_show_count or 0) >= 1:
        item.lead_status = LeadStatus.UNQUALIFIED
        item.unqualified_reason = SECOND_NO_SHOW_REASON
        item.unqualified_at = datetime.now(timezone.utc)
        item.unqualified_by_id = user.id
        _stop_lost_lead(db, item, item.unqualified_at)
        db.commit()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Вторая неявка — лид закрыт")
    validate_appointment(payload.appointment_at, payload.appointment_time)
    if payload.appointment_at < local_today():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Новая дата не может быть в прошлом",
        )
    manager = _desk_manager(db, user, payload.manager_id)
    if manager is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Выберите менеджера на приём",
        )
    item.no_show_count = (item.no_show_count or 0) + 1
    item.appointment_at = payload.appointment_at
    item.appointment_time = payload.appointment_time
    item.appointment_note = payload.appointment_note
    item.appointment_confirmed_at = None
    item.appointment_booked_by_id = user.id if user.role == UserRole.OPERATOR else None
    _remember_operator(item, user)
    if item.pool_intake and item.assigned_manager_id != manager.id:
        _move_pool_lead(db, user, item, manager)
    else:
        item.assigned_manager_id = manager.id
    item.lead_status = LeadStatus.IN_PROGRESS
    item.next_call_at = None
    item.next_call_time = None
    _pin_visit(db, item)
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def desk_visit_counts(db: Session, user: User) -> dict[str, int]:
    _ensure_operator(user)
    today = local_today()
    start, _ = local_day_bounds(today.replace(day=1))
    _, end = local_day_bounds(today)
    q = ClientQuestionnaire
    stmt = select(q.id, q.phone, q.showed_at, q.brought_by_id).where(
        q.organization_id == user.organization_id, q.archived_at.is_(None),
        q.showed_at >= start, q.showed_at < end,
    )
    buckets = {key: set() for key in ("today", "month", "own_today", "own_month")}
    for row in db.execute(_apply_questionnaire_visibility_filter(stmt, user)):
        key = normalize_phone(row.phone) or row.id
        own = row.brought_by_id and (user.role == UserRole.OWNER or row.brought_by_id == user.id)
        buckets["month"].add(key)
        if own:
            buckets["own_month"].add(key)
        if to_local_date(row.showed_at) == today:
            buckets["today"].add(key)
            if own:
                buckets["own_today"].add(key)
    return {key: len(values) for key, values in buckets.items()}


def call_center_payouts(db: Session, user: User) -> CallCenterPayouts:
    """Визит начисляется отдельно, даже если договор пока не оформлен."""
    _ensure_operator(user)
    own_only = user.role == UserRole.OPERATOR
    client_filters = [
        Client.organization_id == user.organization_id,
        Client.brought_by_id.is_not(None),
        Client.is_deleted.is_(False),
        Client.status != ClientStatus.CANCELLED,
        Client.engagement_stage.in_(
            (EngagementStage.DOCUMENT_COLLECTION, EngagementStage.BANKRUPTCY)
        ),
    ]
    case_filters = [
        CivilCase.organization_id == user.organization_id,
        CivilCase.brought_by_id.is_not(None),
    ]
    if own_only:
        client_filters.append(Client.brought_by_id == user.id)
        case_filters.append(CivilCase.brought_by_id == user.id)
    clients = list(
        db.scalars(
            select(Client)
            .where(*client_filters)
            .order_by(Client.contract_date.desc(), Client.full_name.asc())
        )
    )
    cases = list(
        db.scalars(
            select(CivilCase).where(*case_filters).order_by(CivilCase.appeal_date.desc(), CivilCase.full_name.asc())
        )
    )
    operator_ids = {client.brought_by_id for client in clients} | {case.brought_by_id for case in cases}
    visits = [
        visit for visit in credited_visits(db, user.organization_id)
        if not own_only or visit.brought_by_id == user.id
    ]
    operator_ids.update(visit.brought_by_id for visit in visits)
    operator_ids.discard(None)
    operator_names = {
        row.id: row.full_name
        for row in db.scalars(select(User).where(User.id.in_(operator_ids))).all()
    } if operator_ids else {}
    pool_events = {
        row.client_id: row
        for row in db.execute(
            select(
                ClientQuestionnaire.client_id,
                func.min(ClientQuestionnaire.showed_at).label("showed_at"),
                func.min(ClientQuestionnaire.pool_contract_on).label("pool_contract_on"),
            ).where(
                ClientQuestionnaire.organization_id == user.organization_id,
                ClientQuestionnaire.pool_intake.is_(True),
                ClientQuestionnaire.client_id.is_not(None),
            ).group_by(ClientQuestionnaire.client_id)
        )
    }
    items: list[CallCenterPayoutItem] = []
    total = Decimal("0.00")
    for visit in visits:
        total += CALL_CENTER_POOL_CLIENT_FEE
        items.append(CallCenterPayoutItem(
            kind="pool_client", title=visit.full_name or visit.phone,
            happened_on=to_local_date(visit.showed_at), amount=CALL_CENTER_POOL_CLIENT_FEE,
            ready=True, operator_name=operator_names.get(visit.brought_by_id), operator_id=visit.brought_by_id,
        ))
    for client in clients:
        operator_name = operator_names.get(client.brought_by_id)
        events = pool_events.get(client.id)
        if events is not None:
            if events.showed_at is not None and to_local_date(events.showed_at) < CALL_CENTER_RATES_FROM:
                total += CALL_CENTER_POOL_CLIENT_FEE
                items.append(
                    CallCenterPayoutItem(
                        kind="pool_client",
                        title=client.full_name,
                        happened_on=to_local_date(events.showed_at),
                        amount=CALL_CENTER_POOL_CLIENT_FEE,
                        ready=True,
                        operator_id=client.brought_by_id,
                        operator_name=operator_name,
                    )
                )
            if client.engagement_stage == EngagementStage.BANKRUPTCY:
                total += CALL_CENTER_POOL_CONTRACT_FEE
                items.append(
                    CallCenterPayoutItem(
                        kind="pool_contract",
                        title=client.full_name,
                        happened_on=events.pool_contract_on or client.contract_date,
                        amount=CALL_CENTER_POOL_CONTRACT_FEE,
                        ready=True,
                        operator_id=client.brought_by_id,
                        operator_name=operator_name,
                    )
                )
            continue
        ready = client.engagement_stage == EngagementStage.BANKRUPTCY
        if ready:
            total += call_center_contract_fee(client.contract_date)
        items.append(
            CallCenterPayoutItem(
                kind="bankruptcy" if ready else "waiting",
                title=client.full_name,
                happened_on=client.contract_date,
                amount=call_center_contract_fee(client.contract_date) if ready else CALL_CENTER_POOL_CONTRACT_FEE,
                ready=ready,
                operator_id=client.brought_by_id,
                operator_name=operator_name,
            )
        )
    for case in cases:
        fee = (case.price * CIVIL_CALL_CENTER_SHARE).quantize(Decimal("0.01"))
        total += fee
        items.append(
            CallCenterPayoutItem(
                kind="civil",
                title=case.full_name,
                happened_on=case.appeal_date,
                amount=fee,
                ready=True,
                operator_name=operator_names.get(case.brought_by_id),
                operator_id=case.brought_by_id,
            )
        )
    # Как в ведомости: оплаченная сумма ограничена начислениями конкретного сотрудника.
    accrued = {}
    for row in items:
        if row.ready:
            key = (row.operator_id, row.happened_on.replace(day=1))
            accrued[key] = accrued.get(key, Decimal(0)) + row.amount
    paid = {}
    entries = select(PayrollEntry).where(
        PayrollEntry.organization_id == user.organization_id,
        PayrollEntry.entry_key == "operator", PayrollEntry.employee_id.in_(operator_ids),
        PayrollEntry.cancelled_at.is_(None), PayrollEntry.paid_at.is_not(None),
    )
    for entry in db.scalars(entries):
        month = entry.period_month.strftime("%Y-%m")
        earned = accrued.get((entry.employee_id, entry.period_month), Decimal(0))
        paid[month] = paid.get(month, Decimal(0)) + min(earned, entry.amount)
    return CallCenterPayouts(total_amount=total, items=items, paid_by_month=paid)


def update_questionnaire(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: QuestionnaireUpdate,
) -> ClientQuestionnaire:
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    if user.role == UserRole.AGENT:
        if item.lead_status == LeadStatus.CONVERTED:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Клиент уже в работе у офиса — анкету правит менеджер",
            )
        if not phones_equivalent(item.phone, payload.phone):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Телефон клиента меняет офис — напишите куратору в комментариях",
            )
    if not phones_equivalent(item.phone, payload.phone):
        if not phone_has_minimum_digits(payload.phone):
            raise HTTPException(422, INCOMPLETE_PHONE_MESSAGE)
        existing = find_existing_questionnaire_by_phone(
            db, organization_id=user.organization_id, phone=payload.phone, exclude_id=item.id,
        )
        if existing is not None:
            raise HTTPException(409, duplicate_questionnaire_payload(existing, user))
        log_audit(db, user=user, entity_type="client_questionnaire", entity_id=item.id,
                  action=AuditAction.UPDATE, field_name="phone", old_value=item.phone, new_value=payload.phone)
    old_name = item.full_name
    old_appointment = item.appointment_at
    old_time = item.appointment_time
    if item.pool_intake or item.civil_case_id is not None:
        if "client_id" in payload.model_fields_set and payload.client_id != item.client_id:
            raise HTTPException(status_code=409, detail="Привязку лида меняет только операция конверсии")
    elif user.role != UserRole.AGENT:
        item.client_id = _maybe_bind_client(db, user, payload.client_id)
    item.full_name = payload.full_name
    item.service_cost = payload.service_cost
    item.installment_mode = payload.installment_mode or "auto"
    item.installment_schedule = [
        row.model_dump(mode="json") for row in payload.installment_schedule
    ]
    item.phone = payload.phone
    item.registration_region = payload.registration_region
    item.fake_income_documents = payload.fake_income_documents
    item.bank_accounts = payload.bank_accounts
    item.has_guarantee_or_collateral = payload.has_guarantee_or_collateral
    item.is_married = payload.is_married
    item.dependents = payload.dependents
    item.income_debtor = payload.income_debtor
    for field_name, field_value in _family_logic_fields(payload).items():
        setattr(item, field_name, field_value)
    item.income_destination = payload.income_destination
    item.has_property_encumbrance = payload.has_property_encumbrance
    item.property_encumbrance_details = payload.property_encumbrance_details
    item.has_recent_property_deals = payload.has_recent_property_deals
    item.recent_property_deals_details = payload.recent_property_deals_details
    item.property_debtor = payload.property_debtor
    item.has_weapon = payload.has_weapon
    item.weapon_details = payload.weapon_details
    item.notes = payload.notes
    item.filled_date = payload.filled_date
    if "appointment_at" in payload.model_fields_set:
        _set_visit_fields(item, payload, user)
    _pin_visit(db, item)
    item.debts = [row.model_dump(mode="json") for row in payload.debts]
    if payload.assets is not None:
        item.assets = [row.model_dump(mode="json") for row in payload.assets]
    if payload.documents is not None:
        item.documents = [row.model_dump(mode="json") for row in payload.documents]
    if old_name != item.full_name:
        log_audit(
            db,
            user=user,
            entity_type="client_questionnaire",
            entity_id=item.id,
            action=AuditAction.UPDATE,
            field_name="full_name",
            old_value=old_name,
            new_value=item.full_name,
        )
    if user.role == UserRole.AGENT:
        notify_office_about_agent_lead(
            db,
            item,
            agent=user,
            curator_id=active_curator_id(user),
            kind="agent_lead_updated",
            title="Удалённый менеджер обновил анкету",
            collapse=True,
        )
    elif item.appointment_at is not None and (item.appointment_at != old_appointment or old_time != item.appointment_time):
        _notify_office_appointment(db, item, user)
    db.commit()
    db.refresh(item)
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def _notify_agent_appointment(db: Session, item: ClientQuestionnaire, user: User) -> None:
    notify_agent_about_lead(
        db,
        item,
        actor=user,
        kind="lead_appointment",
        title=f"{lead_title(item)} записан в офис",
        body=f"Приём {item.appointment_at:%d.%m.%Y}",
    )


def _notify_assigned_manager_about_appointment(
    db: Session,
    item: ClientQuestionnaire,
    user: User,
) -> None:
    if item.appointment_at is None or item.assigned_manager_id is None:
        return
    note = f" · {item.appointment_note}" if item.appointment_note else ""
    notify(
        db,
        recipient_ids=(item.assigned_manager_id,),
        organization_id=item.organization_id,
        kind="lead_appointment",
        title=f"{lead_title(item)} записан на приём",
        body=f"{item.appointment_at:%d.%m.%Y}{' · ' + item.appointment_time + ' МСК' if item.appointment_time else ''}{note}",
        link=f"/questionnaires/{item.id}",
        questionnaire_id=item.id,
        actor=user,
    )


def _notify_office_appointment(db: Session, item: ClientQuestionnaire, user: User) -> None:
    """Офис записал лида: агент-источник и закреплённый менеджер."""
    _notify_agent_appointment(db, item, user)
    _notify_assigned_manager_about_appointment(db, item, user)


def delete_questionnaire(db: Session, user: User, questionnaire_id: UUID, reason: str | None = None) -> None:
    if user.role != UserRole.OWNER:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Удалять анкеты может только руководитель")
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    if item.civil_case_id is not None or (item.pool_intake and (item.client_id or item.converted_at)):
        raise HTTPException(status_code=409, detail="Нельзя удалить лид, связанный с клиентом или делом")
    if item.client_id is None:
        _archive_lead(db, user, item, reason)
        return
    log_audit(
        db,
        user=user,
        entity_type="client_questionnaire",
        entity_id=item.id,
        action=AuditAction.DELETE,
        field_name="full_name",
        old_value=item.full_name,
    )
    db.delete(item)
    db.commit()


def lead_for_conversion(db: Session, user: User, questionnaire_id: UUID) -> ClientQuestionnaire:
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    if item.civil_case_id is not None or item.client_id is not None or item.lead_status == LeadStatus.CONVERTED:
        raise HTTPException(status_code=409, detail="К анкете уже привязан клиент или гражданское дело")
    if item.lead_status == LeadStatus.UNQUALIFIED:
        raise HTTPException(status_code=409, detail="Сначала верните лид в работу")
    return item


def finish_lead_conversion(
    db: Session,
    user: User,
    item: ClientQuestionnaire,
    *,
    result: str,
) -> None:
    """Без отдельного commit: дело или клиент и результат назначения сохраняются вместе."""
    now = datetime.now(timezone.utc)
    if (item.pool_intake or result == "civil_case") and item.brought_by_id is None:
        if item.created_by and item.created_by.role == UserRole.OPERATOR:
            item.brought_by_id = item.created_by_id
    if item.pool_intake:
        if item.assigned_manager_id is not None:
            item.pool_accepted_at = item.pool_accepted_at or now
            _release_pool_assignment(db, item, item.assigned_manager_id, result, now)
        item.pool_needs_attention = False
    item.next_call_at = None
    item.next_call_time = None
    item.lead_status = LeadStatus.CONVERTED
    item.converted_at = now
    item.converted_by_id = user.id
    log_audit(
        db, user=user, entity_type="client_questionnaire", entity_id=item.id,
        action=AuditAction.UPDATE, field_name="conversion", new_value=item.visit_kind or result,
    )


def create_client_from_questionnaire(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: QuestionnaireCreateClientRequest,
) -> tuple[ClientQuestionnaire, Client]:
    item = lead_for_conversion(db, user, questionnaire_id)
    if item.pool_intake and item.showed_at is None and payload.visit_kind is None:
        raise HTTPException(status_code=422, detail="Укажите способ оформления: в офисе или дистанционно")
    if item.pool_intake and item.showed_at is not None and payload.visit_kind == "remote":
        raise HTTPException(status_code=409, detail="Явка в офис уже подтверждена")

    try:
        full_name = validate_full_name(item.full_name)
        phone = validate_phone_required(item.phone)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc

    if not phone_has_minimum_digits(phone):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=INCOMPLETE_PHONE_MESSAGE,
        )

    existing = find_existing_client(
        db,
        organization_id=user.organization_id,
        phone=phone,
        full_name=full_name,
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=duplicate_client_payload(existing),
        )

    if user.role == UserRole.MANAGER or (
        user.role == UserRole.HEAD_MANAGER and item.assigned_manager_id in (None, user.id)
    ):
        assigned_manager_id = user.id
    else:
        assigned_manager_id = item.assigned_manager_id
    if item.pool_intake:
        item.visit_kind = payload.visit_kind or "office"
        if item.visit_kind == "office" and item.showed_at is None:
            item.showed_at = datetime.now(timezone.utc)
    finish_lead_conversion(db, user, item, result="client")
    client = Client(
        organization_id=user.organization_id,
        assigned_manager_id=assigned_manager_id,
        source_agent_id=item.source_agent_id,
        brought_by_id=item.brought_by_id,
        full_name=full_name,
        phone=phone,
        contract_date=payload.contract_date or item.filled_date or date.today(),
        debt_amount=Decimal("0.00"),
        engagement_stage=EngagementStage.DOCUMENT_COLLECTION,
    )
    db.add(client)
    db.flush()
    create_document_collection(db, client.id)
    item.client_id = client.id
    log_audit(
        db,
        user=user,
        entity_type="client",
        entity_id=client.id,
        action=AuditAction.CREATE,
        field_name="from_questionnaire",
        new_value=str(item.id),
    )
    notify_agent_about_lead(
        db,
        item,
        actor=user,
        kind="lead_visited",
        title=f"{lead_title(item)} пришёл в офис",
        body="Клиент собирает документы, следующий шаг — договор",
    )
    sync_agent_ranking_for_client(db, client)
    db.commit()
    db.refresh(client)
    try_ensure_first_payment_task_for_manager_client(db, client=client, actor=user)
    item = get_organization_questionnaire(db, questionnaire_id=item.id, user=user)
    return item, client


def _ensure_lead_open(item: ClientQuestionnaire) -> None:
    if item.lead_status == LeadStatus.CONVERTED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Лид уже переведён в клиента",
        )


def log_questionnaire_call(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: QuestionnaireCallCreate,
) -> ClientQuestionnaire:
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    if item.pool_intake:
        _ensure_open_pool_lead(item)
        if item.pool_accepted_at is None:
            try:
                first_call = PoolLeadAccept(**payload.model_dump())
            except ValidationError as exc:
                raise HTTPException(422, str(exc.errors()[0]["msg"])) from exc
            return accept_pool_lead(db, user, questionnaire_id, first_call)
        _check_pool_callback(payload)
    now = datetime.now(timezone.utc)
    db.add(
        QuestionnaireCall(
            organization_id=item.organization_id,
            questionnaire_id=item.id,
            created_by_id=user.id,
            outcome=payload.outcome,
            comment=payload.comment,
        )
    )
    _count_call(item, payload.outcome, now)

    if (
        payload.outcome == LeadCallOutcome.NO_ANSWER
        and item.appointment_at is None
        and item.lead_status in _OPEN_VISIT_STATUSES
        and item.no_answer_streak >= MAX_NO_ANSWER
    ):
        item.lead_status = LeadStatus.UNQUALIFIED
        item.unqualified_reason = NO_ANSWER_LIMIT_REASON
        item.unqualified_at = now
        item.unqualified_by_id = user.id
        _stop_lost_lead(db, item, now)
    elif payload.outcome == LeadCallOutcome.NO_ANSWER and item.lead_status in _OPEN_VISIT_STATUSES:
        # Недозвон — перезвон на следующий день (не в тот же, когда звонили).
        item.next_call_at = payload.next_call_at or (local_today() + timedelta(days=1))
        if item.lead_status in {LeadStatus.NEW, LeadStatus.IN_PROGRESS}:
            item.lead_status = LeadStatus.NO_ANSWER
    elif item.lead_status in _OPEN_VISIT_STATUSES:
        item.next_call_at = payload.next_call_at
        if item.lead_status in {LeadStatus.NEW, LeadStatus.NO_ANSWER}:
            item.lead_status = LeadStatus.IN_PROGRESS
    item.next_call_time = payload.next_call_time if item.next_call_at else None

    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def add_questionnaire_comment(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: QuestionnaireCommentCreate,
) -> ClientQuestionnaire:
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user)
    db.add(
        QuestionnaireComment(
            organization_id=item.organization_id,
            questionnaire_id=item.id,
            author_id=user.id,
            body=payload.body,
        )
    )
    if user.role == UserRole.AGENT:
        notify_office_about_agent_lead(
            db,
            item,
            agent=user,
            curator_id=active_curator_id(user),
            kind="agent_comment",
            title=f"Вопрос от {user.full_name}",
            body=f"{lead_title(item)}: {preview(payload.body)}",
        )
    else:
        notify_agent_about_lead(
            db,
            item,
            actor=user,
            kind="lead_reply",
            title=f"Ответ офиса · {lead_title(item)}",
            body=preview(payload.body),
        )
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def mark_questionnaire_unqualified(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: QuestionnaireUnqualifyRequest,
) -> ClientQuestionnaire:
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    _ensure_lead_open(item)
    if item.lead_status != LeadStatus.UNQUALIFIED:
        _stop_lost_lead(db, item, datetime.now(timezone.utc))
    item.lead_status = LeadStatus.UNQUALIFIED
    item.unqualified_reason = payload.reason
    item.unqualified_at = datetime.now(timezone.utc)
    item.unqualified_by_id = user.id
    item.next_call_at = None
    _clear_visit_fields(item)
    log_audit(
        db,
        user=user,
        entity_type="client_questionnaire",
        entity_id=item.id,
        action=AuditAction.UPDATE,
        field_name="lead_status",
        new_value=f"{LeadStatus.UNQUALIFIED.value}: {payload.reason}",
    )
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def set_questionnaire_appointment(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: QuestionnaireAppointmentRequest,
) -> ClientQuestionnaire:
    """Запись на приём / сброс — напоминание менеджеру в день визита."""
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    _ensure_lead_open(item)
    if item.lead_status == LeadStatus.UNQUALIFIED:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Сначала верните лид в работу",
        )
    old_appointment = item.appointment_at
    old_time = item.appointment_time
    if (
        user.role == UserRole.OPERATOR
        and old_appointment is not None
        and old_appointment < local_today()
        and item.showed_at is None
        and payload.appointment_at is not None
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="После неявки дату меняет перезапись",
        )
    _set_visit_fields(item, payload, user)
    _pin_visit(db, item)
    if item.appointment_at and item.lead_status == LeadStatus.NEW:
        item.lead_status = LeadStatus.IN_PROGRESS
    if item.appointment_at is not None and (item.appointment_at != old_appointment or old_time != item.appointment_time):
        if user.role == UserRole.AGENT:
            notify_office_about_agent_lead(
                db,
                item,
                agent=user,
                curator_id=active_curator_id(user),
                kind="agent_appointment",
                title="Удалённый менеджер записал клиента на приём",
                body=f"{user.full_name} · {lead_title(item)} · {item.appointment_at:%d.%m.%Y}",
            )
        elif user.role != UserRole.OPERATOR:
            _notify_office_appointment(db, item, user)
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def reopen_questionnaire(db: Session, user: User, questionnaire_id: UUID) -> ClientQuestionnaire:
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    _ensure_lead_open(item)
    _restart_lost_pool_lead(db, item)
    item.lead_status = LeadStatus.IN_PROGRESS if item.call_attempts else LeadStatus.NEW
    item.unqualified_reason = None
    item.unqualified_at = None
    item.unqualified_by_id = None
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


STAGE_KANBAN_ROLES = {
    UserRole.OPERATOR,
    UserRole.OWNER,
    UserRole.MANAGER,
    UserRole.HEAD_MANAGER,
}
STAGE_UNQUALIFY_REASON = "Перетащили с воронки"


def _clear_visit_fields(item: ClientQuestionnaire) -> None:
    item.appointment_at = item.appointment_time = None
    item.appointment_note = None
    item.appointment_confirmed_at = None
    item.appointment_booked_by_id = None


def _stage_manager_id(db: Session, user: User, item: ClientQuestionnaire) -> UUID:
    if item.assigned_manager_id is not None:
        return item.assigned_manager_id
    if item.pool_intake:
        raise HTTPException(status_code=422, detail="Сначала назначьте ответственного за лид")
    manager = db.scalar(
        select(User)
        .where(
            User.organization_id == user.organization_id,
            User.is_active.is_(True),
            User.deleted_at.is_(None),
            User.role.in_([UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OWNER]),
        )
        .order_by(User.full_name)
    )
    if manager is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Нет менеджера для записи на приём",
        )
    return manager.id


def move_desk_lead(db: Session, user: User, questionnaire_id: UUID, payload: DeskMove) -> ClientQuestionnaire:
    _ensure_operator(user)
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    lost = item.lead_status == LeadStatus.UNQUALIFIED
    if (item.client_id or item.civil_case_id or item.showed_at or item.lead_status == LeadStatus.CONVERTED
            or (lost and item.unqualified_reason != SECOND_NO_SHOW_REASON)):
        raise HTTPException(409, "Лид закрыт или визит уже отмечен")
    if item.pool_intake and not item.pool_accepted_at and not lost:
        raise HTTPException(409, "Сначала менеджер должен принять заявку")
    now = local_now()
    visit = payload.stage == "visit"
    if payload.day < now.date() or (not visit and (
        not payload.time or (payload.day == now.date() and payload.time <= now.strftime("%H:%M"))
    )):
        raise HTTPException(422, "Выберите актуальную дату и будущее время звонка")
    if visit:
        validate_appointment(payload.day, payload.time)
    old_visit = item.appointment_at
    old = f"visit={old_visit}, call={item.next_call_at} {item.next_call_time}, status={item.lead_status.value}"
    if visit:
        manager = _desk_manager(db, user, item.assigned_manager_id or payload.manager_id)
        if not manager:
            raise HTTPException(422, "Выберите менеджера")
        item.assigned_manager_id = manager.id
    if lost:
        # Автозакрытие не отменяет состоявшийся контакт с менеджером.
        # Повторная раздача запустила бы таймер и затёрла новый звонок.
        if item.pool_intake and item.pool_accepted_at and item.assigned_manager_id:
            assignment = db.scalar(
                select(PoolLeadAssignment).where(
                    PoolLeadAssignment.questionnaire_id == item.id,
                    PoolLeadAssignment.manager_id == item.assigned_manager_id,
                    PoolLeadAssignment.pool_round == item.pool_round,
                    PoolLeadAssignment.release_reason == "unqualified",
                ).order_by(PoolLeadAssignment.released_at.desc())
            )
            if assignment:
                assignment.released_at = None
                assignment.release_reason = None
            else:
                _mark_pool_assignment_accepted(db, item, item.pool_accepted_at)
        else:
            _restart_lost_pool_lead(db, item)
        item.unqualified_reason = item.unqualified_at = item.unqualified_by_id = None
    if visit and old_visit and old_visit < now.date() and not lost:
        item.no_show_count = (item.no_show_count or 0) + 1
    item.lead_status = LeadStatus.IN_PROGRESS
    visit_changed = old_visit != payload.day or item.appointment_time != payload.time
    item.appointment_at = payload.day if visit else None
    item.appointment_time = payload.time if visit else None
    if not visit or visit_changed:
        item.appointment_confirmed_at = None
        item.appointment_booked_by_id = user.id if visit and user.role == UserRole.OPERATOR else None
    item.next_call_at = None if visit else payload.day
    item.next_call_time = None if visit else payload.time
    _remember_operator(item, user)
    if not visit and not item.followup_by_id and not item.followup_requested_at:
        item.followup_requested_at = datetime.now(timezone.utc)
    if visit and visit_changed:
        _notify_assigned_manager_about_appointment(db, item, user)
    _pin_visit(db, item)
    log_audit(
        db, user=user, entity_type="client_questionnaire", entity_id=item.id,
        action=AuditAction.UPDATE, field_name="kanban_stage", old_value=old,
        new_value=f"{payload.stage} {payload.day} {payload.time or ''}".strip(),
    )
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def move_questionnaire_stage(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: QuestionnaireStageMove,
) -> ClientQuestionnaire:
    """Мгновенный перенос по колонкам канбана без модалок."""
    if user.role not in STAGE_KANBAN_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Воронку двигает колл-центр, менеджер или руководитель",
        )
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    if item.lead_status == LeadStatus.CONVERTED or item.client_id is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Клиент уже в офисе — стадию меняют в карточке",
        )
    if item.showed_at is not None and payload.stage == "lost":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Клиент уже пришёл",
        )

    if item.lead_status == LeadStatus.UNQUALIFIED:
        if payload.stage == "lost":
            return item
        _restart_lost_pool_lead(db, item)
        item.unqualified_reason = None
        item.unqualified_at = None
        item.unqualified_by_id = None

    tomorrow = local_today() + timedelta(days=1)
    stage = payload.stage
    item.next_call_time = None

    if stage == "new":
        item.lead_status = LeadStatus.NEW
        item.next_call_at = None
        _clear_visit_fields(item)
    elif stage == "callback":
        item.lead_status = LeadStatus.NO_ANSWER
        item.next_call_at = tomorrow
        _clear_visit_fields(item)
    elif stage == "talk":
        item.lead_status = LeadStatus.IN_PROGRESS
        item.next_call_at = None
        _clear_visit_fields(item)
    elif stage == "booked":
        manager_id = _stage_manager_id(db, user, item)
        item.assigned_manager_id = manager_id
        item.appointment_at = tomorrow
        item.appointment_booked_by_id = user.id if user.role == UserRole.OPERATOR else None
        item.appointment_time = None
        item.appointment_note = None
        item.appointment_confirmed_at = None
        item.next_call_at = None
        item.lead_status = LeadStatus.IN_PROGRESS
        _remember_operator(item, user)
        _pin_visit(db, item)
    elif stage == "lost":
        item.lead_status = LeadStatus.UNQUALIFIED
        item.unqualified_reason = STAGE_UNQUALIFY_REASON
        item.unqualified_at = datetime.now(timezone.utc)
        item.unqualified_by_id = user.id
        _stop_lost_lead(db, item, item.unqualified_at)
        _clear_visit_fields(item)
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="В офис мышкой нельзя — клиента создают из карточки",
        )

    log_audit(
        db,
        user=user,
        entity_type="client_questionnaire",
        entity_id=item.id,
        action=AuditAction.UPDATE,
        field_name="kanban_stage",
        new_value=stage,
    )
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def assign_questionnaire(
    db: Session,
    user: User,
    questionnaire_id: UUID,
    payload: QuestionnaireAssignRequest,
) -> ClientQuestionnaire:
    if user.role not in LEAD_ASSIGN_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Переназначать лиды может руководитель, начальник отдела или колл-центр",
        )
    item = get_organization_questionnaire(db, questionnaire_id=questionnaire_id, user=user, for_update=True)
    previous_manager_id = item.assigned_manager_id
    if item.pool_intake:
        _ensure_open_pool_lead(item)
        if payload.manager_id == previous_manager_id:
            return item
        manager = _desk_manager(db, user, payload.manager_id)
        if manager is None:
            _release_pool_assignment(db, item, previous_manager_id, "transfer", datetime.now(timezone.utc))
            item.assigned_manager_id = None
            item.pool_assigned_at = item.pool_accepted_at = None
            item.pool_needs_attention = True
            _notify_pool_attention(db, item)
        else:
            _move_pool_lead(db, user, item, manager, sticky=True)
        db.commit()
        return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)
    if payload.manager_id is None:
        item.assigned_manager_id = None
    else:
        manager = db.scalar(
            select(User).where(
                User.id == payload.manager_id,
                User.organization_id == user.organization_id,
                User.is_active.is_(True),
            )
        )
        if manager is None or manager.role not in LEAD_OWNER_ROLES | {UserRole.OWNER}:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Лид можно закрепить только за менеджером",
            )
        item.assigned_manager_id = manager.id
    _remember_operator(item, user)
    if (
        item.assigned_manager_id is not None
        and item.assigned_manager_id != previous_manager_id
    ):
        when = f" · приём {item.appointment_at:%d.%m.%Y}" if item.appointment_at else ""
        notify(
            db,
            recipient_ids=(item.assigned_manager_id,),
            organization_id=item.organization_id,
            kind="lead_assigned",
            title="Вам закреплён клиент",
            body=f"{lead_title(item)}{when}",
            link=f"/questionnaires/{item.id}",
            questionnaire_id=item.id,
            actor=user,
        )
    db.commit()
    return get_organization_questionnaire(db, questionnaire_id=item.id, user=user)


def list_lead_managers(db: Session, user: User) -> list[QuestionnaireManagerOption]:
    rows = db.scalars(
        select(User)
        .where(
            User.organization_id == user.organization_id,
            User.is_active.is_(True),
            User.role.in_([UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OWNER]),
        )
        .order_by(User.full_name)
    )
    return [
        QuestionnaireManagerOption(id=row.id, full_name=row.full_name, role=row.role.value)
        for row in rows
    ]


def daily_lead_stats(db: Session, user: User, *, day: date | None = None) -> LeadStatsResponse:
    """Срез за сутки по каждому менеджеру: сколько лидов завёл, сколько звонил,
    сколько дозвонился, сколько отсеял и сколько довёл до клиента."""
    target_day = day or local_today()
    start, end = local_day_bounds(target_day)
    organization_id = user.organization_id
    only_self = user.id if user.role not in LEAD_SUPERVISOR_ROLES else None

    rows: dict[UUID | None, LeadStatsRow] = {}
    names: dict[UUID | None, str] = {}

    def bucket(manager_id: UUID | None) -> LeadStatsRow:
        if manager_id not in rows:
            rows[manager_id] = LeadStatsRow(
                manager_id=manager_id,
                manager_name=names.get(manager_id) or "Без менеджера",
            )
        return rows[manager_id]

    def scoped(stmt, actor_column):
        stmt = stmt.where(ClientQuestionnaire.organization_id == organization_id)
        if only_self is not None:
            stmt = stmt.where(actor_column == only_self)
        return stmt

    for staff in db.scalars(
        select(User).where(
            User.organization_id == organization_id,
            User.role.in_(LEAD_STATS_ROLES),
        )
    ):
        names[staff.id] = staff.full_name

    added = db.execute(
        scoped(
            select(ClientQuestionnaire.created_by_id, func.count())
            .where(
                ClientQuestionnaire.created_at >= start,
                ClientQuestionnaire.created_at < end,
            )
            .group_by(ClientQuestionnaire.created_by_id),
            ClientQuestionnaire.created_by_id,
        )
    )
    for manager_id, count in added:
        bucket(manager_id).leads_added = count

    calls_stmt = (
        select(QuestionnaireCall.created_by_id, QuestionnaireCall.outcome, func.count())
        .where(
            QuestionnaireCall.organization_id == organization_id,
            QuestionnaireCall.created_at >= start,
            QuestionnaireCall.created_at < end,
        )
        .group_by(QuestionnaireCall.created_by_id, QuestionnaireCall.outcome)
    )
    if only_self is not None:
        calls_stmt = calls_stmt.where(QuestionnaireCall.created_by_id == only_self)
    for manager_id, outcome, count in db.execute(calls_stmt):
        row = bucket(manager_id)
        row.calls_total += count
        if outcome == LeadCallOutcome.ANSWERED:
            row.calls_answered += count
        else:
            row.calls_no_answer += count

    unqualified = db.execute(
        scoped(
            select(ClientQuestionnaire.unqualified_by_id, func.count())
            .where(
                ClientQuestionnaire.unqualified_at >= start,
                ClientQuestionnaire.unqualified_at < end,
            )
            .group_by(ClientQuestionnaire.unqualified_by_id),
            ClientQuestionnaire.unqualified_by_id,
        )
    )
    for manager_id, count in unqualified:
        bucket(manager_id).unqualified = count

    converted = db.execute(
        scoped(
            select(ClientQuestionnaire.converted_by_id, func.count())
            .where(
                ClientQuestionnaire.converted_at >= start,
                ClientQuestionnaire.converted_at < end,
            )
            .group_by(ClientQuestionnaire.converted_by_id),
            ClientQuestionnaire.converted_by_id,
        )
    )
    for manager_id, count in converted:
        bucket(manager_id).converted = count

    for manager_id, row in rows.items():
        row.manager_name = names.get(manager_id) or "Без менеджера"

    ordered = sorted(rows.values(), key=lambda row: row.manager_name)
    totals = LeadStatsRow(manager_id=None, manager_name="Итого")
    for row in ordered:
        totals.leads_added += row.leads_added
        totals.calls_total += row.calls_total
        totals.calls_answered += row.calls_answered
        totals.calls_no_answer += row.calls_no_answer
        totals.unqualified += row.unqualified
        totals.converted += row.converted
    return LeadStatsResponse(day=target_day, rows=ordered, totals=totals)


MAX_LEAD_COUNTS_RANGE_DAYS = 93


def lead_counts_by_day(
    db: Session,
    user: User,
    *,
    date_from: date | None = None,
    date_to: date | None = None,
    manager_id: UUID | None = None,
) -> LeadCountsByDayResponse:
    """Сколько анкет завели по календарным дням (местное время). Только для руководителя и начальника."""
    if user.role not in LEAD_SUPERVISOR_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Сводку по датам смотрят руководитель и начальник отдела",
        )

    end_day = date_to or local_today()
    start_day = date_from or (end_day - timedelta(days=13))
    if start_day > end_day:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Дата «с» не может быть позже даты «по»",
        )
    if (end_day - start_day).days > MAX_LEAD_COUNTS_RANGE_DAYS:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Период не больше {MAX_LEAD_COUNTS_RANGE_DAYS} дней",
        )

    range_start, _ = local_day_bounds(start_day)
    _, range_end = local_day_bounds(end_day)

    names: dict[UUID | None, str] = {None: "Без менеджера"}
    for staff in db.scalars(
        select(User).where(
            User.organization_id == user.organization_id,
            User.role.in_(LEAD_STATS_ROLES),
        )
    ):
        names[staff.id] = staff.full_name

    stmt = select(ClientQuestionnaire.created_at, ClientQuestionnaire.created_by_id).where(
        ClientQuestionnaire.organization_id == user.organization_id,
        ClientQuestionnaire.created_at >= range_start,
        ClientQuestionnaire.created_at < range_end,
    )
    if manager_id is not None:
        stmt = stmt.where(ClientQuestionnaire.created_by_id == manager_id)

    # day -> manager_id -> count
    buckets: dict[date, dict[UUID | None, int]] = {}
    for created_at, created_by_id in db.execute(stmt):
        day = to_local_date(created_at)
        day_bucket = buckets.setdefault(day, {})
        day_bucket[created_by_id] = day_bucket.get(created_by_id, 0) + 1

    rows: list[LeadDayCountRow] = []
    totals = 0
    cursor = start_day
    while cursor <= end_day:
        day_bucket = buckets.get(cursor, {})
        by_manager = [
            LeadDayCountManager(
                manager_id=mid,
                manager_name=names.get(mid) or "Без менеджера",
                leads_added=count,
            )
            for mid, count in sorted(
                day_bucket.items(),
                key=lambda item: names.get(item[0]) or "Без менеджера",
            )
        ]
        day_total = sum(day_bucket.values())
        totals += day_total
        rows.append(LeadDayCountRow(day=cursor, leads_added=day_total, by_manager=by_manager))
        cursor += timedelta(days=1)

    rows.reverse()  # свежие дни сверху
    return LeadCountsByDayResponse(
        date_from=start_day,
        date_to=end_day,
        rows=rows,
        totals=totals,
    )


def to_questionnaire_brief(item: ClientQuestionnaire, *, pool_list: bool = False) -> QuestionnaireBrief:
    created_by_name = item.created_by.full_name if item.created_by is not None else None
    latest = None if pool_list or not item.calls else item.calls[0]
    return QuestionnaireBrief(
        id=item.id,
        organization_id=item.organization_id,
        client_id=item.client_id,
        civil_case_id=item.civil_case_id,
        lead_source=item.lead_source,
        pool_needs_attention=bool(item.pool_needs_attention),
        visit_kind=item.visit_kind,
        next_call_time=item.next_call_time,
        contact_outcome=latest.outcome if latest else item.contact_outcome,
        contact_comment=latest.comment if latest else item.contact_comment,
        notes=item.notes,
        full_name=item.full_name,
        phone=item.phone,
        registration_region=item.registration_region,
        service_cost=item.service_cost,
        filled_date=item.filled_date,
        created_by_id=item.created_by_id,
        created_by_name=created_by_name,
        created_at=item.created_at,
        updated_at=item.updated_at,
        lead_status=item.lead_status,
        unqualified_reason=item.unqualified_reason,
        next_call_at=item.next_call_at,
        last_call_at=item.last_call_at,
        call_attempts=item.call_attempts or 0,
        appointment_at=item.appointment_at,
        appointment_time=item.appointment_time,
        appointment_kind=item.appointment_kind,
        appointment_note=item.appointment_note,
        appointment_confirmed_at=item.appointment_confirmed_at,
        showed_at=item.showed_at,
        no_show_count=item.no_show_count or 0,
        desk_owner_id=item.desk_owner_id,
        followup_by_id=item.followup_by_id,
        brought_by_id=item.brought_by_id,
        followup_requested_at=item.followup_requested_at,
        pool_intake=bool(item.pool_intake),
        pool_assigned_at=_as_utc(item.pool_assigned_at) if item.pool_assigned_at else None,
        pool_accepted_at=_as_utc(item.pool_accepted_at) if item.pool_accepted_at else None,
        pool_accept_deadline=pool_accept_deadline(item),
        pool_pass_count=item.pool_pass_count or 0,
        assigned_manager_id=item.assigned_manager_id,
        assigned_manager_name=(
            item.assigned_manager.full_name if item.assigned_manager is not None else None
        ),
        source_agent_id=item.source_agent_id,
        source_agent_name=item.source_agent.full_name if item.source_agent is not None else None,
        pd_consent_at=item.pd_consent_at,
    )


def to_questionnaire_response(item: ClientQuestionnaire) -> QuestionnaireResponse:
    return QuestionnaireResponse(
        **to_questionnaire_brief(item).model_dump(),
        comments=[
            QuestionnaireCommentResponse(
                id=comment.id,
                body=comment.body,
                author_id=comment.author_id,
                author_name=comment.author.full_name if comment.author else None,
                author_role=comment.author.role.value if comment.author else None,
                created_at=comment.created_at,
            )
            for comment in item.comments
        ],
        calls=[
            QuestionnaireCallResponse(
                id=call.id,
                outcome=call.outcome,
                comment=call.comment,
                created_by_id=call.created_by_id,
                created_by_name=call.created_by.full_name if call.created_by else None,
                created_at=call.created_at,
            )
            for call in item.calls
        ],
        fake_income_documents=item.fake_income_documents,
        bank_accounts=item.bank_accounts,
        has_guarantee_or_collateral=item.has_guarantee_or_collateral,
        is_married=item.is_married,
        divorce_info=item.divorce_info,
        dependents=item.dependents,
        income_debtor=item.income_debtor,
        income_spouse=item.income_spouse,
        income_destination=item.income_destination,
        has_property_encumbrance=item.has_property_encumbrance,
        property_encumbrance_details=item.property_encumbrance_details,
        has_recent_property_deals=item.has_recent_property_deals,
        recent_property_deals_details=item.recent_property_deals_details,
        property_debtor=getattr(item, "property_debtor", None),
        property_spouse=getattr(item, "property_spouse", None),
        has_weapon=getattr(item, "has_weapon", None),
        weapon_details=getattr(item, "weapon_details", None),
        installment_mode=getattr(item, "installment_mode", None) or "auto",
        installment_schedule=getattr(item, "installment_schedule", None) or [],
        debts=item.debts or empty_debts(),
        assets=item.assets or empty_assets(),
        documents=item.documents or empty_documents(),
    )


def pdf_filename(item: ClientQuestionnaire) -> str:
    ascii_name = "".join(
        ch if ch.isascii() and (ch.isalnum() or ch in ("-", "_")) else "_"
        for ch in item.full_name
    ).strip("_") or "anketa"
    return f"anketa_{ascii_name}_{item.id.hex[:8]}.pdf"


def pdf_content_disposition(item: ClientQuestionnaire) -> str:
    filename = pdf_filename(item)
    utf_name = f"Анкета_{item.full_name}.pdf".replace('"', "")
    return f"attachment; filename=\"{filename}\"; filename*=UTF-8''{quote(utf_name)}"
