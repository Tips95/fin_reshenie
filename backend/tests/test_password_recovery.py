from datetime import datetime, timedelta, timezone
from pathlib import Path
from runpy import run_path

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.auth import router as auth
from app.api.users import router as users
from app.core.database import get_db
from app.core.security import get_password_hash
from app.models import Base, Organization, User
from app.models.enums import UserRole
from app.services.auth import issue_tokens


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
