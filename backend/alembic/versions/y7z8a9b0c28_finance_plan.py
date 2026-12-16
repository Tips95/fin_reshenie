"""Owner payroll adjustments and immutable collection forecasts."""

import sqlalchemy as sa
from alembic import op

revision = "y7z8a9b0c28"
down_revision = "x6y7z8a9b27"
branch_labels = None
depends_on = None


def _base():
    return (
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("organization_id", sa.Uuid(), sa.ForeignKey("organizations.id"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )


def _monthly():
    return (
        *_base(),
        sa.Column("period_month", sa.Date(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_by", sa.Uuid(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("amount", sa.Numeric(14, 2), nullable=False),
    )


def upgrade() -> None:
    op.create_table(
        "payroll_entries",
        *_monthly(),
        sa.Column("employee_id", sa.Uuid(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("entry_key", sa.String(80), nullable=False),
        sa.Column("label", sa.String(120), nullable=False),
        sa.Column("paid_at", sa.DateTime(timezone=True)),
        sa.Column("cancelled_at", sa.DateTime(timezone=True)),
        sa.UniqueConstraint("organization_id", "period_month", "employee_id", "entry_key",
                            name="uq_payroll_entry"),
        sa.CheckConstraint("amount > 0", name="ck_payroll_amount"),
    )
    op.create_table(
        "payroll_coverage",
        *_monthly(),
        sa.UniqueConstraint("organization_id", "period_month", name="uq_payroll_coverage"),
        sa.CheckConstraint("amount >= 0", name="ck_payroll_coverage"),
    )
    op.create_table(
        "finance_snapshots",
        *_base(),
        sa.Column("created_by", sa.Uuid(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("as_of", sa.Date(), nullable=False),
        sa.Column("horizon", sa.String(8), nullable=False),
        sa.Column("target", sa.Date(), nullable=False),
        sa.Column("baseline", sa.Numeric(18, 2), nullable=False),
        sa.Column("minimum", sa.Numeric(18, 2), nullable=False),
        sa.Column("promised", sa.Numeric(18, 2), nullable=False),
        sa.Column("expected", sa.Numeric(18, 2)),
        sa.Column("ceiling", sa.Numeric(18, 2), nullable=False),
        sa.UniqueConstraint("organization_id", "as_of", "horizon", name="uq_finance_snapshot"),
    )


def downgrade() -> None:
    op.drop_table("finance_snapshots")
    op.drop_table("payroll_coverage")
    op.drop_table("payroll_entries")
