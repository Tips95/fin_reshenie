from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.dashboard import router
from app.api.deps import get_current_active_user
from app.core.database import get_db
from app.models import (
    Base, CivilCase, CivilCasePayment, Client, ClientQuestionnaire, DocumentCollection,
    ManagerTask, Organization, Payment, User,
)
from app.models.enums import DocumentCollectionStatus, EngagementStage, TaskType, UserRole


def test_owner_overview(monkeypatch):
    today = date(2026, 12, 16)
    monkeypatch.setattr("app.services.owner_overview.local_today", lambda: today)
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    app = FastAPI()
    app.include_router(router)
    with Session(engine) as db, TestClient(app) as api:
        owner, other = [
            User(organization=Organization(name=name), full_name=name, role=UserRole.OWNER, password_hash="x")
            for name in ("Офис", "Другой офис")
        ]
        db.add_all([owner, other])
        db.flush()
        org = owner.organization_id
        client = Client(organization_id=org, full_name="Клиент", phone="123", contract_date=today,
                        engagement_stage=EngagementStage.BANKRUPTCY)
        db.add(client)
        db.flush()
        now = datetime(2026, 12, 16, 9, tzinfo=timezone.utc)
        civil = CivilCase(organization_id=org, full_name="Дело", subject="Спор", appeal_date=today,
                          price=5000, concluding_manager_id=owner.id, assigned_executor_id=owner.id)
        db.add_all([
            Payment(client=client, amount=1000, payment_date=today, created_by=owner.id),
            Payment(client=client, amount=200, is_refund=True, payment_date=today, created_by=owner.id),
            Payment(client=client, amount=250, payment_date=date(2026, 11, 30), created_by=owner.id),
            DocumentCollection(client=client, collection_fee=10000, status=DocumentCollectionStatus.PAID, paid_date=today),
            CivilCasePayment(organization_id=org, civil_case=civil, amount=500, payment_date=today),
            ClientQuestionnaire(organization_id=org, full_name="Иван", client_id=client.id,
                                created_at=now, appointment_at=today, showed_at=now),
            ClientQuestionnaire(organization_id=org, created_at=now, appointment_at=today - timedelta(days=1)),
            ClientQuestionnaire(organization_id=org, created_at=datetime(2026, 11, 30, 21, tzinfo=timezone.utc),
                                pool_intake=True),
            ClientQuestionnaire(organization_id=other.organization_id, created_at=now, appointment_at=today),
            ManagerTask(organization_id=org, client_id=client.id, title="Позвонить",
                        task_type=TaskType.MANUAL, due_date=today - timedelta(days=1)),
        ])
        db.commit()
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_current_active_user] = lambda: owner
        url = "/overview?month=2026-12"
        result = api.get(url)
        assert result.status_code == 200
        data = result.json()
        assert len(data["daily"]) == 31 and len(data["previous"]) == 30
        assert Decimal(data["daily"][15]) == 11300 and Decimal(data["previous"][-1]) == 250
        assert [data[key] for key in ("leads", "booked", "arrived", "signed")] == [3, 2, 1, 1]
        assert data["pending"] == data["missed"] == data["late_tasks"] == 1
        assert [row["name"] for row in data["visits"]] == ["Иван"]
        assert api.get("/overview?month=2026-15").status_code == 422
        owner.role = UserRole.MANAGER
        assert api.get(url).status_code == 403
    engine.dispose()
