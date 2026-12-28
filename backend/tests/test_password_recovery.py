from datetime import datetime, timedelta, timezone
from pathlib import Path
from runpy import run_path
from unittest.mock import MagicMock, Mock

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, update
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.auth import _recovery_times, router as auth
from app.api.users import router as users
from app.core.config import settings
from app.core.database import get_db
from app.core.security import get_password_hash
from app.models import Base, Organization, User
from app.models.audit_log import AuditLog
from app.models.enums import UserRole
from app.services import password_recovery, recovery_delivery
from app.services.auth import issue_tokens


@pytest.fixture(autouse=True)
def clear_limit():
    _recovery_times.cache_clear()
    yield
    _recovery_times.cache_clear()


@pytest.mark.parametrize("role", [UserRole.MANAGER, UserRole.AGENT])
def test_recover_manager(role):
    app = FastAPI()
    app.include_router(auth, prefix="/auth")
    app.include_router(users, prefix="/users")
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as db, TestClient(app) as http:
        app.dependency_overrides[get_db] = lambda: db
        org = Organization(name="Тест")
        owner = User(role=UserRole.OWNER, full_name="Руководитель", organization=org, password_hash="unused")
        staff = User(role=role, full_name="Менеджер", organization=org, email="test@example.org",
                     password_hash=get_password_hash("old-password"))
        outsider = User(role=UserRole.MANAGER, full_name="Чужой", organization=Organization(name="Другая"),
                        password_hash="unused")
        db.add_all([owner, staff, outsider])
        db.commit()
        old = issue_tokens(staff)
        admin = {"Authorization": f"Bearer {issue_tokens(owner).access_token}"}
        session = {"Authorization": f"Bearer {old.access_token}"}
        url = f"/users/{staff.id}/password-recovery"
        assert http.post(url, headers=session).status_code == 403
        assert http.post(f"/users/{outsider.id}/password-recovery", headers=admin).status_code == 404
        assert http.post(f"/users/{owner.id}/password-recovery", headers=admin).status_code == 400

        def issue():
            response = http.post(url, headers=admin)
            assert response.headers["cache-control"] == "no-store"
            return response.json()["code"]

        def reset(code, password="new-password"):
            return http.post("/auth/reset-password", json={"code": code, "password": password}).status_code

        first = issue()
        second = issue()
        assert reset(first) == 400
        staff.reset_expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
        db.commit()
        assert reset(second) == 400
        code = issue()
        assert reset(code, "tiny") == 422
        assert http.get("/auth/me", headers=session).status_code == 200
        assert reset(code.lower().replace("-", " ")) == 204
        assert reset(code) == 400
        assert http.get("/auth/me", headers=session).status_code == 401
        assert http.post("/auth/refresh", json={"refresh_token": old.refresh_token}).status_code == 401
        assert http.post("/auth/login", json={"login": staff.email, "password": "old-password"}).status_code == 401
        tokens = http.post("/auth/login", json={"login": staff.email, "password": "new-password"}).json()
        assert http.get("/auth/me", headers={"Authorization": "Bearer " + tokens["access_token"]}).status_code == 200
        code = issue()
        staff.is_active = False
        db.commit()
        assert reset(code) == 400
        assert http.post(url, headers=admin).status_code == 400
    engine.dispose()


def test_recovery_migration():
    script = Path(__file__).parents[1] / "alembic" / "versions" / "c1d2e3f4a32_password_recovery.py"
    migration = run_path(str(script))
    engine = create_engine("sqlite://")
    with engine.begin() as conn, Operations.context(MigrationContext.configure(conn)):
        conn.exec_driver_sql("CREATE TABLE users (id INTEGER PRIMARY KEY, password_hash TEXT)")
        conn.exec_driver_sql("INSERT INTO users VALUES (1, 'a'), (2, 'b')")
        migration["upgrade"]()
        assert conn.exec_driver_sql("SELECT session_nonce FROM users").all() == [(None,), (None,)]
        migration["downgrade"]()
        assert conn.exec_driver_sql("SELECT * FROM users ORDER BY id").all() == [(1, "a"), (2, "b")]
    engine.dispose()


