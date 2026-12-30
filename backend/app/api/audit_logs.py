from datetime import date, datetime, time, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy import and_, func, or_, select

from app.core.time import local_day_bounds
from app.models.enums import AuditAction
from app.models.operation import AuditDetail
from sqlalchemy.orm import Session, joinedload

from app.api.deps import get_current_active_user, require_owner
from app.core.database import get_db
from app.models.audit_log import AuditLog
from app.models.enums import UserRole
from app.models.installment_plan import InstallmentPlan
from app.models.payment_schedule import PaymentSchedule
from app.models.user import User
from app.schemas.audit_log import AuditLogResponse
from app.services.access import ensure_client_read_access

router = APIRouter()


def _to_response(
    entry: AuditLog,
    *,
    entity_label: str | None = None,
) -> AuditLogResponse:
    data = AuditLogResponse.model_validate(entry)
    if entry.changed_by_user is not None:
        data.changed_by_name = entry.changed_by_user.full_name
    data.entity_label = entity_label
    return data


def _schedule_month_map(db: Session, schedule_ids: list[UUID]) -> dict[UUID, int]:
    if not schedule_ids:
        return {}
    return {
        row_id: month_number
        for row_id, month_number in db.execute(
            select(PaymentSchedule.id, PaymentSchedule.month_number).where(
                PaymentSchedule.id.in_(schedule_ids)
            )
        )
    }


def _entity_label(
    entry: AuditLog,
    *,
    schedule_months: dict[UUID, int],
    employees: dict[UUID, str],
) -> str | None:
    if entry.entity_type == "user" and entry.entity_id in employees:
        return f"Сотрудник · {employees[entry.entity_id]}"
    if entry.entity_type == "client":
        return "Карточка клиента"
    if entry.entity_type == "bankruptcy":
        return "Банкротство"
    if entry.entity_type == "installment_plan":
        return "Договор / рассрочка"
    if entry.entity_type == "payment_schedule":
        month = schedule_months.get(entry.entity_id)
        return f"График · месяц {month}" if month is not None else "График платежей"
    if entry.entity_type == "payment":
        return "Платёж"
    if entry.entity_type == "civil_case":
        return "Гражданское дело"
    if entry.entity_type == "civil_case_payment":
        return "Оплата по гражданскому делу"
    if entry.entity_type == "payroll":
        return "Ведомость выплат"
    return None


def _enrich_entries(db: Session, entries: list[AuditLog], user: User) -> list[AuditLogResponse]:
    schedule_ids = [entry.entity_id for entry in entries if entry.entity_type == "payment_schedule"]
    schedule_months = _schedule_month_map(db, schedule_ids)
    employee_ids = [entry.entity_id for entry in entries if entry.entity_type == "user" and entry.field_name == "role"]
    employees = dict(db.execute(
        select(User.id, User.full_name).where(
            User.id.in_(employee_ids), User.organization_id == user.organization_id
        )
    ).all()) if employee_ids and user.role == UserRole.OWNER else {}
    return [
        _to_response(
            entry,
            entity_label=_entity_label(entry, schedule_months=schedule_months, employees=employees),
        )
        for entry in entries
    ]


