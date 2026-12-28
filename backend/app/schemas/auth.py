from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from app.models.enums import OrganizationType, UserRole
from app.schemas.organization import OrganizationFeatures


class LoginRequest(BaseModel):
    login: str = Field(min_length=1, description="Email или телефон")
    password: str = Field(min_length=1)


class PasswordResetRequest(BaseModel):
    login: str = Field(min_length=1, max_length=255)


class PasswordResetChannel(BaseModel):
    channel: Literal["email", "whatsapp"]


class PasswordReset(BaseModel):
    code: str = Field(max_length=80)
    password: str = Field(max_length=128)


class RegisterRequest(BaseModel):
    """Регистрация компании: название, логин и пароль. Имя руководителя
    необязательно — его можно заполнить позже в «Команде»."""

    organization_name: str = Field(min_length=2, max_length=255)
    login: str = Field(min_length=3, max_length=255, description="Email или телефон")
    password: str = Field(min_length=6, max_length=128)
    full_name: str | None = Field(default=None, max_length=255)


class RefreshRequest(BaseModel):
    refresh_token: str = Field(min_length=1)


class TokenResponse(BaseModel):
    access_token: str
    refresh_token: str
    token_type: str = "bearer"


class UserResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    organization_id: UUID
    organization_name: str
    organization_type: OrganizationType
    organization_features: OrganizationFeatures
    full_name: str
    phone: str | None
    email: str | None
    role: UserRole
    is_active: bool
    is_agent_curator: bool = False
