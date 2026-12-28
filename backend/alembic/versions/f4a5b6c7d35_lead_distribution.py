"""Optional percentage distribution for new pool leads."""
import sqlalchemy as sa
from alembic import op

revision = "f4a5b6c7d35"
down_revision = "e3f4a5b6c34"
branch_labels = None
depends_on = None


def upgrade():
    if sa.inspect(op.get_bind()).has_table("lead_distributions"):
        return
    op.create_table(
        "lead_distributions",
        sa.Column("organization_id", sa.Uuid(), sa.ForeignKey("organizations.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("shares", sa.JSON(), nullable=False),
        sa.Column("scores", sa.JSON(), nullable=False),
        sa.Column("retry_scores", sa.JSON(), nullable=False),
    )


def downgrade():
    op.drop_table("lead_distributions")