@router.get("", response_model=list[AuditLogResponse])
def list_audit_logs(
    entity_type: str | None = Query(default=None),
    entity_id: UUID | None = Query(default=None),
    client_id: UUID | None = Query(
        default=None,
        description="Карточка + график + договор этого клиента",
    ),
    changed_by: UUID | None = Query(default=None),
    date_from: date | None = Query(default=None),
    date_to: date | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> list[AuditLogResponse]:
    stmt = (
        select(AuditLog)
        .options(joinedload(AuditLog.changed_by_user))
        .where(AuditLog.organization_id == current_user.organization_id)
        .order_by(AuditLog.changed_at.desc())
        .limit(limit)
    )

    if current_user.role != UserRole.OWNER:
        if client_id is None:
            return []
        stmt = stmt.where(AuditLog.entity_type != "payroll")
    if current_user.role not in (UserRole.OWNER, UserRole.CALL_CENTER):
        stmt = stmt.where(AuditLog.entity_type != "bankruptcy")
    if client_id is not None:
        ensure_client_read_access(db, current_user, client_id)
        schedule_ids = list(
            db.scalars(
                select(PaymentSchedule.id)
                .join(InstallmentPlan, InstallmentPlan.id == PaymentSchedule.installment_plan_id)
                .where(InstallmentPlan.client_id == client_id)
            )
        )
        plan_ids = list(
            db.scalars(select(InstallmentPlan.id).where(InstallmentPlan.client_id == client_id))
        )
        scopes = [
            and_(AuditLog.entity_type == "client", AuditLog.entity_id == client_id),
            and_(AuditLog.entity_type == "bankruptcy", AuditLog.entity_id == client_id),
        ]
        if schedule_ids:
            scopes.append(
                and_(
                    AuditLog.entity_type == "payment_schedule",
                    AuditLog.entity_id.in_(schedule_ids),
                )
            )
        if plan_ids:
            scopes.append(
                and_(
                    AuditLog.entity_type == "installment_plan",
                    AuditLog.entity_id.in_(plan_ids),
                )
            )
        stmt = stmt.where(or_(*scopes))
    else:
        if entity_type:
            stmt = stmt.where(AuditLog.entity_type == entity_type)
        if entity_id:
            stmt = stmt.where(AuditLog.entity_id == entity_id)

    if changed_by:
        stmt = stmt.where(AuditLog.changed_by == changed_by)
    if date_from:
        start = datetime.combine(date_from, time.min, tzinfo=timezone.utc)
        stmt = stmt.where(AuditLog.changed_at >= start)
    if date_to:
        end = datetime.combine(date_to, time.max, tzinfo=timezone.utc)
        stmt = stmt.where(AuditLog.changed_at <= end)

    entries = list(db.scalars(stmt).unique())
    return _enrich_entries(db, entries, current_user)


@router.get("/events")
def journal_events(
    q: str = Query(default="", max_length=200),
    entity_type: str | None = None,
    action: AuditAction | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
):
    """Page by event, keeping all raw entries available in the client history."""
    org = current_user.organization_id
    scope = AuditLog.organization_id == org
    # Match the detail or its parent before applying pagination.
    root = func.coalesce(AuditDetail.event_id, AuditLog.id)
    matches = select(root).select_from(AuditLog).outerjoin(
        AuditDetail, AuditDetail.detail_id == AuditLog.id,
    ).where(scope)
    if entity_type:
        matches = matches.where(AuditLog.entity_type == entity_type)
    if action:
        matches = matches.where(AuditLog.action == action)
    if date_from:
        matches = matches.where(AuditLog.changed_at >= local_day_bounds(date_from)[0])
    if date_to:
        matches = matches.where(AuditLog.changed_at < local_day_bounds(date_to)[1])
    term = q.strip().lower()
    if term:
        lower = func.lower
        if db.get_bind().dialect.name == "sqlite":
            db.connection().connection.driver_connection.create_function(
                "journal_lower", 1, lambda value: (value or "").lower(),
            )
            lower = func.journal_lower
        matches = matches.join(User, User.id == AuditLog.changed_by).where(
            User.organization_id == org, or_(*[
                lower(field).contains(term, autoescape=True)
                for field in (User.full_name, AuditLog.field_name, AuditLog.entity_type,
                              AuditLog.old_value, AuditLog.new_value)
            ]),
        )
    stmt = select(AuditLog).where(scope, AuditLog.id.in_(matches))
    total = db.scalar(stmt.with_only_columns(func.count(AuditLog.id)))
    events = list(db.scalars(stmt.options(joinedload(AuditLog.changed_by_user)).order_by(
        AuditLog.changed_at.desc(), AuditLog.id.desc(),
    ).offset((page - 1) * page_size).limit(page_size)))
    details = {}
    if events:
        rows = db.execute(select(AuditLog, AuditDetail.event_id).join(
            AuditDetail, AuditDetail.detail_id == AuditLog.id,
        ).options(joinedload(AuditLog.changed_by_user)).where(
            scope, AuditDetail.event_id.in_([e.id for e in events]),
        ))
        for row, event_id in rows:
            details.setdefault(event_id, []).append(_to_response(
                row, entity_label=_entity_label(row, schedule_months={}, employees={}),
            ))
    items = [{**entry.model_dump(), "details": details.get(entry.id, [])}
             for entry in _enrich_entries(db, events, current_user)]
    types = db.scalars(select(AuditLog.entity_type).where(scope).distinct().order_by(AuditLog.entity_type))
    return {"items": items, "total": total, "types": list(types), "actions": [a.value for a in AuditAction]}


@router.get("/recent", response_model=list[AuditLogResponse])
def list_recent_audit_logs(
    limit: int = Query(default=50, ge=1, le=200),
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> list[AuditLogResponse]:
    stmt = (
        select(AuditLog)
        .options(joinedload(AuditLog.changed_by_user))
        .where(AuditLog.organization_id == current_user.organization_id)
        .order_by(AuditLog.changed_at.desc())
        .limit(limit)
    )
    entries = list(db.scalars(stmt).unique())
    return _enrich_entries(db, entries, current_user)
