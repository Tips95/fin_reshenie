from decimal import Decimal
from uuid import UUID

from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from app.models.client import Client
from app.models.enums import ClientStatus, EngagementStage
from app.models.installment_plan import InstallmentPlan
from app.models.payment import Payment
from app.models.payment_schedule import PaymentSchedule


def financial_review(db: Session, organization_id: UUID) -> list[dict]:
    """Compare original ledger and schedules without inferring or changing allocations."""
    clients = select(Client.id).where(
        Client.organization_id == organization_id, Client.is_deleted.is_(False),
        Client.archived_at.is_(None),
    ).cte("active_cards")
    plan = InstallmentPlan
    row = PaymentSchedule
    schedules = (
        select(plan.client_id, func.count(func.distinct(plan.id)).label("plans"),
               func.sum(row.paid_amount).label("paid"), func.sum(row.planned_amount).label("planned"),
               func.max(plan.total_amount).label("contract"))
        .join(clients, clients.c.id == plan.client_id)
        .outerjoin(row, row.installment_plan_id == plan.id)
        .group_by(plan.client_id).subquery()
    )
    net = case((Payment.is_refund, -Payment.amount), else_=Payment.amount)
    ledger = (
        select(Payment.client_id, func.sum(net).label("receipts"))
        .join(clients, clients.c.id == Payment.client_id)
        .where(Payment.is_deleted.is_(False)).group_by(Payment.client_id).subquery()
    )
    stmt = (
        select(Client.id, Client.full_name, schedules.c.plans, schedules.c.paid,
               schedules.c.planned, schedules.c.contract, ledger.c.receipts)
        .join(clients, clients.c.id == Client.id)
        .outerjoin(schedules, schedules.c.client_id == Client.id)
        .outerjoin(ledger, ledger.c.client_id == Client.id)
        .where((schedules.c.plans > 1)
               | (func.coalesce(schedules.c.paid, 0) != func.coalesce(ledger.c.receipts, 0))
               | (schedules.c.planned != schedules.c.contract))
        .order_by(Client.full_name, Client.id)
    )
    result = []
    for item in db.execute(stmt):
        issues = []
        if (item.plans or 0) > 1:
            issues.append(f"Графиков: {item.plans}")
        elif item.planned is not None and item.planned != item.contract:
            issues.append("Сумма графика не равна договору")
        if (item.paid or 0) != (item.receipts or 0):
            issues.append("Оплата по графику не совпадает с кассой")
        result.append(dict(id=item.id, full_name=item.full_name, issues=issues,
                           paid=str(item.paid or 0), receipts=str(item.receipts or 0)))
    return result


def get_client_contract_total(db: Session, client_id: UUID) -> Decimal | None:
    plan = db.scalar(
        select(InstallmentPlan)
        .where(InstallmentPlan.client_id == client_id)
        .order_by(InstallmentPlan.created_at.desc(), InstallmentPlan.id.desc())
        .limit(1)
    )
    if plan is None:
        return None

    schedules = list(
        db.scalars(
            select(PaymentSchedule).where(PaymentSchedule.installment_plan_id == plan.id)
        )
    )
    if schedules:
        return sum((item.planned_amount for item in schedules), Decimal("0.00"))
    return plan.total_amount


def contract_totals_by_client(
    db: Session,
    client_ids: list[UUID],
) -> dict[UUID, Decimal | None]:
    if not client_ids:
        return {}

    plans = list(
        db.scalars(select(InstallmentPlan).where(InstallmentPlan.client_id.in_(client_ids), InstallmentPlan.is_current()))
    )
    plan_by_client = {plan.client_id: plan for plan in plans}
    plan_ids = [plan.id for plan in plans]

    schedule_totals: dict[UUID, Decimal] = {}
    if plan_ids:
        rows = db.execute(
            select(InstallmentPlan.client_id, func.sum(PaymentSchedule.planned_amount))
            .join(PaymentSchedule, PaymentSchedule.installment_plan_id == InstallmentPlan.id)
            .where(InstallmentPlan.id.in_(plan_ids))
            .group_by(InstallmentPlan.client_id)
        )
        schedule_totals = {client_id: total for client_id, total in rows}

    result: dict[UUID, Decimal | None] = {}
    for client_id in client_ids:
        if client_id in schedule_totals:
            result[client_id] = schedule_totals[client_id]
        elif client_id in plan_by_client:
            result[client_id] = plan_by_client[client_id].total_amount
        else:
            result[client_id] = None
    return result


def sum_active_contract_totals(db: Session, clients: list[Client]) -> Decimal:
    active_bankruptcy_ids = [
        client.id
        for client in clients
        if client.status == ClientStatus.ACTIVE
        and client.engagement_stage == EngagementStage.BANKRUPTCY
    ]
    if not active_bankruptcy_ids:
        return Decimal("0.00")

    schedules = list(
        db.scalars(
            select(PaymentSchedule)
            .join(InstallmentPlan, InstallmentPlan.id == PaymentSchedule.installment_plan_id)
            .where(InstallmentPlan.client_id.in_(active_bankruptcy_ids), InstallmentPlan.is_current())
        )
    )
    return sum((item.planned_amount for item in schedules), Decimal("0.00"))
