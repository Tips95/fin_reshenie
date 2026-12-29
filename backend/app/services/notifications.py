"""Колокольчик в приложении.

Сервис только добавляет записи в сессию — коммитит вызывающая операция,
чтобы уведомление не появилось без самого события (и наоборот).
"""

from collections.abc import Iterable
from datetime import date, datetime, timezone
from uuid import UUID

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session, joinedload

from app.core.time import as_utc, local_today
from app.models.civil_case import CivilCase
from app.models.client import Client
from app.models.client_questionnaire import ClientQuestionnaire
from app.models.enums import LeadStatus, UserRole
from app.models.notification import Notification
from app.models.user import User
from app.schemas.notification import NotificationList, NotificationResponse, TodayAppointment

LIST_LIMIT = 30
BODY_PREVIEW = 200


def notify_first_contract_payment(db: Session, client: Client, actor: User, paid_on: date) -> None:
    recipients = db.scalars(
        select(User.id).where(
            User.organization_id == client.organization_id,
            func.lower(User.role) == UserRole.CALL_CENTER.value,
            User.is_active.is_(True),
            User.deleted_at.is_(None),
        )
    )
    notify(
        db,
        recipient_ids=recipients,
        organization_id=client.organization_id,
        kind="contract_first_payment",
        title="Первый взнос по договору банкротства",
        body=f"{client.full_name} · получен платёж {paid_on:%d.%m.%Y}",
        link=f"/clients/{client.id}",
        actor=actor,
    )


def followup_link(questionnaire_id: UUID) -> str:
    return f"/questionnaires?followup={questionnaire_id}"


def notify(
    db: Session,
    *,
    recipient_ids: Iterable[UUID | None],
    organization_id: UUID,
    kind: str,
    title: str,
    body: str | None = None,
    link: str | None = None,
    questionnaire_id: UUID | None = None,
    actor: User | None = None,
    collapse: bool = False,
    push: bool = False,
) -> None:
    """`collapse` — не плодить одинаковые непрочитанные (серия правок одной анкеты)."""
    seen: set[UUID] = set()
    for recipient_id in recipient_ids:
        if recipient_id is None or recipient_id in seen:
            continue
        if actor is not None and recipient_id == actor.id:
            continue
        seen.add(recipient_id)
        if collapse:
            existing = db.scalar(
                select(Notification).where(
                    Notification.recipient_id == recipient_id,
                    Notification.kind == kind,
                    Notification.questionnaire_id == questionnaire_id,
                    Notification.read_at.is_(None),
                )
            )
            if existing is not None:
                existing.title = title
                existing.body = body
                existing.link = link
                existing.actor_id = actor.id if actor else None
                existing.created_at = datetime.now(timezone.utc)
                continue
        db.add(
            Notification(
                organization_id=organization_id,
                recipient_id=recipient_id,
                actor_id=actor.id if actor is not None else None,
                questionnaire_id=questionnaire_id,
                kind=kind,
                title=title,
                body=body,
                link=link,
            )
        )
    if push and seen:
        from app.services.web_push import queue_lead_push

        queue_lead_push(
            db,
            recipient_ids=list(seen),
            title=title,
            body=body,
            link=link or "/leads",
            questionnaire_id=questionnaire_id,
        )


def preview(text: str) -> str:
    text = " ".join(text.split())
    return text if len(text) <= BODY_PREVIEW else f"{text[: BODY_PREVIEW - 1]}…"


def lead_title(item: ClientQuestionnaire) -> str:
    return (item.full_name or "").strip() or item.phone


def notify_office_about_agent_lead(
    db: Session,
    item: ClientQuestionnaire,
    *,
    agent: User,
    curator_id: UUID | None,
    kind: str,
    title: str,
    body: str | None = None,
    collapse: bool = False,
) -> None:
    """Куратору агента и менеджеру, за которым закреплён лид."""
    notify(
        db,
        recipient_ids=(curator_id, item.assigned_manager_id),
        organization_id=item.organization_id,
        kind=kind,
        title=title,
        body=body or f"{agent.full_name} · {lead_title(item)}",
        link=f"/questionnaires/{item.id}",
        questionnaire_id=item.id,
        actor=agent,
        collapse=collapse,
    )


def notify_agent_about_lead(
    db: Session,
    item: ClientQuestionnaire,
    *,
    actor: User | None,
    kind: str,
    title: str,
    body: str | None = None,
) -> None:
    if item.source_agent_id is None:
        return
    notify(
        db,
        recipient_ids=(item.source_agent_id,),
        organization_id=item.organization_id,
        kind=kind,
        title=title,
        body=body,
        link=f"/questionnaires/{item.id}",
        questionnaire_id=item.id,
        actor=actor,
    )


def notify_curator_about_new_agent(
    db: Session,
    agent: User,
    *,
    curator_id: UUID | None,
    actor: User | None = None,
) -> None:
    contact = agent.phone or agent.email or ""
    notify(
        db,
        recipient_ids=(curator_id,),
        organization_id=agent.organization_id,
        kind="agent_assigned",
        title="Вам назначен удалённый менеджер",
        body=f"{agent.full_name}{f' · {contact}' if contact else ''}",
        link=f"/agents/{agent.id}",
        actor=actor,
    )


# --- Чтение -------------------------------------------------------------------


def unread_count(db: Session, user: User) -> int:
    return (
        db.scalar(
            select(func.count())
            .select_from(Notification)
            .where(Notification.recipient_id == user.id, Notification.read_at.is_(None))
        )
        or 0
    )


_VISIT_STATUSES = (
    LeadStatus.NEW,
    LeadStatus.IN_PROGRESS,
    LeadStatus.NO_ANSWER,
)


