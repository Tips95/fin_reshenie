"""Retry keys and journal links outlive the business operations they describe."""
from uuid import UUID

from sqlalchemy import ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, CreatedAtMixin


class OperationReceipt(Base, CreatedAtMixin):
    __tablename__ = "operation_receipts"

    organization_id: Mapped[UUID] = mapped_column(ForeignKey("organizations.id"), primary_key=True)
    kind: Mapped[str] = mapped_column(String(32), primary_key=True)
    scope_id: Mapped[UUID] = mapped_column(primary_key=True)
    operation_id: Mapped[UUID] = mapped_column(primary_key=True)
    record_id: Mapped[UUID]


class AuditDetail(Base):
    __tablename__ = "audit_details"

    detail_id: Mapped[UUID] = mapped_column(ForeignKey("audit_logs.id", ondelete="CASCADE"), primary_key=True)
    event_id: Mapped[UUID] = mapped_column(ForeignKey("audit_logs.id", ondelete="CASCADE"), index=True)
