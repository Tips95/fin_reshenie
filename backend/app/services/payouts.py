"""Персональная ведомость руководителя за месяц начисления."""

import json
from collections import defaultdict
from datetime import date
from decimal import Decimal
from hashlib import sha256
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.models import ExpensePayment, OperatingExpense, User
from app.models.enums import AuditAction, ExpenseCategory, ExpenseGroup
from app.models.payroll import SalaryAssignment
from app.schemas.finance_plan import EmployeePayout, PayoutPart, PayoutSheet, SalaryLink, StaffMember
from app.services import payroll
from app.services.audit import log_audit
from app.services.expense_totals import expense_plan
from app.services.payroll import ZERO
from app.services.phone import month_bounds
from app.services.schedule_dates import payment_window_end


def _serialize(value):
    # ORM может вернуть 500 или 500.00 в зависимости от того, перечитана ли запись.
    return format(value, ".2f") if isinstance(value, Decimal) else str(value)


def _employee_row(month: str, person: StaffMember, parts: list[PayoutPart]) -> EmployeePayout:
    totals = defaultdict(lambda: ZERO)
    for part in parts:
        totals[part.source] += part.accrued
    accrued = sum(totals.values(), ZERO)
    paid = sum((p.paid for p in parts), ZERO)
    # Даже если общая сумма не изменилась, замена клиента требует нового подтверждения.
    snapshot = json.dumps([month, person.id, [p.model_dump() for p in parts]], default=_serialize, sort_keys=True)
    revision = sha256(snapshot.encode()).hexdigest()
    return EmployeePayout(
        **person.model_dump(), parts=parts, salary=totals["salary"], contracts=totals["manager"],
        civil=totals["civil"], operator=totals["operator"],
        other=totals["manual"] + totals["agent"] + totals["award"],
        accrued=accrued, paid=paid, outstanding=accrued - paid, revision=revision,
    )


def payout_sheet(db: Session, owner: User, month: str) -> PayoutSheet:
    org = owner.organization_id
    users = db.execute(select(User.id, User.full_name, User.role, User.is_active, User.deleted_at)
                       .where(User.organization_id == org).order_by(User.full_name, User.id))
    staff = {u.id: StaffMember(id=u.id, name=u.full_name, role=u.role.value,
                               active=u.is_active and u.deleted_at is None) for u in users}
    budget = payroll.monthly_budget(db, org, month_bounds(month)[0], payroll.local_today())
    details: payroll.Details = {}
    report = payroll.build_payroll(db, org, month, {k: v.name for k, v in staff.items()}, budget, details=details)
    groups = defaultdict(list)
    for line in report.lines:
        events = details.get((line.employee_id, line.source), [])
        part = PayoutPart(**line.model_dump(), details=sorted(events, key=lambda e: (e.date, e.reference_id, e.reason)))
        groups[line.employee_id if line.employee_id in staff else None].append(part)
    for parts in groups.values():
        parts.sort(key=lambda p: (p.source, p.label, str(p.expense_id or p.entry_id)))
    employees = [_employee_row(month, person, groups[key]) for key, person in staff.items() if key in groups]
    employees.sort(key=lambda e: (-e.outstanding, e.name.casefold()))
    accrued = sum((e.accrued for e in employees), ZERO)
    paid = sum((e.paid for e in employees), ZERO)
    return PayoutSheet(
        overlap=report.overlap, overlap_limit=report.overlap_limit, confirmed=report.confirmed,
        month=month, staff=[s for s in staff.values() if s.active or s.id in groups],
        employees=employees, unassigned=groups[None], accrued=accrued, paid=paid, outstanding=accrued - paid,
    )


def lock_payouts(db: Session, owner: User) -> None:
    # SQLite не выполняет FOR UPDATE. До чтения остатков берём блокировку записи.
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(User).where(User.id == owner.id).values(full_name=User.full_name)
                   .execution_options(synchronize_session=False))


