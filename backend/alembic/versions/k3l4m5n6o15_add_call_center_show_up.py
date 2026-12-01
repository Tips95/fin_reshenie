"""явка колл-центра и признак «привела в офис»

Revision ID: k3l4m5n6o15
Revises: z7r8s9t0u14
Create Date: 2026-11-30

Подтверждение визита, неявка и кто довёл клиента до двери.
Признак копируется на клиента и на гражданское дело.
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "k3l4m5n6o15"
down_revision: Union[str, None] = "z7r8s9t0u14"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("client_questionnaires") as batch_op:
        batch_op.add_column(sa.Column("appointment_confirmed_at", sa.DateTime(timezone=True), nullable=True))
        batch_op.add_column(sa.Column("showed_at", sa.DateTime(timezone=True), nullable=True))
        batch_op.add_column(
            sa.Column("no_show_count", sa.Integer(), nullable=False, server_default="0")
        )
        batch_op.add_column(sa.Column("followup_by_id", sa.Uuid(), nullable=True))
        batch_op.add_column(sa.Column("brought_by_id", sa.Uuid(), nullable=True))
        batch_op.create_index("ix_client_questionnaires_brought_by_id", ["brought_by_id"])
    with op.batch_alter_table("clients") as batch_op:
        batch_op.add_column(sa.Column("brought_by_id", sa.Uuid(), nullable=True))
        batch_op.create_index("ix_clients_brought_by_id", ["brought_by_id"])
    with op.batch_alter_table("civil_cases") as batch_op:
        batch_op.add_column(sa.Column("brought_by_id", sa.Uuid(), nullable=True))
        batch_op.create_index("ix_civil_cases_brought_by_id", ["brought_by_id"])


def downgrade() -> None:
    with op.batch_alter_table("civil_cases") as batch_op:
        batch_op.drop_index("ix_civil_cases_brought_by_id")
        batch_op.drop_column("brought_by_id")
    with op.batch_alter_table("clients") as batch_op:
        batch_op.drop_index("ix_clients_brought_by_id")
        batch_op.drop_column("brought_by_id")
    with op.batch_alter_table("client_questionnaires") as batch_op:
        batch_op.drop_index("ix_client_questionnaires_brought_by_id")
        batch_op.drop_column("brought_by_id")
        batch_op.drop_column("followup_by_id")
        batch_op.drop_column("no_show_count")
        batch_op.drop_column("showed_at")
        batch_op.drop_column("appointment_confirmed_at")
