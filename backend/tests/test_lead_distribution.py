from pathlib import Path
from runpy import run_path

from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, inspect, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.users import router
from app.core.database import get_db
from app.models import AuditLog, Base, Organization, User
from app.models.enums import UserRole
from app.services.auth import issue_tokens


def test_distribution_owner_scope_and_validation():
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    app = FastAPI()
    app.include_router(router, prefix="/users")
    endpoint = "/users/lead-distribution"
    with Session(engine, expire_on_commit=False) as db, TestClient(app) as http:
        app.dependency_overrides[get_db] = lambda: db
        company = Organization(name="Компания")
        other = Organization(name="Другая")

        def person(role, org=company, active=True):
            user = User(organization=org, role=role, is_active=active, full_name="Тест", password_hash="unused")
            db.add(user)
            return user

        owner = person(UserRole.OWNER)
        manager = person(UserRole.MANAGER)
        head = person(UserRole.HEAD_MANAGER)
        operator = person(UserRole.OPERATOR)
        inactive = person(UserRole.MANAGER, active=False)
        outside = person(UserRole.MANAGER, other)
        other_owner = person(UserRole.OWNER, other)
        db.commit()
        a, b = str(manager.id), str(head.id)
        request = {"shares": {a: 70, b: 30}}

        def auth(user):
            return {"Authorization": f"Bearer {issue_tokens(user).access_token}"}

        for user in [manager, head, operator]:
            assert http.get(endpoint, headers=auth(user)).status_code == 403
            assert http.put(endpoint, json=request, headers=auth(user)).status_code == 403
        headers = auth(owner)
        assert http.get(endpoint, headers=headers).json()["shares"] is None
        result = http.put(endpoint, json=request, headers=headers)
        assert result.status_code == 200 and result.json()["shares"] == request["shares"]
        assert {p["id"] for p in result.json()["managers"]} == {a, b}
        assert http.get(endpoint, headers=auth(other_owner)).json()["shares"] is None
        for bad in [{a: 101, b: -1}, {a: 99, b: 0}, {a: 80, b: 40}, {a: 50.5, b: 49.5}, {a: True, b: 99}, {}]:
            assert http.put(endpoint, json={"shares": bad}, headers=headers).status_code == 422
        for extra in [inactive, outside, owner, operator]:
            bad = {a: 50, b: 40, str(extra.id): 10}
            assert http.put(endpoint, json={"shares": bad}, headers=headers).status_code == 409
        assert http.put(endpoint, json={"shares": {a: 100}}, headers=headers).status_code == 409
        assert http.get(endpoint, headers=headers).json()["shares"] == request["shares"]
        assert http.put(endpoint, json={"shares": None}, headers=headers).json()["shares"] is None
        entries = db.scalars(select(AuditLog).where(AuditLog.field_name == "lead_distribution")).all()
        assert len(entries) == 2 and all(entry.changed_by == owner.id for entry in entries)
    engine.dispose()


def test_distribution_migration_preserves_existing_data():
    path = Path(__file__).parents[1] / "alembic" / "versions" / "f4a5b6c7d35_lead_distribution.py"
    migration = run_path(str(path))
    engine = create_engine("sqlite://")
    with engine.begin() as conn, Operations.context(MigrationContext.configure(conn)):
        conn.exec_driver_sql("CREATE TABLE organizations (id CHAR(32) PRIMARY KEY)")
        conn.exec_driver_sql("INSERT INTO organizations VALUES ('existing')")
        migration["upgrade"]()
        migration["upgrade"]()
        assert inspect(conn).has_table("lead_distributions")
        assert conn.exec_driver_sql("SELECT * FROM lead_distributions").all() == []
        migration["downgrade"]()
        assert not inspect(conn).has_table("lead_distributions")
        assert conn.exec_driver_sql("SELECT * FROM organizations").all() == [("existing",)]
    engine.dispose()
