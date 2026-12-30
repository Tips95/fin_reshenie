from datetime import date, timedelta
from decimal import Decimal
from uuid import UUID

from pydantic import BaseModel
from sqlalchemy import case, func, or_, select
from sqlalchemy.orm import Session

from app.core.time import local_day_bounds, local_today
from app.models.civil_case import CivilCase, CivilCasePayment
from app.models.client import Client
from app.models.client_questionnaire import ClientQuestionnaire as Lead
from app.models.document_collection import DocumentCollection
from app.models.enums import DocumentCollectionStatus, EngagementStage, LeadStatus, TaskStatus
from app.models.manager_task import ManagerTask
from app.models.payment import Payment
from app.models.user import User
from app.services.phone import month_bounds


class Visit(BaseModel):
    id: UUID
    name: str
    manager: str | None
    confirmed: bool
    arrived: bool


class OwnerOverview(BaseModel):
    month: str
    previous_month: str
    daily: list[Decimal]
    previous: list[Decimal]
    previous_contracts: int
    leads: int
    booked: int
    arrived: int
    signed: int
    pending: int
    missed: int
    late_tasks: int
    visits: list[Visit]


def _receipts(db: Session, org: UUID, start: date, end: date) -> list[Decimal]:
    # Same cash basis as DashboardSummary.cash_in_this_month, including archived clients.
    amounts = [Decimal("0.00")] * ((end - start).days + 1)
    client_scope = (Client.organization_id == org, Client.is_deleted.is_(False))
    day = Payment.payment_date
    signed = case((Payment.is_refund, -Payment.amount), else_=Payment.amount)
    payments = select(day, func.sum(signed)).join(Client, Client.id == Payment.client_id).where(
        *client_scope, Payment.is_deleted.is_(False), day.between(start, end),
    ).group_by(day)
    day = DocumentCollection.paid_date
    collections = select(day, func.sum(DocumentCollection.collection_fee)).join(
        Client, Client.id == DocumentCollection.client_id,
    ).where(
        *client_scope, DocumentCollection.status == DocumentCollectionStatus.PAID, day.between(start, end),
    ).group_by(day)
    day = CivilCasePayment.payment_date
    civil = select(day, func.sum(CivilCasePayment.amount)).where(
        CivilCasePayment.organization_id == org, day.between(start, end),
    ).group_by(day)
    for paid_on, amount in db.execute(payments.union_all(collections, civil)):
        amounts[(paid_on - start).days] += amount
    return amounts


def owner_overview(db: Session, user: User, month: str) -> OwnerOverview:
    today = local_today()
    org = user.organization_id
    start, end = month_bounds(month)
    prev_end = start - timedelta(days=1)
    prev = prev_end.replace(day=1)
    days = (start - prev).days
    receipts = _receipts(db, org, prev, end)
    previous_contracts = db.scalar(select(func.count(Client.id)).where(
        Client.organization_id == org, Client.is_deleted.is_(False),
        Client.engagement_stage == EngagementStage.BANKRUPTCY, Client.contract_date.between(prev, prev_end),
    ))

    # Follow the same cohort through all steps. A remote contract is not an office visit.
    scope = (Lead.organization_id == org, Lead.archived_at.is_(None))
    arrived = Lead.showed_at.is_not(None)
    booked = or_(Lead.appointment_at.is_not(None), arrived)
    signed = or_(
        select(Client.id).where(
            Client.organization_id == org, Client.id == Lead.client_id,
            Client.is_deleted.is_(False), Client.engagement_stage == EngagementStage.BANKRUPTCY,
        ).exists(),
        select(CivilCase.id).where(CivilCase.organization_id == org, CivilCase.questionnaire_id == Lead.id).exists(),
    )
    leads, bookings, visits, contracts = db.execute(select(
        func.count(Lead.id), func.count().filter(booked), func.count().filter(arrived),
        func.count().filter(arrived, signed),
    ).where(
        *scope, Lead.created_at >= local_day_bounds(start)[0], Lead.created_at < local_day_bounds(end)[1],
    )).one()

    active = Lead.lead_status.notin_([LeadStatus.UNQUALIFIED, LeadStatus.CONVERTED])
    second_miss = (Lead.lead_status == LeadStatus.UNQUALIFIED) & (Lead.unqualified_reason == "Вторая неявка")
    pending, missed = db.execute(select(
        func.count(Lead.id).filter(active, Lead.pool_intake.is_(True), Lead.pool_accepted_at.is_(None)),
        func.count(Lead.id).filter(Lead.appointment_at < today, Lead.client_id.is_(None), or_(active, second_miss)),
    ).where(*scope, Lead.showed_at.is_(None))).one()
    late_tasks = db.scalar(select(func.count(ManagerTask.id)).join(Client, Client.id == ManagerTask.client_id).where(
        ManagerTask.organization_id == org, ManagerTask.status == TaskStatus.OPEN, ManagerTask.due_date < today,
        Client.organization_id == org, Client.is_deleted.is_(False), Client.archived_at.is_(None),
    ))
    appointments = db.execute(select(
        Lead.id, Lead.full_name, User.full_name, Lead.appointment_confirmed_at, Lead.showed_at,
    ).outerjoin(User, (User.id == Lead.assigned_manager_id) & (User.organization_id == org)).where(
        *scope, Lead.appointment_at == today, Lead.lead_status != LeadStatus.UNQUALIFIED,
        or_(Lead.lead_status != LeadStatus.CONVERTED, arrived),
    ).order_by(arrived, Lead.appointment_confirmed_at.is_not(None), Lead.created_at.desc()))
    return OwnerOverview(
        month=month, previous_month=prev.strftime("%Y-%m"), daily=receipts[days:], previous=receipts[:days],
        previous_contracts=previous_contracts, leads=leads, booked=bookings, arrived=visits, signed=contracts,
        pending=pending, missed=missed, late_tasks=late_tasks,
        visits=[Visit(id=key, name=name or "Без имени", manager=manager,
                      confirmed=confirmed is not None, arrived=shown is not None)
                for key, name, manager, confirmed, shown in appointments],
    )
