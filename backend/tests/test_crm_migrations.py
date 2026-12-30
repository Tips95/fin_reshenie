"""Apply only the release migrations on synthetic data. Never load the application DB URL."""
from datetime import date
from pathlib import Path
from uuid import uuid4

from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect
from sqlalchemy.orm import Session

from app.models import (
    AuditLog, Base, CivilCase, CivilCasePayment, OneTimeExpense, OperatingExpense, Organization, User,
)
from app.models.enums import AuditAction, ExpenseCategory, UserRole


def test_finance_upgrades_are_additive_and_repeatable():
    engine = create_engine("sqlite://")
    new_tables = {"operation_receipts", "audit_details", "salary_assignments"}
    old_tables = [t for t in Base.metadata.sorted_tables if t.name not in new_tables]
    Base.metadata.create_all(engine, tables=old_tables)
    with Session(engine) as db:
        user = User(organization=Organization(name="Тест"), full_name="Руководитель",
                    password_hash="unused", role=UserRole.OWNER)
        db.add(user)
        db.flush()
        org = user.organization_id
        day = date(2026, 1, 1)
        case = CivilCase(organization_id=org, price=10000, full_name="Тест", appeal_date=day,
                         subject="Спор", concluding_manager_id=user.id)
        db.add(case)
        db.flush()
        db.add_all([
            CivilCasePayment(civil_case_id=case.id, organization_id=org, operation_id=uuid4(),
                             payment_method="cash", amount=1000, payment_date=day, created_by_id=user.id),
            OneTimeExpense(organization_id=org, name="Тест", created_by=user.id, period_month=day,
                           expense_date=day, amount=123),
            OperatingExpense(organization_id=org, name="Оклад", category=ExpenseCategory.SALARY, amount=10000),
            AuditLog(entity_id=case.id, organization_id=org, changed_by=user.id,
                     action=AuditAction.CREATE, entity_type="civil_case"),
        ])
        db.commit()

    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    scripts = ScriptDirectory.from_config(config)
    versions = list(reversed(list(scripts.iterate_revisions("f0a1b2c3d41", "d8e9f0a1b39"))))
    assert [v.revision for v in versions] == ["e9f0a1b2c40", "f0a1b2c3d41"]

    with engine.begin() as conn:
        def snapshot():
            return {
                table.name: (
                    conn.execute(table.select()).all(),
                    conn.exec_driver_sql(
                        "SELECT sql FROM sqlite_master WHERE tbl_name=? ORDER BY name", (table.name,),
                    ).all(),
                )
                for table in old_tables
            }

        before = snapshot()
        with Operations.context(MigrationContext.configure(conn)):
            for _ in range(2):
                for version in versions:
                    version.module.upgrade()
        assert set(inspect(conn).get_table_names()) == set(before) | new_tables
        assert snapshot() == before
        assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []
        assert conn.exec_driver_sql("PRAGMA integrity_check").scalar() == "ok"
    engine.dispose()


def test_agreed_day_leaves_existing_schedule_unchanged():
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    revision = ScriptDirectory.from_config(config).get_revision("a1b2c3d4e42")
    assert revision.down_revision == "f0a1b2c3d41"
    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        conn.exec_driver_sql(
            "CREATE TABLE payment_schedule (id INTEGER PRIMARY KEY, due_date DATE NOT NULL, "
            "paid_amount NUMERIC NOT NULL, planned_amount NUMERIC NOT NULL)"
        )
        conn.exec_driver_sql("INSERT INTO payment_schedule VALUES (1, '2026-03-05', 900, 1200)")
        with Operations.context(MigrationContext.configure(conn)):
            revision.module.upgrade()
            revision.module.upgrade()
        assert conn.exec_driver_sql("SELECT * FROM payment_schedule").all() == [
            (1, "2026-03-05", 900, 1200, None)
        ]
        assert conn.exec_driver_sql("PRAGMA integrity_check").scalar() == "ok"
    engine.dispose()