@pytest.fixture
def recovery(monkeypatch):
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    monkeypatch.setattr(password_recovery, "SessionLocal", factory)
    monkeypatch.setattr(settings, "GREEN_API_URL", "https://7201.api.green-api.com")
    monkeypatch.setattr(settings, "GREEN_API_ID_INSTANCE", "1234")
    monkeypatch.setattr(settings, "GREEN_API_TOKEN_INSTANCE", "test-token")
    monkeypatch.setattr(settings, "SMTP_HOST", "")
    monkeypatch.setattr(settings, "PASSWORD_RESET_PUBLIC_URL", "https://office.example.org/")
    send = Mock()
    monkeypatch.setattr(recovery_delivery, "send_text_message", send)
    monkeypatch.setattr(recovery_delivery.smtplib, "SMTP_SSL", MagicMock())
    monkeypatch.setattr(recovery_delivery.smtplib, "SMTP", MagicMock())
    app = FastAPI()
    app.include_router(auth, prefix="/auth")

    def database():
        with factory() as db:
            yield db

    app.dependency_overrides[get_db] = database
    with factory() as db, TestClient(app) as http:
        staff = User(organization=Organization(name="Тест"), role=UserRole.MANAGER,
                     full_name="Менеджер", email="staff@example.org", phone="+7 (900) 000-00-01",
                     password_hash="unchanged")
        db.add(staff)
        db.commit()
        yield db, http, staff, send
    engine.dispose()


def request_code(http, login="8 (900) 000-00-01"):
    return http.post("/auth/request-password-reset", json={"login": login})


@pytest.mark.parametrize("role", [UserRole.MANAGER, UserRole.AGENT, UserRole.HEAD_MANAGER])
def test_self_service_whatsapp(recovery, role):
    db, http, staff, send = recovery
    staff.role = role
    staff.organization.green_api_url = "https://untrusted.example.org"
    staff.organization.green_api_id_instance = "9999"
    staff.organization.green_api_token_instance = "other-token"
    db.commit()
    old = issue_tokens(staff)
    result = request_code(http)
    assert result.status_code == 202
    assert result.json() == {"channel": "whatsapp"}
    send.assert_called_once()
    number, message = send.call_args.args
    assert number == "+79000000001"
    assert send.call_args.kwargs["credentials"].api_token == "test-token"
    code = message.splitlines()[2]
    assert f"https://office.example.org/login#reset={code}" in message
    assert code not in result.text
    db.refresh(staff)
    assert staff.password_hash == "unchanged"
    assert staff.reset_digest and code.replace("-", "") not in staff.reset_digest
    assert db.scalars(select(AuditLog.new_value)).all() == ["requested"]
    # Запрос по другому логину того же сотрудника не обходит паузу.
    assert request_code(http, "STAFF@example.org").json() == result.json()
    send.assert_called_once()
    change = {"code": code, "password": "new-password"}
    assert http.post("/auth/reset-password", json=change).status_code == 204
    assert http.post("/auth/reset-password", json=change).status_code == 400
    assert http.post("/auth/refresh", json={"refresh_token": old.refresh_token}).status_code == 401
    for login in ("+79000000001", "STAFF@example.org"):
        assert http.post("/auth/login", json={"login": login, "password": "new-password"}).status_code == 200


