"""ежедневная сверка кассы

Revision ID: r0s1t2u3v21
Revises: q9r0s1t2u20
Create Date: 2026-12-15
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "r0s1t2u3v21"
down_revision: Union[str, None] = "q9r0s1t2u20"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "cash_day_checks",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("organization_id", sa.Uuid(), nullable=False),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("counted_amount", sa.Numeric(12, 2), nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("updated_by", sa.Uuid(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["organization_id"], ["organizations.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["updated_by"], ["users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("organization_id", "day", name="uq_cash_day_checks_org_day"),
    )
    op.create_index("ix_cash_day_checks_organization_id", "cash_day_checks", ["organization_id"])
    op.create_index("ix_cash_day_checks_day", "cash_day_checks", ["day"])


def downgrade() -> None:
    op.drop_index("ix_cash_day_checks_day", table_name="cash_day_checks")
    op.drop_index("ix_cash_day_checks_organization_id", table_name="cash_day_checks")
    op.drop_table("cash_day_checks")
