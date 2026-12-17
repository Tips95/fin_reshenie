from datetime import datetime
from uuid import UUID

from pydantic import BaseModel


class NotificationResponse(BaseModel):
    id: UUID
    kind: str
    title: str
    body: str | None
    link: str | None
    actor_name: str | None
    created_at: datetime
    read_at: datetime | None


class TodayAppointment(BaseModel):
    questionnaire_id: UUID | None = None
    appointment_time: str | None = None
    full_name: str
    phone: str
    appointment_note: str | None
    assigned_manager_name: str | None
    link: str
    needs_confirm: bool = False


class NotificationList(BaseModel):
    items: list[NotificationResponse]
    unread_count: int
    today_appointments: list[TodayAppointment] = []


class NotificationUnreadCount(BaseModel):
    count: int
    today_count: int = 0
    latest: NotificationResponse | None = None


class NotificationReadRequest(BaseModel):
    """Без ids — отметить прочитанными все."""

    ids: list[UUID] | None = None
