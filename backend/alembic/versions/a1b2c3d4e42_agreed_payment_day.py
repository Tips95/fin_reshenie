"""Keep the agreed day on rescheduled installments only."""
import sqlalchemy as sa
from alembic import op

revision = "a1b2c3d4e42"
down_revision = "f0a1b2c3d41"
branch_labels = None
depends_on = None


def upgrade():
    columns = sa.inspect(op.get_bind()).get_columns("payment_schedule")
    if not any(col["name"] == "agreed_day" for col in columns):
        op.add_column("payment_schedule", sa.Column("agreed_day", sa.SmallInteger(), nullable=True))


def downgrade():
    # Keep agreements intact if the application has to return to the previous version.
    pass
