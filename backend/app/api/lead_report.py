"""Read-only cohort report for leads entered through the call centre."""

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from app.api.deps import require_roles
from app.core.database import get_db
from app.core.time import local_day_bounds, local_today
from app.models.civil_case import CivilCase, CivilCasePayment
from app.models.client import Client
from app.models.client_questionnaire import ClientQuestionnaire, PoolLeadAssignment, QuestionnaireCall
from app.models.enums import LeadCallOutcome, LeadStatus, UserRole
from app.models.payment import Payment
from app.models.user import User
from app.services.manager_first_commissions import contract_client_filters
from app.services.questionnaires import POOL_ACCEPT_WINDOW, ensure_bankruptcy_org

router = APIRouter()
require_report_user = require_roles(UserRole.OWNER, UserRole.HEAD_MANAGER, UserRole.OPERATOR)


class LeadMetrics(BaseModel):
    leads: int = 0
    assignments: int = 0
    accepted_in_time: int = 0
    missed_calls: int = 0
    appointments: int = 0
    collections: int = 0
    lost: int = 0
    attempted: int = 0
    attempted_within_20m: int = 0
    answered: int = 0
    visits: int = 0
    contracts: int = 0
    first_payments: int = 0
    net_revenue: Decimal = Decimal("0.00")
    contract_conversion_pct: float | None = None
    payment_conversion_pct: float | None = None
    avg_first_call_minutes: float | None = None


class ManagerMetrics(LeadMetrics):
    manager_id: UUID | None
    manager_name: str


class SourceMetrics(LeadMetrics):
    source: str | None


class LeadReport(BaseModel):
    date_from: date
    date_to: date
    source: str | None
    available_sources: list[str]
    totals: LeadMetrics
    by_manager: list[ManagerMetrics]
    by_source: list[SourceMetrics]
    loss_reasons: dict[str, int]


@router.get("/{lead_id}/assignments")
def assignment_history(
    lead_id: UUID,
    user: User = Depends(require_roles(UserRole.OWNER, UserRole.HEAD_MANAGER, UserRole.OPERATOR, UserRole.MANAGER)),
    db: Session = Depends(get_db),
) -> list[dict]:
    ensure_bankruptcy_org(user)
    q, a = ClientQuestionnaire, PoolLeadAssignment
    stmt = (
        select(User.full_name, a.assigned_at, a.accepted_at, a.released_at, a.release_reason)
        .select_from(a).join(q, q.id == a.questionnaire_id).join(User, User.id == a.manager_id)
        .where(q.id == lead_id, q.organization_id == user.organization_id, q.pool_intake.is_(True),
               q.archived_at.is_(None), a.organization_id == user.organization_id,
               User.organization_id == user.organization_id)
        .order_by(a.assigned_at, a.id)
    )
    if user.role == UserRole.MANAGER:
        stmt = stmt.where(q.assigned_manager_id == user.id)
    return [dict(row) for row in db.execute(stmt).mappings()]


def _utc(value: datetime) -> datetime:
    # SQLite drops tzinfo, PostgreSQL returns an aware timestamp.
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


class _Bucket:
    def __init__(self) -> None:
        self.metrics = LeadMetrics()
        self.call_seconds = 0.0

    def add_lead(self, assignments, delay: timedelta | None, attempts) -> None:
        self.metrics.leads += 1
        self.metrics.assignments += len(assignments)
        self.metrics.accepted_in_time += sum(
            1 for row in assignments if row.accepted_at and
            timedelta(0) <= _utc(row.accepted_at) - _utc(row.assigned_at) <= POOL_ACCEPT_WINDOW
        )
        self.metrics.answered += int(any(call.outcome == LeadCallOutcome.ANSWERED for call in attempts))
        self.metrics.missed_calls += sum(call.outcome == LeadCallOutcome.NO_ANSWER for call in attempts)
        if delay is not None:
            self.metrics.attempted += 1
            self.metrics.attempted_within_20m += int(delay <= POOL_ACCEPT_WINDOW)
            self.call_seconds += delay.total_seconds()

    def result(self) -> LeadMetrics:
        row = self.metrics
        if row.leads:
            row.contract_conversion_pct = round(100 * row.contracts / row.leads, 1)
            row.payment_conversion_pct = round(100 * row.first_payments / row.leads, 1)
        if row.attempted:
            row.avg_first_call_minutes = round(self.call_seconds / row.attempted / 60, 1)
        return row


