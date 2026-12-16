from datetime import datetime, timedelta, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import get_current_active_user
from app.core.database import get_db
from app.models.push_subscription import PushDelivery, PushSubscription
from app.models.user import User
from app.services.web_push import get_vapid, push_provider, send_test_push, utc

router = APIRouter()


class PushConfig(BaseModel):
    public_key: str


class PushSubscribe(BaseModel):
    endpoint: str = Field(min_length=1, max_length=4000)
    p256dh: str = Field(min_length=1, max_length=500)
    auth: str = Field(min_length=1, max_length=500)
    device: str | None = Field(default=None, max_length=40)
    vapid_key: str | None = Field(default=None, max_length=200)


class PushUnsubscribe(BaseModel):
    endpoint: str = Field(min_length=1, max_length=4000)


class PushStatusRequest(BaseModel):
    endpoint: str | None = Field(default=None, max_length=4000)
    p256dh: str | None = Field(default=None, max_length=500)
    auth: str | None = Field(default=None, max_length=500)


class PushDevice(BaseModel):
    id: UUID
    name: str
    current: bool
    reconnect: bool
    can_refresh: bool = False
    created_at: datetime
    state: str | None = None
    accepted_at: datetime | None = None
    opened_at: datetime | None = None


class PushError(BaseModel):
    device_id: UUID
    at: datetime
    message: str


class PushStatus(BaseModel):
    devices: list[PushDevice]
    errors: list[PushError]


class PushTestResult(BaseModel):
    sent: int
    errors: list[str]


@router.get("/config", response_model=PushConfig)
def push_config(
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> PushConfig:
    public, _private = get_vapid(db)
    return PushConfig(public_key=public)


@router.post("/subscribe", status_code=status.HTTP_204_NO_CONTENT)
def push_subscribe(
    payload: PushSubscribe,
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> None:
    if not push_provider(payload.endpoint):
        raise HTTPException(status_code=422, detail="Служба уведомлений не поддерживается.")
    if payload.vapid_key and payload.vapid_key != get_vapid(db)[0]:
        raise HTTPException(status_code=409, detail="Ключ изменился. Обновите страницу.")
    row = db.scalar(select(PushSubscription).where(PushSubscription.endpoint == payload.endpoint))
    if row is None:
        row = PushSubscription(
            user_id=current_user.id,
            endpoint=payload.endpoint,
            created_at=datetime.now(timezone.utc),
        )
        db.add(row)
    elif row.user_id != current_user.id or row.disabled_at:
        raise HTTPException(status_code=409, detail="Подключите устройство заново.")
    row.p256dh = payload.p256dh
    row.auth = payload.auth
    row.device = payload.device or row.device
    row.vapid_key = payload.vapid_key or row.vapid_key
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="Обновите состояние подписки.") from None


@router.delete("/subscribe", status_code=status.HTTP_204_NO_CONTENT)
def push_unsubscribe(
    payload: PushUnsubscribe,
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> None:
    row = db.scalar(
        select(PushSubscription).where(
            PushSubscription.endpoint == payload.endpoint,
            PushSubscription.user_id == current_user.id,
        )
    )
    if row:
        db.delete(row)
        db.commit()


@router.post("/test", response_model=PushTestResult)
def push_test(
    payload: PushUnsubscribe,
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> PushTestResult:
    return PushTestResult(**send_test_push(db, current_user.id, payload.endpoint))


@router.post("/status", response_model=PushStatus)
def push_status(
    payload: PushStatusRequest,
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> PushStatus:
    public, _ = get_vapid(db)
    user_id = current_user.id
    devices: dict[UUID, PushDevice] = {}
    for row in db.scalars(select(PushSubscription).where(
        PushSubscription.user_id == user_id
    ).order_by(PushSubscription.created_at.desc())):
        provider = push_provider(row.endpoint)
        current = row.endpoint == payload.endpoint
        changed = current and (
            payload.p256dh not in (None, row.p256dh) or payload.auth not in (None, row.auth)
        )
        devices[row.id] = PushDevice(
            id=row.id, name=row.device or provider or "Браузер", current=current,
            reconnect=bool(row.disabled_at or not provider or changed or row.vapid_key not in (None, public)),
            can_refresh=bool(changed and payload.p256dh and payload.auth and not row.disabled_at
                             and provider and row.vapid_key in (None, public)),
            created_at=utc(row.created_at),
        )

    # Отдельная выборка ошибок: последующие успехи не должны скрывать повторы.
    since = datetime.now(timezone.utc) - timedelta(days=30)
    ranked = select(
        PushDelivery.id,
        func.row_number().over(
            partition_by=PushDelivery.subscription_id,
            order_by=PushDelivery.created_at.desc(),
        ).label("pos"),
    ).where(PushDelivery.user_id == user_id).subquery()
    recent = select(PushDelivery).join(ranked, ranked.c.id == PushDelivery.id).where(
        ranked.c.pos == 1, PushDelivery.user_id == user_id
    )
    for job in db.scalars(recent):
        device = devices.get(job.subscription_id)
        if device:
            device.state = job.state
            device.accepted_at = utc(job.accepted_at) if job.accepted_at else None
            device.opened_at = utc(job.opened_at) if job.opened_at else None

    failures = select(PushDelivery).where(
        PushDelivery.user_id == user_id,
        PushDelivery.created_at >= since,
        PushDelivery.errors[0]["at"].as_string().is_not(None),
    ).order_by(PushDelivery.created_at.desc()).limit(20)
    errors = []
    for job in db.scalars(failures):
        errors.extend(PushError(device_id=job.subscription_id, **error) for error in job.errors)
    errors.sort(key=lambda error: error.at, reverse=True)
    return PushStatus(devices=list(devices.values()), errors=errors[:20])


@router.post("/opened/{delivery_id}", status_code=status.HTTP_204_NO_CONTENT)
def push_opened(
    delivery_id: UUID,
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> None:
    db.execute(update(PushDelivery).where(
        PushDelivery.id == delivery_id, PushDelivery.user_id == current_user.id,
        PushDelivery.opened_at.is_(None), PushDelivery.accepted_at.is_not(None),
    ).values(opened_at=datetime.now(timezone.utc)))
    db.commit()
