"""Timed appointments and reminders."""
from alembic import op
import sqlalchemy as sa

revision = "d2e3f4a5b33"
down_revision = "c1d2e3f4a32"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("client_questionnaires", sa.Column("appointment_time", sa.String(5)))
    op.add_column("client_questionnaires", sa.Column("appointment_kind", sa.String(16)))
    op.add_column("civil_cases", sa.Column("appointment_at", sa.Date()))
    op.add_column("civil_cases", sa.Column("appointment_time", sa.String(5)))
    op.add_column("civil_cases", sa.Column("appointment_note", sa.Text()))
    op.create_index("ix_civil_cases_appointment_at", "civil_cases", ["appointment_at"])
    op.add_column("push_deliveries", sa.Column("appointment_notification_id", sa.Uuid()))


def downgrade():
    op.drop_column("push_deliveries", "appointment_notification_id")
    op.drop_index("ix_civil_cases_appointment_at", table_name="civil_cases")
    for field in ("appointment_note", "appointment_time", "appointment_at"):
        op.drop_column("civil_cases", field)
    op.drop_column("client_questionnaires", "appointment_kind")
    op.drop_column("client_questionnaires", "appointment_time")