def _contract_results(db: Session, org: UUID, cohort) -> dict[UUID, tuple[bool, Decimal]]:
    """Aggregate payments before joining the funnel, including contracts with no payments."""
    signed_amount = case((Payment.is_refund, -Payment.amount), else_=Payment.amount)
    bankruptcy = (
        select(
            Client.id,
            func.min(case((~Payment.is_refund & (Payment.amount > 0), Payment.payment_date))),
            func.sum(signed_amount),
        )
        .outerjoin(Payment, (Payment.client_id == Client.id) & ~Payment.is_deleted)
        .where(*contract_client_filters(org), Client.id.in_(select(cohort.c.client_id)))
        .group_by(Client.id)
    )
    civil = (
        select(
            CivilCase.id,
            func.min(case((CivilCasePayment.amount > 0, CivilCasePayment.payment_date))),
            func.sum(CivilCasePayment.amount),
        )
        .outerjoin(
            CivilCasePayment,
            (CivilCasePayment.civil_case_id == CivilCase.id)
            & (CivilCasePayment.organization_id == org),
        )
        .where(CivilCase.organization_id == org, CivilCase.id.in_(select(cohort.c.civil_case_id)))
        .group_by(CivilCase.id)
    )
    return {
        key: (first_date is not None, amount or Decimal("0.00"))
        for key, first_date, amount in db.execute(bankruptcy.union_all(civil))
    }


