"""раздача лидов колл-центра менеджерам

Revision ID: o7p8q9r0s18
Revises: m4n5o6p7q16
Create Date: 2026-12-14
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "o7p8q9r0s18"
down_revision: Union[str, None] = "m4n5o6p7q16"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("users") as batch_op:
        batch_op.add_column(
            sa.Column(
                "in_lead_rotation",
                sa.Boolean(),
                nullable=False,
                server_default=sa.true(),
            )
        )
    with op.batch_alter_table("client_questionnaires") as batch_op:
        batch_op.add_column(
            sa.Column(
                "pool_intake",
                sa.Boolean(),
                nullable=False,
                server_default=sa.false(),
            )
        )


def downgrade() -> None:
    with op.batch_alter_table("client_questionnaires") as batch_op:
        batch_op.drop_column("pool_intake")
    with op.batch_alter_table("users") as batch_op:
        batch_op.drop_column("in_lead_rotation")
