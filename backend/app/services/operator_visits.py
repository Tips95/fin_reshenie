from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.time import local_day_bounds
from app.models.client import CALL_CENTER_RATES_FROM
from app.models.client_questionnaire import ClientQuestionnaire
from app.services.phone import normalize_phone


def credited_visits(db: Session, organization_id: UUID):
    """Первая явка по номеру в организации, независимо от последующей сделки."""
    lead = ClientQuestionnaire
    since, _ = local_day_bounds(CALL_CENTER_RATES_FROM)
    visits = select(
        lead.id, lead.brought_by_id, lead.showed_at, lead.phone, lead.full_name,
    ).where(
        lead.organization_id == organization_id,
        lead.showed_at >= since,
        lead.brought_by_id.is_not(None),
    ).order_by(lead.showed_at, lead.id)
    seen = set()
    for visit in db.execute(visits):
        key = normalize_phone(visit.phone) or visit.id
        if key not in seen:
            seen.add(key)
            yield visit
