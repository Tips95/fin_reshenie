from datetime import date, datetime
from typing import Annotated
from uuid import UUID

from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator, model_validator

from app.models.enums import UserRole
from app.schemas.agent import normalize_telegram
from app.services.validation import validate_full_name, validate_phone_optional


class UserCreate(BaseModel):
    full_name: str = Field(min_length=1, max_length=255)
    phone: str | None = Field(default=None, max_length=32)
    email: EmailStr | None = None
    telegram: str | None = Field(default=None, max_length=64)
    password: str = Field(min_length=6, max_length=128)
    role: UserRole
    is_active: bool = True
    is_agent_curator: bool = False

    @field_validator("full_name")
    @classmethod
    def check_full_name(cls, value: str) -> str:
        return validate_full_name(value)

    @field_validator("phone")
    @classmethod
    def check_phone(cls, value: str | None) -> str | None:
        return validate_phone_optional(value)

    @field_validator("telegram")
    @classmethod
    def check_telegram(cls, value: str | None) -> str | None:
        return normalize_telegram(value)


class LeadSchedule(BaseModel):
    """Одна смена в пределах дня, время московское, отпуск по указанную дату включительно."""

    days: list[Annotated[int, Field(ge=0, le=6)]] = Field(min_length=1, max_length=7)
    start: str = Field(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")
    end: str = Field(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")
    away_until: date | None = None

    @model_validator(mode="after")
    def validate_shift(self) -> "LeadSchedule":
        if self.start >= self.end:
            raise ValueError("Окончание смены должно быть позже начала")
        self.days = sorted(set(self.days))
        return self


class LeadDistributionUpdate(BaseModel):
    shares: dict[UUID, Annotated[int, Field(strict=True, ge=0, le=100)]] | None

    @field_validator("shares")
    @classmethod
    def validate_total(cls, value: dict[UUID, int] | None) -> dict[UUID, int] | None:
        if value is not None and sum(value.values()) != 100:
            raise ValueError("Сумма долей должна составлять 100%")
        return value


class DistributionManager(BaseModel):
    id: UUID
    full_name: str
    in_lead_rotation: bool
    on_shift: bool


class LeadDistributionResponse(BaseModel):
    shares: dict[UUID, int] | None
    managers: list[DistributionManager]


class UserUpdate(BaseModel):
    full_name: str | None = Field(default=None, min_length=1, max_length=255)
    phone: str | None = Field(default=None, max_length=32)
    email: EmailStr | None = None
    telegram: str | None = Field(default=None, max_length=64)
    password: str | None = Field(default=None, min_length=6, max_length=128)
    role: UserRole | None = None
    is_active: bool | None = None
    is_agent_curator: bool | None = None
    in_lead_rotation: bool | None = None
    lead_schedule: LeadSchedule | None = None

    @field_validator("telegram")
    @classmethod
    def check_telegram(cls, value: str | None) -> str | None:
        return normalize_telegram(value)


    @field_validator("full_name")
    @classmethod
    def check_full_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_full_name(value)

    @field_validator("phone")
    @classmethod
    def check_phone(cls, value: str | None) -> str | None:
        return validate_phone_optional(value)


class UserResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    organization_id: UUID
    full_name: str
    phone: str | None
    email: str | None
    telegram: str | None = None
    role: UserRole
    is_active: bool
    is_agent_curator: bool = False
    in_lead_rotation: bool = True
    lead_schedule: LeadSchedule | None = None
    created_at: datetime
