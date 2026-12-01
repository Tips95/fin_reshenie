"""передача лида на дожим колл-центру

Revision ID: m4n5o6p7q16
Revises: k3l4m5n6o15
Create Date: 2026-11-30
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "m4n5o6p7q16"
down_revision: Union[str, None] = "k3l4m5n6o15"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("client_questionnaires") as batch_op:
        batch_op.add_column(
            sa.Column("followup_requested_at", sa.DateTime(timezone=True), nullable=True)
        )


def downgrade() -> None:
    with op.batch_alter_table("client_questionnaires") as batch_op:
        batch_op.drop_column("followup_requested_at")
