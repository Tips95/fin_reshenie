"""Keep consecutive missed calls and the operator who booked the appointment."""
import sqlalchemy as sa
from alembic import op

revision = "a5b6c7d8e36"
down_revision = "f4a5b6c7d35"
branch_labels = None
depends_on = None


def upgrade():
    table = "client_questionnaires"
    conn = op.get_bind()
    existing = {column["name"] for column in sa.inspect(conn).get_columns(table)}
    if "no_answer_streak" not in existing:
        op.add_column(table, sa.Column("no_answer_streak", sa.Integer(), nullable=True))
    if "appointment_booked_by_id" not in existing:
        if conn.dialect.name == "sqlite":
            op.execute("ALTER TABLE client_questionnaires ADD COLUMN appointment_booked_by_id "
                       "CHAR(32) REFERENCES users(id) ON DELETE SET NULL")
        else:
            op.add_column(table, sa.Column("appointment_booked_by_id", sa.Uuid(),
                          sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True))


def downgrade():
    op.drop_column("client_questionnaires", "appointment_booked_by_id")
    op.drop_column("client_questionnaires", "no_answer_streak")
