from datetime import date, datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.core.time import as_utc


class BankruptcyClient(BaseModel):
    id: UUID
    full_name: str
    contract_number: str | None
    contract_date: date
    deposit_date: date | None
    recognized: bool
    manager_notice_pending: bool
    total_requests: int
    pending_requests: int


class BankruptcyPage(BaseModel):
    items: list[BankruptcyClient]
    total: int


class RecognitionResult(BaseModel):
    changed: bool
    manager_notified: bool | None = None


class ContactCase(BaseModel):
    client_id: UUID
    full_name: str
    contract_number: str | None
    contract_date: date
    created_at: datetime

    @field_validator("created_at")
    @classmethod
    def utc_timestamp(cls, value: datetime) -> datetime:
        return as_utc(value)


class PendingContact(ContactCase):
    contact_id: UUID
    phone: str


class ContactReportItem(ContactCase):
    manager_name: str | None
    manager_active: bool
    client_notified_at: datetime | None
    archived: bool

    @field_validator("client_notified_at")
    @classmethod
    def utc_confirmation(cls, value: datetime | None) -> datetime | None:
        return as_utc(value) if value else None


class ContactReport(BaseModel):
    items: list[ContactReportItem]
    total: int
    pending: int
    confirmed: int
    unassigned: int


class RequestCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    comment: str = Field(min_length=1, max_length=2000)


class DocumentRequest(BaseModel):
    id: UUID
    comment: str
    author: str
    created_at: datetime
    accepted_at: datetime | None
    accepted_by: str | None

    @field_validator("created_at", "accepted_at")
    @classmethod
    def utc_timestamp(cls, value: datetime | None) -> datetime | None:
        return as_utc(value) if value else None


class PendingRequest(DocumentRequest):
    full_name: str
    contract_number: str | None
    contract_date: date
    total_pending: int
