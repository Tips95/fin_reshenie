import uuid
from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Integer, String, Text, TypeDecorator, false, true
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.base import Base, CreatedAtMixin, UUIDPrimaryKeyMixin
from app.models.enums import UserRole, parse_user_role


class UserRoleType(TypeDecorator):
    """Пишем role.value, читаем и `owner`, и старое `OWNER`."""

    impl = String(32)
    cache_ok = True

    def process_bind_param(self, value, dialect):
        if value is None:
            return None
        return parse_user_role(value).value

    def process_result_value(self, value, dialect):
        if value is None:
            return None
        return parse_user_role(value)


class User(Base, UUIDPrimaryKeyMixin, CreatedAtMixin):
    __tablename__ = "users"

    organization_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("organizations.id", ondelete="RESTRICT"),
        nullable=False,
        index=True,
    )
    full_name: Mapped[str] = mapped_column(String(255), nullable=False)
    phone: Mapped[str | None] = mapped_column(String(32), nullable=True)
    email: Mapped[str | None] = mapped_column(String(255), nullable=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    reset_digest: Mapped[str | None] = mapped_column(String(64), unique=True, index=True)
    reset_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    session_nonce: Mapped[str | None] = mapped_column(String(32))

    def revoke_sessions(self) -> None:
        self.session_nonce = uuid.uuid4().hex
        self.reset_digest = None
        self.reset_expires_at = None

    role: Mapped[UserRole] = mapped_column(UserRoleType(), nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    telegram: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # Куратор удалённых менеджеров: получает новых агентов и видит кабинеты всех.
    is_agent_curator: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    # Участвует в круговой раздаче новых лидов колл-центра. Выключает руководитель.
    in_lead_rotation: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default=true(), nullable=False
    )
    lead_schedule: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    # Поля удалённого менеджера (role=agent); у штатных сотрудников пустые.
    curator_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    inn: Mapped[str | None] = mapped_column(String(12), nullable=True)
    terms_accepted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    terms_version: Mapped[str | None] = mapped_column(String(20), nullable=True)
    # Заметка куратора об удалённом менеджере — видна только офису.
    agent_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Последнее место агента в рейтинге месяца — чтобы сообщать «вы поднялись» / «вас обогнали».
    rank_month: Mapped[str | None] = mapped_column(String(7), nullable=True)
    rank_place: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Удалённый сотрудник скрыт из списков и не может войти; запись остаётся ради истории
    # (платежи, журнал, клиенты ссылаются на него).
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # Ссылка-приглашение куратора в его группу WhatsApp — видят подопечные удалённые менеджеры.
    whatsapp_group_url: Mapped[str | None] = mapped_column(String(255), nullable=True)

    organization: Mapped["Organization"] = relationship(back_populates="users")
    curator: Mapped["User | None"] = relationship(remote_side="User.id", foreign_keys=[curator_id])
    assigned_clients: Mapped[list["Client"]] = relationship(
        back_populates="assigned_manager",
        foreign_keys="Client.assigned_manager_id",
    )
    payments_created: Mapped[list["Payment"]] = relationship(back_populates="created_by_user")
    audit_logs: Mapped[list["AuditLog"]] = relationship(back_populates="changed_by_user")
    assigned_tasks: Mapped[list["ManagerTask"]] = relationship(
        foreign_keys="ManagerTask.assigned_manager_id",
        back_populates="assigned_manager",
    )
