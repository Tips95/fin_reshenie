"""история принятия лидов менеджерами

Revision ID: q9r0s1t2u20
Revises: p8q9r0s1t19
Create Date: 2026-12-15
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "q9r0s1t2u20"
down_revision: Union[str, None] = "p8q9r0s1t19"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "pool_lead_assignments",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("organization_id", sa.Uuid(), nullable=False),
        sa.Column("questionnaire_id", sa.Uuid(), nullable=False),
        sa.Column("manager_id", sa.Uuid(), nullable=False),
        sa.Column("assigned_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("accepted_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("released_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("release_reason", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["organization_id"], ["organizations.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["questionnaire_id"], ["client_questionnaires.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["manager_id"], ["users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_pool_lead_assignments_organization_id",
        "pool_lead_assignments",
        ["organization_id"],
    )
    op.create_index(
        "ix_pool_lead_assignments_questionnaire_id",
        "pool_lead_assignments",
        ["questionnaire_id"],
    )
    op.create_index(
        "ix_pool_lead_assignments_manager_id",
        "pool_lead_assignments",
        ["manager_id"],
    )


def downgrade() -> None:
    op.drop_index("ix_pool_lead_assignments_manager_id", table_name="pool_lead_assignments")
    op.drop_index("ix_pool_lead_assignments_questionnaire_id", table_name="pool_lead_assignments")
    op.drop_index("ix_pool_lead_assignments_organization_id", table_name="pool_lead_assignments")
    op.drop_table("pool_lead_assignments")
