"""Effective-dated links from salary expense items to employees."""
from alembic import op
import sqlalchemy as sa

revision = "e9f0a1b2c40"
down_revision = "d8e9f0a1b39"
branch_labels = None
depends_on = None


def upgrade():
    if sa.inspect(op.get_bind()).has_table("salary_assignments"):
        return
    op.create_table(
        "salary_assignments",
        sa.Column("expense_id", sa.Uuid(), sa.ForeignKey("operating_expenses.id", ondelete="RESTRICT"), primary_key=True),
        sa.Column("effective_month", sa.Date(), primary_key=True),
        sa.Column("employee_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="RESTRICT")),
        sa.Column("updated_by", sa.Uuid(), sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade():
    op.drop_table("salary_assignments")
