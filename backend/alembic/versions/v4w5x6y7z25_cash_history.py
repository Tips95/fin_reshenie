"""Версии дневной сверки и помесячный бюджет."""

import sqlalchemy as sa
from alembic import op

revision = "v4w5x6y7z25"
down_revision = "u3v4w5x6y24"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("cash_day_checks") as batch:
        batch.drop_constraint("uq_cash_day_checks_org_day", type_="unique")
        batch.add_column(sa.Column("version", sa.Integer(), nullable=False, server_default="1"))
        batch.add_column(sa.Column("snapshot", sa.JSON()))
        batch.add_column(sa.Column("system_total", sa.Numeric(18, 2)))
        batch.add_column(sa.Column("difference", sa.Numeric(18, 2)))
        batch.add_column(sa.Column("checked_by_name", sa.Text()))
        batch.add_column(sa.Column("reason", sa.Text()))
        batch.create_unique_constraint("uq_cash_day_version", ["organization_id", "day", "version"])

    # Старый факт и updated_at оставляем без изменений. Снимка тогда не было.
    op.execute("""
        UPDATE cash_day_checks SET checked_by_name = (
            SELECT full_name FROM users WHERE users.id = cash_day_checks.updated_by
        )
    """)
    if op.get_bind().dialect.name == "sqlite":
        for event in ("UPDATE", "DELETE"):
            op.execute(f"""
                CREATE TRIGGER cash_day_no_{event.lower()} BEFORE {event} ON cash_day_checks
                BEGIN SELECT RAISE(ABORT, 'immutable cash day check'); END
            """)
    else:
        op.execute("""
            CREATE FUNCTION reject_cash_day_change() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'immutable cash day check'; END;
            $$
        """)
        op.execute("""
            CREATE TRIGGER immutable_cash_day BEFORE UPDATE OR DELETE ON cash_day_checks
            FOR EACH ROW EXECUTE FUNCTION reject_cash_day_change()
        """)

    op.create_table(
        "expense_budgets",
        sa.Column("expense_id", sa.Uuid(), sa.ForeignKey("operating_expenses.id", ondelete="RESTRICT"), primary_key=True),
        sa.Column("effective_month", sa.Date(), primary_key=True),
        sa.Column("amount", sa.Numeric(12, 2), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
    )
    # До перехода статьи действовали во всех месяцах, даже до created_at.
    op.execute("""
        INSERT INTO expense_budgets (expense_id, effective_month, amount, is_active)
        SELECT id, '0001-01-01', amount, is_active FROM operating_expenses
    """)
    op.create_index("ix_expense_payments_payment_date", "expense_payments", ["payment_date"])
    op.create_index("ix_one_time_expenses_expense_date", "one_time_expenses", ["expense_date"])


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT count(*) FROM cash_day_checks WHERE version > 1")):
        raise RuntimeError("Нельзя объединить версии сверки без потери истории")
    if op.get_bind().dialect.name == "sqlite":
        op.execute("DROP TRIGGER cash_day_no_update")
        op.execute("DROP TRIGGER cash_day_no_delete")
    else:
        op.execute("DROP TRIGGER immutable_cash_day ON cash_day_checks")
        op.execute("DROP FUNCTION reject_cash_day_change()")
    with op.batch_alter_table("cash_day_checks") as batch:
        batch.drop_constraint("uq_cash_day_version", type_="unique")
        for field in ("version", "snapshot", "system_total", "difference", "checked_by_name", "reason"):
            batch.drop_column(field)
        batch.create_unique_constraint("uq_cash_day_checks_org_day", ["organization_id", "day"])
    op.drop_table("expense_budgets")
    op.drop_index("ix_expense_payments_payment_date", table_name="expense_payments")
    op.drop_index("ix_one_time_expenses_expense_date", table_name="one_time_expenses")
