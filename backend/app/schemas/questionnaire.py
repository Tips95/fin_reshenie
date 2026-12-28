from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.models.enums import LeadCallOutcome, LeadStatus
from app.services.questionnaire_defaults import (
    empty_debts,
    merge_assets,
    merge_documents,
    normalize_debts,
)


CallbackTime = Annotated[str, Field(pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")]


class QuestionnaireDebt(BaseModel):
    creditor: str = ""
    origin_date: date | None = None
    monthly_payment: str = ""
    overdue_start_date: date | None = None
    debt_amount: str = ""


class QuestionnaireInstallmentMonth(BaseModel):
    month: int = Field(ge=1, le=36)
    amount: Decimal = Field(ge=0, decimal_places=2)


class QuestionnaireAsset(BaseModel):
    key: str
    label: str
    debtor: bool | None = None
    spouse: bool | None = None


class QuestionnaireDocument(BaseModel):
    key: str
    label: str
    collected: bool = False
    extra_info: str = ""


class QuestionnaireBase(BaseModel):
    """Карточка лида заводится в момент звонка, поэтому обязателен только телефон —
    всё остальное менеджер дописывает по ходу разговора."""

    full_name: str = Field(default="", max_length=255)
    service_cost: Decimal | None = Field(default=None, ge=0, decimal_places=2)
    phone: str = Field(max_length=32)
    registration_region: str | None = Field(default=None, max_length=255)
    fake_income_documents: bool | None = None
    bank_accounts: str | None = None
    has_guarantee_or_collateral: bool | None = None
    is_married: bool | None = None
    divorce_info: str | None = Field(default=None, max_length=255)
    dependents: str | None = Field(default=None, max_length=255)
    income_debtor: str | None = Field(default=None, max_length=255)
    income_spouse: str | None = Field(default=None, max_length=255)
    income_destination: str | None = None
    has_property_encumbrance: bool | None = None
    property_encumbrance_details: str | None = None
    has_recent_property_deals: bool | None = None
    recent_property_deals_details: str | None = None
    property_debtor: str | None = None
    property_spouse: str | None = None
    has_weapon: bool | None = None
    weapon_details: str | None = None
    notes: str | None = None
    filled_date: date | None = None
    appointment_at: date | None = None
    appointment_kind: Literal["civil", "bankruptcy"] | None = None
    appointment_time: CallbackTime | None = None
    appointment_note: str | None = Field(default=None, max_length=2000)
    installment_mode: str = Field(default="auto", pattern="^(auto|manual)$")
    installment_schedule: list[QuestionnaireInstallmentMonth] = Field(default_factory=list)
    debts: list[QuestionnaireDebt] = Field(default_factory=lambda: [
        QuestionnaireDebt.model_validate(row) for row in empty_debts()
    ])
    assets: list[QuestionnaireAsset] | None = None
    documents: list[QuestionnaireDocument] | None = None

    @field_validator("full_name")
    @classmethod
    def normalize_name(cls, value: str) -> str:
        return " ".join(value.strip().split())

    @field_validator("phone")
    @classmethod
    def normalize_phone(cls, value: str) -> str:
        phone = value.strip()
        if not phone:
            raise ValueError("Укажите телефон — по нему лид найдут для повторного звонка")
        return phone

    @field_validator("appointment_note")
    @classmethod
    def normalize_appointment_note(cls, value: str | None) -> str | None:
        text = (value or "").strip()
        return text or None

    @field_validator("installment_mode", mode="before")
    @classmethod
    def coerce_installment_mode(cls, value: Any) -> str:
        mode = str(value or "auto").strip().lower()
        return mode if mode in {"auto", "manual"} else "auto"

    @field_validator("installment_schedule", mode="before")
    @classmethod
    def coerce_installment_schedule(cls, value: Any) -> list[dict[str, Any]]:
        if not value:
            return []
        if not isinstance(value, list):
            return []
        rows: list[dict[str, Any]] = []
        for index, row in enumerate(value, start=1):
            if not isinstance(row, dict):
                continue
            month = row.get("month", index)
            amount = row.get("amount", 0)
            rows.append({"month": month, "amount": amount})
        return rows

    @field_validator("debts", mode="before")
    @classmethod
    def coerce_debts(cls, value: Any) -> list[dict[str, Any]]:
        return normalize_debts(value)

    @field_validator("assets", mode="before")
    @classmethod
    def coerce_assets(cls, value: Any) -> list[dict[str, Any]] | None:
        if value is None:
            return None
        return merge_assets(value)

    @field_validator("documents", mode="before")
    @classmethod
    def coerce_documents(cls, value: Any) -> list[dict[str, Any]] | None:
        if value is None:
            return None
        return merge_documents(value)


class QuestionnaireCreate(QuestionnaireBase):
    client_id: UUID | None = None
    # Удалённый менеджер обязан подтвердить согласие клиента на обработку ПДн.
    pd_consent: bool = False


class QuestionnaireUpdate(QuestionnaireBase):
    client_id: UUID | None = None


class QuestionnaireCreateClientRequest(BaseModel):
    contract_date: date | None = None
    visit_kind: Literal["office", "remote"] | None = None




class QuestionnaireCallCreate(BaseModel):
    outcome: LeadCallOutcome
    comment: str | None = None
    next_call_at: date | None = None
    next_call_time: CallbackTime | None = None

    @field_validator("comment")
    @classmethod
    def normalize_comment(cls, value: str | None) -> str | None:
        text = (value or "").strip()
        return text or None


class QuestionnaireUnqualifyRequest(BaseModel):
    reason: str = Field(min_length=1, max_length=2000)

    @field_validator("reason")
    @classmethod
    def normalize_reason(cls, value: str) -> str:
        reason = value.strip()
        if not reason:
            raise ValueError("Напишите, почему лид некачественный")
        return reason


class QuestionnaireAssignRequest(BaseModel):
    manager_id: UUID | None = None


DeskDisposition = Literal["booked", "callback", "no_answer", "not_fit"]


class PoolLeadCreate(BaseModel):
    """Короткий лид колл-центра: телефон, фамилия и имя, заметка. Менеджера выбирает система."""

    phone: str = Field(max_length=32)
    full_name: str = Field(min_length=1, max_length=255)
    note: str = Field(min_length=1, max_length=2000)
    lead_source: str | None = Field(default=None, max_length=100)

    @field_validator("lead_source")
    @classmethod
    def normalize_source(cls, value: str | None) -> str | None:
        return (value or "").strip() or None

    @field_validator("full_name", "note")
    @classmethod
    def normalize_required(cls, value: str) -> str:
        text = " ".join(value.strip().split())
        if not text:
            raise ValueError("Заполните поле")
        return text


class PoolLeadTransfer(BaseModel):
    target: Literal["owner", "head_manager"]


class PoolLeadReassign(BaseModel):
    """Руководитель или начальник отдела отдаёт лид конкретному менеджеру."""

    manager_id: UUID


class PoolLeadPin(BaseModel):
    """Закрепляет лид за менеджером и останавливает передачу по таймеру."""

    manager_id: UUID | None = None


class PoolLeadAccept(BaseModel):
    """Принятие лида в работу только вместе с итогом звонка."""

    outcome: LeadCallOutcome
    comment: str | None = Field(default=None, max_length=2000)
    next_call_at: date | None = None
    next_call_time: CallbackTime | None = None

    @model_validator(mode="after")
    def require_agreement(self) -> "PoolLeadAccept":
        text = " ".join((self.comment or "").split())
        if self.outcome == LeadCallOutcome.ANSWERED and len(text) < 5:
            raise ValueError("Напишите, о чём договорились")
        self.comment = text or None
        return self


class DeskLeadCreate(BaseModel):
    """Карточка колл-центра после звонка: телефон, суть и исход. Анкета не заполняется."""

    phone: str = Field(max_length=32)
    full_name: str = Field(default="", max_length=255)
    situation: str = Field(min_length=1, max_length=4000)
    disposition: DeskDisposition
    appointment_at: date | None = None
    appointment_kind: Literal["civil", "bankruptcy"] | None = None
    appointment_time: CallbackTime | None = None
    appointment_note: str | None = Field(default=None, max_length=2000)
    next_call_at: date | None = None
    manager_id: UUID | None = None
    reason: str | None = Field(default=None, max_length=2000)

    @field_validator("full_name")
    @classmethod
    def normalize_name(cls, value: str) -> str:
        return " ".join(value.strip().split())

    @field_validator("situation")
    @classmethod
    def normalize_situation(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("Опишите ситуацию клиента")
        return text

    @field_validator("appointment_note", "reason")
    @classmethod
    def normalize_optional(cls, value: str | None) -> str | None:
        text = (value or "").strip()
        return text or None

    @model_validator(mode="after")
    def check_disposition(self) -> "DeskLeadCreate":
        if self.disposition == "booked":
            if self.appointment_at is None:
                raise ValueError("Укажите дату приёма")
            if self.manager_id is None:
                raise ValueError("Закрепите клиента за менеджером")
        if self.disposition == "callback" and self.next_call_at is None:
            raise ValueError("Укажите дату перезвона")
        if self.disposition == "not_fit" and not self.reason:
            raise ValueError("Напишите, почему клиент не подходит")
        return self


class DeskLeadClaim(BaseModel):
    phone: str = Field(min_length=1, max_length=32)
    comment: str = Field(default="", max_length=4000)


class DeskLeadUpdate(BaseModel):
    phone: str = Field(max_length=32)
    full_name: str = Field(default="", max_length=255)
    situation: str = Field(min_length=1, max_length=4000)

    @field_validator("full_name")
    @classmethod
    def normalize_name(cls, value: str) -> str:
        return " ".join(value.strip().split())

    @field_validator("situation")
    @classmethod
    def normalize_situation(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("Опишите ситуацию клиента")
        return text


class QuestionnaireAppointmentRequest(BaseModel):
    appointment_at: date | None = None
    appointment_kind: Literal["civil", "bankruptcy"] | None = None
    appointment_time: CallbackTime | None = None
    appointment_note: str | None = Field(default=None, max_length=2000)

    @field_validator("appointment_note")
    @classmethod
    def normalize_appointment_note(cls, value: str | None) -> str | None:
        text = (value or "").strip()
        return text or None


class QuestionnaireCallResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    outcome: LeadCallOutcome
    comment: str | None
    created_by_id: UUID | None
    created_by_name: str | None = None
    created_at: datetime


class QuestionnaireCommentCreate(BaseModel):
    body: str = Field(min_length=1, max_length=4000)

    @field_validator("body")
    @classmethod
    def normalize_body(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("Напишите текст комментария")
        return text


class QuestionnaireCommentResponse(BaseModel):
    id: UUID
    body: str
    author_id: UUID | None
    author_name: str | None = None
    author_role: str | None = None
    created_at: datetime


class LeadStatsRow(BaseModel):
    manager_id: UUID | None
    manager_name: str
    leads_added: int = 0
    calls_total: int = 0
    calls_answered: int = 0
    calls_no_answer: int = 0
    unqualified: int = 0
    converted: int = 0


class LeadStatsResponse(BaseModel):
    day: date
    rows: list[LeadStatsRow]
    totals: LeadStatsRow


class LeadDayCountManager(BaseModel):
    manager_id: UUID | None
    manager_name: str
    leads_added: int = 0


class LeadDayCountRow(BaseModel):
    day: date
    leads_added: int = 0
    by_manager: list[LeadDayCountManager] = Field(default_factory=list)


class LeadCountsByDayResponse(BaseModel):
    date_from: date
    date_to: date
    rows: list[LeadDayCountRow]
    totals: int = 0


class QuestionnaireManagerOption(BaseModel):
    id: UUID
    full_name: str
    role: str


class QuestionnaireBrief(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    organization_id: UUID
    client_id: UUID | None
    civil_case_id: UUID | None = None
    lead_source: str | None = Field(default=None, max_length=100)
    pool_needs_attention: bool = False
    visit_kind: Literal["office", "remote"] | None = None
    full_name: str
    phone: str
    registration_region: str | None
    service_cost: Decimal | None
    filled_date: date | None
    created_by_id: UUID | None
    created_by_name: str | None = None
    created_at: datetime
    updated_at: datetime
    lead_status: LeadStatus = LeadStatus.NEW
    unqualified_reason: str | None = None
    next_call_at: date | None = None
    next_call_time: CallbackTime | None = None
    last_call_at: datetime | None = None
    call_attempts: int = 0
    appointment_at: date | None = None
    appointment_kind: Literal["civil", "bankruptcy"] | None = None
    appointment_time: CallbackTime | None = None
    appointment_note: str | None = None
    appointment_confirmed_at: datetime | None = None
    showed_at: datetime | None = None
    no_show_count: int = 0
    desk_owner_id: UUID | None = None
    followup_by_id: UUID | None = None
    brought_by_id: UUID | None = None
    followup_requested_at: datetime | None = None
    pool_intake: bool = False
    pool_assigned_at: datetime | None = None
    pool_accepted_at: datetime | None = None
    pool_accept_deadline: datetime | None = None
    pool_pass_count: int = 0
    contact_outcome: LeadCallOutcome | None = None
    contact_comment: str | None = None
    notes: str | None = None
    assigned_manager_id: UUID | None = None
    assigned_manager_name: str | None = None
    source_agent_id: UUID | None = None
    source_agent_name: str | None = None
    pd_consent_at: datetime | None = None


class VisitRebookRequest(BaseModel):
    appointment_at: date
    appointment_time: CallbackTime | None = None
    appointment_note: str | None = None
    manager_id: UUID

    @field_validator("appointment_note")
    @classmethod
    def clean_note(cls, value: str | None) -> str | None:
        text = (value or "").strip()
        return text or None


class FollowupResult(BaseModel):
    result: Literal["answered", "no_answer", "callback", "visit", "done"]
    comment: str = Field(default="", max_length=1500)
    day: date | None = None
    time: CallbackTime | None = None
    manager_id: UUID | None = None
    requested_at: datetime


class DeskMove(BaseModel):
    stage: Literal["working", "visit"]
    day: date
    time: CallbackTime | None = None
    manager_id: UUID | None = None


class QuestionnaireStageMove(BaseModel):
    """Мгновенный перенос карточки по колонкам канбана колл-центра."""

    stage: Literal["new", "callback", "talk", "booked", "lost"]


class CallCenterPayoutItem(BaseModel):
    operator_id: UUID | None = Field(default=None, exclude=True)
    kind: str
    title: str
    happened_on: date
    amount: Decimal
    ready: bool
    operator_name: str | None = None


class CallCenterPayouts(BaseModel):
    total_amount: Decimal
    paid_by_month: dict[str, Decimal] = Field(default_factory=dict)
    items: list[CallCenterPayoutItem] = Field(default_factory=list)


class PoolManagerStat(BaseModel):
    manager_id: UUID
    manager_name: str
    role: str
    received: int
    accepted: int
    missed: int
    avg_accept_minutes: float | None = None
    office: int
    contracts: int


class QuestionnaireResponse(QuestionnaireBrief):
    fake_income_documents: bool | None
    bank_accounts: str | None
    has_guarantee_or_collateral: bool | None
    is_married: bool | None
    divorce_info: str | None
    dependents: str | None
    income_debtor: str | None
    income_spouse: str | None
    income_destination: str | None
    has_property_encumbrance: bool | None
    property_encumbrance_details: str | None
    has_recent_property_deals: bool | None
    recent_property_deals_details: str | None
    property_debtor: str | None = None
    property_spouse: str | None = None
    has_weapon: bool | None = None
    weapon_details: str | None = None
    notes: str | None
    installment_mode: str = "auto"
    installment_schedule: list[QuestionnaireInstallmentMonth] = Field(default_factory=list)
    debts: list[QuestionnaireDebt]
    assets: list[QuestionnaireAsset]
    documents: list[QuestionnaireDocument]
    calls: list[QuestionnaireCallResponse] = Field(default_factory=list)
    comments: list[QuestionnaireCommentResponse] = Field(default_factory=list)
