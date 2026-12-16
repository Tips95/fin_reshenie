import uuid
from datetime import date
from decimal import Decimal

from sqlalchemy import Boolean, CheckConstraint, Date, ForeignKey, Numeric, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.base import Base, CreatedAtMixin, UUIDPrimaryKeyMixin


class Payment(Base, UUIDPrimaryKeyMixin, CreatedAtMixin):
    __tablename__ = "payments"
    __table_args__ = (
        CheckConstraint(
            "payment_method IN ('unknown', 'cash', 'transfer', 'bank')",
            name="ck_payments_method",
        ),
    )

    # NULL only for operations recorded before idempotency was introduced.
    operation_id: Mapped[uuid.UUID | None] = mapped_column(unique=True, index=True)
    operation_hash: Mapped[str | None] = mapped_column(String(64))
    refund_of_payment_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("payments.id", ondelete="RESTRICT"), index=True,
    )
    payment_method: Mapped[str] = mapped_column(
        String(16), default="unknown", server_default="unknown", nullable=False,
    )
    client_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("clients.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    payment_schedule_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("payment_schedule.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    amount: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False)
    payment_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="RESTRICT"),
        nullable=False,
    )
    is_deleted: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False, index=True)
    is_refund: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)

    client: Mapped["Client"] = relationship(back_populates="payments")
    payment_schedule: Mapped["PaymentSchedule | None"] = relationship(back_populates="payments")
    created_by_user: Mapped["User"] = relationship(back_populates="payments_created")
    allocations: Mapped[list["PaymentAllocation"]] = relationship(
        cascade="all, delete-orphan", order_by="PaymentAllocation.payment_schedule_id", lazy="selectin",
    )


class PaymentAllocation(Base):
    """Positive amounts; the sign comes from the parent operation."""

    __tablename__ = "payment_allocations"
    __table_args__ = (CheckConstraint("amount > 0", name="ck_payment_allocation_positive"),)

    payment_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("payments.id", ondelete="RESTRICT"), primary_key=True,
    )
    payment_schedule_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("payment_schedule.id", ondelete="RESTRICT"), primary_key=True, index=True,
    )
    amount: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False)
