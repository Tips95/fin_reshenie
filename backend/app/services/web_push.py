"""Текст на экран телефона, когда менеджеру пришёл лид.

Работает у иконки на главном экране айфона (iOS 16.4 и новее) и в обычном
браузере, если человек один раз нажал «Разрешить».
"""

from __future__ import annotations

import json
import time
from base64 import urlsafe_b64encode
from datetime import datetime, timezone
from urllib.parse import urlparse
from uuid import UUID

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from pywebpush import WebPushException, webpush
from sqlalchemy import event, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.push_subscription import PushSubscription, VapidKey

PUSH_HINT = "На принятие 20 минут."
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
) -> None:
    text = (body or "").strip()
    if PUSH_HINT not in text:
        text = f"{text}\n{PUSH_HINT}" if text else PUSH_HINT
    pending = db.info.setdefault("web_pushes", [])
    pending.append(
        {
            "recipient_ids": list(recipient_ids),
            "title": title,
            "body": text,
            "link": link or "/leads",
        }
    )
    if db.info.get("_push_listener"):
        return
    db.info["_push_listener"] = True

    def _after_commit(session: Session) -> None:
        batch = session.info.pop("web_pushes", [])
        if not batch:
            return
        try:
            deliver_web_pushes(batch)
        except Exception as exc:
            print(f"WARN: web push failed: {exc}")

    event.listen(db, "after_commit", _after_commit)


def deliver_web_pushes(batch: list[dict]) -> None:
    from app.core.database import SessionLocal

    db = SessionLocal()
    try:
        public, private = get_vapid(db)
        subject = push_contact()
        for item in batch:
            rows = list(
                db.scalars(
                    select(PushSubscription).where(
                        PushSubscription.user_id.in_(item["recipient_ids"])
                    )
                )
            )
            payload = json.dumps(
                {"title": item["title"], "body": item["body"], "link": item["link"]},
                ensure_ascii=False,
            )
            for row in rows:
                _send(db, row, payload, private, subject)
        db.commit()
    finally:
        db.close()


def push_contact() -> str:
    subject = (settings.VAPID_SUBJECT or "").strip()
    lowered = subject.lower()
    if lowered.startswith("https://") and ".local" not in lowered:
        return subject
    if lowered.startswith("mailto:") and "@" in subject and not lowered.endswith(".local"):
        return subject
    return PUSH_CONTACT


def _audience(endpoint: str) -> str:
    parsed = urlparse(endpoint)
    host = parsed.hostname or ""
    if parsed.port and parsed.port not in {80, 443}:
        host = f"{host}:{parsed.port}"
    return f"{parsed.scheme}://{host}"


def _apple_reason(detail: str) -> str:
    try:
        reason = json.loads(detail).get("reason")
    except Exception:
        return ""
    return str(reason or "")


def _vapid_signer(private_key: str):
    """pywebpush читает строку как сырой ключ. PEM из базы передаём готовым объектом."""
    text = private_key.strip()
    if "-----BEGIN" not in text:
        return text
    from py_vapid import Vapid

    return Vapid.from_pem(text.encode())


def _send(db: Session, row: PushSubscription, payload: str, private_key: str, subject: str) -> str | None:
    try:
        webpush(
            subscription_info={
                "endpoint": row.endpoint,
                "keys": {"p256dh": row.p256dh, "auth": row.auth},
            },
            data=payload,
            vapid_private_key=_vapid_signer(private_key),
            vapid_claims={
                "sub": subject,
                "aud": _audience(row.endpoint),
                "exp": int(time.time()) + 12 * 60 * 60,
            },
            headers={"Urgency": "high"},
            ttl=60 * 60,
            timeout=8,
        )
    except WebPushException as exc:
        response = getattr(exc, "response", None)
        status_code = getattr(response, "status_code", None)
        detail = ""
        if response is not None:
            try:
                detail = (response.text or "")[:240]
            except Exception:
                detail = ""
        if status_code in {404, 410}:
            db.delete(row)
            return "Телефон отписался. Нажмите «Разрешить» ещё раз."
        print(f"WARN: push to device failed: {status_code} {detail or exc}")
        if status_code in {401, 403}:
            reason = _apple_reason(detail)
            if reason == "VapidPkHashMismatch":
                return "Ключ на телефоне не совпал с сервером. Нажмите «Разрешить» ещё раз."
            if reason == "BadJwtToken":
                return "Айфон не принял подпись сервера. Нажмите «Проверить» ещё раз."
            if reason:
                return f"Айфон отклонил уведомление: {reason}."
            return "Айфон отклонил подпись. Нажмите «Проверить» ещё раз."
        return f"Не доставлено{f' ({status_code})' if status_code else ''}."
    except Exception as exc:
        print(f"WARN: push to device failed: {exc}")
        return "Не доставлено."
    return None


def send_test_push(db: Session, user_id: UUID) -> dict:
    """Проверочный текст на телефоны этого человека."""
    _public, private = get_vapid(db)
    subject = push_contact()
    rows = list(db.scalars(select(PushSubscription).where(PushSubscription.user_id == user_id)))
    if not rows:
        return {
            "sent": 0,
            "errors": [
                "Телефон ещё не подключён. Откройте сайт с иконки на экране и нажмите «Разрешить»."
            ],
        }
    payload = json.dumps(
        {
            "title": "Проверка уведомлений",
            "body": "Если вы видите этот текст, новые лиды тоже придут на экран.",
            "link": "/leads",
        },
        ensure_ascii=False,
    )
    sent = 0
    errors: list[str] = []
    for row in rows:
        error = _send(db, row, payload, private, subject)
        if error:
            errors.append(error)
        else:
            sent += 1
    db.commit()
    return {"sent": sent, "errors": errors}
