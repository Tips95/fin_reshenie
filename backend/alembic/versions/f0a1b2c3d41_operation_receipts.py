"""Only additive tables. No data backfill or changes to payment rows."""
import sqlalchemy as sa
from alembic import op

revision = "f0a1b2c3d41"
down_revision = "e9f0a1b2c40"
branch_labels = None
depends_on = None


def upgrade():
    schema = sa.inspect(op.get_bind())
    if not schema.has_table("operation_receipts"):
        op.create_table(
            "operation_receipts",
            sa.Column("organization_id", sa.Uuid(), sa.ForeignKey("organizations.id"), primary_key=True),
            sa.Column("kind", sa.String(32), primary_key=True),
            sa.Column("scope_id", sa.Uuid(), primary_key=True),
            sa.Column("operation_id", sa.Uuid(), primary_key=True),
            sa.Column("record_id", sa.Uuid(), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        )
    if not schema.has_table("audit_details"):
        op.create_table(
            "audit_details",
            sa.Column("detail_id", sa.Uuid(), sa.ForeignKey("audit_logs.id", ondelete="CASCADE"), primary_key=True),
            sa.Column("event_id", sa.Uuid(), sa.ForeignKey("audit_logs.id", ondelete="CASCADE"), nullable=False),
        )
        op.create_index("ix_audit_details_event_id", "audit_details", ["event_id"])


def downgrade():
    # Keep cancellation keys even if an older application is rolled back.
    pass
