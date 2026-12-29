from datetime import date, datetime
from decimal import Decimal
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.models.enums import ClientStatus, DocumentCollectionStatus, EngagementStage, ProcedureStage
from app.services.default_pricing_tiers import MIN_DEBT_AMOUNT
from app.services.validation import validate_full_name, validate_phone_optional, validate_phone_required


class ClientCreate(BaseModel):
    full_name: str = Field(min_length=1, max_length=255)
    phone: str = Field(min_length=1, max_length=32)
    contract_date: date
    debt_amount: Decimal = Field(default=Decimal("0.00"), ge=0, decimal_places=2)
    assigned_manager_id: UUID | None = None
    status: ClientStatus = ClientStatus.ACTIVE
    engagement_stage: EngagementStage = EngagementStage.DOCUMENT_COLLECTION
    procedure_stage: ProcedureStage = ProcedureStage.CONTRACT_SIGNED
    create_installment_plan: bool = False

    @field_validator("full_name")
    @classmethod
    def check_full_name(cls, value: str) -> str:
        return validate_full_name(value)

    @field_validator("phone")
    @classmethod
    def check_phone(cls, value: str) -> str:
        return validate_phone_required(value)


class ClientUpdate(BaseModel):
    full_name: str | None = Field(default=None, min_length=1, max_length=255)
    phone: str | None = Field(default=None, min_length=1, max_length=32)
    contract_date: date | None = None
    debt_amount: Decimal | None = Field(default=None, ge=MIN_DEBT_AMOUNT, decimal_places=2)
    assigned_manager_id: UUID | None = None
    status: ClientStatus | None = None
    engagement_stage: EngagementStage | None = None
    procedure_stage: ProcedureStage | None = None

    @field_validator("full_name")
    @classmethod
    def check_full_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_full_name(value)

    @field_validator("phone")
    @classmethod
    def check_phone(cls, value: str | None) -> str | None:
        return validate_phone_optional(value)


class FolderUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    status: Literal["collecting", "handed", "problem"]
    note: str = Field(default="", max_length=2000)
    check_on: date | None = None


class ClientResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    organization_id: UUID
    assigned_manager_id: UUID | None
    full_name: str
    phone: str
    contract_date: date
    debt_amount: Decimal
    status: ClientStatus
    engagement_stage: EngagementStage
    procedure_stage: ProcedureStage
    manual_procedure_stage: ProcedureStage | None = None
    folder_with_executors: bool = False
    folder_status: str | None = None
    folder_note: str | None = None
    folder_check_on: date | None = None
    folder_updated_at: datetime | None = None
    folder_author: str | None = None
    is_deleted: bool
    created_at: datetime
    updated_at: datetime
    has_overdue: bool | None = None
    overdue_amount: Decimal | None = None
    overdue_days: int | None = None
    promised_pay_date: date | None = None
    last_call_result: str | None = None
    document_collection_status: DocumentCollectionStatus | None = None
    document_collection_paid_date: date | None = None
    first_payment_date: date | None = None
    contract_total: Decimal | None = None
    month_planned: Decimal | None = None
    month_paid: Decimal | None = None
    month_remainder: Decimal | None = None
    payments_remaining: int | None = None
    manager_first_commission_collected: bool = False
    manager_first_commission_collected_at: datetime | None = None
    manager_first_commission_collected_by: UUID | None = None
    manager_first_commission_collected_by_name: str | None = None
    source_agent_id: UUID | None = None
    brought_by_id: UUID | None = None
    agent_commission_collected: bool = False
    latest_manager_note: str | None = None
    manager_notes_count: int = 0


class ClientDueMonthSummary(BaseModel):
    month: str
    clients_count: int
    planned_total: Decimal
    remainder_total: Decimal
    collected_total: Decimal
    paid_due_count: int
    unpaid_due_count: int
    payments_remaining_total: int


class ClientMonthDueStats(BaseModel):
    planned_amount: Decimal
    paid_amount: Decimal
    remainder: Decimal
    payments_remaining: int


class ClientBriefResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    full_name: str
    phone: str
    contract_date: date
    status: ClientStatus
    engagement_stage: EngagementStage
    procedure_stage: ProcedureStage
    assigned_manager_id: UUID | None


class ClientListResponse(BaseModel):
    items: list[ClientResponse | ClientBriefResponse]
    total: int
    page: int
    page_size: int
    total_pages: int
    due_month_summary: ClientDueMonthSummary | None = None


class PricingTierSummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    min_amount: Decimal
    max_amount: Decimal
    total_cost: Decimal
    total_months: int


class ClientDetailResponse(ClientResponse):
    installment_plan: "InstallmentPlanResponse | None" = None
    payment_schedule: list["PaymentScheduleResponse"] = []
    matched_tier: PricingTierSummary | None = None
    payments: list["PaymentResponse"] = []
    mandatory_payments: list["MandatoryPaymentResponse"] = []
    document_collection: "DocumentCollectionResponse | None" = None


class ManagerFirstCommissionUpdate(BaseModel):
    collected: bool


class ManagerFirstCommissionBulkUpdate(BaseModel):
    client_ids: list[UUID]
    collected: bool


class ManagerFirstCommissionBulkResult(BaseModel):
    updated_count: int


from app.schemas.installment_plan import InstallmentPlanResponse  # noqa: E402
from app.schemas.mandatory_payment import MandatoryPaymentResponse  # noqa: E402
from app.schemas.payment import PaymentResponse  # noqa: E402
from app.schemas.payment_schedule import PaymentScheduleResponse  # noqa: E402

from app.schemas.document_collection import DocumentCollectionResponse  # noqa: E402

ClientDetailResponse.model_rebuild()