def _assignment(db: Session, expense_id: UUID, start: date) -> SalaryAssignment | None:
    return db.scalar(select(SalaryAssignment).where(
        SalaryAssignment.expense_id == expense_id, SalaryAssignment.effective_month <= start,
    ).order_by(SalaryAssignment.effective_month.desc()).limit(1))


def check_salary_payment(db: Session, item: OperatingExpense, start: date, amount: Decimal, *,
                         editing: UUID | None = None, confirmed: bool = False) -> None:
    """Старая вкладка может остаться открытой во время выдачи по ведомости."""
    paid = db.scalar(select(func.sum(ExpensePayment.amount)).where(
        ExpensePayment.expense_id == item.id, ExpensePayment.period_month.between(start, payment_window_end(start)),
        ExpensePayment.id != editing,
    )) or ZERO
    plan = db.execute(expense_plan(item.organization_id, start).where(OperatingExpense.id == item.id)).first()
    budget = (plan[1] or plan[0]) if plan else None
    if not budget or not budget.is_active:
        raise HTTPException(409, "В выбранном месяце оклад не действует.")
    if paid + amount > budget.amount and editing is not None and not confirmed:
        raise HTTPException(409, f"Переплата по окладу составит {paid + amount - budget.amount:.2f} ₽. Подтвердите изменение.")
    if paid + amount > budget.amount and editing is None:
        raise HTTPException(409, "Сумма превышает остаток оклада. Обновите ведомость и проверьте выплаты.")


def assign_salary(db: Session, owner: User, expense_id: UUID, payload: SalaryLink) -> None:
    lock_payouts(db, owner)
    start, _ = month_bounds(payload.month)
    org = owner.organization_id
    item = db.scalar(expense_plan(org, start).where(
        OperatingExpense.id == expense_id,
        (OperatingExpense.category == ExpenseCategory.SALARY) |
        (OperatingExpense.expense_group == ExpenseGroup.SALARY_PROJECT),
    ).with_for_update(of=OperatingExpense))
    if item is None:
        raise HTTPException(404, "Статья оклада за этот месяц не найдена")
    recipient = payload.employee_id
    target = db.scalar(select(User.full_name).where(
        User.id == recipient, User.organization_id == org, User.is_active.is_(True), User.deleted_at.is_(None),
    )) if recipient else None
    if recipient is not None and target is None:
        raise HTTPException(404, "Сотрудник не найден")
    current = _assignment(db, expense_id, start)
    previous = current.employee_id if current else None
    if previous != payload.previous_employee_id:
        raise HTTPException(409, "Получатель оклада уже изменился. Проверьте ведомость.")
    if previous == recipient:
        return
    if previous is not None:
        # Изменение действует до следующего назначения. Не переносим чужие выплаты, включая аванс.
        following = db.scalar(select(SalaryAssignment).where(
            SalaryAssignment.expense_id == expense_id, SalaryAssignment.effective_month > start,
        ).order_by(SalaryAssignment.effective_month).limit(1))
        payments = select(ExpensePayment.id).where(
            ExpensePayment.expense_id == expense_id, ExpensePayment.period_month >= start,
        )
        if following:
            payments = payments.where(ExpensePayment.period_month < following.effective_month)
        if db.scalar(payments.limit(1)):
            raise HTTPException(409, "За этот или следующий месяц уже есть выплата. Смените получателя с первого неоплаченного месяца.")
    if current is None or current.effective_month != start:
        current = SalaryAssignment(expense_id=expense_id, effective_month=start)
        db.add(current)
    current.employee_id = recipient
    current.updated_by = owner.id
    old_name = db.scalar(select(User.full_name).where(User.id == previous, User.organization_id == org)) if previous else None
    log_audit(db, user=owner, entity_type="payroll", entity_id=item.id, action=AuditAction.UPDATE,
              field_name="salary_assignment", old_value=old_name,
              new_value=f"{payload.month} · {item.name} · {target or 'Без сотрудника'}")
