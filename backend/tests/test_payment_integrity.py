from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from decimal import Decimal
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import create_engine, event, func, select
from sqlalchemy.orm import Session

from app.api.clients import list_clients
from app.api.installment_plans import create_installment_plan, generate_installment_from_tier
from app.api.payments import create_payment, delete_payment, update_payment
from app.models import AuditLog, Base, Client, InstallmentPlan, Organization, Payment, PaymentSchedule, PricingTier, User
from app.models.enums import EngagementStage, UserRole
from app.models.notification import Notification
from app.schemas.installment_plan import InstallmentPlanCreate, InstallmentPlanFromTier
from app.schemas.payment import PaymentCreate, PaymentResponse, PaymentUpdate
from app.services.client_list import ClientSortField, CollectionViewFilter, SortDirection
from app.services.document_collection import record_document_collection_payment
from app.services.schedule_management import delete_schedule_item

DAY = date(2026, 12, 10)
EARLY = date(2026, 12, 9)
LATE = date(2026, 12, 11)


@pytest.fixture
def empty(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'isolated.sqlite'}")

    @event.listens_for(engine, "connect")
    def enable_fk(conn, _):
        conn.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine)
    try:
        with Session(engine, autoflush=False) as db:
            org = Organization(name="Тест")
            db.add(org)
            db.flush()
            user = User(organization_id=org.id, full_name="Test", role=UserRole.OWNER, password_hash="unused")
            client = Client(
                organization_id=org.id, full_name="Клиент", phone="12345", contract_date=DAY,
                engagement_stage=EngagementStage.BANKRUPTCY, debt_amount=350000,
            )
            tier = PricingTier(
                organization_id=org.id, min_amount=300000, max_amount=400000, effective_from=EARLY,
                total_cost=40000, total_months=2, first_month_payment=20000, second_month_payment=20000,
                remaining_months_count=0, remaining_month_payment=0,
            )
            db.add_all([client, user, tier])
            db.commit()
            yield db, user, client.id
    finally:
        engine.dispose()


@pytest.fixture
def account(empty):
    db, user, client_id = empty
    plan = create_installment_plan(client_id, InstallmentPlanCreate(), user, db)
    return db, user, client_id, plan.payment_schedules


def payload(client_id, amount, *, source=None, on=DAY, **kwargs):
    return PaymentCreate(
        client_id=client_id, amount=amount, operation_id=uuid4(), payment_date=on,
        is_refund=source is not None, refund_of_payment_id=source, **kwargs,
    )


def reject(db, code, fn, *args):
    with pytest.raises(HTTPException) as exc:
        fn(*args)
    assert exc.value.status_code == code, exc.value.detail
    db.rollback()


def test_first_contract_payment_notifies_only_collection_and_tracks_net_balance(account):
    db, owner, cid, _ = account

    def employee(role=UserRole.CALL_CENTER, **attrs):
        user = User(
            organization_id=attrs.pop("organization_id", owner.organization_id),
            full_name="Сотрудник", password_hash="unused", role=role, **attrs,
        )
        db.add(user)
        db.flush()
        return user

    other_org = Organization(name="Другая организация")
    db.add(other_org)
    db.flush()
    other = employee(organization_id=other_org.id)
    collector, colleague = employee(), employee()
    employee(UserRole.OPERATOR)
    employee(is_active=False)
    employee(deleted_at=datetime.now(timezone.utc))

    def paid(user=collector, name=None):
        return list_clients(
            current_user=user, db=db, collection_view=CollectionViewFilter.FIRST_PAYMENT,
            status_filter=None, procedure_stage=None, engagement_stage=None, manager_id=None,
            overdue=None, phone=None, name=name, contract_month=None, due_month=None,
            collection_paid_month=None, sort_by=ClientSortField.CREATED_AT,
            sort_dir=SortDirection.DESC, page=1, page_size=1,
        )

    def notices():
        return db.scalars(select(Notification).where(Notification.kind == "contract_first_payment")).all()

    documents = Client(
        organization_id=owner.organization_id, full_name="Только сбор", phone="12346",
        engagement_stage=EngagementStage.DOCUMENT_COLLECTION, contract_date=DAY, debt_amount=350000,
    )
    db.add(documents)
    db.flush()
    record_document_collection_payment(db, documents, payment_date=DAY)
    db.commit()
    assert not notices() and paid().total == 0

    request = payload(cid, 1000)
    first = create_payment(request, owner, db)
    assert create_payment(request, owner, db).id == first.id
    assert {row.recipient_id for row in notices()} == {collector.id, colleague.id}
    assert all("Клиент" in row.body and row.link == f"/clients/{cid}" for row in notices())
    second = create_payment(payload(cid, 2000, on=LATE), owner, db)
    assert paid().total == 1 and paid().items[0].first_payment_date == DAY
    assert paid(other).total == 0 and paid(name="Только").total == 0
    create_payment(payload(cid, 1000, source=first.id, on=LATE), owner, db)
    assert paid().total == 1
    create_payment(payload(cid, 2000, source=second.id, on=LATE), owner, db)
    assert paid().total == 0
    assert len(notices()) == 2


