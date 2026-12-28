from uuid import UUID

from sqlalchemy import JSON, ForeignKey
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class LeadDistribution(Base):
    """Строка существует, только когда руководитель включил проценты."""

    __tablename__ = "lead_distributions"

    organization_id: Mapped[UUID] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), primary_key=True)
    shares: Mapped[dict[str, int]] = mapped_column(JSON)
    scores: Mapped[dict[str, int]] = mapped_column(JSON, default=dict)
    retry_scores: Mapped[dict[str, int]] = mapped_column(JSON, default=dict)
