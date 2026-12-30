"""Отдельное ASGI-приложение и SQLite в памяти, без startup и миграций."""

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.deps import get_current_active_user
from app.api.audit_logs import router as audit_router
from app.api.finance_plan import router
from app.api.operating_expenses import router as expenses_router
from app.core.database import get_db
from app.models import (
    AgentAward, AuditLog, Base, CashBalance, CivilCase, CivilCasePayment, Client, ClientMandatoryPayment,
    ClientQuestionnaire, DocumentCollection, ExpensePayment, InstallmentPlan, OneTimeExpense, OperatingExpense,
    Organization, Payment, PaymentSchedule, User,
)
from app.models.enums import (
    DocumentCollectionStatus, EngagementStage, ExpenseCategory,
    ExpenseGroup, MandatoryPaymentType, UserRole,
)
from app.models.operating_expense import ExpenseBudget
from app.models.payroll import FinanceSnapshot, PayrollEntry
from app.services.finance_forecast import Observation, _history_rate
from app.services.finance_plan import finance_plan

TODAY = date(2026, 12, 16)
START = TODAY.replace(day=1)
MONTH = "2026-12"
URL = "/finance-plan"


@pytest.fixture
def ledger(monkeypatch):
    monkeypatch.setattr("app.services.finance_plan.local_today", lambda: TODAY)
    monkeypatch.setattr("app.services.payroll.local_today", lambda: TODAY)
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False, autoflush=False) as db:
        owner, foreign = [
            User(organization=Organization(name=name), full_name=name, role=UserRole.OWNER, password_hash="x")
            for name in ("Офис", "Другой офис")
        ]
        db.add_all([owner, foreign])
        db.commit()
        app = FastAPI()
        app.include_router(router, prefix=URL)
        app.include_router(expenses_router, prefix="/operating-expenses")
        app.include_router(audit_router, prefix="/audit-logs")
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_current_active_user] = lambda: owner
        with TestClient(app) as api:
            yield db, owner, foreign, api
    engine.dispose()


def _client(owner, **kwargs):
    return Client(
        organization_id=owner.organization_id, full_name="Не показывать", phone="123",
        assigned_manager_id=owner.id, engagement_stage=EngagementStage.BANKRUPTCY,
        contract_date=kwargs.pop("contract_date", TODAY), **kwargs,
    )


def _payment(owner, client, amount, **kwargs):
    return Payment(
        client=client, created_by=owner.id, amount=amount,
        payment_date=kwargs.pop("payment_date", TODAY), **kwargs,
    )


def test_owner_and_validation(ledger):
    db, owner, _, api = ledger
    for invalid in ("2026-13", "0000-00", "2026-1"):
        assert api.get(URL, params={"month": invalid}).status_code == 422
    assert api.get(URL, params={"month": MONTH}).json()["withdrawal"] is None
    assert api.post(URL + "/snapshots", json={"month": "2026-11"}).status_code == 422
    owner.role = UserRole.HEAD_MANAGER
    assert api.get(URL, params={"month": MONTH}).status_code == 403
    assert api.post(URL + "/snapshots", json={"month": MONTH}).status_code == 403
    assert not db.scalar(select(FinanceSnapshot))