def test_first_payment_queue_orders_by_payment_day_and_handles_deleted_payments(account):
    from app.services.client_list import query_clients_page

    db, owner, cid, _ = account
    other = Client(
        organization_id=owner.organization_id, full_name="Новый", phone="12347", contract_date=DAY,
        engagement_stage=EngagementStage.BANKRUPTCY, debt_amount=350000,
    )
    db.add(other)
    db.commit()
    create_installment_plan(other.id, InstallmentPlanCreate(), owner, db)
    create_payment(payload(other.id, 1000), owner, db)
    first = create_payment(payload(cid, 2000, on=LATE), owner, db)

    def queue():
        return query_clients_page(
            db, owner, page=1, page_size=1, collection_view=CollectionViewFilter.FIRST_PAYMENT,
        )

    rows, total, _ = queue()
    assert total == 2 and rows[0].id == cid
    delete_payment(first.id, owner, db)
    rows, total, _ = queue()
    assert total == 1 and rows[0].id == other.id


def test_required_id_refund_source_and_method():
    data = dict(client_id=uuid4(), amount="1.00", payment_date=DAY)
    with pytest.raises(ValidationError):
        PaymentCreate(**data)
    for invalid in (dict(is_refund=True), dict(refund_of_payment_id=uuid4()), dict(payment_method="other")):
        with pytest.raises(ValidationError):
            PaymentCreate(operation_id=uuid4(), **data, **invalid)
    with pytest.raises(ValidationError):
        PaymentUpdate(amount=None)
    with pytest.raises(ValidationError):
        PaymentUpdate(refund_of_payment_id=uuid4())


def test_retry_conflict_equal_amount_and_soft_delete(account):
    db, owner, cid, rows = account
    request = payload(cid, 6000, payment_method="cash")
    first = create_payment(request, owner, db)
    assert PaymentResponse.model_validate(first).payment_method == "cash"
    retry = request.model_copy(update={"amount": Decimal("6000.00")})
    assert create_payment(retry, owner, db).id == first.id
    assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.entity_type == "payment")) == 1
    reject(db, 409, create_payment, request.model_copy(update={"payment_method": "bank"}), owner, db)
    other = create_payment(request.model_copy(update={"operation_id": uuid4()}), owner, db)
    assert other.id != first.id and rows[0].paid_amount == 12000
    update_payment(first.id, PaymentUpdate(amount=5000), owner, db)
    assert create_payment(request, owner, db).amount == 5000
    delete_payment(first.id, owner, db)
    reject(db, 409, create_payment, request, owner, db)
    assert rows[0].paid_amount == 6000


def test_overflow_and_start_month(account):
    db, owner, cid, rows = account
    reject(db, 422, create_payment, payload(cid, "40000.01"), owner, db)
    reject(db, 422, create_payment, payload(cid, 21000, payment_schedule_id=rows[1].id), owner, db)
    payment = create_payment(payload(cid, 20000, payment_schedule_id=rows[1].id), owner, db)
    reject(db, 422, update_payment, payment.id, PaymentUpdate(amount=20001), owner, db)
    assert [row.paid_amount for row in rows] == [0, 20000]
    assert db.scalar(select(func.count()).select_from(Payment)) == 1


