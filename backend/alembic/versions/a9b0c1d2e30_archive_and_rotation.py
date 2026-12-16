"""Архив карточек и часы раздачи. Существующие записи не меняются."""

import sqlalchemy as sa
from alembic import op

revision = "a9b0c1d2e30"
down_revision = "z8a9b0c1d29"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("clients", sa.Column("archived_at", sa.DateTime(timezone=True), nullable=True))
    op.create_index("ix_clients_archived_at", "clients", ["archived_at"])
    op.add_column("users", sa.Column("lead_schedule", sa.JSON(), nullable=True))
    for table in ("civil_case_payments", "document_collections"):
        op.add_column(table, sa.Column("payment_method", sa.String(16), nullable=False, server_default="unknown"))
    op.add_column("civil_case_payments", sa.Column("operation_id", sa.Uuid(), nullable=True))
    op.create_index("uq_civil_case_payment_operation", "civil_case_payments", ["civil_case_id", "operation_id"], unique=True)


def downgrade() -> None:
    op.drop_index("uq_civil_case_payment_operation", table_name="civil_case_payments")
    op.drop_column("civil_case_payments", "operation_id")
    for table in ("civil_case_payments", "document_collections"):
        op.drop_column(table, "payment_method")
    op.drop_column("users", "lead_schedule")
    op.drop_index("ix_clients_archived_at", table_name="clients")
    op.drop_column("clients", "archived_at")
