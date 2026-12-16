"""Idempotent payments, refund sources and per-month allocations."""

import logging

import sqlalchemy as sa
from alembic import context, op

revision = "t2u3v4w5x23"
down_revision = "s1t2u3v4w22"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("payments") as batch:
        batch.add_column(sa.Column("operation_id", sa.Uuid(), nullable=True))
        batch.add_column(sa.Column("operation_hash", sa.String(64), nullable=True))
        batch.add_column(sa.Column("refund_of_payment_id", sa.Uuid(), nullable=True))
        batch.add_column(sa.Column("payment_method", sa.String(16), nullable=False, server_default="unknown"))
        batch.create_foreign_key(
            "fk_payments_refund_of", "payments", ["refund_of_payment_id"], ["id"], ondelete="RESTRICT",
        )
        batch.create_check_constraint(
            "ck_payments_method", "payment_method IN ('unknown', 'cash', 'transfer', 'bank')",
        )
        batch.create_index("ix_payments_operation_id", ["operation_id"], unique=True)
        batch.create_index("ix_payments_refund_of_payment_id", ["refund_of_payment_id"])

    op.create_table(
        "payment_allocations",
        sa.Column("payment_id", sa.Uuid(), sa.ForeignKey("payments.id", ondelete="RESTRICT"), primary_key=True),
        sa.Column("payment_schedule_id", sa.Uuid(), sa.ForeignKey("payment_schedule.id", ondelete="RESTRICT"), primary_key=True),
        sa.Column("amount", sa.Numeric(12, 2), nullable=False),
        sa.CheckConstraint("amount > 0", name="ck_payment_allocation_positive"),
    )
    op.create_index("ix_payment_allocations_payment_schedule_id", "payment_allocations", ["payment_schedule_id"])

    # Grandfather only surplus historical IDs. The newest existing row still
    # occupies the unique slot; no amount, status or history is rewritten.
    plans = sa.table(
        "installment_plans", sa.column("id", sa.Uuid()), sa.column("client_id"), sa.column("created_at"),
    )
    predicate = None
    if not context.is_offline_mode():
        numbered = sa.select(
            plans.c.id,
            sa.func.row_number().over(
                partition_by=plans.c.client_id, order_by=(plans.c.created_at.desc(), plans.c.id.desc()),
            ).label("position"),
        ).subquery()
        surplus = op.get_bind().scalars(sa.select(numbered.c.id).where(numbered.c.position > 1)).all()
        if surplus:
            logging.getLogger("alembic.runtime.migration").warning(
                "Нужна ручная сверка дублирующихся графиков: %s", ", ".join(map(str, surplus)),
            )
            predicate = plans.c.id.not_in(surplus)
    op.create_index(
        "uq_installment_plans_client", "installment_plans", ["client_id"], unique=True,
        sqlite_where=predicate, postgresql_where=predicate,
    )


def downgrade() -> None:
    op.drop_index("uq_installment_plans_client", table_name="installment_plans")
    op.drop_table("payment_allocations")
    with op.batch_alter_table("payments") as batch:
        batch.drop_index("ix_payments_operation_id")
        batch.drop_index("ix_payments_refund_of_payment_id")
        batch.drop_constraint("fk_payments_refund_of", type_="foreignkey")
        batch.drop_constraint("ck_payments_method", type_="check")
        for name in ("operation_id", "operation_hash", "refund_of_payment_id", "payment_method"):
            batch.drop_column(name)
