from datetime import date, datetime
from decimal import Decimal
from typing import Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

PaymentMethod = Literal["cash", "transfer", "bank", "unknown"]


class PaymentCreate(BaseModel):
    operation_id: UUID
    client_id: UUID
    payment_schedule_id: UUID | None = None
    amount: Decimal = Field(gt=0, max_digits=12, decimal_places=2)
    payment_method: PaymentMethod = "unknown"
    payment_date: date
    comment: str | None = None
    is_refund: bool = False
    refund_of_payment_id: UUID | None = None

    @model_validator(mode="after")
    def validate_refund(self) -> Self:
        if self.is_refund != (self.refund_of_payment_id is not None):
            raise ValueError("Только для возврата необходимо указать исходный платёж")
        return self


class PaymentUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    payment_date: date | None = None
    amount: Decimal | None = Field(default=None, gt=0, max_digits=12, decimal_places=2)
    payment_method: PaymentMethod | None = None
    comment: str | None = None

    @model_validator(mode="after")
    def validate_fields(self) -> Self:
        if any(getattr(self, key) is None for key in self.model_fields_set - {"comment"}):
            raise ValueError("Нельзя очистить сумму, дату или способ оплаты")
        return self


class PaymentAlignResult(BaseModel):
    schedule_dates_updated: int
    schedule_payments_updated: int
    mandatory_records_updated: int


class ReceiptSendResponse(BaseModel):
    id_message: str | None = None


class PaymentAllocationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    payment_schedule_id: UUID
    amount: Decimal


class PaymentResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    operation_id: UUID | None
    refund_of_payment_id: UUID | None
    payment_method: PaymentMethod
    allocations: list[PaymentAllocationResponse]
    client_id: UUID
    payment_schedule_id: UUID | None
    amount: Decimal
    payment_date: date
    comment: str | None
    created_by: UUID
    is_deleted: bool
    is_refund: bool
    created_at: datetime
