"""One-time manager recovery and session revocation."""
from alembic import op
import sqlalchemy as sa

revision = "c1d2e3f4a32"
down_revision = "b0c1d2e3f31"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("users", sa.Column("reset_digest", sa.String(64), nullable=True))
    op.add_column("users", sa.Column("reset_expires_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("users", sa.Column("session_nonce", sa.String(32), nullable=True))
    op.create_index("ix_users_reset_digest", "users", ["reset_digest"], unique=True)


def downgrade():
    op.drop_index("ix_users_reset_digest", table_name="users")
    for field in ("session_nonce", "reset_expires_at", "reset_digest"):
        op.drop_column("users", field)
