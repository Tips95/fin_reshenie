from datetime import date
from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator

Month = Annotated[str, Field(pattern=r"^[1-8][0-9]{3}-(0[1-9]|1[0-2])$")]
Amount = Annotated[Decimal, Field(ge=0, max_digits=14, decimal_places=2, allow_inf_nan=False)]
Horizon = Literal["7d", "30d", "month"]


class Period(BaseModel):
    model_config = ConfigDict(extra="forbid")
    month: Month


class Accrual(Period):
    employee_id: UUID
    label: str = Field(min_length=1, max_length=120)
    amount: Amount = Field(gt=0)

    @field_validator("label", mode="before")
    @classmethod
    def normalize(cls, value):
        return " ".join(value.split()) if isinstance(value, str) else value


class MarkPayment(Period):
    paid: StrictBool


class OperatorPayment(MarkPayment):
    employee_id: UUID
    amount: Amount = Field(gt=0)


class Coverage(Period):
    amount: Amount


class Employee(BaseModel):
    id: UUID
    name: str


class SalaryLine(BaseModel):
    source: Literal["salary", "manager", "agent", "award", "civil", "operator", "manual"]
    name: str
    label: str
    employee_id: UUID | None = None
    entry_id: UUID | None = None
    expense_id: UUID | None = None
    accrued: Decimal
    paid: Decimal


class SalaryLink(Period):
    employee_id: UUID | None
    previous_employee_id: UUID | None


class PayoutDetail(BaseModel):
    reference_id: UUID
    date: date
    name: str
    reason: str
    share_role: Literal["manager", "executor", "both"] | None = None
    amount: Decimal
    collected: bool | None


class PayoutPart(SalaryLine):
    details: list[PayoutDetail]


class StaffMember(Employee):
    role: str
    active: bool


class EmployeePayout(StaffMember):
    parts: list[PayoutPart]
    salary: Decimal
    contracts: Decimal
    civil: Decimal
    operator: Decimal
    other: Decimal
    accrued: Decimal
    paid: Decimal
    outstanding: Decimal
    revision: str


class PayoutSheet(Period):
    overlap: Decimal
    overlap_limit: Decimal
    confirmed: bool
    staff: list[StaffMember]
    employees: list[EmployeePayout]
    unassigned: list[PayoutPart]
    accrued: Decimal
    paid: Decimal
    outstanding: Decimal


class PayoutConfirmation(Period):
    employee_id: UUID
    revision: str = Field(min_length=64, max_length=64)
    amount: Amount = Field(gt=0)


class Payroll(BaseModel):
    lines: list[SalaryLine]
    salary: Decimal
    salary_paid: Decimal
    commissions: Decimal
    commission_paid: Decimal
    extra: Decimal
    overlap_limit: Decimal
    overlap: Decimal
    confirmed: bool
    accrued: Decimal
    paid: Decimal
    outstanding: Decimal


class MonthTotals(BaseModel):
    month: str
    opening: Decimal | None
    installments: Decimal
    receipts: Decimal
    expenses_paid: Decimal
    mandatory_paid: Decimal
    cash: Decimal
    fixed_pending: Decimal
    mandatory_pending: Decimal
    missing_deposits: int
    payroll: Payroll
    outside_budget: Decimal
    break_even: Decimal
    gap: Decimal
    free: Decimal


class Projection(BaseModel):
    horizon: Horizon
    target: date
    minimum: Decimal
    promised: Decimal
    unspecified_promises: int
    expected: Decimal | None
    ceiling: Decimal
    next_reserve: Decimal
    sample_contracts: int


class Snapshot(BaseModel):
    as_of: date
    horizon: Horizon
    target: date
    minimum: Decimal
    promised: Decimal
    expected: Decimal | None
    ceiling: Decimal
    actual: Decimal | None


class FinancePlan(BaseModel):
    today: date
    period: MonthTotals
    previous: MonthTotals
    employees: list[Employee]
    projections: list[Projection]
    snapshots: list[Snapshot]
    withdrawal: Decimal | None
    safety_reserve: Decimal
    prior_extras: Decimal
