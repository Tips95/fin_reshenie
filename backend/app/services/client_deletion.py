from datetime import datetime, timezone
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.client import Client
from app.models.enums import AuditAction
from app.models.user import User
from app.services.audit import log_audit


def set_client_archived(db: Session, user: User, client_id: UUID, *, archived: bool) -> None:
    """Не меняем статус договора, проводки или основания для уже начисленных комиссий."""
    client = db.scalar(
        select(Client)
        .where(
            Client.organization_id == user.organization_id,
            Client.id == client_id,
            Client.is_deleted.is_(False),
        )
        .with_for_update()
    )
    if client is None:
        raise HTTPException(status_code=404, detail="Клиент не найден")
    if (client.archived_at is not None) == archived:
        return

    previous = client.archived_at
    client.archived_at = datetime.now(timezone.utc) if archived else None
    log_audit(
        db, user=user, entity_type="client", entity_id=client.id, action=AuditAction.UPDATE,
        field_name="archived_at", old_value=previous, new_value=client.archived_at,
    )
    db.commit()
