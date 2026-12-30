from datetime import datetime, timezone
from hashlib import sha256
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import require_owner
from app.core.database import get_db
from app.models.payroll import FinanceSnapshot, PayrollCoverage, PayrollEntry
from app.models.user import User
from app.schemas.finance_plan import (
    Accrual, Coverage, FinancePlan, MarkPayment, Month, OperatorPayment, PayoutConfirmation,
    PayoutSheet, Period, SalaryLink,
)
from app.services.finance_plan import finance_plan
from app.services.payroll import OPERATOR, coverage_for, payroll_for_month
from app.services.payroll_marks import mark_operator_total
from app.services.payout_confirmation import confirm_payout
from app.services.payouts import assign_salary, payout_sheet
from app.services.payout_history import payout_history
from app.services.audit import log_audit
from app.models.enums import AuditAction
from app.services.phone import month_bounds

router = APIRouter()
Owner = Annotated[User, Depends(require_owner)]
Database = Annotated[Session, Depends(get_db)]


def _commit(db: Session) -> None:
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(409, "Запись уже существует или данные изменились. Обновите план.") from exc


@router.get("", response_model=FinancePlan)
def read_plan(month: Month, user: Owner, db: Database):
    return finance_plan(db, user, month)


@router.get("/payouts", response_model=PayoutSheet)
def read_payouts(month: Month, user: Owner, db: Database):
    return payout_sheet(db, user, month)


@router.get("/payouts/history")
def read_history(month: Month, user: Owner, db: Database):
    return payout_history(db, user, month)


@router.put("/salaries/{expense_id}", status_code=204)
def link_salary(expense_id: UUID, payload: SalaryLink, user: Owner, db: Database):
    assign_salary(db, user, expense_id, payload)
    _commit(db)


@router.post("/payouts/confirm", status_code=204)
def pay_employee(payload: PayoutConfirmation, user: Owner, db: Database):
    confirm_payout(db, user, payload)
    _commit(db)


@router.post("/entries", status_code=204)
def accrue(payload: Accrual, user: Owner, db: Database):
    employee = db.scalar(select(User.id).where(
        User.id == payload.employee_id, User.organization_id == user.organization_id,
        User.is_active.is_(True), User.deleted_at.is_(None),
    ))
    if employee is None:
        raise HTTPException(404, "Сотрудник не найден")
    entry = PayrollEntry(
        organization_id=user.organization_id, period_month=month_bounds(payload.month)[0],
        employee_id=employee, entry_key=sha256(payload.label.casefold().encode()).hexdigest(),
        label=payload.label, amount=payload.amount, updated_by=user.id,
    )
    db.add(entry)
    log_audit(db, user=user, entity_type="payroll", entity_id=employee, action=AuditAction.CREATE,
              field_name="supplement", new_value=f"{payload.month} · {payload.label} · {payload.amount} ₽")
    _commit(db)


def _manual(db: Session, user: User, entry_id: UUID, month: str) -> PayrollEntry:
    entry = db.scalar(select(PayrollEntry).where(
        PayrollEntry.organization_id == user.organization_id, PayrollEntry.id == entry_id,
        PayrollEntry.period_month == month_bounds(month)[0], PayrollEntry.entry_key != OPERATOR,
        PayrollEntry.cancelled_at.is_(None),
    ).with_for_update())
    if entry is None:
        raise HTTPException(404, "Начисление не найдено")
    return entry


@router.put("/entries/{entry_id}", status_code=204)
def mark_payment(entry_id: UUID, payload: MarkPayment, user: Owner, db: Database):
    entry = _manual(db, user, entry_id, payload.month)
    if bool(entry.paid_at) != payload.paid:
        entry.paid_at = datetime.now(timezone.utc) if payload.paid else None
        entry.updated_by = user.id
        log_audit(db, user=user, entity_type="payroll", entity_id=entry.employee_id, action=AuditAction.UPDATE,
                  field_name="supplement_paid", new_value=f"{payload.month} · {entry.label} · {entry.amount} ₽ · "
                  + ("Выдано" if payload.paid else "Отменено"))
        _commit(db)


@router.delete("/entries/{entry_id}", status_code=204)
def cancel(entry_id: UUID, month: Month, user: Owner, db: Database):
    entry = _manual(db, user, entry_id, month)
    if entry.paid_at:
        raise HTTPException(409, "Сначала отмените отметку оплаты")
    entry.cancelled_at = datetime.now(timezone.utc)
    entry.entry_key = f"void:{entry.id}"
    log_audit(db, user=user, entity_type="payroll", entity_id=entry.employee_id, action=AuditAction.DELETE,
              field_name="supplement", old_value=f"{month} · {entry.label} · {entry.amount} ₽")
    entry.updated_by = user.id
    _commit(db)


@router.put("/operator", status_code=204)
def mark_operator(payload: OperatorPayment, user: Owner, db: Database):
    lines = payroll_for_month(db, user.organization_id, payload.month).lines
    line = next((r for r in lines if r.source == OPERATOR and r.employee_id == payload.employee_id), None)
    if line is None or line.accrued != payload.amount:
        raise HTTPException(409, "Начисление изменилось. Обновите план.")
    mark_operator_total(db, user, payload.month, line, payload.paid)
    _commit(db)


@router.put("/coverage", status_code=204)
def set_coverage(payload: Coverage, user: Owner, db: Database):
    payroll = payroll_for_month(db, user.organization_id, payload.month)
    if payload.amount > payroll.overlap_limit:
        raise HTTPException(422, "Пересечение не может превышать ФОТ или начисленные комиссии")
    start, _ = month_bounds(payload.month)
    row = coverage_for(db, user.organization_id, start)
    if row is None:
        row = PayrollCoverage(organization_id=user.organization_id, period_month=start)
        db.add(row)
    log_audit(db, user=user, entity_type="payroll", entity_id=user.id, action=AuditAction.UPDATE,
              field_name="payroll_coverage", old_value=row.amount, new_value=f"{payload.month} · {payload.amount} ₽")
    row.amount = payload.amount
    row.updated_by = user.id
    _commit(db)


@router.post("/snapshots", status_code=204)
def snapshot(payload: Period, user: Owner, db: Database):
    plan = finance_plan(db, user, payload.month)
    if not plan.projections:
        raise HTTPException(422, "Снимок доступен только за текущий месяц")
    if any(row.as_of == plan.today for row in plan.snapshots):
        raise HTTPException(409, "Снимок за сегодня уже сохранён")
    for row in plan.projections:
        db.add(FinanceSnapshot(
            organization_id=user.organization_id, created_by=user.id, as_of=plan.today,
            horizon=row.horizon, target=row.target, baseline=plan.period.installments,
            minimum=row.minimum, promised=row.promised, expected=row.expected, ceiling=row.ceiling,
        ))
    _commit(db)
