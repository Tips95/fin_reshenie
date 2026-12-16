from datetime import date, datetime
from decimal import Decimal

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select

from app.api.clients import delete_client, list_archived_clients, restore_client
from app.api.document_collection import convert_to_bankruptcy
from app.api.payments import create_payment, update_payment
from app.models import AuditLog, Client, InstallmentPlan, Notification, Payment, PaymentSchedule
from app.models.enums import EngagementStage, UserRole
from app.schemas.document_collection import ConvertToBankruptcyRequest
from app.schemas.user import UserUpdate
from app.schemas.payment import PaymentUpdate
from app.services.access import apply_client_visibility_filter, ensure_client_write_access
from app.services.analytics import get_analytics_overview
from app.services.cash_day import cash_day_report, save_cash_day_count
from app.services.client_duplicates import duplicate_client_payload
from app.services.client_finances import contract_totals_by_client, financial_review
from app.services.dashboard import get_dashboard_summary
from app.services.document_collection import record_document_collection_payment
from app.services.questionnaires import _on_shift
from tests.test_questionnaires import _client, _org_user, db  # noqa: F401
from tests.test_payment_integrity import DAY, account, empty, payload  # noqa: F401


def test_paid_collection_creates_one_tier_plan_and_preserves_receipts(empty):
    session, owner, client_id = empty
    client = session.get(Client, client_id)
    client.engagement_stage = EngagementStage.DOCUMENT_COLLECTION
    record_document_collection_payment(session, client, payment_date=DAY, payment_method="transfer")
    session.commit()
    data = ConvertToBankruptcyRequest(auto_installment=True, debt_amount=350000, contract_date=DAY)
    detail = convert_to_bankruptcy(client_id, data, owner, session)
    assert len(detail.payment_schedule) == 2
    create_payment(payload(client_id, 20000, payment_method="bank"), owner, session)
    with pytest.raises(HTTPException):
        convert_to_bankruptcy(client_id, data, owner, session)
    assert len(session.scalars(select(InstallmentPlan)).all()) == 1
    assert cash_day_report(session, owner, DAY).system_total == 30000
    assert not financial_review(session, owner.organization_id)


def test_legacy_duplicate_is_reported_and_not_double_counted(account):
    session, owner, client_id, _ = account
    assert not financial_review(session, owner.organization_id)
    session.add(InstallmentPlan(
        client_id=client_id, total_months=1, total_amount=999, start_date=DAY,
        created_at=datetime(2020, 1, 1),
        payment_schedules=[PaymentSchedule(month_number=1, planned_amount=999, due_date=DAY)],
    ))
    session.commit()
    assert financial_review(session, owner.organization_id)[0]["issues"] == ["Графиков: 2"]
    assert contract_totals_by_client(session, [client_id])[client_id] == 40000
    assert get_dashboard_summary(session, owner).total_remainder == 40000
    assert len(session.scalars(select(InstallmentPlan)).all()) == 2


def test_closed_day_shows_author_and_notifies_once_on_backdated_receipt(account):
    session, owner, client_id, _ = account
    initial = cash_day_report(session, owner, DAY)
    save_cash_day_count(session, owner, day=DAY, counted_amount=Decimal(0), token=initial.token, note=None)
    request = payload(client_id, 6000)
    payment = create_payment(request, owner, session)
    create_payment(request, owner, session)
    notification = session.scalars(select(Notification).where(Notification.kind == "cash_day_changed")).one()
    assert notification.link == f"/?cash_day={DAY}#dash-cash-day"
    assert notification.recipient_id == owner.id
    report = cash_day_report(session, owner, DAY)
    assert report.changes[0].changed_by_name == owner.full_name
    assert report.changes[0].after.amount == 6000
    update_payment(payment.id, PaymentUpdate(payment_method="transfer"), owner, session)
    assert cash_day_report(session, owner, DAY).changes[0].after.payment_method == "transfer"


def test_archive_preserves_financial_history_and_restore_is_idempotent(db):
    owner = _org_user(db, role=UserRole.OWNER)
    other = _org_user(db, role=UserRole.OWNER, email="other@example.org")
    client = _client(db, owner.organization_id, assigned_manager_id=owner.id)
    day = date(2026, 1, 20)
    client.engagement_stage = EngagementStage.DOCUMENT_COLLECTION
    record_document_collection_payment(db, client, payment_date=day, payment_method="transfer")
    client.engagement_stage = EngagementStage.BANKRUPTCY
    db.add(Payment(client_id=client.id, created_by=owner.id, amount=Decimal(20000), payment_date=day))
    db.commit()
    before = cash_day_report(db, owner, day)
    assert before.by_method["transfer"] == Decimal(10000)
    summary = get_dashboard_summary(db, owner, month="2026-01")
    assert summary.cash_received_this_month == Decimal(30000)
    delete_client(client.id, owner, db)
    delete_client(client.id, owner, db)
    assert [row["id"] for row in list_archived_clients(owner, db)] == [client.id]
    assert not list_archived_clients(other, db)
    assert db.scalar(apply_client_visibility_filter(select(Client), owner)) is None
    assert duplicate_client_payload(client)["code"] == "client_archived"
    with pytest.raises(HTTPException) as err:
        ensure_client_write_access(db, owner, client.id)
    assert err.value.status_code == 409
    with pytest.raises(HTTPException) as err:
        restore_client(client.id, other, db)
    assert err.value.status_code == 404
    after = get_dashboard_summary(db, owner, month="2026-01")
    assert after.clients_total == 0
    assert after.cash_on_hand == summary.cash_on_hand
    assert after.net_profit_this_month == summary.net_profit_this_month
    assert cash_day_report(db, owner, day).token == before.token
    overview = get_analytics_overview(db, owner)
    assert overview.summary.collected_total == Decimal(20000)
    assert not overview.client_profits
    restore_client(client.id, owner, db)
    restore_client(client.id, owner, db)
    assert ensure_client_write_access(db, owner, client.id) == client
    assert not list_archived_clients(owner, db)
    assert len(db.scalars(select(AuditLog).where(AuditLog.field_name == "archived_at")).all()) == 2


def test_lead_schedule_validation_and_boundaries(db):
    user = _org_user(db)
    values = dict(days=[2, 0, 2], start="09:00", end="18:00", away_until="2026-12-14")
    user.lead_schedule = UserUpdate(lead_schedule=values).lead_schedule.model_dump(mode="json")
    db.commit()
    db.refresh(user)
    assert user.lead_schedule["days"] == [0, 2]
    assert not _on_shift(user, datetime(2026, 12, 14, 12))
    assert not _on_shift(user, datetime(2026, 12, 15, 12))
    assert _on_shift(user, datetime(2026, 12, 16, 9))
    assert not _on_shift(user, datetime(2026, 12, 16, 18))
    for change in ({"days": []}, {"days": [7]}, {"start": "24:01"}, {"end": "09:00"}):
        with pytest.raises(ValidationError):
            UserUpdate(lead_schedule={**values, **change})