def test_manual_scope_duplicate_and_undo(ledger):
    db, owner, foreign, api = ledger
    payload = {"month": MONTH, "employee_id": str(owner.id), "label": "  Премия   ", "amount": "100.50"}
    url = URL + "/entries"
    assert api.post(url, json={**payload, "employee_id": str(foreign.id)}).status_code == 404
    for bad in ("-1", "0", "1.234"):
        assert api.post(url, json={**payload, "amount": bad}).status_code == 422
    assert api.post(url, json=payload).status_code == 204
    assert api.post(url, json={**payload, "label": "премия"}).status_code == 409
    entry = db.scalar(select(PayrollEntry))
    row = url + "/" + str(entry.id)
    api.app.dependency_overrides[get_current_active_user] = lambda: foreign
    assert api.put(row, json={"month": MONTH, "paid": True}).status_code == 404
    assert not finance_plan(db, foreign, MONTH).period.payroll.lines
    api.app.dependency_overrides[get_current_active_user] = lambda: owner
    for paid in (True, True, False):
        assert api.put(row, json={"month": MONTH, "paid": paid}).status_code == 204
        period = finance_plan(db, owner, MONTH).period
        assert period.free == Decimal("-100.50")
        assert period.payroll.outstanding == (0 if paid else Decimal("100.50"))
        if paid:
            assert api.delete(row, params={"month": MONTH}).status_code == 409
    assert api.delete(row, params={"month": MONTH}).status_code == 204
    assert finance_plan(db, owner, MONTH).period.free == 0
    assert entry.cancelled_at and not db.scalar(select(ExpensePayment)) and not db.scalar(select(OneTimeExpense))


def test_cash_and_coverage(ledger):
    db, owner, foreign, api = ledger
    org = owner.organization_id
    client = _client(owner, manager_first_commission_collected=True)
    salary = OperatingExpense(
        organization_id=org, name="Оклад", amount=20000, category=ExpenseCategory.OTHER,
        expense_group=ExpenseGroup.SALARY_PROJECT, pay_day=10,
    )
    rent = OperatingExpense(organization_id=org, name="Офис", amount=1000, category=ExpenseCategory.RENT, pay_day=20)
    db.add_all([
        _payment(owner, client, 40000), _payment(owner, client, 500, is_refund=True),
        _payment(owner, client, 1234, payment_date=date(2026, 11, 30)),
        _payment(owner, client, 50000, payment_date=TODAY + timedelta(days=1)),
        _payment(owner, client, 999, is_deleted=True), _payment(foreign, _client(foreign), 999),
        DocumentCollection(client=client, status=DocumentCollectionStatus.PAID, paid_date=TODAY),
        ClientMandatoryPayment(client=client, payment_type=MandatoryPaymentType.DEPOSIT,
                               planned_amount=4000, paid_amount=1000, paid_date=TODAY),
        CashBalance(organization_id=org, period_month=START, opening_amount=10000),
        ExpensePayment(expense=salary, period_month=START, payment_date=TODAY, amount=10000, created_by=owner.id),
        OneTimeExpense(organization_id=org, period_month=START, expense_date=TODAY,
                       amount=500, name="Бумага", created_by=owner.id), rent,
    ])
    db.commit()
    plan = finance_plan(db, owner, MONTH)
    p = plan.period
    assert plan.previous.receipts == 1234 and p.receipts == 49500
    assert p.cash == 48000 and p.fixed_pending == 11000 and p.mandatory_pending == 3000
    assert p.payroll.accrued == 20000 and p.payroll.paid == 10000 and not p.payroll.confirmed
    assert p.free == 34000 and p.break_even == 25500 and p.gap == 0
    assert plan.safety_reserve == 30000 and plan.withdrawal == 4000
    assert api.put(URL + "/coverage", json={"month": MONTH, "amount": 10001}).status_code == 422
    assert api.put(URL + "/coverage", json={"month": MONTH, "amount": 5000}).status_code == 204
    plan = finance_plan(db, owner, MONTH)
    assert plan.period.payroll.paid == 15000 and plan.period.payroll.accrued == 25000
    assert plan.period.free == 29000 and plan.withdrawal == 9000
    assert "Не показывать" not in plan.model_dump_json()


