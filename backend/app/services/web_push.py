"""Текст на экран телефона, когда менеджеру пришёл лид.

Работает у иконки на главном экране айфона (iOS 16.4 и новее) и в обычном
браузере, если человек один раз нажал «Разрешить».
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from base64 import urlsafe_b64encode
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from urllib.parse import urlparse
from uuid import UUID

import requests
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from pywebpush import WebPushException, webpush
from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.client_questionnaire import ClientQuestionnaire
from app.models.enums import LeadStatus, UserRole
from app.models.push_subscription import PushDelivery, PushSubscription, VapidKey
from app.models.user import User
from app.services.questionnaires import POOL_ACCEPT_WINDOW, POOL_ASSIGN_ROLES

logger = logging.getLogger(__name__)
OWNER_RETRY_WINDOW = timedelta(hours=1)
MAX_TTL = 300
# .local айфон не считает адресом для подписи и отвечает 403.
PUSH_CONTACT = "https://tips95-fin-reshenie-84a6.twc1.net"


def generate_vapid() -> tuple[str, str]:
    key = ec.generate_private_key(ec.SECP256R1())
    private_pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    raw = key.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    public = urlsafe_b64encode(raw).decode().rstrip("=")
    return public, private_pem


def get_vapid(db: Session) -> tuple[str, str]:
    public = (settings.VAPID_PUBLIC_KEY or "").strip()
    private = (settings.VAPID_PRIVATE_KEY or "").strip()
    if public and private:
        return public, private
    row = db.get(VapidKey, 1)
    if row is not None:
        return row.public_key, row.private_key
    public, private = generate_vapid()
    db.add(
        VapidKey(
            id=1,
            public_key=public,
            private_key=private,
            created_at=datetime.now(timezone.utc),
        )
    )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        row = db.get(VapidKey, 1)
        if row is None:
            raise
        return row.public_key, row.private_key
    return public, private


def queue_lead_push(
    db: Session,
    *,
    recipient_ids: list[UUID],
    title: str,
    body: str | None,
    link: str,
    questionnaire_id: UUID | None = None,
) -> None:
    """Только вставки в текущей транзакции. Текст колокольчика не уходит на экран."""
    if not questionnaire_id:
        return
    # При ручной передаче autoflush выключен: берём объект со свежими изменениями.
    item = db.get(ClientQuestionnaire, questionnaire_id)
    if not item or item.assigned_manager_id not in recipient_ids or not item.pool_assigned_at:
        return
    user = db.get(User, item.assigned_manager_id)
    now = _now()
    assigned = utc(item.pool_assigned_at)
    deadline = _deadline(item, user, assigned)
    if not user or not deadline or deadline <= now:
        return
    devices = db.scalars(select(PushSubscription.id).where(
        PushSubscription.user_id == user.id, PushSubscription.disabled_at.is_(None)
    ))
    for device_id in devices:
        db.add(PushDelivery(
            user_id=user.id, subscription_id=device_id, questionnaire_id=questionnaire_id,
            assigned_at=assigned, created_at=now, expires_at=deadline, next_attempt_at=now,
        ))


def _now() -> datetime:
    return datetime.now(timezone.utc)


def utc(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _deadline(
    item: ClientQuestionnaire | None, user: User | None, assigned: datetime
) -> datetime | None:
    if (
        not user or not user.is_active or user.deleted_at or not item or not item.pool_intake
        or item.organization_id != user.organization_id or item.assigned_manager_id != user.id
        or item.pool_accepted_at or not item.pool_assigned_at or utc(item.pool_assigned_at) != assigned
        or item.lead_status != LeadStatus.NEW or item.client_id
        or item.archived_at or item.pool_needs_attention
    ):
        return None
    if user.role in POOL_ASSIGN_ROLES:
        return assigned + POOL_ACCEPT_WINDOW
    if user.role == UserRole.OWNER:
        # Ограничение свежести уведомления, а не срока принятия руководителем.
        return assigned + OWNER_RETRY_WINDOW
    return None


def push_contact() -> str:
    subject = (settings.VAPID_SUBJECT or "").strip()
    lowered = subject.lower()
    if lowered.startswith("https://") and ".local" not in lowered:
        return subject
    if lowered.startswith("mailto:") and "@" in subject and not lowered.endswith(".local"):
        return subject
    return PUSH_CONTACT


def push_provider(endpoint: str) -> str | None:
    if not endpoint.isascii() or re.search(r"[\s\\#\x00-\x1f\x7f]", endpoint):
        return None
    try:
        parsed = urlparse(endpoint)
    except ValueError:
        return None
    host = parsed.hostname
    if not host or parsed.scheme != "https" or parsed.netloc.lower() not in {host, f"{host}:443"}:
        return None
    if not parsed.path.strip("/"):
        return None
    if host == "web.push.apple.com":
        return "Apple"
    if host == "fcm.googleapis.com" and parsed.path.startswith(("/fcm/send/", "/wp/")):
        return "Google"
    if host == "updates.push.services.mozilla.com" and parsed.path.startswith(("/wpush/", "/push/")):
        return "Mozilla"
    if re.fullmatch(r"[a-z0-9-]+\.notify\.windows\.com", host):
        return "Microsoft"
    return None


class _PushSession(requests.Session):
    def post(self, url, **kwargs):
        return super().post(url, allow_redirects=False, **kwargs)


@dataclass(frozen=True)
class Failure:
    message: str
    temporary: bool = False
    disable: bool = False
    retry_after: int = 0


def _provider_failure(provider: str, response: requests.Response) -> Failure:
    status = response.status_code
    reason = ""
    if provider == "Apple":
        try:
            value = json.loads(response.text[:1024]).get("reason")
            if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_]{1,64}", value):
                reason = value
        except (ValueError, AttributeError):
            pass
    code = f"{provider} HTTP {status}" + (f" ({reason})" if reason else "")
    if status in {404, 410} or reason in {"VapidPkHashMismatch", "BadDeviceToken", "Unregistered"}:
        return Failure(f"{code}: подключите устройство заново.", disable=True)
    if status in {408, 425, 429} or 500 <= status < 600:
        delay = response.headers.get("Retry-After", "")
        try:
            seconds = int(delay) if delay.isdigit() else int(
                (utc(parsedate_to_datetime(delay)) - _now()).total_seconds()
            )
        except (TypeError, ValueError, OverflowError):
            seconds = 0
        return Failure(f"{code}: временная ошибка.", temporary=True,
                       retry_after=min(seconds, 86400))
    if status in {401, 403} or reason == "BadJwtToken":
        return Failure(f"{code}: сервис отклонил авторизацию сервера.")
    return Failure(f"{code}: запрос отклонён.")


def _vapid_signer(private_key: str):
    """pywebpush читает строку как сырой ключ. PEM из базы передаём готовым объектом."""
    text = private_key.strip()
    if "-----BEGIN" not in text:
        return text
    from py_vapid import Vapid

    return Vapid.from_pem(text.encode())


def _send(row: PushSubscription, payload: dict, public: str, private: str, ttl: int) -> Failure | None:
    provider = push_provider(row.endpoint)
    if not provider:
        return Failure("Неподдерживаемая служба уведомлений.", disable=True)
    if row.vapid_key and row.vapid_key != public:
        return Failure("Ключ сервера изменился. Подключите устройство заново.", disable=True)
    try:
        with _PushSession() as session:
            webpush(
                subscription_info={
                    "endpoint": row.endpoint,
                    "keys": {"p256dh": row.p256dh, "auth": row.auth},
                },
                data=json.dumps(payload, ensure_ascii=False),
                vapid_private_key=_vapid_signer(private),
                vapid_claims={
                    "sub": push_contact(),
                    "aud": f"https://{urlparse(row.endpoint).hostname}",
                    "exp": int(time.time()) + 12 * 60 * 60,
                },
                headers={"Urgency": "high"},
                ttl=min(ttl, MAX_TTL),
                timeout=min(ttl, 8),
                requests_session=session,
            )
    except WebPushException as exc:
        if exc.response is not None:
            return _provider_failure(provider, exc.response)
        return Failure("Не удалось зашифровать сообщение. Проверьте подписку.")
    except (requests.RequestException, OSError):
        return Failure("Нет ответа службы уведомлений.", temporary=True)
    except Exception as exc:
        logger.warning("Web Push preparation failed: %s", type(exc).__name__)
        return Failure("Ошибка подготовки уведомления на сервере.")
    return None


def _deliver(db: Session, delivery_id: UUID, attempt: int) -> Failure | None:
    public, private = get_vapid(db)
    job = db.get(PushDelivery, delivery_id)
    if not job or job.attempts != attempt or job.state != "sending":
        return Failure("Задание уже обработано.")
    row = db.get(PushSubscription, job.subscription_id)
    deadline = utc(job.expires_at)
    payload = {"delivery_id": str(job.id), "link": "/leads", "title": "Проверка уведомлений",
               "body": "Проверка этого устройства."}
    if job.appointment_notification_id:
        from app.services.appointment_reminders import current_push_link
        link = current_push_link(db, job)
        if not link:
            deadline = _now()
        else:
            from app.core.time import LOCAL_TZ
            payload.update(title="Приём в офисе", link=link, appointment_time=deadline.astimezone(LOCAL_TZ).strftime("%H:%M"),
                           body="Откройте запись в приложении.")
    elif job.questionnaire_id:
        item = db.get(ClientQuestionnaire, job.questionnaire_id)
        user = db.get(User, job.user_id)
        current = _deadline(item, user, utc(job.assigned_at)) if job.assigned_at else None
        deadline = min(current, deadline) if current else _now()
        payload.update(title="Новый лид", body="Откройте раздел «Лиды».",
                       link=f"/leads?lead_id={job.questionnaire_id}")
    if not row or row.user_id != job.user_id or row.disabled_at or deadline <= _now():
        job.state = "cancelled"
        job.next_attempt_at = None
        db.commit()
        return Failure("Назначение или подписка уже неактуальны.")

    # Не удерживаем транзакцию и соединение в ожидании HTTP.
    db.expunge(row)
    db.expunge(job)
    db.commit()
    ttl = int((deadline - _now()).total_seconds())
    failure = _send(row, payload, public, private, ttl) if ttl > 0 else Failure("Срок истёк.")
    now = _now()
    retry = None
    if failure:
        job.errors.append({"at": now.isoformat(), "message": failure.message})
        if failure.temporary and (job.questionnaire_id or job.appointment_notification_id):
            delay = max(failure.retry_after, min(120, 5 * 2 ** min(attempt - 1, 5)))
            if now + timedelta(seconds=delay + 1) <= deadline:
                retry = now + timedelta(seconds=delay)
    saved = db.execute(
        update(PushDelivery)
        .where(PushDelivery.id == delivery_id, PushDelivery.attempts == attempt,
               PushDelivery.state == "sending")
        .values(state=("retry" if retry else "failed") if failure else "accepted",
                next_attempt_at=retry, accepted_at=None if failure else now, errors=job.errors)
    )
    if saved.rowcount and failure and failure.disable:
        db.execute(update(PushSubscription).where(
            PushSubscription.id == row.id, PushSubscription.user_id == row.user_id,
            PushSubscription.auth == row.auth, PushSubscription.p256dh == row.p256dh,
            PushSubscription.vapid_key == row.vapid_key,
        ).values(disabled_at=now))
    db.commit()
    return failure


def send_test_push(db: Session, user_id: UUID, endpoint: str) -> dict:
    """Явная проверка одной подписки, без повторов и рассылки на остальные устройства."""
    device = db.scalar(select(PushSubscription.id).where(
        PushSubscription.user_id == user_id, PushSubscription.endpoint == endpoint,
        PushSubscription.disabled_at.is_(None),
    ))
    if device is None:
        return {"sent": 0, "errors": ["Подключите это устройство заново."]}
    now = _now()
    job = PushDelivery(user_id=user_id, subscription_id=device, created_at=now,
                       expires_at=now + timedelta(minutes=1), attempts=1, state="sending")
    db.add(job)
    db.flush()
    delivery_id = job.id
    db.commit()
    failure = _deliver(db, delivery_id, 1)
    return {"sent": int(not failure), "errors": [failure.message] if failure else []}


def process_web_push(db: Session) -> bool:
    """CAS на номер попытки и срок аренды: безопасно и без SKIP LOCKED на SQLite."""
    now = _now()
    due = PushDelivery.next_attempt_at <= now
    candidate = db.execute(
        select(PushDelivery.id, PushDelivery.attempts).where(due)
        .order_by(PushDelivery.next_attempt_at, PushDelivery.id).limit(1)
    ).first()
    if not candidate:
        return False
    delivery_id, attempts = candidate
    claimed = db.execute(
        update(PushDelivery).where(
            PushDelivery.id == delivery_id, PushDelivery.attempts == attempts, due
        ).values(state="sending", attempts=attempts + 1, next_attempt_at=now + timedelta(seconds=60))
        .execution_options(synchronize_session=False)
    )
    db.commit()
    if claimed.rowcount == 1:
        _deliver(db, delivery_id, attempts + 1)
    return True


def _process_one(cleanup: bool) -> bool:
    from app.core.database import SessionLocal

    with SessionLocal() as db:
        if cleanup:
            db.execute(delete(PushDelivery).where(PushDelivery.created_at < _now() - timedelta(days=30)))
            db.commit()
        return process_web_push(db)


async def watch_web_pushes() -> None:
    cleanup_at = 0.0
    while True:
        try:
            cleanup = time.monotonic() >= cleanup_at
            busy = await asyncio.to_thread(_process_one, cleanup)
            if cleanup:
                cleanup_at = time.monotonic() + 86400
            if not busy:
                await asyncio.sleep(2)
        except Exception as exc:
            logger.warning("Web Push worker failed: %s", type(exc).__name__)
            await asyncio.sleep(5)
