from datetime import datetime
from uuid import UUID

from sqlalchemy import DateTime, ForeignKey, Index, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, CreatedAtMixin, UUIDPrimaryKeyMixin


class BankruptcyRecognition(Base, CreatedAtMixin):
    """Only new recognitions create a notice. Older cases derive their stage without one."""

    __tablename__ = "bankruptcy_recognitions"
    __table_args__ = (
        Index("ix_recognition_manager_contact", "notified_manager_id", "client_notified_at"),
        Index("ux_recognition_contact_id", "contact_id", unique=True),
    )

    client_id: Mapped[UUID] = mapped_column(ForeignKey("clients.id", ondelete="RESTRICT"), primary_key=True)
    actor_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    notified_manager_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    # Rotate on reassignment so an old tab cannot confirm a replacement task.
    contact_id: Mapped[UUID | None] = mapped_column()
    client_notified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    client_notified_by_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))


class BankruptcyRequest(Base, UUIDPrimaryKeyMixin, CreatedAtMixin):
    """Один комментарий и одно подтверждение на весь отдел сбора документов."""

    __tablename__ = "bankruptcy_requests"
    __table_args__ = (
        Index("ix_bankruptcy_requests_client", "client_id", "created_at"),
        Index("ix_bankruptcy_requests_pending", "accepted_at", "created_at"),
    )

    client_id: Mapped[UUID] = mapped_column(ForeignKey("clients.id", ondelete="RESTRICT"))
    author_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    comment: Mapped[str] = mapped_column(Text)
    accepted_by_id: Mapped[UUID | None] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    accepted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