def test_commission_sources_and_operator(ledger):
    db, owner, _, api = ledger
    contract = _client(owner, brought_by_id=owner.id)
    referred = _client(owner, source_agent_id=owner.id, contract_date=date(2026, 11, 20))
    case = CivilCase(
        organization_id=owner.organization_id, price=10000, full_name="Дело", appeal_date=TODAY,
        subject="Тест", concluding_manager_id=owner.id, assigned_executor_id=owner.id,
        brought_by_id=owner.id, manager_share_paid=True,
    )
    db.add_all([
        contract, _payment(owner, referred, 100), _payment(owner, referred, 200),
        CivilCasePayment(organization_id=owner.organization_id, civil_case=case, amount=1500, payment_date=TODAY),
    ])
    db.commit()
    plan = finance_plan(db, owner, MONTH)
    payroll = plan.period.payroll
    assert plan.period.receipts == 1800 and plan.previous.payroll.commissions == 0
    assert {row.source: row.accrued for row in payroll.lines} == {
        "operator": 1500, "manager": 14000, "agent": 5000, "civil": 4000,
    }
    assert payroll.paid == 4000
    for paid in (True, False):
        payload = {"month": MONTH, "employee_id": str(owner.id), "amount": 1500, "paid": paid}
        assert api.put(URL + "/operator", json=payload).status_code == 204
        changed = finance_plan(db, owner, MONTH).period
        assert changed.payroll.paid == (5500 if paid else 4000)
        assert changed.free == plan.period.free


def _sheet(api, month=MONTH):
    response = api.get(URL + "/payouts", params={"month": month})
    assert response.status_code == 200
    return response.json()


def _confirm(api, row):
    return api.post(URL + "/payouts/confirm", json={
        "month": MONTH, "employee_id": row["id"], "amount": row["outstanding"], "revision": row["revision"],
    })


def test_employee_payout_includes_linked_salary_and_settles_only_the_balance(ledger):
    db, owner, foreign, api = ledger
    org = owner.organization_id
    salary = OperatingExpense(organization_id=org, category=ExpenseCategory.SALARY, name="Оклад 1",
                              amount=20000, pay_day=15)
    client = _client(owner)
    paid = _client(owner, manager_first_commission_collected=True)
    case = CivilCase(organization_id=org, price=10001, full_name="Дело", appeal_date=TODAY, subject="Спор",
                     concluding_manager_id=owner.id, assigned_executor_id=owner.id)
    db.add_all([
        client, paid, case, _client(foreign),
        DocumentCollection(client=client, manager_commission=1000, status=DocumentCollectionStatus.PAID, paid_date=TODAY),
        ExpensePayment(expense=salary, period_month=START, payment_date=TODAY, amount=7000, created_by=owner.id),
    ])
    db.commit()
    assert api.post(URL + "/entries", json={"month": MONTH, "employee_id": str(owner.id),
                                            "amount": "500.05", "label": "Доплата"}).status_code == 204
    sheet = _sheet(api)
    assert len(sheet["employees"]) == len(sheet["staff"]) == len(sheet["unassigned"]) == 1
    assert Decimal(sheet["outstanding"]) == Decimal("14500.45")
    link = URL + f"/salaries/{salary.id}"
    assignment = {"month": MONTH, "employee_id": str(owner.id), "previous_employee_id": None}
    assert api.put(link, json=assignment).status_code == 204
    assert api.put(link, json=assignment).status_code == 409
    assert _sheet(api, "2026-11")["unassigned"][0]["expense_id"] == str(salary.id)
    assert _sheet(api, "2027-01")["employees"][0]["id"] == str(owner.id)
    sheet = _sheet(api)
    row, = sheet["employees"]
    assert not sheet["unassigned"]
    assert Decimal(row["contracts"]) == 20000 and Decimal(row["civil"]) == Decimal("4000.40")
    assert Decimal(row["salary"]) == 20000 and Decimal(row["paid"]) == 17000
    assert Decimal(row["outstanding"]) == Decimal("27500.45") == Decimal(sheet["outstanding"])
    assert finance_plan(db, owner, MONTH).period.payroll.outstanding == Decimal("27500.45")
    assert _confirm(api, {**row, "outstanding": "1"}).status_code == 409
    assert _confirm(api, row).status_code == 204
    assert _confirm(api, row).status_code == 409
    assert Decimal(_sheet(api)["outstanding"]) == 0
    assert client.manager_first_commission_collected_by == owner.id
    assert paid.manager_first_commission_collected_by is None
    assert case.executor_share_paid and case.manager_share_paid
    assert api.post(f"/operating-expenses/{salary.id}/payments", json={
        "period_month": START.isoformat(), "payment_date": TODAY.isoformat(), "amount": "20000",
    }).status_code == 409
    assert sorted(db.scalars(select(ExpensePayment.amount))) == [7000, 13000]
    assert db.scalar(select(PayrollEntry)).paid_at
    assert db.scalar(select(AuditLog).where(AuditLog.field_name == "payout_confirmed"))
    assert api.put(link, json={**assignment, "previous_employee_id": str(owner.id),
                               "employee_id": None}).status_code == 409


