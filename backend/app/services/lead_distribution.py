from datetime import datetime
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.time import local_now
from app.models.enums import AuditAction, UserRole
from app.models.lead_distribution import LeadDistribution
from app.models.organization import Organization
from app.models.user import User
from app.schemas.user import DistributionManager, LeadDistributionResponse, LeadDistributionUpdate, LeadSchedule
from app.services.audit import log_audit

POOL_ASSIGN_ROLES = (UserRole.MANAGER, UserRole.HEAD_MANAGER)


def on_shift(person: User, now: datetime) -> bool:
    if person.lead_schedule is None:
        return True
    try:
        schedule = LeadSchedule.model_validate(person.lead_schedule)
    except ValueError:
        return False
    return (
        now.weekday() in schedule.days
        and schedule.start <= now.strftime("%H:%M") < schedule.end
        and (schedule.away_until is None or now.date() > schedule.away_until)
    )


def pool_managers(organization_id: UUID):
    return select(User).where(
        User.organization_id == organization_id,
        User.deleted_at.is_(None),
        User.is_active.is_(True),
        User.role.in_(POOL_ASSIGN_ROLES),
    )


def distribution_for_update(db: Session, organization_id: UUID) -> LeadDistribution | None:
    return db.scalar(
        select(LeadDistribution).where(LeadDistribution.organization_id == organization_id)
        .with_for_update().execution_options(populate_existing=True)
    )


def get_distribution(db: Session, owner: User) -> LeadDistributionResponse:
    rule = db.get(LeadDistribution, owner.organization_id)
    people = db.scalars(pool_managers(owner.organization_id).order_by(User.full_name, User.id)).all()
    now = local_now()
    return LeadDistributionResponse(
        shares={p.id: rule.shares.get(str(p.id), 0) for p in people} if rule else None,
        managers=[
            DistributionManager(id=p.id, full_name=p.full_name, in_lead_rotation=p.in_lead_rotation,
                                on_shift=on_shift(p, now))
            for p in people
        ],
    )


def save_distribution(db: Session, owner: User, payload: LeadDistributionUpdate) -> LeadDistributionResponse:
    org_id = owner.organization_id
    # Сериализуем и первое включение, когда настроек у организации ещё нет.
    db.scalar(select(Organization.id).where(Organization.id == org_id).with_for_update())
    rule = distribution_for_update(db, org_id)
    before = rule.shares if rule else None
    after = None
    if payload.shares is not None:
        ids = set(db.scalars(pool_managers(org_id).with_only_columns(User.id)))
        if set(payload.shares) != ids:
            raise HTTPException(409, "Состав команды изменился. Откройте настройки заново.")
        after = {str(key): value for key, value in payload.shares.items()}
    if after != before:
        if after is None:
            db.delete(rule)
        elif rule is None:
            db.add(LeadDistribution(organization_id=org_id, shares=after))
        else:
            rule.shares = after
            rule.scores = {}
            rule.retry_scores = {}
        log_audit(db, user=owner, entity_type="organization", entity_id=org_id, action=AuditAction.UPDATE,
                  field_name="lead_distribution", old_value=before, new_value=after)
    db.commit()
    return get_distribution(db, owner)


def weighted_assignee(
    db: Session, rule: LeadDistribution, people: list[User], *, retry: bool,
) -> User | None:
    """Плавная взвешенная очередь. Отсутствующие не копят долги за пропущенные смены."""
    eligible = [p for p in people if rule.shares.get(str(p.id), 0) > 0]
    if not eligible:
        return None
    # Повторные назначения после таймаута не влияют на доли новых заявок.
    scores = (rule.retry_scores if retry else rule.scores).copy()
    total = 0
    for person in eligible:
        key = str(person.id)
        weight = rule.shares[key]
        scores[key] = scores.get(key, 0) + weight
        total += weight
    selected = min(eligible, key=lambda p: (-scores[str(p.id)], p.full_name.casefold(), str(p.id)))
    scores[str(selected.id)] -= total
    if retry:
        rule.retry_scores = scores
    else:
        rule.scores = scores
    # В одной транзакции могут истечь сразу несколько таймеров. В приложении autoflush выключен.
    db.flush([rule])
    return selected
