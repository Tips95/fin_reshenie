"""Дополнения к ведомости. Статьи расходов и комиссии остаются в своих таблицах."""

from datetime import date, datetime
from decimal import Decimal
from uuid import UUID

from sqlalchemy import CheckConstraint, Date, DateTime, ForeignKey, Numeric, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, CreatedAtMixin, TimestampMixin, UUIDPrimaryKeyMixin


class SalaryAssignment(Base, TimestampMixin):
    """Получатель статьи оклада с указанного месяца до следующего назначения."""

    __tablename__ = "salary_assignments"

    expense_id: Mapped[UUID] = mapped_column(ForeignKey("operating_expenses.id", ondelete="RESTRICT"), primary_key=True)
    effective_month: Mapped[date] = mapped_column(Date, primary_key=True)
    employee_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    updated_by: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))


class PayrollEntry(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "payroll_entries"
    __table_args__ = (
        UniqueConstraint("organization_id", "period_month", "employee_id", "entry_key",
                         name="uq_payroll_entry"),
        CheckConstraint("amount > 0", name="ck_payroll_amount"),
    )

    organization_id: Mapped[UUID] = mapped_column(ForeignKey("organizations.id"))
    period_month: Mapped[date] = mapped_column(Date)
    employee_id: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    entry_key: Mapped[str] = mapped_column(String(80))
    label: Mapped[str] = mapped_column(String(120))
    amount: Mapped[Decimal] = mapped_column(Numeric(14, 2))
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    cancelled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_by: Mapped[UUID] = mapped_column(ForeignKey("users.id"))


class PayrollCoverage(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "payroll_coverage"
    __table_args__ = (
        UniqueConstraint("organization_id", "period_month", name="uq_payroll_coverage"),
        CheckConstraint("amount >= 0", name="ck_payroll_coverage"),
    )

    organization_id: Mapped[UUID] = mapped_column(ForeignKey("organizations.id"))
    period_month: Mapped[date] = mapped_column(Date)
    amount: Mapped[Decimal] = mapped_column(Numeric(14, 2))
    updated_by: Mapped[UUID] = mapped_column(ForeignKey("users.id"))


class FinanceSnapshot(Base, UUIDPrimaryKeyMixin, CreatedAtMixin):
    __tablename__ = "finance_snapshots"
    __table_args__ = (
        UniqueConstraint("organization_id", "as_of", "horizon", name="uq_finance_snapshot"),
    )

    organization_id: Mapped[UUID] = mapped_column(ForeignKey("organizations.id"))
    created_by: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    as_of: Mapped[date] = mapped_column(Date)
    horizon: Mapped[str] = mapped_column(String(8))
    target: Mapped[date] = mapped_column(Date)
    baseline: Mapped[Decimal] = mapped_column(Numeric(18, 2))
    minimum: Mapped[Decimal] = mapped_column(Numeric(18, 2))
    promised: Mapped[Decimal] = mapped_column(Numeric(18, 2))
    expected: Mapped[Decimal | None] = mapped_column(Numeric(18, 2))
    ceiling: Mapped[Decimal] = mapped_column(Numeric(18, 2))
