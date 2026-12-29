"""Track new recognition notices only. Existing cases should not trigger a broadcast."""
import sqlalchemy as sa
from alembic import op

revision = "c7d8e9f0a38"
down_revision = "b6c7d8e9f37"
branch_labels = None
depends_on = None


def upgrade():
    if sa.inspect(op.get_bind()).has_table("bankruptcy_recognitions"):
        return
    op.create_table(
        "bankruptcy_recognitions",
        sa.Column("client_id", sa.Uuid(), sa.ForeignKey("clients.id", ondelete="RESTRICT"), primary_key=True),
        sa.Column("actor_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("notified_manager_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="RESTRICT")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade():
    op.drop_table("bankruptcy_recognitions")
