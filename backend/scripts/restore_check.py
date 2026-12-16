"""Synthetic PostgreSQL restore drill. Only runs against empty local CI databases."""

import argparse
import logging
import os
from datetime import date
from decimal import Decimal

from sqlalchemy import func, inspect, select
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from app.models import (
    Base, CivilCase, CivilCaseDocument, Client, InstallmentPlan, Organization,
    Payment, PaymentAllocation, PaymentSchedule, User,
)
from app.models.enums import PaymentScheduleStatus, UserRole
from app.services.cash_day import cash_day_report, save_cash_day_count
from app.services.client_finances import financial_review
from app.services.dashboard import get_dashboard_summary
from app.services.finance_plan import finance_plan

DAY = date(2026, 1, 12)
AMOUNT = Decimal("1234.56")
DOCUMENT = b"\x00restore check\xff"


def seed(db: Session) -> None:
    if db.scalar(select(func.count()).select_from(Organization)):
        raise RuntimeError("Expected an empty release_check database")
    owner = User(organization=Organization(name="Restore drill"), role=UserRole.OWNER,
                 full_name="CI owner", password_hash="disabled")
    db.add(owner)
    db.flush()
    client = Client(organization_id=owner.organization_id, assigned_manager_id=owner.id,
                    full_name="CI client", phone="000", contract_date=DAY)
    row = PaymentSchedule(month_number=1, due_date=DAY, planned_amount=AMOUNT,
                          paid_amount=AMOUNT, paid_date=DAY, status=PaymentScheduleStatus.PAID)
    case = CivilCase(organization_id=owner.organization_id, full_name="CI case",
                     appeal_date=DAY, subject="Restore drill")
    db.add_all([InstallmentPlan(client=client, start_date=DAY, total_months=1,
                                total_amount=AMOUNT, payment_schedules=[row]), case])
    db.flush()
    db.add_all([
        Payment(client_id=client.id, payment_schedule_id=row.id, payment_date=DAY,
                payment_method="bank", amount=AMOUNT, created_by=owner.id,
                allocations=[PaymentAllocation(payment_schedule_id=row.id, amount=AMOUNT)]),
        CivilCaseDocument(civil_case_id=case.id, organization_id=owner.organization_id,
                          filename="drill.bin", storage_key="drill", size_bytes=len(DOCUMENT),
                          content_type="application/octet-stream", file_data=DOCUMENT),
    ])
    db.flush()
    report = cash_day_report(db, owner, DAY)
    save_cash_day_count(db, owner, day=DAY, counted_amount=AMOUNT, note="drill", token=report.token)


def verify(db: Session) -> None:
    owner = db.scalars(select(User).where(User.full_name == "CI owner")).one()
    report = cash_day_report(db, owner, DAY)
    month = DAY.strftime("%Y-%m")
    summary = get_dashboard_summary(db, owner, month=month)
    plan = finance_plan(db, owner, month)
    if (report.system_total != AMOUNT or report.by_method["bank"] != AMOUNT
            or summary.collected_this_month != AMOUNT or summary.total_remainder != 0
            or plan.period.installments != AMOUNT or financial_review(db, owner.organization_id)
            or len(report.versions) != 1 or report.versions[0].difference != 0
            or not report.versions[0].snapshot or report.changes
            or db.scalars(select(PaymentAllocation.amount)).one() != AMOUNT
            or db.scalars(select(CivilCaseDocument.file_data)).one() != DOCUMENT):
        raise RuntimeError("Receipt, allocation, day closure or stored document did not survive restore")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["seed", "verify"])
    action = parser.parse_args().action
    url = make_url(os.environ["DATABASE_URL"])
    expected = "release_check" if action == "seed" else "restore_check"
    if (url.get_backend_name() != "postgresql" or url.host != "127.0.0.1"
            or url.database != expected or url.query):
        raise RuntimeError(f"Only a disposable local {expected} database is allowed")
    from app.core.database import engine

    with Session(engine) as db:
        if db.scalar(select(func.current_database())) != expected:
            raise RuntimeError("Unexpected PostgreSQL database")
        inspector = inspect(engine)
        for table in Base.metadata.tables.values():
            missing = set(table.columns.keys()) - {col["name"] for col in inspector.get_columns(table.name)}
            if missing:
                raise RuntimeError(f"Missing columns in {table.name}: {sorted(missing)}")
        if action == "seed":
            seed(db)
        verify(db)
    logging.info("Restore drill %s passed", action)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    try:
        main()
    except Exception:
        logging.exception("Restore drill failed")
        raise
