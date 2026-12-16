"""Track promised amounts and distinguish automatic task closures."""

import sqlalchemy as sa
from alembic import op

revision = "w5x6y7z8a26"
down_revision = "v4w5x6y7z25"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("payment_schedule", sa.Column("promised_amount", sa.Numeric(12, 2)))
    op.add_column("payment_schedule", sa.Column("promise_paid_baseline", sa.Numeric(12, 2)))
    op.add_column("collection_events", sa.Column("promised_amount", sa.Numeric(12, 2)))
    op.add_column("manager_tasks", sa.Column("auto_closed", sa.Boolean()))


def downgrade() -> None:
    op.drop_column("manager_tasks", "auto_closed")
    op.drop_column("collection_events", "promised_amount")
    op.drop_column("payment_schedule", "promise_paid_baseline")
    op.drop_column("payment_schedule", "promised_amount")