def test_refund_source_dates_and_deletion(account):
    db, user, cid, rows = account
    p = create_payment(payload(cid, 20000), user, db)
    reject(db, 422, create_payment, payload(cid, 8000, source=p.id, on=EARLY), user, db)
    reject(db, 422, create_payment, payload(cid, 1, source=uuid4()), user, db)
    refund = create_payment(payload(cid, 8000, source=p.id, payment_method="transfer"), user, db)
    assert rows[0].paid_amount == 12000 and rows[0].planned_amount - rows[0].paid_amount == 8000
    reject(db, 422, create_payment, payload(cid, 1, source=refund.id), user, db)
    reject(db, 422, create_payment, payload(cid, 12001, source=p.id), user, db)
    reject(db, 422, update_payment, p.id, PaymentUpdate(payment_date=LATE), user, db)
    reject(db, 422, update_payment, refund.id, PaymentUpdate(payment_date=EARLY), user, db)
    reject(db, 422, update_payment, p.id, PaymentUpdate(amount=7000), user, db)
    reject(db, 422, update_payment, refund.id, PaymentUpdate(amount=20001), user, db)
    reject(db, 422, delete_payment, p.id, user, db)
    update_payment(refund.id, PaymentUpdate(amount=9000), user, db)
    assert rows[0].paid_amount == 11000
    delete_payment(refund.id, user, db)
    assert rows[0].paid_amount == 20000
    delete_payment(p.id, user, db)
    assert rows[0].paid_amount == 0


def test_split_refund_cannot_spend_another_receipt(account):
    db, user, cid, rows = account
    p = create_payment(payload(cid, 28000, payment_schedule_id=rows[0].id), user, db)
    assert {a.payment_schedule_id: a.amount for a in p.allocations} == {rows[0].id: 20000, rows[1].id: 8000}
    create_payment(payload(cid, 12000, on=EARLY), user, db)
    reject(db, 422, create_payment, payload(cid, 8001, source=p.id, payment_schedule_id=rows[1].id), user, db)
    refund = create_payment(payload(cid, 10000, source=p.id), user, db)
    assert [r.paid_amount for r in rows] == [18000, 12000]
    assert sum(a.amount for a in refund.allocations) == refund.amount
    create_payment(payload(cid, 10000), user, db)
    reject(db, 422, delete_payment, refund.id, user, db)
    reject(db, 422, update_payment, refund.id, PaymentUpdate(amount=9000), user, db)
    assert [r.paid_amount for r in rows] == [20000, 20000]


def test_refunded_month_retains_history(account):
    db, user, cid, rows = account
    p = create_payment(payload(cid, 40000), user, db)
    create_payment(payload(cid, 20000, source=p.id), user, db)
    assert rows[1].paid_amount == 0
    reject(db, 422, delete_schedule_item, db, rows[1])


def test_legacy_payment_preserved_and_inconsistent_history_flagged(account):
    db, user, cid, rows = account
    old = Payment(client_id=cid, amount=20000, payment_date=DAY, created_by=user.id)
    db.add(old)
    db.commit()
    reject(db, 409, create_payment, payload(cid, 500), user, db)
    assert not old.allocations and rows[0].paid_amount == 0
    rows[0].paid_amount = 20000
    db.commit()
    create_payment(payload(cid, 8000, source=old.id), user, db)
    assert old.payment_schedule_id is None and old.operation_id is None and old.payment_method == "unknown"
    assert old.amount == 20000 and rows[0].paid_amount == 12000
    assert db.scalar(select(AuditLog.id).where(AuditLog.field_name == "legacy_allocations_verified"))


def test_no_guessing_unlinked_legacy_refunds(account):
    db, user, cid, rows = account
    old = Payment(client_id=cid, amount=20000, payment_date=DAY, created_by=user.id)
    refund = Payment(
        client_id=cid, amount=8000, payment_date=LATE, created_by=user.id,
        is_refund=True, payment_schedule_id=rows[0].id,
    )
    db.add_all([old, refund])
    rows[0].paid_amount = 12000
    db.commit()
    reject(db, 409, create_payment, payload(cid, 500, source=old.id), user, db)
    reject(db, 409, delete_payment, old.id, user, db)
    reject(db, 409, update_payment, refund.id, PaymentUpdate(amount=10000), user, db)
    create_payment(payload(cid, 6000, payment_schedule_id=rows[1].id), user, db)
    assert refund.refund_of_payment_id is None and rows[0].paid_amount == 12000


def test_cross_client_reference_rejected(account):
    db, user, cid, rows = account
    p = create_payment(payload(cid, 20000), user, db)
    other = Client(
        organization_id=user.organization_id, full_name="Другой", phone="2345", contract_date=DAY,
        engagement_stage=EngagementStage.BANKRUPTCY, debt_amount=350000,
    )
    db.add(other)
    db.commit()
    create_installment_plan(other.id, InstallmentPlanCreate(), user, db)
    reject(db, 422, create_payment, payload(other.id, 100, source=p.id), user, db)
    reject(db, 422, create_payment, payload(other.id, 100, payment_schedule_id=rows[0].id), user, db)
    assert rows[0].paid_amount == 20000


