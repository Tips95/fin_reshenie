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
from app.schemas.finance_plan import Accrual, Coverage, FinancePlan, MarkPayment, Month, OperatorPayment, Period
from app.services.finance_plan import finance_plan
from app.services.payroll import OPERATOR, coverage_for, payroll_for_month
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


@router.post("/entries", status_code=204)
def accrue(payload: Accrual, user: Owner, db: Database):
    employee = db.scalar(select(User.id).where(
        User.id == payload.employee_id, User.organization_id == user.organization_id,
        User.is_active.is_(True), User.deleted_at.is_(None),
    ))
    if employee is None:
        raise HTTPException(404, "Сотрудник не найден")
    db.add(PayrollEntry(
        organization_id=user.organization_id, period_month=month_bounds(payload.month)[0],
        employee_id=employee, entry_key=sha256(payload.label.casefold().encode()).hexdigest(),
        label=payload.label, amount=payload.amount, updated_by=user.id,
    ))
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
        _commit(db)


@router.delete("/entries/{entry_id}", status_code=204)
def cancel(entry_id: UUID, month: Month, user: Owner, db: Database):
    entry = _manual(db, user, entry_id, month)
    if entry.paid_at:
        raise HTTPException(409, "Сначала отмените отметку оплаты")
    entry.cancelled_at = datetime.now(timezone.utc)
    entry.entry_key = f"void:{entry.id}"
    entry.updated_by = user.id
    _commit(db)


@router.put("/operator", status_code=204)
def mark_operator(payload: OperatorPayment, user: Owner, db: Database):
    lines = payroll_for_month(db, user.organization_id, payload.month).lines
    line = next((r for r in lines if r.source == OPERATOR and r.employee_id == payload.employee_id), None)
    if line is None or line.accrued != payload.amount:
        raise HTTPException(409, "Начисление изменилось. Обновите план.")
    start, _ = month_bounds(payload.month)
    entry = db.scalar(select(PayrollEntry).where(
        PayrollEntry.organization_id == user.organization_id, PayrollEntry.period_month == start,
        PayrollEntry.employee_id == payload.employee_id, PayrollEntry.entry_key == OPERATOR,
    ).with_for_update())
    if entry is None:
        if not payload.paid:
            return
        entry = PayrollEntry(
            organization_id=user.organization_id, period_month=start, employee_id=payload.employee_id,
            entry_key=OPERATOR, label=line.label,
        )
        db.add(entry)
    if bool(entry.paid_at) != payload.paid or entry.amount != line.accrued:
        entry.amount = line.accrued
        entry.paid_at = datetime.now(timezone.utc) if payload.paid else None
        entry.updated_by = user.id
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