def _today_visit_filters(user: User):
    filters = [
        ClientQuestionnaire.organization_id == user.organization_id,
        ClientQuestionnaire.archived_at.is_(None),
        ClientQuestionnaire.appointment_at == local_today(),
        ClientQuestionnaire.lead_status.in_(_VISIT_STATUSES),
        ClientQuestionnaire.showed_at.is_(None),
    ]
    if user.role == UserRole.OPERATOR:
        from app.services.questionnaires import OPERATOR_QUEUE_FROM
        from app.core.time import local_day_bounds
        start, _ = local_day_bounds(OPERATOR_QUEUE_FROM)
        filters.append((ClientQuestionnaire.created_at >= start) | (ClientQuestionnaire.followup_requested_at >= start)
                       | (ClientQuestionnaire.desk_owner_id == user.id))
    if user.role in {UserRole.OPERATOR, UserRole.OWNER}:
        return tuple(filters)
    if user.role in {UserRole.MANAGER, UserRole.HEAD_MANAGER}:
        if user.role == UserRole.MANAGER:
            filters.append(ClientQuestionnaire.assigned_manager_id == user.id)
        return tuple(filters)
    return None


def _today_cases(user):
    return select(CivilCase).where(
        CivilCase.organization_id == user.organization_id, CivilCase.appointment_at == local_today(),
        CivilCase.concluding_manager_id == user.id,
    )


def today_appointment_count(db: Session, user: User) -> int:
    """Визиты сегодня, включая записи по гражданским делам."""
    filters = _today_visit_filters(user)
    if filters is None:
        return 0
    civil = 0
    if user.role in (UserRole.MANAGER, UserRole.OWNER):
        civil = db.scalar(_today_cases(user).with_only_columns(func.count(CivilCase.id))) or 0
    return civil + (
        db.scalar(
            select(func.count())
            .select_from(ClientQuestionnaire)
            .where(*filters)
        )
        or 0
    )


def list_today_appointments(db: Session, user: User) -> list[TodayAppointment]:
    filters = _today_visit_filters(user)
    if filters is None:
        return []
    rows = db.scalars(
        select(ClientQuestionnaire)
        .options(joinedload(ClientQuestionnaire.assigned_manager))
        .where(*filters)
        .order_by(ClientQuestionnaire.appointment_time.asc().nulls_last(), ClientQuestionnaire.full_name)
        .limit(100)
    ).unique().all()
    items: list[TodayAppointment] = []
    for item in rows:
        name = (item.full_name or "").strip() or item.phone
        manager = item.assigned_manager.full_name if item.assigned_manager is not None else None
        items.append(
            TodayAppointment(
                questionnaire_id=item.id,
                full_name=name,
                phone=item.phone,
                appointment_note=item.appointment_note,
                appointment_time=item.appointment_time,
                assigned_manager_name=manager,
                link=(f"/questionnaires?lead={item.id}" if user.role == UserRole.OPERATOR else f"/questionnaires/{item.id}"),
                needs_confirm=item.appointment_confirmed_at is None,
            )
        )
    if user.role in (UserRole.OWNER, UserRole.MANAGER):
        for case in db.scalars(_today_cases(user)):
            items.append(TodayAppointment(full_name=case.full_name, phone=case.phone,
                appointment_note=case.appointment_note or "Гражданское дело",
                appointment_time=case.appointment_time, assigned_manager_name=user.full_name,
                link=f"/civil-cases/{case.id}"))
    return sorted(items, key=lambda row: row.appointment_time or "99:99")


def notification_link(item: Notification, user: User) -> str | None:
    if item.questionnaire_id:
        if item.kind == "lead_followup":
            return followup_link(item.questionnaire_id)
        if item.kind in {"pool_attention", "pool_timeout"}:
            if user.role == UserRole.OPERATOR:
                return f"/questionnaires?pool={item.questionnaire_id}"
            return f"/leads?lead_id={item.questionnaire_id}"
    return item.link


def _response(item: Notification, user: User) -> NotificationResponse:
    return NotificationResponse(
        id=item.id, kind=item.kind, title=item.title, body=item.body, link=notification_link(item, user),
        actor_name=item.actor.full_name if item.actor else None, created_at=as_utc(item.created_at),
        read_at=as_utc(item.read_at) if item.read_at else None,
    )


def latest_notification(db: Session, user: User) -> NotificationResponse | None:
    row = db.scalar(select(Notification).options(joinedload(Notification.actor)).where(
        Notification.recipient_id == user.id, Notification.organization_id == user.organization_id,
    ).order_by(Notification.created_at.desc(), Notification.id.desc()).limit(1))
    return _response(row, user) if row else None


def list_notifications(db: Session, user: User, *, limit: int = LIST_LIMIT) -> NotificationList:
    items = db.scalars(
        select(Notification)
        .options(joinedload(Notification.actor))
        .where(Notification.recipient_id == user.id, Notification.organization_id == user.organization_id)
        .order_by(Notification.read_at.is_(None).desc(), Notification.created_at.desc(), Notification.id.desc())
        .limit(limit)
    ).all()
    return NotificationList(
        items=[_response(item, user) for item in items],
        unread_count=unread_count(db, user),
        today_appointments=list_today_appointments(db, user),
    )


def mark_read(db: Session, user: User, ids: list[UUID] | None) -> int:
    """Без ids — прочитать все."""
    stmt = update(Notification).where(
        Notification.recipient_id == user.id,
        Notification.read_at.is_(None),
    )
    if ids is not None:
        if not ids:
            return unread_count(db, user)
        stmt = stmt.where(Notification.id.in_(ids))
    db.execute(stmt.values(read_at=datetime.now(timezone.utc)))
    db.commit()
    return unread_count(db, user)
