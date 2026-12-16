from uuid import UUID, uuid4

from sqlalchemy import JSON, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class ClientContractNumber(Base):
    """One optional number per card. No row means no number."""

    __tablename__ = "client_contract_numbers"

    client_id: Mapped[UUID] = mapped_column(
        ForeignKey("clients.id", ondelete="CASCADE"), primary_key=True
    )
    number: Mapped[str] = mapped_column(String(64))


class WorkspaceDraft(Base, TimestampMixin):
    __tablename__ = "workspace_drafts"

    user_id: Mapped[UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    organization_id: Mapped[UUID] = mapped_column(
        ForeignKey("organizations.id", ondelete="CASCADE"), primary_key=True
    )
    form_key: Mapped[str] = mapped_column(String(64), primary_key=True)
    data: Mapped[dict] = mapped_column(JSON)
    version: Mapped[UUID] = mapped_column()

    # Never silently overwrite (or delete) a newer draft from another tab.
    __mapper_args__ = {"version_id_col": version, "version_id_generator": lambda _: uuid4()}