def test_operator_and_manager_with_same_name_and_additional_visit(ledger):
    db, owner, _, api = ledger
    org = owner.organization_id
    operator = User(organization_id=org, full_name=owner.full_name, role=UserRole.OPERATOR, password_hash="x")
    db.add(operator)
    db.flush()
    contract = _client(owner, brought_by_id=operator.id)
    case = CivilCase(organization_id=org, price=10000, full_name="Дело", appeal_date=TODAY, subject="Спор",
                     concluding_manager_id=owner.id, assigned_executor_id=operator.id, brought_by_id=operator.id)

    def visit(phone):
        return ClientQuestionnaire(
            organization_id=org, brought_by_id=operator.id, phone=phone,
            showed_at=datetime(2026, 12, 16, 11, tzinfo=timezone.utc),
        )

    db.add_all([contract, visit("79001234567"), visit("79001234567"), case])
    db.commit()
    manager, row = _sheet(api)["employees"]
    assert manager["id"] == str(owner.id) and Decimal(manager["outstanding"]) == 11000
    assert row["id"] == str(operator.id) and Decimal(row["outstanding"]) == 4000
    reasons = {e["reason"] for p in row["parts"] if p["source"] == "operator" for e in p["details"]}
    assert reasons == {"Договор", "Явка", "Гражданское дело · 5%"}
    assert _confirm(api, row).status_code == 204
    assert case.executor_share_paid and not case.manager_share_paid
    assert not contract.manager_first_commission_collected
    db.add(visit("79001112233"))
    db.commit()
    row = _sheet(api)["employees"][1]
    assert Decimal(row["operator"]) == 2500 and Decimal(row["outstanding"]) == 500
    assert _confirm(api, row).status_code == 204
    assert db.scalar(select(PayrollEntry)).amount == 2500
    assert not db.scalar(select(ExpensePayment))


def test_agent_payout_rejects_replaced_client_even_at_same_amount(ledger):
    db, owner, _, api = ledger
    first = _client(owner, source_agent_id=owner.id)
    award = AgentAward(organization_id=owner.organization_id, agent_id=owner.id, month=MONTH, amount=500, points=2)
    db.add_all([_payment(owner, first, 500), award])
    db.commit()
    old = _sheet(api)["employees"][0]
    first.is_deleted = True
    new = _client(owner, source_agent_id=owner.id)
    db.add(_payment(owner, new, 500))
    db.commit()
    assert _confirm(api, old).status_code == 409
    assert not new.agent_commission_collected and not award.paid_at
    row = _sheet(api)["employees"][0]
    assert Decimal(row["outstanding"]) == 10500
    assert _confirm(api, row).status_code == 204
    assert new.agent_commission_collected and new.manager_first_commission_collected
    assert award.paid_by == owner.id


