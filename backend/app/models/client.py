import uuid
from datetime import date, datetime
from decimal import Decimal

from sqlalchemy import Boolean, Date, DateTime, Enum, ForeignKey, Numeric, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.base import Base, TimestampMixin, UUIDPrimaryKeyMixin
from app.models.enums import ClientStatus, EngagementStage, ProcedureStage

MANAGER_FIRST_PAYMENT_COMMISSION = Decimal("10000.00")
# Учёт менеджерских 10 000 ₽ только с октября 2026 и для новых договоров дальше
MANAGER_FIRST_COMMISSION_SINCE = date(2026, 10, 1)
# Клиент от удалённого менеджера: 5 000 ₽ ему и 5 000 ₽ офисному менеджеру,
# обе выплаты — после первого платежа по договору.
AGENT_COMMISSION = Decimal("5000.00")
MANAGER_COMMISSION_FOR_AGENT_CLIENT = Decimal("5000.00")
CALL_CENTER_RATES_FROM = date(2026, 12, 16)
LEGACY_CALL_CENTER_FEE = Decimal("3000.00")
CALL_CENTER_POOL_CLIENT_FEE = Decimal("500.00")
CALL_CENTER_POOL_CONTRACT_FEE = Decimal("1000.00")
MANAGER_COMMISSION_FOR_CALL_CENTER_CLIENT = MANAGER_FIRST_PAYMENT_COMMISSION - CALL_CENTER_POOL_CONTRACT_FEE
CIVIL_CALL_CENTER_SHARE = Decimal("0.05")


def call_center_contract_fee(contract_date: date) -> Decimal:
    return CALL_CENTER_POOL_CONTRACT_FEE if contract_date >= CALL_CENTER_RATES_FROM else LEGACY_CALL_CENTER_FEE


class Client(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "clients"

    organization_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("organizations.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    assigned_manager_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    full_name: Mapped[str] = mapped_column(String(255), nullable=False)
    phone: Mapped[str] = mapped_column(String(32), nullable=False)
    contract_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    debt_amount: Mapped[Decimal] = mapped_column(Numeric(12, 2), nullable=False, default=Decimal("0.00"))
    engagement_stage: Mapped[EngagementStage] = mapped_column(
        Enum(
            EngagementStage,
            name="engagement_stage",
            native_enum=False,
            values_callable=lambda enum: [item.value for item in enum],
        ),
        nullable=False,
        default=EngagementStage.DOCUMENT_COLLECTION,
        index=True,
    )
    status: Mapped[ClientStatus] = mapped_column(
        Enum(ClientStatus, name="client_status", native_enum=False),
        nullable=False,
        default=ClientStatus.ACTIVE,
        index=True,
    )
    procedure_stage: Mapped[ProcedureStage] = mapped_column(
        Enum(
            ProcedureStage,
            name="procedure_stage",
            native_enum=False,
            values_callable=lambda enum: [item.value for item in enum],
        ),
        nullable=False,
        default=ProcedureStage.CONTRACT_SIGNED,
        index=True,
    )
    is_deleted: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False, index=True)
    # Архив убирает карточку из работы, но не исключает её операции из отчётности.
    archived_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    manager_first_commission_collected: Mapped[bool] = mapped_column(
        Boolean,
        default=False,
        nullable=False,
    )
    manager_first_commission_collected_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    manager_first_commission_collected_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    source_agent_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    # Колл-центр довела до явки. Пусто — менеджеру полные 10 000 ₽.
    brought_by_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    agent_commission_collected: Mapped[bool] = mapped_column(
        Boolean,
        default=False,
        nullable=False,
    )
    agent_commission_collected_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    agent_commission_collected_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    folder_status: Mapped[str | None] = mapped_column(String(16), nullable=True)
    folder_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    folder_check_on: Mapped[date | None] = mapped_column(Date, nullable=True)
    folder_updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    folder_author: Mapped[str | None] = mapped_column(String(255), nullable=True)

    contact_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    contact_note_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    contact_note_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )

    organization: Mapped["Organization"] = relationship(back_populates="clients")
    assigned_manager: Mapped["User | None"] = relationship(
        back_populates="assigned_clients",
        foreign_keys=[assigned_manager_id],
    )
    manager_first_commission_collector: Mapped["User | None"] = relationship(
        foreign_keys=[manager_first_commission_collected_by],
    )
    contact_note_author: Mapped["User | None"] = relationship(
        foreign_keys=[contact_note_by],
    )
    source_agent: Mapped["User | None"] = relationship(foreign_keys=[source_agent_id])
    document_collection: Mapped["DocumentCollection | None"] = relationship(
        back_populates="client",
        uselist=False,
    )
    installment_plans: Mapped[list["InstallmentPlan"]] = relationship(back_populates="client")
    payments: Mapped[list["Payment"]] = relationship(back_populates="client")
    court_deposit_tracking: Mapped[list["CourtDepositTracking"]] = relationship(
        back_populates="client"
    )
    mandatory_payments: Mapped[list["ClientMandatoryPayment"]] = relationship(
        back_populates="client"
    )
    manager_tasks: Mapped[list["ManagerTask"]] = relationship(back_populates="client")
    questionnaires: Mapped[list["ClientQuestionnaire"]] = relationship(back_populates="client")
