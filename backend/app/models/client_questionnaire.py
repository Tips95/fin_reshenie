import uuid
from datetime import date, datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    Date,
    DateTime,
    Enum,
    ForeignKey,
    Integer,
    Numeric,
    String,
    Text,
    false,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.base import Base, CreatedAtMixin, TimestampMixin, UUIDPrimaryKeyMixin
from app.models.enums import LeadCallOutcome, LeadStatus


class ClientQuestionnaire(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "client_questionnaires"

    organization_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("organizations.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    client_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("clients.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    assigned_manager_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    # Кто привёл лида; переходит в клиента и определяет агентскую выплату.
    source_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    pd_consent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    lead_status: Mapped[LeadStatus] = mapped_column(
        Enum(
            LeadStatus,
            name="lead_status",
            native_enum=False,
            values_callable=lambda enum: [item.value for item in enum],
        ),
        nullable=False,
        default=LeadStatus.NEW,
        server_default="new",
        index=True,
    )
    unqualified_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    unqualified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    unqualified_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    converted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    converted_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    next_call_at: Mapped[date | None] = mapped_column(Date, nullable=True, index=True)
    last_call_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    call_attempts: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    # Клиент обещал подойти — напоминание менеджеру, отдельно от next_call_at.
    appointment_at: Mapped[date | None] = mapped_column(Date, nullable=True, index=True)
    appointment_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Подтверждение явки накануне или утром. Без него менеджер о визите не узнаёт.
    appointment_confirmed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    showed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 0 — ещё не срывал визит. 1 — уже была одна перезапись, вторая неявка закрывает лид.
    no_show_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )
    # Кто подтвердил или перезаписал. В момент явки копируется в brought_by_id.
    followup_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    brought_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    # Менеджер передал лид на дожим. Колл-центр видит его отдельной очередью.
    followup_requested_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    # Короткий лид колл-центра: телефон, имя и заметка, сразу в раздачу менеджерам.
    pool_intake: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    # Когда текущий менеджер получил лид. С этого момента 20 минут на принятие.
    pool_assigned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    pool_accepted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    pool_pass_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )
    full_name: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    service_cost: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    phone: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    registration_region: Mapped[str | None] = mapped_column(String(255), nullable=True)
    fake_income_documents: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    bank_accounts: Mapped[str | None] = mapped_column(Text, nullable=True)
    has_guarantee_or_collateral: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    is_married: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    divorce_info: Mapped[str | None] = mapped_column(String(255), nullable=True)
    dependents: Mapped[str | None] = mapped_column(String(255), nullable=True)
    income_debtor: Mapped[str | None] = mapped_column(String(255), nullable=True)
    income_spouse: Mapped[str | None] = mapped_column(String(255), nullable=True)
    income_destination: Mapped[str | None] = mapped_column(Text, nullable=True)
    has_property_encumbrance: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    property_encumbrance_details: Mapped[str | None] = mapped_column(Text, nullable=True)
    has_recent_property_deals: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    recent_property_deals_details: Mapped[str | None] = mapped_column(Text, nullable=True)
    property_debtor: Mapped[str | None] = mapped_column(Text, nullable=True)
    property_spouse: Mapped[str | None] = mapped_column(Text, nullable=True)
    has_weapon: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    weapon_details: Mapped[str | None] = mapped_column(Text, nullable=True)
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    filled_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    # auto — график по прайсу; manual — installment_schedule из анкеты.
    installment_mode: Mapped[str] = mapped_column(
        String(16),
        nullable=False,
        default="auto",
        server_default="auto",
    )
    installment_schedule: Mapped[list[dict[str, Any]]] = mapped_column(
        JSON,
        nullable=False,
        default=list,
    )
    debts: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    assets: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)
    documents: Mapped[list[dict[str, Any]]] = mapped_column(JSON, nullable=False, default=list)

    organization: Mapped["Organization"] = relationship()
    client: Mapped["Client | None"] = relationship(back_populates="questionnaires")
    created_by: Mapped["User | None"] = relationship(foreign_keys=[created_by_id])
    assigned_manager: Mapped["User | None"] = relationship(foreign_keys=[assigned_manager_id])
    source_agent: Mapped["User | None"] = relationship(foreign_keys=[source_agent_id])
    calls: Mapped[list["QuestionnaireCall"]] = relationship(
        back_populates="questionnaire",
        cascade="all, delete-orphan",
        order_by="QuestionnaireCall.created_at.desc()",
    )
    comments: Mapped[list["QuestionnaireComment"]] = relationship(
        back_populates="questionnaire",
        cascade="all, delete-orphan",
        order_by="QuestionnaireComment.created_at.asc()",
    )


class QuestionnaireCall(Base, UUIDPrimaryKeyMixin, CreatedAtMixin):
    """Одна попытка дозвона: из них складывается дневная статистика менеджера."""

    __tablename__ = "questionnaire_calls"

    organization_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("organizations.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    questionnaire_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("client_questionnaires.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    outcome: Mapped[LeadCallOutcome] = mapped_column(
        Enum(
            LeadCallOutcome,
            name="lead_call_outcome",
            native_enum=False,
            values_callable=lambda enum: [item.value for item in enum],
        ),
        nullable=False,
    )
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)

    questionnaire: Mapped["ClientQuestionnaire"] = relationship(back_populates="calls")
    created_by: Mapped["User | None"] = relationship()


class QuestionnaireComment(Base, UUIDPrimaryKeyMixin, CreatedAtMixin):
    """Переписка по лиду между удалённым менеджером, куратором и офисом.
    Отдельно от звонков, чтобы не попадать в статистику дозвонов."""

    __tablename__ = "questionnaire_comments"

    organization_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("organizations.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    questionnaire_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("client_questionnaires.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    author_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    body: Mapped[str] = mapped_column(Text, nullable=False)

    questionnaire: Mapped["ClientQuestionnaire"] = relationship(back_populates="comments")
    author: Mapped["User | None"] = relationship()


class PoolLeadAssignment(Base, UUIDPrimaryKeyMixin, CreatedAtMixin):
    """Каждая передача лида менеджеру: когда получил, когда принял, когда отпустил."""

    __tablename__ = "pool_lead_assignments"

    organization_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("organizations.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    questionnaire_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("client_questionnaires.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    manager_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    assigned_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    accepted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    released_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    release_reason: Mapped[str | None] = mapped_column(String(32), nullable=True)
