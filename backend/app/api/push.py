from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_current_active_user
from app.core.database import get_db
from app.models.push_subscription import PushSubscription
from app.models.user import User
from app.services.web_push import get_vapid, send_test_push

router = APIRouter()


class PushConfig(BaseModel):
    public_key: str


class PushSubscribe(BaseModel):
    endpoint: str = Field(min_length=1, max_length=4000)
    p256dh: str = Field(min_length=1, max_length=500)
    auth: str = Field(min_length=1, max_length=500)


class PushUnsubscribe(BaseModel):
    endpoint: str = Field(min_length=1, max_length=4000)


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
    row = db.scalar(select(PushSubscription).where(PushSubscription.endpoint == payload.endpoint))
    if row is None:
        db.add(
            PushSubscription(
                user_id=current_user.id,
                endpoint=payload.endpoint,
                p256dh=payload.p256dh,
                auth=payload.auth,
                created_at=datetime.now(timezone.utc),
            )
        )
    else:
        row.user_id = current_user.id
        row.p256dh = payload.p256dh
        row.auth = payload.auth
    db.commit()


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
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Подписка не найдена")
    db.delete(row)
    db.commit()


@router.post("/test", response_model=PushTestResult)
def push_test(
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> PushTestResult:
    result = send_test_push(db, current_user.id)
    return PushTestResult(sent=result["sent"], errors=result["errors"])