def test_salary_assignment_scope_and_permissions(ledger):
    db, owner, foreign, api = ledger
    salary, rent, other = [
        OperatingExpense(organization_id=person.organization_id, category=category, name="Статья", amount=100, pay_day=5)
        for person, category in ((owner, ExpenseCategory.SALARY), (owner, ExpenseCategory.RENT),
                                 (foreign, ExpenseCategory.SALARY))
    ]
    db.add_all([salary, rent, other, _client(owner)])
    db.commit()
    data = {"month": MONTH, "employee_id": str(owner.id), "previous_employee_id": None}
    url = URL + "/salaries/"
    assert api.put(url + str(rent.id), json=data).status_code == 404
    assert api.put(url + str(other.id), json=data).status_code == 404
    assert api.put(url + str(salary.id), json={**data, "employee_id": str(foreign.id)}).status_code == 404
    assert api.put(url + str(salary.id), json=data).status_code == 204
    assert api.put(url + str(salary.id), json={**data, "month": "2027-01", "employee_id": None,
                                               "previous_employee_id": str(owner.id)}).status_code == 204
    assert len(_sheet(api, "2027-01")["unassigned"]) == 1
    row = _sheet(api)["employees"][0]
    assert Decimal(row["salary"]) == 100
    owner.role = UserRole.HEAD_MANAGER
    assert api.get(URL + "/payouts", params={"month": MONTH}).status_code == 403
    assert api.put(url + str(salary.id), json=data).status_code == 403
    assert _confirm(api, row).status_code == 403


def test_salary_period_future_payment_and_private_log(ledger):
    db, owner, _, api = ledger
    salary = OperatingExpense(organization_id=owner.organization_id, name="Фиксированная часть",
                              category=ExpenseCategory.OTHER, expense_group=ExpenseGroup.SALARY_PROJECT,
                              amount=10000, pay_day=10)
    db.add(salary)
    db.commit()
    assert api.put(URL + f"/salaries/{salary.id}", json={
        "month": MONTH, "employee_id": str(owner.id), "previous_employee_id": None,
    }).status_code == 204
    december = _sheet(api)["employees"][0]
    january = _sheet(api, "2027-01")["employees"][0]
    assert _confirm(api, january).status_code == 409
    assert api.post(f"/operating-expenses/{salary.id}/payments", json={
        "period_month": START.isoformat(), "payment_date": (TODAY + timedelta(days=1)).isoformat(),
        "amount": "5000",
    }).status_code == 201
    assert _confirm(api, december).status_code == 409
    assert list(db.scalars(select(ExpensePayment.amount))) == [5000]
    log = "/audit-logs?entity_type=payroll"
    assert api.get(log).json()[0]["field_name"] == "salary_assignment"
    owner.role = UserRole.MANAGER
    assert api.get(log).json() == []


def test_prior_budget_and_advance_are_not_spent_twice(ledger):
    db, owner, _, _ = ledger
    nov, jan = date(2026, 11, 1), date(2027, 1, 1)
    item = OperatingExpense(organization_id=owner.organization_id, name="ЗП", amount=99999,
                            category=ExpenseCategory.SALARY, pay_day=5)
    db.add(item)
    db.flush()
    for start, amount in ((nov, 1000), (START, 2000), (jan, 3000)):
        db.add(ExpenseBudget(expense_id=item.id, effective_month=start, amount=amount, is_active=True))
    for start, amount in ((nov, 1000), (jan, 400)):
        db.add(ExpensePayment(expense=item, payment_date=TODAY, period_month=start, amount=amount, created_by=owner.id))
    db.commit()
    plan = finance_plan(db, owner, MONTH)
    assert plan.previous.expenses_paid == 0 and plan.previous.payroll.paid == 1000
    assert plan.previous.payroll.accrued == 1000 and plan.previous.fixed_pending == 0
    assert plan.period.cash == -1400 and plan.period.payroll.outstanding == 2000
    assert plan.safety_reserve == 2600 and plan.projections[1].minimum == -6000


def test_pending_supplement_rolls_to_reserve(ledger):
    db, owner, _, api = ledger
    payload = {"month": "2026-11", "employee_id": str(owner.id), "label": "Премия", "amount": 300}
    assert api.post(URL + "/entries", json=payload).status_code == 204
    plan = finance_plan(db, owner, MONTH)
    assert plan.period.payroll.accrued == 0 and plan.previous.payroll.outstanding == 300
    assert plan.prior_extras == plan.safety_reserve == 300
    assert plan.projections[0].minimum == -300


