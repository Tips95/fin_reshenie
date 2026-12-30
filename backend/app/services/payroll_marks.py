"""Отметки выдачи в исходных данных. Транзакцией управляет вызывающий маршрут."""

from datetime import datetime, timezone
from typing import Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Client, User
from app.models.enums import AuditAction
from app.models.payroll import PayrollEntry
from app.schemas.finance_plan import SalaryLine
from app.services.audit import log_audit
from app.services.payroll import OPERATOR
from app.services.phone import month_bounds


def mark_client_commission(db: Session, owner: User, client: Client,
                           source: Literal["manager", "agent"], collected: bool) -> bool:
    field = "manager_first_commission_collected" if source == "manager" else "agent_commission_collected"
    if getattr(client, field) == collected:
        return False
    log_audit(db, user=owner, entity_type="client", entity_id=client.id, action=AuditAction.UPDATE,
              field_name=field, old_value=getattr(client, field), new_value=collected)
    setattr(client, field, collected)
    setattr(client, field + "_at", datetime.now(timezone.utc) if collected else None)
    setattr(client, field + "_by", owner.id if collected else None)
    return True


def mark_operator_total(db: Session, owner: User, month: str, line: SalaryLine, paid: bool) -> None:
    start, _ = month_bounds(month)
    entry = db.scalar(select(PayrollEntry).where(
        PayrollEntry.organization_id == owner.organization_id, PayrollEntry.period_month == start,
        PayrollEntry.employee_id == line.employee_id, PayrollEntry.entry_key == OPERATOR,
    ).with_for_update())
    if entry is None:
        if not paid:
            return
        entry = PayrollEntry(
            organization_id=owner.organization_id, period_month=start, employee_id=line.employee_id,
            entry_key=OPERATOR, label=line.label,
        )
        db.add(entry)
    if bool(entry.paid_at) != paid or entry.amount != line.accrued:
        log_audit(db, user=owner, entity_type="payroll", entity_id=line.employee_id, action=AuditAction.UPDATE,
                  field_name="operator_paid", old_value=entry.amount if entry.paid_at else None,
                  new_value=f"{month} · {line.name} · {line.accrued if paid else 0} ₽")
        entry.amount = line.accrued
        entry.paid_at = datetime.now(timezone.utc) if paid else None
        entry.updated_by = owner.id
