from datetime import date, datetime
from decimal import Decimal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from app.models.enums import CollectionCallResult, ClientStatus


class CollectionEventResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    client_id: UUID
    payment_schedule_id: UUID
    author_id: UUID | None = None
    author_name: str | None = None
    result: CollectionCallResult | None = None
    promised_pay_date: date | None = None
    promised_amount: Decimal | None = None
    body: str | None = None
    created_at: datetime


class CollectionUpdate(BaseModel):
    """Заметка и/или результат звонка и/или дата обещанной оплаты."""

    manager_note: str | None = Field(default=None, max_length=4000)
    clear_manager_note: bool = False
    call_result: CollectionCallResult | None = None
    promised_pay_date: date | None = None
    promised_amount: Decimal | None = Field(default=None, gt=0, max_digits=12, decimal_places=2)
    clear_promised_pay_date: bool = False


class OverdueInstallment(BaseModel):
    payment_schedule_id: UUID
    month_number: int
    planned_amount: Decimal
    paid_amount: Decimal
    remainder: Decimal
    manager_note: str | None
    promised_pay_date: date | None
    promised_amount: Decimal | None
    promise_received: Decimal | None
    promise_broken: bool


class OverdueQueueItem(BaseModel):
    client_id: UUID
    full_name: str
    phone: str
    status: ClientStatus
    overdue_amount: Decimal
    overdue_days: int
    age_group: str
    paid_amount: Decimal
    installments: list[OverdueInstallment]
    oldest_due_date: date
    payment_schedule_id: UUID
    month_number: int
    manager_note: str | None = None
    last_call_result: CollectionCallResult | None = None
    last_call_at: datetime | None = None
    promised_pay_date: date | None = None
    promised_amount: Decimal | None = None
    promise_broken: bool = False


class OverdueQueueResponse(BaseModel):
    items: list[OverdueQueueItem]
    total: int
    total_overdue_amount: Decimal = Decimal("0.00")


class CollectionMetrics(BaseModel):
    opening_debt: Decimal
    recovered_amount: Decimal
    recovery_percent: Decimal | None
    added_debt: Decimal
    closing_debt: Decimal
    debt_change: Decimal


class ManagerCollectionMetrics(CollectionMetrics):
    manager_id: UUID | None
    manager_name: str | None


class CollectionReport(BaseModel):
    start: date
    end: date
    totals: CollectionMetrics | None
    by_manager: list[ManagerCollectionMetrics]
    excluded_clients: int
