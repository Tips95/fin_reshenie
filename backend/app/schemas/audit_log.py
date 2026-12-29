from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, field_validator

from app.core.time import as_utc
from app.models.enums import AuditAction


class AuditLogResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    organization_id: UUID
    entity_type: str
    entity_id: UUID
    action: AuditAction
    field_name: str | None
    old_value: str | None
    new_value: str | None
    changed_by: UUID
    changed_by_name: str | None = None
    changed_at: datetime
    entity_label: str | None = None

    @field_validator("changed_at")
    @classmethod
    def utc_timestamp(cls, value: datetime) -> datetime:
        return as_utc(value)