def test_source_edit_keeps_returned_parts(account):
    db, user, cid, rows = account
    p = create_payment(payload(cid, 30000), user, db)
    request = payload(cid, 8000, source=p.id)
    refund = create_payment(request, user, db)
    assert create_payment(request, user, db).id == refund.id
    update_payment(p.id, PaymentUpdate(amount=12000, payment_method="bank"), user, db)
    assert p.payment_method == "bank" and [r.paid_amount for r in rows] == [4000, 0]
    delete_payment(refund.id, user, db)
    assert [r.paid_amount for r in rows] == [4000, 8000]


def test_small_remainder_carried_once_and_audited(account):
    db, user, cid, rows = account
    request = payload(cid, 37000)
    create_payment(request, user, db)
    create_payment(request, user, db)
    assert db.get(InstallmentPlan, rows[0].installment_plan_id).total_months == 3
    assert list(db.scalars(select(PaymentSchedule.planned_amount).order_by(PaymentSchedule.month_number))) == [20000, 17000, 3000]
    assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.field_name == "small_remainder_carried")) == 1


def test_plan_mismatch_and_duplicate_preserve_original(empty):
    db, user, cid = empty
    reject(db, 422, create_payment, payload(cid, 1), user, db)
    reject(db, 422, create_installment_plan, cid, InstallmentPlanCreate(total_amount=35000), user, db)
    plan = create_installment_plan(cid, InstallmentPlanCreate(), user, db)
    ids = [r.id for r in plan.payment_schedules]
    reject(db, 409, create_installment_plan, cid, InstallmentPlanCreate(), user, db)
    request = InstallmentPlanFromTier(debt_amount=320000, contract_date=LATE)
    reject(db, 409, generate_installment_from_tier, cid, request, user, db)
    assert [r.id for r in plan.payment_schedules] == ids
    assert plan.client.contract_date == DAY and plan.client.debt_amount == 350000


def test_empty_manual_plan_reused_only_for_matching_total(empty):
    db, user, cid = empty
    plan = InstallmentPlan(client_id=cid, total_amount=35000, total_months=0, start_date=DAY)
    db.add(plan)
    db.commit()
    request = InstallmentPlanFromTier(debt_amount=350000)
    reject(db, 422, generate_installment_from_tier, cid, request, user, db)
    plan.total_amount = 40000
    db.commit()
    assert generate_installment_from_tier(cid, request, user, db).id == plan.id
    assert len(plan.payment_schedules) == 2


@pytest.mark.parametrize("case", ["plan", "retry", "overflow", "refund"])
def test_concurrent_writers(empty, case):
    db, user, cid = empty
    if case != "plan":
        create_installment_plan(cid, InstallmentPlanCreate(), user, db)
    db.add(User(organization_id=user.organization_id, full_name="Сбор", role=UserRole.CALL_CENTER, password_hash="unused"))
    db.commit()
    source = create_payment(payload(cid, 20000), user, db).id if case == "refund" else None
    engine, user_id = db.get_bind(), user.id
    ready = Barrier(2, timeout=10)
    request = payload(cid, 40000)

    def write(_):
        with Session(engine, autoflush=False) as session:
            owner = session.get(User, user_id)
            ready.wait()
            try:
                if case == "plan":
                    return create_installment_plan(cid, InstallmentPlanCreate(), owner, session).id
                if case == "refund":
                    return create_payment(payload(cid, 12000, source=source), owner, session).id
                return create_payment(request if case == "retry" else payload(cid, 40000), owner, session).id
            except HTTPException as exc:
                return exc.status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(write, range(2)))
    if case == "retry":
        assert results[0] == results[1] and not isinstance(results[0], int)
    else:
        assert results.count(409 if case == "plan" else 422) == 1
    assert db.scalar(select(func.count()).select_from(InstallmentPlan)) == 1
    expected = {"plan": 0, "refund": 2}.get(case, 1)
    assert db.scalar(select(func.count()).select_from(Payment)) == expected
    notices = select(func.count()).select_from(Notification).where(Notification.kind == "contract_first_payment")
    assert db.scalar(notices) == int(case != "plan")
