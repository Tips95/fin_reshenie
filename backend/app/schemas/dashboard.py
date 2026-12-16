from datetime import date, datetime
from decimal import Decimal
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from app.models.enums import ClientStatus


class MandatoryPaymentBreakdown(BaseModel):
    deposit: Decimal
    financial_management: Decimal
    court_fee: Decimal
    total: Decimal


class DocumentCollectionBreakdown(BaseModel):
    collection_cash: Decimal
    notary_fee: Decimal
    manager_commission: Decimal
    paid_count: int


class DashboardOverdueClientItem(BaseModel):
    id: UUID
    full_name: str
    phone: str
    contract_date: date
    status: ClientStatus
    contract_total: Decimal | None = None
    overdue_amount: Decimal | None = None
    overdue_days: int | None = None
    promised_pay_date: date | None = None


class DashboardClientRef(BaseModel):
    id: UUID
    full_name: str


class CashDayLine(BaseModel):
    id: UUID
    kind: str
    kind_label: str
    title: str
    amount: Decimal
    payment_method: Literal["cash", "transfer", "bank", "unknown"] = "unknown"
    period_month: date | None = None
    comment: str | None = None
    client_id: UUID | None = None
    civil_case_id: UUID | None = None


class CashDaySnapshot(BaseModel):
    lines: list[CashDayLine]
    expenses: list[CashDayLine]
    opening_balance: Decimal
    expense_total: Decimal
    closing_balance: Decimal
    by_method: dict[str, Decimal]


class CashDayVersion(BaseModel):
    version: int
    system_total: Decimal | None
    counted_amount: Decimal
    difference: Decimal | None
    note: str | None
    reason: str | None
    checked_by: UUID | None
    checked_by_name: str | None
    checked_at: datetime
    snapshot: CashDaySnapshot | None


class CashDayChange(BaseModel):
    before: CashDayLine | None
    after: CashDayLine | None
    changed_by_name: str | None = None
    changed_at: datetime | None = None


class CashDayReport(CashDaySnapshot):
    day: date
    token: str
    versions: list[CashDayVersion]
    changes: list[CashDayChange]
    system_total: Decimal
    counted_amount: Decimal | None = None
    difference: Decimal | None = None
    checked_by_name: str | None = None


class CashDayCountUpdate(BaseModel):
    day: date
    token: str = Field(pattern=r"^[0-9a-f]{64}$")
    action: Literal["close", "recheck"] = "close"
    reason: str | None = Field(default=None, max_length=2000)
    counted_amount: Decimal = Field(max_digits=12, decimal_places=2)
    note: str | None = Field(default=None, max_length=2000)


class CashBalanceUpdate(BaseModel):
    month: str = Field(pattern=r"^\d{4}-\d{2}$")
    opening_amount: Decimal = Field(decimal_places=2)
    comment: str | None = Field(default=None, max_length=2000)


class CashBalanceActualUpdate(BaseModel):
    """Зафиксировать фактическую сумму «сейчас в кассе» (пересчёт остатка на начало)."""

    month: str = Field(pattern=r"^\d{4}-\d{2}$")
    actual_amount: Decimal = Field(decimal_places=2)
    comment: str | None = Field(default=None, max_length=2000)


class CashBalanceCarryForward(BaseModel):
    month: str = Field(pattern=r"^\d{4}-\d{2}$")


class CashBalanceResponse(BaseModel):
    month: str
    opening_amount: Decimal
    comment: str | None = None
    cash_on_hand: Decimal | None = None


class DashboardSummary(BaseModel):
    period_month: str
    is_current_month: bool
    clients_total: int
    clients_active: int
    clients_overdue: int
    clients_new_this_month: int = 0
    collection_in_progress: int = 0
    expected_this_month: Decimal
    # Просрочка + сроки выбранного месяца без двойного счёта (в текущем месяце
    # пересечения нет: просрочка текущего месяца наступает только после его конца).
    collectable_by_month_end: Decimal = Decimal("0.00")
    collected_this_month: Decimal
    cash_received_this_month: Decimal
    overdue_amount: Decimal
    total_remainder: Decimal
    total_collected: Decimal
    active_contract_total: Decimal
    monthly_expenses: Decimal
    fixed_monthly_expenses: Decimal
    one_time_expenses_this_month: Decimal
    mandatory_paid_total: MandatoryPaymentBreakdown
    mandatory_paid_this_month: MandatoryPaymentBreakdown
    document_collection_total: DocumentCollectionBreakdown
    document_collection_this_month: DocumentCollectionBreakdown
    contracts_signed_this_month: int
    org_profit_total: Decimal
    net_profit_this_month: Decimal
    cash_opening_balance: Decimal = Decimal("0.00")
    cash_opening_is_set: bool = False
    cash_opening_comment: str | None = None
    cash_in_this_month: Decimal = Decimal("0.00")
    expenses_paid_this_month: Decimal = Decimal("0.00")
    expenses_remaining_this_month: Decimal = Decimal("0.00")
    cash_on_hand: Decimal = Decimal("0.00")
    cash_forecast_end: Decimal = Decimal("0.00")
    # Движение за месяц без остатка на начало: поступило − отдано − оплачено.
    month_net_flow: Decimal = Decimal("0.00")
    month_net_forecast: Decimal = Decimal("0.00")
    mandatory_pending: MandatoryPaymentBreakdown | None = None
    deposit_missing_count: int = 0
    deposit_missing_preview: list[DashboardClientRef] = []
    civil_cases_total: int = 0
    civil_cases_this_month: int = 0
    civil_income_total: Decimal = Decimal("0.00")
    civil_income_this_month: Decimal = Decimal("0.00")
    open_tasks_count: int = 0
    overdue_clients_preview: list[DashboardOverdueClientItem] = []
