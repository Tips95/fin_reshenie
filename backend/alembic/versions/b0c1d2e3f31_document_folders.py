"""Track document handoff independently of contract and payment status."""
from alembic import op
import sqlalchemy as sa

revision = "b0c1d2e3f31"
down_revision = "a9b0c1d2e30"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("clients", sa.Column("folder_status", sa.String(16), nullable=True))
    op.add_column("clients", sa.Column("folder_note", sa.Text(), nullable=True))
    op.add_column("clients", sa.Column("folder_check_on", sa.Date(), nullable=True))
    op.add_column("clients", sa.Column("folder_updated_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("clients", sa.Column("folder_author", sa.String(255), nullable=True))


def downgrade():
    for field in ("folder_author", "folder_updated_at", "folder_check_on", "folder_note", "folder_status"):
        op.drop_column("clients", field)
