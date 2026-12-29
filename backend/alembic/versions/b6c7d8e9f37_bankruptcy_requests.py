"""Missing document requests for bankruptcy cases and team acknowledgement."""
import sqlalchemy as sa
from alembic import op

revision = "b6c7d8e9f37"
down_revision = "a5b6c7d8e36"
branch_labels = None
depends_on = None


def upgrade():
    if sa.inspect(op.get_bind()).has_table("bankruptcy_requests"):
        return  # Local SQLite may already have been bootstrapped.
    op.create_table(
        "bankruptcy_requests",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("client_id", sa.Uuid(), sa.ForeignKey("clients.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("author_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("comment", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("accepted_by_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="RESTRICT")),
        sa.Column("accepted_at", sa.DateTime(timezone=True)),
    )
    op.create_index("ix_bankruptcy_requests_client", "bankruptcy_requests", ["client_id", "created_at"])
    op.create_index("ix_bankruptcy_requests_pending", "bankruptcy_requests", ["accepted_at", "created_at"])


def downgrade():
    op.drop_table("bankruptcy_requests")
