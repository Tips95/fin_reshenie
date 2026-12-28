from collections import deque
from functools import lru_cache
from threading import Lock
from time import monotonic

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, status
from sqlalchemy.orm import Session

from app.api.deps import get_current_active_user
from app.core.config import settings
from app.core.database import get_db
from app.models.user import User
from app.schemas.agent import AgentRegisterRequest, AgentSignupInfo
from app.schemas.auth import (
    LoginRequest,
    PasswordReset,
    PasswordResetChannel,
    PasswordResetRequest,
    RefreshRequest,
    RegisterRequest,
    TokenResponse,
    UserResponse,
)
from app.schemas.organization import organization_features
from app.services.accounts import register_organization
from app.services.password_recovery import request_recovery, reset_password
from app.services.recovery_delivery import channel_for
from app.services.agents import (
    find_signup_organization,
    inactive_agent_login_message,
    register_agent,
)
from app.services.auth import (
    authenticate_user,
    find_inactive_user,
    issue_tokens,
    refresh_access_token,
)

router = APIRouter()
_recovery_lock = Lock()


@lru_cache(maxsize=2048)
def _recovery_times(host: str) -> deque[float]:
    return deque(maxlen=30)


def _limit_recovery(request: Request) -> None:
    # Ограничиваем и запросы с неизвестными логинами до обращения к базе.
    with _recovery_lock:
        recent = _recovery_times(request.client.host if request.client else "unknown")
        now = monotonic()
        if len(recent) == recent.maxlen and now - recent[0] < 60:
            raise HTTPException(429, "Слишком много попыток. Попробуйте через минуту.")
        recent.append(now)


def _user_response(user: User) -> UserResponse:
    return UserResponse(
        id=user.id,
        organization_id=user.organization_id,
        organization_name=user.organization.name,
        organization_type=user.organization.organization_type,
        organization_features=organization_features(user.organization),
        full_name=user.full_name,
        phone=user.phone,
        email=user.email,
        role=user.role,
        is_active=user.is_active,
        is_agent_curator=user.is_agent_curator,
    )


@router.post("/request-password-reset", status_code=202, dependencies=[Depends(_limit_recovery)])
def post_request_password_reset(
    payload: PasswordResetRequest, tasks: BackgroundTasks,
) -> PasswordResetChannel:
    channel = channel_for(payload.login)
    if not channel:
        raise HTTPException(503, "Отправка кодов не настроена. Можно ввести код от руководителя.")
    tasks.add_task(request_recovery, payload.login, channel)
    return channel


@router.post("/reset-password", status_code=204, dependencies=[Depends(_limit_recovery)])
def post_reset_password(payload: PasswordReset, db: Session = Depends(get_db)) -> None:
    reset_password(db, payload)


@router.post("/login", response_model=TokenResponse)
def login(payload: LoginRequest, db: Session = Depends(get_db)) -> TokenResponse:
    user = authenticate_user(db, payload.login, payload.password)
    if user is None:
        message = inactive_agent_login_message(find_inactive_user(db, payload.login, payload.password))
        if message:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=message)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Неверный логин или пароль",
        )
    return issue_tokens(user)


@router.post("/register", response_model=TokenResponse, status_code=status.HTTP_201_CREATED)
def register(payload: RegisterRequest, db: Session = Depends(get_db)) -> TokenResponse:
    """Регистрирует компанию с её руководителем и сразу выдаёт токены."""
    if not settings.ALLOW_ORGANIZATION_SIGNUP:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Регистрация новых компаний закрыта",
        )
    owner = register_organization(
        db,
        organization_name=payload.organization_name,
        login=payload.login,
        password=payload.password,
        owner_name=payload.full_name,
    )
    return issue_tokens(owner)


@router.get("/agent-signup", response_model=AgentSignupInfo)
def agent_signup_info(db: Session = Depends(get_db)) -> AgentSignupInfo:
    organization = find_signup_organization(db)
    if organization is None:
        return AgentSignupInfo(open=False)
    return AgentSignupInfo(open=True, organization_name=organization.name)


@router.post("/register-agent", response_model=TokenResponse, status_code=status.HTTP_201_CREATED)
def register_agent_endpoint(
    payload: AgentRegisterRequest,
    db: Session = Depends(get_db),
) -> TokenResponse:
    """Удалённый менеджер принимает соглашение и сразу входит в кабинет."""
    return issue_tokens(register_agent(db, payload))


@router.post("/refresh", response_model=TokenResponse)
def refresh(payload: RefreshRequest, db: Session = Depends(get_db)) -> TokenResponse:
    return refresh_access_token(db, payload.refresh_token)


@router.get("/me", response_model=UserResponse)
def get_me(current_user: User = Depends(get_current_active_user)) -> UserResponse:
    return _user_response(current_user)
