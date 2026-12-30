"""Действующие отметки за месяц начисления. Касса остаётся самостоятельным отчётом."""
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.time import local_today, to_local_date
from app.models import AgentAward, AuditLog, CivilCase, Client, ExpensePayment, User
from app.models.payroll import PayrollEntry
from app.services.payouts import payout_sheet
from app.services.phone import month_bounds


def payout_history(db: Session, owner: User, month: str) -> list[dict]:
    sheet = payout_sheet(db, owner, month)
    start, end = month_bounds(month)
    org = owner.organization_id
    names = dict(db.execute(select(User.id, User.full_name).where(User.organization_id == org)).all())
    entries = {row.id: row for row in db.scalars(select(PayrollEntry).where(
        PayrollEntry.organization_id == org, PayrollEntry.period_month == start, PayrollEntry.paid_at.is_not(None),
        PayrollEntry.cancelled_at.is_(None),
    ))}
    operators = {e.employee_id: e for e in entries.values() if e.entry_key == "operator"}
    parts = [part for row in sheet.employees for part in row.parts] + sheet.unassigned
    salaries = {}
    for payment in db.scalars(select(ExpensePayment).where(
        ExpensePayment.expense_id.in_([p.expense_id for p in parts if p.expense_id]),
        ExpensePayment.period_month.between(start, end), ExpensePayment.payment_date <= local_today(),
    )):
        salaries.setdefault(payment.expense_id, []).append(payment)

    def records(model, sources):
        ids = {e.reference_id for part in parts if part.source in sources for e in part.details if e.collected}
        if not ids:
            return {}
        return {r.id: r for r in db.scalars(select(model).where(model.organization_id == org, model.id.in_(ids)))}

    clients = records(Client, {"manager", "agent"})
    cases = records(CivilCase, {"civil"})
    awards = records(AgentAward, {"award"})
    authors = {}
    if cases:
        for event in db.scalars(select(AuditLog).where(
            AuditLog.organization_id == org, AuditLog.entity_type == "civil_case",
            AuditLog.entity_id.in_(cases), AuditLog.field_name.in_(["share_manager", "share_executor", "share_both"]),
        ).order_by(AuditLog.changed_at, AuditLog.id)):
            authors[event.entity_id, event.field_name] = event.changed_by

    rows = []

    def add(part, amount, ref: UUID, label, author=None, when=None, day=None):
        rows.append(dict(
            id=f"{part.source}-{ref}-{part.employee_id}", employee_id=part.employee_id,
            employee=names.get(part.employee_id, "Без получателя"), label=label, amount=format(amount, ".2f"),
            date=day or (to_local_date(when) if when else None), author=names.get(author),
            source=part.source, reference_id=ref,
        ))

    for part in parts:
        if not part.paid:
            continue
        if part.source == "salary":
            for pay in salaries.get(part.expense_id, []):
                add(part, pay.amount, pay.id, part.label if part.employee_id else part.name,
                    pay.created_by, day=pay.payment_date)
        elif part.source in ("manual", "operator"):
            entry = entries.get(part.entry_id) if part.source == "manual" else operators.get(part.employee_id)
            if entry:
                add(part, part.paid, entry.id, part.label, entry.updated_by, entry.paid_at)
        else:
            for detail in part.details:
                if not detail.collected:
                    continue
                ref = detail.reference_id
                author = when = None
                if part.source == "civil" and ref in cases:
                    case = cases[ref]
                    when = case.executor_share_paid_at if detail.share_role == "executor" else case.manager_share_paid_at
                    author = authors.get((ref, f"share_{detail.share_role}"))
                elif part.source == "award" and ref in awards:
                    author, when = awards[ref].paid_by, awards[ref].paid_at
                elif ref in clients:
                    field = "manager_first_commission_collected" if part.source == "manager" else "agent_commission_collected"
                    author, when = getattr(clients[ref], field + "_by"), getattr(clients[ref], field + "_at")
                add(part, detail.amount, ref, f"{part.label} · {detail.name} · {detail.reason}", author, when)
    return sorted(rows, key=lambda row: (str(row["date"] or ""), row["id"]), reverse=True)
