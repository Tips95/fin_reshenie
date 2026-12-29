"""Manager follow-up and owner oversight for post-update recognitions only."""
from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import and_, case, func, or_, select, update
from sqlalchemy.orm import Session

from app.models.bankruptcy import BankruptcyRecognition as Event
from app.models.client import Client
from app.models.enums import AuditAction, ClientStatus
from app.models.notification import Notification
from app.models.user import User
from app.models.workspace import ClientContractNumber as Contract
from app.schemas.bankruptcy import ContactReport, PendingContact
from app.services.audit import log_audit
from app.services.bankruptcy import MANAGER_ROLES, contact_clients
from app.services.installment_schedule import lock_finances
from app.services.workspace import search_lower

ContactFilter = Literal["all", "pending", "confirmed", "unassigned"]


def _cases():
    return (
        select(Event.client_id, Client.full_name, Client.contract_date, Contract.number.label("contract_number"),
               Event.created_at)
        .select_from(Event).join(Client, Client.id == Event.client_id)
        .outerjoin(Contract, Contract.client_id == Client.id)
    )


def _assigned(user: User):
    return (
        *contact_clients(user),
        Event.notified_manager_id == user.id,
        Client.assigned_manager_id == user.id,
        Event.contact_id.is_not(None),
        Event.client_notified_at.is_(None),
    )


def pending_contacts(db: Session, user: User) -> list[PendingContact]:
    stmt = (_cases().add_columns(Event.contact_id, Client.phone).where(*_assigned(user))
            .order_by(Event.created_at, Event.client_id))
    return [PendingContact.model_validate(row) for row in db.execute(stmt).mappings()]


def confirm_contact(db: Session, user: User, contact_id: UUID) -> None:
    # Serialize with assignment, payment corrections and another open tab.
    client_id = db.scalar(select(Event.client_id).join(Client, Client.id == Event.client_id).where(
        Event.contact_id == contact_id, Event.notified_manager_id == user.id,
        Client.organization_id == user.organization_id,
    ))
    if not client_id:
        raise HTTPException(404, "Поручение больше не доступно")
    client = lock_finances(db, client_id)
    event = db.get(Event, client_id)
    if not event or event.contact_id != contact_id or event.notified_manager_id != user.id:
        raise HTTPException(409, "Поручение изменилось. Обновите список.")
    if event.client_notified_at:
        return
    if not db.scalar(select(Event.client_id).join(Client, Client.id == Event.client_id)
                     .where(Event.client_id == client_id, *_assigned(user))):
        raise HTTPException(409, "Поручение больше не доступно")
    now = datetime.now(timezone.utc)
    event.client_notified_at = now
    event.client_notified_by_id = user.id
    db.execute(update(Notification).where(
        Notification.organization_id == user.organization_id, Notification.recipient_id == user.id,
        Notification.link == f"/clients/{client.id}", Notification.kind == "bankruptcy_recognized",
    ).values(title="Клиент уведомлён о признании банкротом", body=client.full_name,
             read_at=func.coalesce(Notification.read_at, now)))
    log_audit(db, user=user, entity_type="bankruptcy", entity_id=client.id, action=AuditAction.UPDATE,
              field_name="bankruptcy_client_notified", new_value=f"{client.full_name} · {user.full_name}")
    db.commit()


def contact_report(db: Session, user: User, q: str, status: ContactFilter, offset: int, limit: int) -> ContactReport:
    done = Event.client_notified_at.is_not(None)
    active = and_(User.id.is_not(None), User.is_active.is_(True), User.deleted_at.is_(None),
                  func.lower(User.role).in_([r.value for r in MANAGER_ROLES]), User.id == Event.notified_manager_id)
    # Completed tasks keep the actual employee even after a transfer or account deactivation.
    responsible_id = func.coalesce(Event.client_notified_by_id, Client.assigned_manager_id)
    stmt = (
        _cases().outerjoin(User, and_(User.id == responsible_id, User.organization_id == Client.organization_id))
        .where(Client.organization_id == user.organization_id, Client.is_deleted.is_(False),
               or_(done, Client.status != ClientStatus.CANCELLED))
        .add_columns(User.full_name.label("manager_name"), case((active, True), else_=False).label("manager_active"),
                     Event.client_notified_at, Client.archived_at.is_not(None).label("archived"))
    )
    if term := q.strip().lower():
        lower = search_lower(db)
        stmt = stmt.where(or_(*(lower(col).contains(term, autoescape=True)
                                for col in (Client.full_name, Contract.number, User.full_name))))
    rows = stmt.subquery()
    waiting = rows.c.client_notified_at.is_(None)
    no_manager = and_(waiting, rows.c.manager_active.is_(False))
    pending, confirmed, unassigned = db.execute(select(
        func.count().filter(waiting), func.count().filter(~waiting), func.count().filter(no_manager)
    ).select_from(rows)).one()
    filters = {"pending": waiting, "confirmed": ~waiting, "unassigned": no_manager}
    totals = {"pending": pending, "confirmed": confirmed, "unassigned": unassigned, "all": pending + confirmed}
    page = select(rows)
    if status != "all":
        page = page.where(filters[status])
    page = page.order_by(waiting.desc(), case((waiting, rows.c.created_at)), rows.c.client_notified_at.desc(),
                         rows.c.client_id).offset(offset).limit(limit)
    return ContactReport(items=db.execute(page).mappings().all(), total=totals[status], pending=pending,
                         confirmed=confirmed, unassigned=unassigned)
