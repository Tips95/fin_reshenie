"""Очередь Web Push по устройствам и журнал попыток."""

import sqlalchemy as sa
from alembic import op

revision = "x6y7z8a9b27"
down_revision = "w5x6y7z8a26"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("push_subscriptions", sa.Column("device", sa.String(40)))
    op.add_column("push_subscriptions", sa.Column("vapid_key", sa.Text()))
    op.add_column("push_subscriptions", sa.Column("disabled_at", sa.DateTime(timezone=True)))
    op.create_table(
        "push_deliveries",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("subscription_id", sa.Uuid(), nullable=False),
        sa.Column("questionnaire_id", sa.Uuid()),
        sa.Column("assigned_at", sa.DateTime(timezone=True)),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("next_attempt_at", sa.DateTime(timezone=True)),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("state", sa.String(16), nullable=False),
        sa.Column("accepted_at", sa.DateTime(timezone=True)),
        sa.Column("opened_at", sa.DateTime(timezone=True)),
        sa.Column("errors", sa.JSON(), nullable=False),
    )
    op.create_index("ix_push_due", "push_deliveries", ["next_attempt_at"])
    op.create_index("ix_push_history", "push_deliveries", ["user_id", "subscription_id", "created_at"])


def downgrade() -> None:
    op.drop_table("push_deliveries")
    with op.batch_alter_table("push_subscriptions") as batch:
        batch.drop_column("disabled_at")
        batch.drop_column("vapid_key")
        batch.drop_column("device")