@router.get("", response_model=LeadReport)
def get_lead_report(
    date_from: date | None = None,
    date_to: date | None = None,
    source: str | None = Query(default=None, max_length=100),
    current_user: User = Depends(require_report_user),
    db: Session = Depends(get_db),
) -> LeadReport:
    """Period selects lead creation dates (MSK); outcomes are current, not cut off at date_to.

    Omit source for all leads, send an empty string for leads without a source.
    """
    ensure_bankruptcy_org(current_user)
    org = current_user.organization_id
    end = date_to or local_today()
    start = date_from or date.fromordinal(max(1, end.toordinal() - 29))
    if start > end or (end - start).days >= 366 or start == date.min or end == date.max:
        raise HTTPException(status_code=422, detail="Выберите период от 1 до 366 дней")
    q = ClientQuestionnaire
    filters = (
        q.organization_id == org,
        q.pool_intake.is_(True),
        q.created_at >= local_day_bounds(start)[0],
        q.created_at < local_day_bounds(end)[1],
    )
    # Group spelling variants of a free-text source, preserving a display label.
    labels: dict[str, str] = {}
    raw_sources = db.scalars(select(q.lead_source).where(*filters).distinct().order_by(q.lead_source)).all()
    for raw in raw_sources:
        if raw and raw.strip():
            labels.setdefault(raw.strip().casefold(), raw.strip())
    source = source.strip() if source is not None else None
    if source is not None:
        matches = [
            raw for raw in raw_sources if raw is not None and raw.strip().casefold() == source.casefold()
        ]
        condition = q.lead_source.in_(matches)
        filters += (condition if source else condition | q.lead_source.is_(None),)
    cohort = select(
        q.id, q.created_at, q.lead_source, q.assigned_manager_id, q.pool_assigned_at,
        q.pool_accepted_at, q.appointment_at, q.lead_status, q.unqualified_reason, q.archived_at,
        q.showed_at, q.client_id, q.civil_case_id.label("civil_case_id"),
    ).where(*filters).subquery()

    names = dict(db.execute(select(User.id, User.full_name).where(User.organization_id == org)).all())
    a = PoolLeadAssignment
    assignments = defaultdict(list)
    for assignment in db.scalars(
        select(a).join(cohort, cohort.c.id == a.questionnaire_id)
        .where(a.organization_id == org).order_by(a.assigned_at)
    ):
        assignments[assignment.questionnaire_id].append(assignment)
    c = QuestionnaireCall
    calls = defaultdict(list)
    for call in db.execute(
        select(c.questionnaire_id, c.created_by_id, c.created_at, c.outcome)
        .join(cohort, cohort.c.id == c.questionnaire_id)
        .where(c.organization_id == org, c.created_at >= cohort.c.created_at)
        .order_by(c.created_at)
    ):
        calls[call.questionnaire_id].append(call)

    contracts = _contract_results(db, org, cohort)
    totals = _Bucket()
    managers: dict[UUID | None, _Bucket] = defaultdict(_Bucket)
    sources: dict[str | None, _Bucket] = defaultdict(_Bucket)
    reasons: dict[str, int] = defaultdict(int)
    for lead in db.execute(select(cohort).order_by(cohort.c.created_at, cohort.c.id)):
        label = labels.get((lead.lead_source or "").strip().casefold())
        leads_by_source = sources[label]
        history = assignments[lead.id]
        owner = lead.assigned_manager_id if lead.assigned_manager_id in names else None
        # Legacy leads may have a current assignment but no history. Never backfill on GET.
        if not history and owner and lead.pool_assigned_at:
            history.append(a(manager_id=owner, assigned_at=lead.pool_assigned_at, accepted_at=lead.pool_accepted_at))
        attempts = calls[lead.id]
        delay = _utc(attempts[0].created_at) - _utc(lead.created_at) if attempts else None
        for bucket in (totals, leads_by_source):
            bucket.add_lead(history, delay, attempts)

        # Each manager sees a lead once, even if it returned to them. Only count
        # their own calls during their assignments; a hand-off does not reset the cohort SLA.
        windows = defaultdict(list)
        for assignment in history:
            manager_id = assignment.manager_id if assignment.manager_id in names else None
            windows[manager_id].append(assignment)
        windows.setdefault(owner, [])
        for manager_id, periods in windows.items():
            own = [
                call for call in attempts
                if call.created_by_id == manager_id and manager_id is not None
                and any(
                    _utc(p.assigned_at) <= _utc(call.created_at)
                    and (not p.released_at or _utc(call.created_at) < _utc(p.released_at))
                    for p in periods
                )
            ]
            delay = _utc(own[0].created_at) - _utc(periods[0].assigned_at) if own else None
            managers[manager_id].add_lead(periods, delay, own)
        # Attribute business outcomes only to the final manager, not every assignee.
        contract_id = lead.civil_case_id or lead.client_id
        result = contracts.pop(contract_id, None)
        lost = lead.lead_status == LeadStatus.UNQUALIFIED and not lead.archived_at
        if lost:
            reasons[(lead.unqualified_reason or "").strip() or "Не указано"] += 1
        for bucket in (totals, leads_by_source, managers[owner]):
            row = bucket.metrics
            row.lost += int(lost)
            row.appointments += int(lead.appointment_at is not None)
            row.collections += int(lead.client_id is not None)
            row.visits += int(lead.showed_at is not None)
            if result is not None:
                row.contracts += 1
                row.first_payments += int(result[0])
                row.net_revenue += result[1]

    return LeadReport(
        date_from=start, date_to=end, source=source,
        loss_reasons=dict(sorted(reasons.items(), key=lambda item: -item[1])),
        available_sources=sorted(labels.values(), key=str.casefold),
        totals=totals.result(),
        by_manager=[
            ManagerMetrics(
                manager_id=key,
                manager_name=names.get(key, "Без ответственного"),
                **bucket.result().model_dump(),
            )
            for key, bucket in sorted(managers.items(), key=lambda pair: -pair[1].metrics.leads)
        ],
        by_source=[
            SourceMetrics(source=key, **bucket.result().model_dump())
            for key, bucket in sorted(sources.items(), key=lambda pair: -pair[1].metrics.leads)
        ],
    )
