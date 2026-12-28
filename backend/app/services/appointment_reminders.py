"""Queue personal reminders even when the manager has closed the CRM."""
import asyncio
import logging
from datetime import datetime, time, timedelta, timezone
from uuid import NAMESPACE_URL, uuid5

from fastapi import HTTPException
from sqlalchemy import func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.core.time import LOCAL_TZ, local_now
from app.models.civil_case import CivilCase
from app.models.client_questionnaire import ClientQuestionnaire as Lead
from app.models.enums import UserRole
from app.models.notification import Notification
from app.models.push_subscription import PushDelivery, PushSubscription
from app.models.user import User
from app.services.notifications import _VISIT_STATUSES

KIND = "appointment_hour"
INACTIVE = "appointment_inactive"
ROLES = (UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OWNER)


def validate_appointment(day, clock):
    # Date-only visits remain supported for existing clients.
    if clock and (not day or datetime.combine(day, time.fromisoformat(clock), LOCAL_TZ) <= local_now()):
        raise HTTPException(422, "Выберите дату и будущее время приёма по Москве")


def _due(db, now, recipient=None):
    until = now + timedelta(hours=1)
    for model, manager, path in (
        (Lead, Lead.assigned_manager_id, "questionnaires"),
        (CivilCase, CivilCase.concluding_manager_id, "civil-cases"),
    ):
        stmt = select(model.id, model.organization_id, manager.label("manager_id"),
                      model.full_name, model.phone, model.appointment_at, model.appointment_time,
                      model.appointment_note).join(User, User.id == manager).where(
            User.organization_id == model.organization_id, User.is_active.is_(True),
            User.deleted_at.is_(None), User.role.in_(ROLES),
            model.appointment_at.between(now.date(), until.date()), model.appointment_time.is_not(None),
        )
        if recipient:
            stmt = stmt.where(manager == recipient)
        if model is Lead:
            stmt = stmt.add_columns(Lead.appointment_kind).where(
                Lead.archived_at.is_(None), Lead.showed_at.is_(None),
                Lead.lead_status.in_(_VISIT_STATUSES),
            )
        else:
            stmt = stmt.where(User.role != UserRole.HEAD_MANAGER)
        for row in db.execute(stmt):
            start = datetime.combine(row.appointment_at, time.fromisoformat(row.appointment_time), LOCAL_TZ)
            if now < start <= until:
                link = f"/{path}/{row.id}"
                uid = uuid5(NAMESPACE_URL, f"{KIND}/{row.manager_id}/{link}/{start.isoformat()}")
                yield uid, row, start, link


def sync_appointments(db, recipient=None):
    now = local_now()
    current = now.astimezone(timezone.utc)
    due = {uid: (row, start, link) for uid, row, start, link in _due(db, now, recipient)}
    # Прочитанное уведомление не повторяем. Снятая и вновь созданная запись
    # на тот же час, напротив, должна получить новое напоминание.
    active = select(Notification.id).where(
        Notification.kind == KIND,
        or_(Notification.read_at.is_(None), Notification.created_at >= current - timedelta(hours=1)),
    )
    if recipient:
        active = active.where(Notification.recipient_id == recipient)
    stale = set(db.scalars(active)) - due.keys()
    if stale:
        db.execute(update(Notification).where(Notification.id.in_(stale)).values(
            read_at=func.coalesce(Notification.read_at, current), kind=INACTIVE,
        ))
        db.execute(update(PushDelivery).where(
            PushDelivery.appointment_notification_id.in_(stale), PushDelivery.next_attempt_at.is_not(None),
        ).values(state="cancelled", next_attempt_at=None))
    insert = sqlite_insert if db.get_bind().dialect.name == "sqlite" else pg_insert
    existing = set(db.scalars(select(Notification.id).where(
        Notification.id.in_(due.keys()), Notification.kind == KIND,
    ))) if due else set()
    for uid in due.keys() - existing:
        row, start, link = due[uid]
        civil = link.startswith("/civil-cases/")
        topic = "Гражданское дело" if civil or row.appointment_kind == "civil" else "Приём в офисе"
        name = row.full_name or row.phone
        note = f" · {row.appointment_note[:180]}" if row.appointment_note else ""
        event = insert(Notification.__table__).values(
            id=uid, organization_id=row.organization_id, recipient_id=row.manager_id,
            questionnaire_id=None if civil else row.id, kind=KIND, link=link, created_at=current,
            title=f"{topic} · {start:%H:%M} МСК", body=f"{name} · {start:%d.%m} в {start:%H:%M}{note}",
        )
        result = db.execute(event.on_conflict_do_update(
            index_elements=["id"], where=Notification.kind == INACTIVE,
            set_={"kind": KIND, "read_at": None, "created_at": current,
                  "title": event.excluded.title, "body": event.excluded.body},
        ))
        if result.rowcount != 1:
            continue
        devices = db.scalars(select(PushSubscription.id).where(
            PushSubscription.user_id == row.manager_id, PushSubscription.disabled_at.is_(None)))
        for device in devices:
            db.add(PushDelivery(user_id=row.manager_id, subscription_id=device,
                                appointment_notification_id=uid, created_at=current,
                                expires_at=start.astimezone(timezone.utc), next_attempt_at=current))
    if stale or due.keys() - existing:
        db.commit()


def current_push_link(db, job):
    for uid, _, _, link in _due(db, local_now(), job.user_id):
        if uid == job.appointment_notification_id:
            return link
    return None


def _scan():
    from app.core.database import SessionLocal
    with SessionLocal() as db:
        sync_appointments(db)


async def watch_appointments():
    while True:
        try:
            await asyncio.to_thread(_scan)
        except Exception:
            logging.getLogger(__name__).exception("Appointment reminders failed")
        await asyncio.sleep(15)
