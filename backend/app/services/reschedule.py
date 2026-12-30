"""Move agreed installment dates in one transaction without reallocating money."""
from datetime import date
from uuid import UUID

from dateutil.relativedelta import relativedelta
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.time import local_today
from app.models.enums import AuditAction, ClientStatus, PaymentScheduleStatus
from app.models.payment_schedule import PaymentSchedule
from app.models.user import User
from app.schemas.payment_schedule import RescheduleRequest, RescheduleRow
from app.services.access import ensure_schedule_write_access
from app.services.audit import log_audit
from app.services.funnel import reconcile_overdue_tasks
from app.services.installment_schedule import lock_finances, single_plan
from app.services.payment_status import display_schedule_status
from app.services.schedule_dates import clamp_to_month_day, effective_due_date, schedule_remainder


STALE = "График изменился. Обновите карточку и проверьте даты ещё раз."


def _preview(
    rows: list[PaymentSchedule], request: RescheduleRequest, today: date, contract_date: date,
) -> list[RescheduleRow]:
    if request.first_month.day != 1:
        raise HTTPException(422, "Выберите месяц первого платежа")
    eligible = [
        row for row in rows
        if not row.overdue_waived and schedule_remainder(row) > 0
        and row.status != PaymentScheduleStatus.PAID
        and (request.include_overdue or display_schedule_status(row, today) != PaymentScheduleStatus.OVERDUE)
    ]
    start = next((i for i, row in enumerate(eligible) if row.id == request.start_id), None)
    if start is None:
        raise HTTPException(409, STALE)
    previous = max((effective_due_date(row) for row in eligible[:start]), default=None)
    preview = []
    for offset, row in enumerate(eligible[start:]):
        try:
            month = request.first_month + relativedelta(months=offset)
        except (OverflowError, ValueError):
            raise HTTPException(422, "Проверьте год первого платежа")
        due = clamp_to_month_day(month.year, month.month, request.day)
        if due < max(today, contract_date) or (previous and due <= previous):
            raise HTTPException(422, "Выберите более позднюю дату первого платежа")
        preview.append(RescheduleRow(
            id=row.id, month_number=row.month_number, due_date=row.due_date,
            deferred_until=row.deferred_until, agreed_day=row.agreed_day,
            planned_amount=row.planned_amount, paid_amount=row.paid_amount,
            status=display_schedule_status(row, today), new_due_date=due,
        ))
    return preview


def reschedule_installments(
    db: Session, user: User, client_id: UUID, plan_id: UUID, request: RescheduleRequest,
) -> int:
    # Check access before acquiring a write lock, then verify the refreshed client.
    ensure_schedule_write_access(db, user, client_id)
    client = lock_finances(db, client_id)
    ensure_schedule_write_access(db, user, client_id)
    if client.status in (ClientStatus.CANCELLED, ClientStatus.COMPLETED):
        raise HTTPException(409, "Нельзя переносить платежи закрытого договора")
    plan = single_plan(db, client_id)
    if not plan or plan.id != plan_id:
        raise HTTPException(409, STALE)
    rows = list(db.scalars(
        select(PaymentSchedule).where(PaymentSchedule.installment_plan_id == plan_id)
        .order_by(PaymentSchedule.month_number, PaymentSchedule.id)
        .with_for_update().execution_options(populate_existing=True)
    ))
    today = local_today()
    preview = _preview(rows, request, today, client.contract_date)
    # Check every displayed installment before writing anything, even on a retry.
    if preview != request.rows:
        raise HTTPException(409, STALE)
    if not request.replace_deferrals and any(row.deferred_until for row in preview):
        raise HTTPException(422, "Подтвердите замену прежних отсрочек")

    by_id = {row.id: row for row in rows}
    changed = 0
    for entry in preview:
        row = by_id[entry.id]
        values = {"due_date": entry.new_due_date, "agreed_day": request.day}
        if row.deferred_until:
            values.update(deferred_until=None, deferral_comment=None)
        changes = {key: value for key, value in values.items() if getattr(row, key) != value}
        if not changes:
            continue
        for field, value in changes.items():
            log_audit(
                db, user=user, entity_type="payment_schedule", entity_id=row.id,
                action=AuditAction.UPDATE, field_name=field,
                old_value=getattr(row, field), new_value=value,
            )
            setattr(row, field, value)
        # A date agreement must not trigger the small-balance redistribution.
        row.status = display_schedule_status(row, today)
        changed += 1
    if changed:
        db.flush()
        reconcile_overdue_tasks(db, client.organization_id, client_id=client.id)
    return changed
