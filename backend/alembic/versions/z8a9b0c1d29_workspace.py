"""Optional contract numbers and private form drafts."""

import sqlalchemy as sa
from alembic import op

revision = "z8a9b0c1d29"
down_revision = "y7z8a9b0c28"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "client_contract_numbers",
        sa.Column("client_id", sa.Uuid(), sa.ForeignKey("clients.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("number", sa.String(64), nullable=False),
    )
    op.create_table(
        "workspace_drafts",
        sa.Column("user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("organization_id", sa.Uuid(), sa.ForeignKey("organizations.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("form_key", sa.String(64), primary_key=True),
        sa.Column("data", sa.JSON(), nullable=False),
        sa.Column("version", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("workspace_drafts")
    op.drop_table("client_contract_numbers")
