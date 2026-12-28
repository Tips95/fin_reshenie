import base64
import hashlib
import logging
import re
import secrets
from datetime import datetime, timedelta, timezone

from email_validator import EmailNotValidError, validate_email
from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.core.database import SessionLocal
from app.core.security import get_password_hash
from app.models.audit_log import AuditLog
from app.models.enums import AuditAction, UserRole
from app.models.user import User
from app.schemas.auth import PasswordReset, PasswordResetChannel
from app.services.accounts import parse_login
from app.services.audit import log_audit
from app.services.auth import users_by_login
from app.services.recovery_delivery import deliver_code

logger = logging.getLogger(__name__)
RECOVERABLE = {UserRole.AGENT, UserRole.MANAGER, UserRole.HEAD_MANAGER}


def _digest(code: str) -> str:
    return hashlib.sha256(code.encode()).hexdigest()


def _issue(db: Session, target: User, actor: User, event: str) -> dict:
    code = base64.b32encode(secrets.token_bytes(15)).decode()
    expires = datetime.now(timezone.utc) + timedelta(minutes=15)
    target.reset_digest = _digest(code)
    target.reset_expires_at = expires
    log_audit(db, user=actor, entity_type="user", entity_id=target.id,
              action=AuditAction.UPDATE, field_name="password_recovery", new_value=event)
    return {"code": "-".join(code[i:i + 4] for i in range(0, len(code), 4)), "expires_at": expires}


def issue_recovery(db: Session, owner: User, target: User) -> dict:
    if owner.role != UserRole.OWNER or owner.organization_id != target.organization_id:
        raise HTTPException(403, "Недостаточно прав")
    if target.role not in RECOVERABLE or not target.is_active or target.deleted_at:
        raise HTTPException(400, "Восстановление доступно только действующим менеджерам")
    ticket = _issue(db, target, owner, "issued")
    db.commit()
    return ticket


def _phone(value: str | None) -> str | None:
    if not value or not re.fullmatch(r"[+0-9 ()-]+", value):
        return None
    return parse_login(value)[1]


def _recipient(db: Session, login: str, channel: PasswordResetChannel) -> tuple[User, str] | None:
    if "@" not in login and not _phone(login):
        return None
    matches = db.scalars(users_by_login(login).limit(2).with_for_update()).all()
    if len(matches) != 1 or matches[0].role not in RECOVERABLE:
        return None
    user = matches[0]
    if channel.channel == "email":
        try:
            address = validate_email((user.email or "").strip(), check_deliverability=False).normalized
        except EmailNotValidError:
            return None
    else:
        address = _phone(user.phone)
        if not address:
            return None
    # При запросе по email код может идти на телефон и наоборот.
    other = users_by_login(address).where(User.id != user.id).with_only_columns(User.id)
    if db.scalar(other.limit(1)):
        return None
    return user, address


def _aware(value: datetime) -> datetime:
    # SQLite возвращает UTC без часового пояса, PostgreSQL — дату с поясом.
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _limited(db: Session, user: User) -> bool:
    now = datetime.now(timezone.utc)
    events = db.execute(select(AuditLog.new_value, AuditLog.changed_at).where(
        AuditLog.entity_type == "user", AuditLog.entity_id == user.id,
        AuditLog.field_name == "password_recovery",
        AuditLog.new_value.in_(["issued", "requested"]),
        AuditLog.changed_at > now - timedelta(hours=1),
    ).order_by(AuditLog.changed_at.desc())).all()
    # Публичный запрос не должен погасить ссылку, выданную руководителем.
    if events and events[0].new_value == "issued" and user.reset_digest and user.reset_expires_at:
        if _aware(user.reset_expires_at) > now:
            return True
    requests = [event for event in events if event.new_value == "requested"]
    return len(requests) >= 4 or any(
        _aware(event.changed_at) > now - timedelta(minutes=1) for event in requests
    )


def request_recovery(login: str, channel: PasswordResetChannel) -> None:
    """Фоновая задача. Освобождаем соединение и блокировку до отправки."""
    with SessionLocal() as db:
        recipient = _recipient(db, login, channel)
        if not recipient:
            return
        user, address = recipient
        if _limited(db, user):
            return
        ticket = _issue(db, user, user, "requested")
        user_id, digest = user.id, user.reset_digest
        db.commit()
    try:
        deliver_code(channel, address, ticket["code"])
    except Exception:
        # Ответ провайдера может содержать ключ API или текст сообщения.
        logger.warning("Не удалось отправить код восстановления через %s", channel.channel)
        with SessionLocal() as db:
            db.execute(update(User).where(User.id == user_id, User.reset_digest == digest)
                       .values(reset_digest=None, reset_expires_at=None))
            db.commit()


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
        raise HTTPException(400, "Код неверный или устарел. Запросите новый код.")
    user.password_hash = get_password_hash(payload.password)
    user.revoke_sessions()
    log_audit(db, user=user, entity_type="user", entity_id=user.id,
              action=AuditAction.UPDATE, field_name="password_recovery", new_value="completed")
    db.commit()
