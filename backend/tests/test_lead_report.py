from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.deps import get_current_active_user
from app.api.lead_report import router
from app.core.database import get_db
from app.models.base import Base
from app.models.civil_case import CivilCase, CivilCasePayment
from app.models.client import Client
from app.models.client_questionnaire import ClientQuestionnaire, PoolLeadAssignment, QuestionnaireCall
from app.models.enums import EngagementStage, LeadCallOutcome, UserRole
from app.models.organization import Organization
from app.models.payment import Payment
from app.models.user import User

START = datetime(2026, 12, 9, 21, tzinfo=timezone.utc)  # midnight MSK
DAY = date(2026, 12, 10)
PERIOD = {"date_from": DAY.isoformat(), "date_to": DAY.isoformat()}


@pytest.fixture()
def report():
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as db:
        org = Organization(name="Офис")
        users = [
            User(organization=org, full_name=role.value, password_hash="unused", role=role)
            for role in (UserRole.OWNER, UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OPERATOR)
        ]
        db.add_all(users)
        db.commit()
        app = FastAPI()
        app.include_router(router, prefix="/lead-report")
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_current_active_user] = lambda: users[0]
        with TestClient(app) as client:
            yield client, db, users
    engine.dispose()


def test_transfers_and_real_attempts(report):
    api, db, (owner, first, second, _) = report
    org = owner.organization_id
    lead = ClientQuestionnaire(
        organization_id=org, pool_intake=True, assigned_manager_id=second.id,
        created_at=START, lead_source="Сайт", showed_at=START + timedelta(days=1),
    )
    db.add(lead)
    db.flush()
    handoff = START + timedelta(minutes=21)
    db.add_all([
        PoolLeadAssignment(
            organization_id=org, questionnaire_id=lead.id, manager_id=first.id,
            assigned_at=START, accepted_at=START, released_at=handoff,
        ),
        PoolLeadAssignment(
            organization_id=org, questionnaire_id=lead.id, manager_id=second.id, assigned_at=handoff,
        ),
    ])
    for minute, outcome in [(41, LeadCallOutcome.NO_ANSWER), (42, LeadCallOutcome.ANSWERED)]:
        db.add(QuestionnaireCall(
            organization_id=org, questionnaire_id=lead.id, created_by_id=second.id,
            created_at=START + timedelta(minutes=minute), outcome=outcome,
        ))
    db.commit()
    response = api.get("/lead-report", params=PERIOD)
    assert response.status_code == 200
    data = response.json()
    totals = data["totals"]
    assert totals["leads"] == totals["attempted"] == totals["answered"] == totals["visits"] == 1
    assert totals["assignments"] == 2
    assert totals["missed_calls"] == 1
    assert totals["accepted_in_time"] == 1
    history = api.get(f"/lead-report/{lead.id}/assignments").json()
    assert [item["full_name"] for item in history] == ["manager", "head_manager"]
    assert history[0]["accepted_at"] and history[0]["released_at"]
    assert totals["attempted_within_20m"] == 0
    assert totals["avg_first_call_minutes"] == 41
    managers = {row["manager_name"]: row for row in data["by_manager"]}
    assert managers["manager"]["attempted"] == managers["manager"]["visits"] == 0
    assert managers["head_manager"]["attempted_within_20m"] == managers["head_manager"]["visits"] == 1
    assert managers["head_manager"]["avg_first_call_minutes"] == 20


def test_sources_cohort_boundaries_and_organization(report):
    api, db, (owner, *_) = report
    org = owner.organization_id
    for at, source, tenant, pool in [
        (START, "Сайт", org, True),
        (START + timedelta(hours=23), " сайт ", org, True),
        (START, None, org, True),
        (START - timedelta(seconds=1), "Вчера", org, True),
        (START + timedelta(days=1), "Завтра", org, True),
        (START, "Чужой", uuid4(), True),
        (START, "Не раздача", org, False),
    ]:
        db.add(ClientQuestionnaire(organization_id=tenant, pool_intake=pool, created_at=at, lead_source=source))
    db.commit()
    data = api.get("/lead-report", params={**PERIOD, "source": "САЙТ"}).json()
    assert [name.casefold() for name in data["available_sources"]] == ["сайт"]
    assert data["totals"]["leads"] == data["by_source"][0]["leads"] == 2
    assert data["totals"]["avg_first_call_minutes"] is None
    assert api.get("/lead-report", params={**PERIOD, "source": ""}).json()["totals"]["leads"] == 1
    assert api.get("/lead-report", params=PERIOD).json()["totals"]["leads"] == 3


def test_contracts_and_net_payments(report):
    api, db, (owner, *_) = report
    org = owner.organization_id
    bankruptcy = Client(
        organization_id=org, contract_date=DAY, full_name="Клиент", phone="",
        engagement_stage=EngagementStage.BANKRUPTCY,
    )
    remote = Client(organization_id=org, contract_date=DAY, full_name="Сбор", phone="")
    db.add_all([bankruptcy, remote])
    db.flush()
    civil_lead = ClientQuestionnaire(organization_id=org, pool_intake=True, created_at=START)
    db.add(civil_lead)
    for client in (bankruptcy, remote):
        db.add(ClientQuestionnaire(
            organization_id=org, pool_intake=True, created_at=START, client_id=client.id,
        ))
    db.flush()
    civil = CivilCase(
        organization_id=org, full_name="Дело", subject="Иск", appeal_date=DAY,
        questionnaire_id=civil_lead.id,
    )
    db.add(civil)
    db.flush()
    for amount, refund, deleted in [(100, False, False), (20, False, False), (10, True, False), (5, False, True)]:
        db.add(Payment(
            client_id=bankruptcy.id, amount=amount, payment_date=DAY, created_by=owner.id,
            is_refund=refund, is_deleted=deleted,
        ))
    db.add(CivilCasePayment(
        organization_id=org, civil_case_id=civil.id, payment_date=DAY, amount=Decimal("20.45"),
    ))
    db.commit()
    totals = api.get("/lead-report", params=PERIOD).json()["totals"]
    assert totals["contracts"] == totals["first_payments"] == 2
    assert totals["visits"] == 0
    assert totals["contract_conversion_pct"] == totals["payment_conversion_pct"] == 66.7
    assert Decimal(totals["net_revenue"]) == Decimal("130.45")


def test_roles_and_period(report):
    client, _, users = report
    for user in users:
        client.app.dependency_overrides[get_current_active_user] = lambda: user
        expected = 403 if user.role == UserRole.MANAGER else 200
        assert client.get("/lead-report", params=PERIOD).status_code == expected
    assert client.get("/lead-report", params={**PERIOD, "date_from": "2026-12-11"}).status_code == 422
    assert client.get("/lead-report", params={**PERIOD, "date_to": "2028-01-01"}).status_code == 422
