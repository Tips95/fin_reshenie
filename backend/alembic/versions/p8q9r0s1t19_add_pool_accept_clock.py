"""срок принятия лида из раздачи

Revision ID: p8q9r0s1t19
Revises: o7p8q9r0s18
Create Date: 2026-12-15
"""

from datetime import datetime, timezone
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "p8q9r0s1t19"
down_revision: Union[str, None] = "o7p8q9r0s18"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("client_questionnaires") as batch_op:
        batch_op.add_column(sa.Column("pool_assigned_at", sa.DateTime(timezone=True), nullable=True))
        batch_op.add_column(sa.Column("pool_accepted_at", sa.DateTime(timezone=True), nullable=True))
        batch_op.add_column(
            sa.Column("pool_pass_count", sa.Integer(), nullable=False, server_default="0")
        )
    op.execute(
        sa.text(
            "UPDATE client_questionnaires SET pool_assigned_at = :now "
            "WHERE pool_intake AND pool_assigned_at IS NULL"
        ).bindparams(now=datetime.now(timezone.utc))
    )


def downgrade() -> None:
    with op.batch_alter_table("client_questionnaires") as batch_op:
        batch_op.drop_column("pool_pass_count")
        batch_op.drop_column("pool_accepted_at")
        batch_op.drop_column("pool_assigned_at")
