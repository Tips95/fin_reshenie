"""Выдача остатка одному сотруднику в одной транзакции."""

from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import AgentAward, CivilCase, Client, ExpensePayment, OperatingExpense, User
from app.models.enums import AuditAction
from app.models.payroll import PayrollEntry
from app.schemas.finance_plan import EmployeePayout, PayoutConfirmation
from app.services import payroll
from app.services.audit import log_audit
from app.services.cash_day import notify_cash_correction
from app.services.civil_case_shares import apply_civil_share_collected
from app.services.payroll_marks import mark_client_commission, mark_operator_total
from app.services.payouts import lock_payouts, payout_sheet
from app.services.phone import month_bounds


def _check(db: Session, owner: User, payload: PayoutConfirmation) -> EmployeePayout:
    sheet = payout_sheet(db, owner, payload.month)
    row = next((e for e in sheet.employees if e.id == payload.employee_id), None)
    if row is None or row.outstanding != payload.amount or row.revision != payload.revision:
        raise HTTPException(409, "Состав или сумма выплат изменились. Проверьте обновлённую ведомость.")
    return row


def _lock_sources(db: Session, owner: User, payload: PayoutConfirmation, row: EmployeePayout):
    org = owner.organization_id
    start, end = month_bounds(payload.month)
    salary_ids = {p.expense_id for p in row.parts if p.expense_id}
    if salary_ids:
        db.execute(select(OperatingExpense.id).where(
            OperatingExpense.organization_id == org, OperatingExpense.id.in_(salary_ids),
        ).order_by(OperatingExpense.id).with_for_update()).all()
        payments = db.execute(select(ExpensePayment.payment_date).where(
            ExpensePayment.expense_id.in_(salary_ids), ExpensePayment.period_month.between(start, end),
        ).order_by(ExpensePayment.id).with_for_update()).all()
        if any(day > payroll.local_today() for day, in payments):
            raise HTTPException(409, "У оклада есть выплата будущей датой. Проверьте историю выплат.")
    db.execute(select(PayrollEntry.id).where(
        PayrollEntry.organization_id == org, PayrollEntry.employee_id == row.id,
        PayrollEntry.period_month == start,
    ).order_by(PayrollEntry.id).with_for_update()).all()
    records = {}
    for model, sources in ((Client, ("manager", "agent")), (CivilCase, ("civil",)), (AgentAward, ("award",))):
        ids = {e.reference_id for p in row.parts if p.source in sources for e in p.details}
        if ids:
            records[model] = {r.id: r for r in db.scalars(select(model).where(
                model.organization_id == org, model.id.in_(ids),
            ).order_by(model.id).with_for_update().execution_options(populate_existing=True))}
    return records


def confirm_payout(db: Session, owner: User, payload: PayoutConfirmation) -> None:
    lock_payouts(db, owner)
    if not db.scalar(select(User.id).where(
        User.id == payload.employee_id, User.organization_id == owner.organization_id,
    ).with_for_update(key_share=True)):
        raise HTTPException(404, "Сотрудник не найден")
    records = _lock_sources(db, owner, payload, _check(db, owner, payload))
    # Пока ждали блокировок, могла измениться в том числе частичная оплата оклада.
    db.expire_all()
    row = _check(db, owner, payload)
    start, _ = month_bounds(payload.month)
    now = datetime.now(timezone.utc)
    today = payroll.local_today()
    payments = []
    for part in row.parts:
        if part.accrued <= part.paid:
            continue
        if part.source == "salary":
            payment = ExpensePayment(
                expense_id=part.expense_id, amount=part.accrued - part.paid, payment_date=today,
                period_month=start, created_by=owner.id, comment=f"Ведомость за {payload.month}",
            )
            db.add(payment)
            payments.append(payment)
        elif part.source == "operator":
            mark_operator_total(db, owner, payload.month, part, True)
        elif part.source == "manual":
            entry = db.get(PayrollEntry, part.entry_id)
            entry.paid_at, entry.updated_by = now, owner.id
        else:
            for event in part.details:
                if event.collected:
                    continue
                ref = event.reference_id
                if part.source in ("manager", "agent"):
                    mark_client_commission(db, owner, records[Client][ref], part.source, True)
                elif part.source == "civil":
                    apply_civil_share_collected(records[CivilCase][ref], event.share_role, True)
                    log_audit(db, user=owner, entity_type="civil_case", entity_id=ref, action=AuditAction.UPDATE,
                              field_name=f"share_{event.share_role}", old_value=False, new_value=True)
                elif part.source == "award":
                    award = records[AgentAward][ref]
                    award.paid_at, award.paid_by = now, owner.id
                    log_audit(db, user=owner, entity_type="agent_award", entity_id=ref, action=AuditAction.UPDATE,
                              field_name="paid", old_value=False, new_value=True)
    if payments:
        db.flush()
        for payment in payments:
            log_audit(db, user=owner, entity_type="expense_payment", entity_id=payment.id, action=AuditAction.CREATE)
        notify_cash_correction(db, owner, today)
    log_audit(db, user=owner, entity_type="payroll", entity_id=row.id, action=AuditAction.UPDATE,
              field_name="payout_confirmed", new_value=f"{payload.month} · {row.name} · {row.outstanding} ₽")