def test_operator_pool_separate_event_months(ledger):
    db, owner, _, _ = ledger
    client = _client(owner, brought_by_id=owner.id)
    db.add(ClientQuestionnaire(
        organization_id=owner.organization_id, client=client, pool_intake=True,
        showed_at=datetime(2026, 11, 12, 16, tzinfo=timezone.utc), pool_contract_on=TODAY,
    ))
    db.commit()
    plan = finance_plan(db, owner, MONTH)
    assert plan.previous.payroll.commissions == 500
    assert next(row for row in plan.period.payroll.lines if row.source == "operator").accrued == 1000


def test_forecast_limits_and_snapshots(ledger, monkeypatch):
    db, owner, _, api = ledger
    client = _client(owner)
    plan = InstallmentPlan(client=client, start_date=TODAY, total_amount=4000, total_months=4)
    for index in range(4):
        row = PaymentSchedule(
            installment_plan=plan, planned_amount=1000, paid_amount=200,
            due_date=TODAY, month_number=index + 1, promised_pay_date=TODAY,
        )
        if index == 0:
            row.promised_amount, row.promise_paid_baseline = 600, 100
        if index == 2:
            row.deferred_until = date(2027, 2, 1)
            row.promised_amount = 2000
        if index == 3:
            row.overdue_waived = True
    archived = _client(owner)
    archived.archived_at = datetime.now(timezone.utc)
    excluded = InstallmentPlan(client=archived, start_date=TODAY, total_amount=9000, total_months=1)
    db.add_all([
        plan, _payment(owner, client, 300), _payment(owner, archived, 100),
        PaymentSchedule(installment_plan=excluded, planned_amount=9000, due_date=TODAY, month_number=1),
    ])
    db.commit()
    result = finance_plan(db, owner, MONTH)
    assert result.period.receipts == 400
    assert [r.target.day for r in result.projections] == [23, 15, 31]
    for p in result.projections:
        assert p.ceiling == 2400 and p.promised == 1300 and p.unspecified_promises == 1
        assert p.expected is None and p.minimum == result.period.free
    assert api.post(URL + "/snapshots", json={"month": MONTH}).status_code == 204
    assert api.post(URL + "/snapshots", json={"month": MONTH}).status_code == 409
    db.add_all([
        _payment(owner, client, 500), _payment(owner, client, 50, is_refund=True),
        _payment(owner, client, 800, payment_date=date(2026, 12, 24)),
    ])
    db.commit()
    monkeypatch.setattr("app.services.finance_plan.local_today", lambda: date(2026, 12, 24))
    snapshots = finance_plan(db, owner, MONTH).snapshots
    assert len(snapshots) == 3 and snapshots[0].actual == 450 and snapshots[1].actual is None
    assert snapshots[0].ceiling == 2400


def test_rate_requires_mature_windows_and_respects_age():
    history = []
    for i in range(12):
        due = date(2026, 1 + i % 3, 20)
        history.append(Observation(uuid4(), due, Decimal(1000), due + timedelta(days=3) if i < 6 else None))
    assert _history_rate(history[:9], TODAY, 0, 7)[0] is None
    assert _history_rate(history, TODAY, 0, 7) == (Decimal(".5"), 12)
    assert _history_rate(history, TODAY, 5, 7) == (None, 6)
    assert _history_rate(history, TODAY, 365, 30) == (None, 0)


def test_realistic_projection_uses_observed_payment_time(ledger):
    db, owner, _, _ = ledger
    for index in range(13):
        due = TODAY if index == 12 else date(2026, 1 + index % 3, 20)
        plan = InstallmentPlan(client=_client(owner, contract_date=due), start_date=due,
                               total_amount=1000, total_months=1)
        db.add(PaymentSchedule(
            installment_plan=plan, due_date=due, month_number=1, planned_amount=1000,
            paid_amount=0 if due == TODAY else 1000,
            paid_date=None if due == TODAY else due + timedelta(days=3 if index < 6 else 18),
        ))
    db.commit()
    weekly, monthly, end = finance_plan(db, owner, MONTH).projections
    assert weekly.sample_contracts == 12 and weekly.expected == 500
    assert monthly.expected == monthly.ceiling == 1000 and end.expected == 500
