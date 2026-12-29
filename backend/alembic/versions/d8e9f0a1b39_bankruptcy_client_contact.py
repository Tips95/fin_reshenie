"""Confirm contact separately from reading a notification."""
from uuid import uuid4

import sqlalchemy as sa
from alembic import op

revision = "d8e9f0a1b39"
down_revision = "c7d8e9f0a38"
branch_labels = None
depends_on = None

TABLE = "bankruptcy_recognitions"


def upgrade():
    db = op.get_bind()
    existing = {c["name"] for c in sa.inspect(db).get_columns(TABLE)}
    with op.batch_alter_table(TABLE) as batch:
        if "contact_id" not in existing:
            batch.add_column(sa.Column("contact_id", sa.Uuid()))
        if "client_notified_at" not in existing:
            batch.add_column(sa.Column("client_notified_at", sa.DateTime(timezone=True)))
        if "client_notified_by_id" not in existing:
            batch.add_column(sa.Column("client_notified_by_id", sa.Uuid()))
            batch.create_foreign_key("fk_recognition_contact_user", "users", ["client_notified_by_id"],
                                     ["id"], ondelete="RESTRICT")
    # Only actual notices recorded by the preceding version qualify. Do not scan old payments.
    events = sa.table(TABLE, sa.column("client_id", sa.Uuid()), sa.column("contact_id", sa.Uuid()),
                      sa.column("notified_manager_id", sa.Uuid()))
    ids = db.scalars(sa.select(events.c.client_id).where(
        events.c.notified_manager_id.is_not(None), events.c.contact_id.is_(None)
    )).all()
    for client_id in ids:
        db.execute(events.update().where(events.c.client_id == client_id).values(contact_id=uuid4()))
    indexes = {idx["name"] for idx in sa.inspect(db).get_indexes(TABLE)}
    if "ux_recognition_contact_id" not in indexes:
        op.create_index("ux_recognition_contact_id", TABLE, ["contact_id"], unique=True)
    if "ix_recognition_manager_contact" not in indexes:
        op.create_index("ix_recognition_manager_contact", TABLE, ["notified_manager_id", "client_notified_at"])


def downgrade():
    op.drop_index("ix_recognition_manager_contact", table_name=TABLE)
    op.drop_index("ux_recognition_contact_id", table_name=TABLE)
    with op.batch_alter_table(TABLE) as batch:
        batch.drop_column("client_notified_by_id")
        batch.drop_column("client_notified_at")
        batch.drop_column("contact_id")
