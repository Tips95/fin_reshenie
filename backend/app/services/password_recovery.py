import base64
import hashlib
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.security import get_password_hash
from app.models.enums import AuditAction, UserRole
from app.models.user import User
from app.schemas.auth import PasswordReset
from app.services.audit import log_audit

RECOVERABLE = {UserRole.AGENT, UserRole.MANAGER, UserRole.HEAD_MANAGER}


def _digest(code: str) -> str:
    return hashlib.sha256(code.encode()).hexdigest()


def issue_recovery(db: Session, owner: User, target: User) -> dict:
    if owner.role != UserRole.OWNER or owner.organization_id != target.organization_id:
        raise HTTPException(403, "Недостаточно прав")
    if target.role not in RECOVERABLE or not target.is_active or target.deleted_at:
        raise HTTPException(400, "Восстановление доступно только действующим менеджерам")
    code = base64.b32encode(secrets.token_bytes(15)).decode()
    expires = datetime.now(timezone.utc) + timedelta(minutes=15)
    target.reset_digest = _digest(code)
    target.reset_expires_at = expires
    log_audit(db, user=owner, entity_type="user", entity_id=target.id,
              action=AuditAction.UPDATE, field_name="password_recovery", new_value="issued")
    db.commit()
    return {"code": "-".join(code[i:i + 4] for i in range(0, len(code), 4)), "expires_at": expires}


def reset_password(db: Session, payload: PasswordReset) -> None:
    code = "".join(payload.code.split()).replace("-", "").upper()
    if len(payload.password.strip()) < 10 or len(payload.password.encode()) > 72:
        raise HTTPException(422, "Пароль должен содержать минимум 10 символов и занимать не более 72 байт")
    user = db.scalar(select(User).where(
        User.reset_digest == _digest(code),
        User.reset_expires_at > datetime.now(timezone.utc),
        User.is_active.is_(True),
        User.deleted_at.is_(None),
    ).with_for_update())
    if not user or user.role not in RECOVERABLE:
        raise HTTPException(400, "Код неверный или устарел. Запросите новый у руководителя.")
    user.password_hash = get_password_hash(payload.password)
    user.revoke_sessions()
    log_audit(db, user=user, entity_type="user", entity_id=user.id,
              action=AuditAction.UPDATE, field_name="password_recovery", new_value="completed")
    db.commit()
