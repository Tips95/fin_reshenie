import uuid
from datetime import date
from decimal import Decimal

from sqlalchemy import JSON, Date, ForeignKey, Integer, Numeric, Text, UniqueConstraint, event
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.base import Base, TimestampMixin, UUIDPrimaryKeyMixin


class CashDayCheck(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    """Сверка кассы за день: сколько насчитали руками против суммы платежей в системе."""

    __tablename__ = "cash_day_checks"
    __table_args__ = (
        UniqueConstraint("organization_id", "day", "version", name="uq_cash_day_version"),
    )

    organization_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("organizations.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    day: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    version: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    # До введения версий сохранялся только факт. Не выдаём текущие данные за старые.
    snapshot: Mapped[dict | None] = mapped_column(JSON)
    system_total: Mapped[Decimal | None] = mapped_column(Numeric(18, 2))
    difference: Mapped[Decimal | None] = mapped_column(Numeric(18, 2))
    checked_by_name: Mapped[str | None] = mapped_column(Text)
    reason: Mapped[str | None] = mapped_column(Text)
    counted_amount: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    updated_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )

    organization: Mapped["Organization"] = relationship()
    editor: Mapped["User | None"] = relationship()


@event.listens_for(CashDayCheck, "before_update")
@event.listens_for(CashDayCheck, "before_delete")
def _reject_change(mapper, connection, target) -> None:
    raise ValueError("Сверка неизменяема. Создайте новую версию.")