@pytest.mark.parametrize("port", [465, 587])
def test_email_only_manager(recovery, monkeypatch, port):
    db, http, staff, send = recovery
    staff.phone = None
    db.commit()
    monkeypatch.setattr(settings, "SMTP_HOST", "mail.example.org")
    monkeypatch.setattr(settings, "SMTP_PORT", port)
    monkeypatch.setattr(settings, "SMTP_USER", "office@example.org")
    monkeypatch.setattr(settings, "SMTP_PASSWORD", "test-smtp")
    monkeypatch.setattr(settings, "SMTP_FROM", "")
    monkeypatch.setattr(settings, "PASSWORD_RESET_PUBLIC_URL", "")
    response = request_code(http, "STAFF@example.org")
    assert response.status_code == 202 and response.json() == {"channel": "email"}
    send.assert_not_called()
    smtp = recovery_delivery.smtplib.SMTP_SSL if port == 465 else recovery_delivery.smtplib.SMTP
    server = smtp.return_value
    if port == 587:
        server.starttls.assert_called_once()
    server.login.assert_called_once_with("office@example.org", "test-smtp")
    message = server.send_message.call_args.args[0]
    assert message["To"] == staff.email
    assert server.send_message.call_args.kwargs["to_addrs"] == [staff.email]
    assert "/login" not in message.get_content()
    code = message.get_content().splitlines()[2]
    assert http.post("/auth/reset-password", json={"code": code, "password": "new-password"}).status_code == 204


@pytest.mark.parametrize("case", ["inactive", "deleted", "owner", "missing", "ambiguous", "no_phone"])
def test_does_not_disclose_or_send_to_ineligible_account(recovery, case):
    db, http, staff, send = recovery
    login = staff.email
    if case == "inactive":
        staff.is_active = False
    elif case == "deleted":
        staff.deleted_at = datetime.now(timezone.utc)
    elif case == "owner":
        staff.role = UserRole.OWNER
    elif case == "missing":
        login = "unknown@example.org"
    elif case == "ambiguous":
        db.add(User(organization=staff.organization, role=UserRole.AGENT, phone="+79000000001",
                    full_name="Другой", password_hash="unused"))
    else:
        staff.phone = None
    db.commit()
    response = request_code(http, login)
    assert response.status_code == 202 and response.json() == {"channel": "whatsapp"}
    send.assert_not_called()
    db.refresh(staff)
    assert staff.reset_digest is None


def test_code_issued_by_owner_survives_public_request(recovery):
    db, http, staff, send = recovery
    owner = User(role=UserRole.OWNER, full_name="Руководитель", organization=staff.organization,
                 password_hash="unused")
    db.add(owner)
    db.commit()
    ticket = password_recovery.issue_recovery(db, owner, staff)
    assert request_code(http).status_code == 202
    send.assert_not_called()
    assert http.post("/auth/reset-password", json={"code": ticket["code"], "password": "new-password"}).status_code == 204


def test_delivery_failure_is_private_and_rate_limited(recovery, caplog):
    db, http, staff, send = recovery
    send.side_effect = RuntimeError("sensitive provider response")
    assert request_code(http, staff.email).status_code == 202
    assert "sensitive provider response" not in caplog.text
    db.refresh(staff)
    assert staff.reset_digest is None and staff.reset_expires_at is None and staff.password_hash == "unchanged"
    request_code(http)
    send.assert_called_once()
    send.side_effect = None
    for _ in range(4):
        db.execute(update(AuditLog).values(changed_at=datetime.now(timezone.utc) - timedelta(minutes=2)))
        db.commit()
        request_code(http, staff.email)
    assert send.call_count == 4
    first = send.call_args_list[1].args[1].splitlines()[2]
    assert http.post("/auth/reset-password", json={"code": first, "password": "new-password"}).status_code == 400


def test_no_trusted_channel(recovery, monkeypatch):
    db, http, staff, send = recovery
    monkeypatch.setattr(settings, "GREEN_API_URL", "http://untrusted.example.org")
    assert request_code(http).status_code == 503
    assert request_code(http, "unknown@example.org").status_code == 503
    send.assert_not_called()


def test_limit_unknown_logins(recovery):
    _, http, _, send = recovery
    for i in range(30):
        assert request_code(http, f"unknown{i}@example.org").status_code == 202
    assert request_code(http).status_code == 429
    send.assert_not_called()
