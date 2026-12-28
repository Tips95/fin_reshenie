"""Track personal desk ownership separately from commissions."""
import sqlalchemy as sa
from alembic import op

revision = "e3f4a5b6c34"
down_revision = "d2e3f4a5b33"
branch_labels = None
depends_on = None


def upgrade():
    if op.get_bind().dialect.name == "sqlite":
        if "desk_owner_id" not in {c["name"] for c in sa.inspect(op.get_bind()).get_columns("client_questionnaires")}:
            op.execute("ALTER TABLE client_questionnaires ADD COLUMN desk_owner_id CHAR(32) REFERENCES users(id) ON DELETE SET NULL")
        return
    op.add_column("client_questionnaires", sa.Column("desk_owner_id", sa.Uuid(),
                  sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True))


def downgrade():
    op.drop_column("client_questionnaires", "desk_owner_id")
