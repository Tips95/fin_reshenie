from datetime import date
from decimal import Decimal, ROUND_HALF_UP
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.enums import AuditAction, PaymentScheduleStatus
from app.models.installment_plan import InstallmentPlan
from app.models.payment import Payment, PaymentAllocation
from app.models.payment_schedule import PaymentSchedule
from app.models.user import User
from app.services.audit import log_audit
from app.services.installment_schedule import lock_finances, single_plan
from app.services.schedule_dates import next_schedule_due_date


# Недоплата в несколько тысяч не должна становиться просрочкой.
# Пример: план 25 000, оплачено 20 000 или 23 000 — остаток уходит в конец графика.
SMALL_REMAINDER_LIMIT = Decimal("5000.00")


def carry_small_schedule_remainders(
    db: Session,
    schedules: list[PaymentSchedule],
    *,
    persist: bool = False,
    user: User | None = None,
    changed_rows: set[UUID] | None = None,
    paid_on: date | None = None,
) -> bool:
    """Закрывает почти оплаченный месяц и переносит остаток до 5 000 ₽ в конец графика."""
    grouped: dict[UUID, list[PaymentSchedule]] = {}
    for item in schedules:
        plan_id = getattr(item, "installment_plan_id", None)
        if plan_id is None:
            continue
        grouped.setdefault(plan_id, []).append(item)

    changed = False
    for plan_schedules in grouped.values():
        if _carry_plan_remainders(db, plan_schedules, user=user, changed_rows=changed_rows, paid_on=paid_on):
            changed = True
            db.flush()
            plan = db.get(InstallmentPlan, plan_schedules[0].installment_plan_id)
            if plan is not None:
                _sync_plan_totals(db, plan)

    if changed:
        db.flush()
        if persist:
            db.commit()
    return changed


def _carry_plan_remainders(
    db: Session, schedules: list[PaymentSchedule], *,
    user: User | None, changed_rows: set[UUID] | None, paid_on: date | None,
) -> bool:
    changed = False
    for _ in range(30):
        schedules.sort(key=lambda row: row.month_number)
        moved = False
        for schedule in schedules:
            if changed_rows is not None and schedule.id not in changed_rows:
                continue
            remainder = schedule.planned_amount - schedule.paid_amount
            if (
                schedule.paid_amount <= Decimal("0.00")
                or remainder <= Decimal("0.00")
                or remainder > SMALL_REMAINDER_LIMIT
            ):
                continue

            schedule.planned_amount = schedule.paid_amount
            if schedule.paid_date is None:
                schedule.paid_date = paid_on or date.today()
            schedule.status = PaymentScheduleStatus.PAID

            last = schedules[-1]
            if last is schedule:
                new_month = PaymentSchedule(
                    installment_plan_id=schedule.installment_plan_id,
                    month_number=schedule.month_number + 1,
                    due_date=next_schedule_due_date(schedule.due_date, schedule.agreed_day),
                    agreed_day=schedule.agreed_day,
                    planned_amount=remainder,
                    paid_amount=Decimal("0.00"),
                    status=PaymentScheduleStatus.PENDING,
                )
                db.add(new_month)
                schedules.append(new_month)
            else:
                last.planned_amount += remainder
                _refresh_schedule_status(last)
                if changed_rows is not None:
                    changed_rows.add(last.id)

            if user is not None:
                log_audit(
                    db, user=user, entity_type="payment_schedule", entity_id=schedule.id,
                    action=AuditAction.UPDATE, field_name="small_remainder_carried",
                    old_value=schedule.planned_amount + remainder,
                    new_value=f"Недоплата до {SMALL_REMAINDER_LIMIT} ₽: {remainder} ₽ перенесено в месяц {schedules[-1].month_number}",
                )
            changed = True
            moved = True
            break
        if not moved:
            break
    return changed


def _shift_following_due_dates(db: Session, schedule: PaymentSchedule) -> None:
    """Разовая правка не переносит платежи с отдельно согласованными сроками."""
    following = list(
        db.scalars(
            select(PaymentSchedule)
            .where(
                PaymentSchedule.installment_plan_id == schedule.installment_plan_id,
                PaymentSchedule.month_number > schedule.month_number,
            )
            .order_by(PaymentSchedule.month_number)
        )
    )
    previous = schedule.due_date
    for item in following:
        if getattr(item, "agreed_day", None):
            previous = item.due_date
            continue
        previous = next_schedule_due_date(previous)
        item.due_date = previous


def _refresh_schedule_status(schedule: PaymentSchedule) -> None:
    if schedule.paid_amount >= schedule.planned_amount and schedule.planned_amount > Decimal("0.00"):
        schedule.status = PaymentScheduleStatus.PAID
    elif schedule.paid_amount > Decimal("0.00"):
        schedule.status = PaymentScheduleStatus.PARTIAL
        schedule.paid_date = None
    elif schedule.status != PaymentScheduleStatus.OVERDUE:
        schedule.status = PaymentScheduleStatus.PENDING
        schedule.paid_date = None


def _sync_plan_totals(db: Session, plan: InstallmentPlan) -> None:
    schedules = list(
        db.scalars(
            select(PaymentSchedule)
            .where(PaymentSchedule.installment_plan_id == plan.id)
            .order_by(PaymentSchedule.month_number)
        )
    )
    plan.total_months = len(schedules)
    if schedules:
        plan.total_amount = sum((item.planned_amount for item in schedules), Decimal("0.00"))


def _renumber_schedules(schedules: list[PaymentSchedule]) -> None:
    for index, item in enumerate(sorted(schedules, key=lambda row: row.month_number), start=1):
        item.month_number = index


def waive_schedule_overdue(
    schedule: PaymentSchedule,
    *,
    comment: str | None = None,
) -> PaymentSchedule:
    if schedule.status == PaymentScheduleStatus.PAID:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Нельзя снять просрочку с полностью оплаченного месяца",
        )

    schedule.overdue_waived = True
    if comment:
        schedule.deferral_comment = comment.strip()
    _refresh_schedule_status(schedule)
    return schedule


def clear_overdue_for_cancelled_client(db: Session, client_id) -> None:
    """Отменённый клиент не должен висеть в просрочках и задачах."""
    from datetime import date

    from app.models.enums import TaskStatus, TaskType
    from app.models.manager_task import ManagerTask

    plan_ids = list(
        db.scalars(select(InstallmentPlan.id).where(InstallmentPlan.client_id == client_id))
    )
    if plan_ids:
        schedules = list(
            db.scalars(
                select(PaymentSchedule).where(PaymentSchedule.installment_plan_id.in_(plan_ids))
            )
        )
        for schedule in schedules:
            if schedule.status == PaymentScheduleStatus.PAID:
                continue
            schedule.overdue_waived = True
            if schedule.paid_amount > Decimal("0.00"):
                schedule.status = PaymentScheduleStatus.PARTIAL
            else:
                schedule.status = PaymentScheduleStatus.PENDING

    open_tasks = list(
        db.scalars(
            select(ManagerTask).where(
                ManagerTask.client_id == client_id,
                ManagerTask.task_type == TaskType.OVERDUE_PAYMENT,
                ManagerTask.status == TaskStatus.OPEN,
            )
        )
    )
    today = date.today()
    for task in open_tasks:
        task.status = TaskStatus.DISMISSED
        task.completed_at = today
        task.completion_note = "Клиент отменён"


def _cents(value: Decimal) -> int:
    return int((value * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def _from_cents(cents: int) -> Decimal:
    return (Decimal(cents) / Decimal(100)).quantize(Decimal("0.01"))


def _plan_even_redistribution(
    schedules: list[PaymentSchedule],
    schedule: PaymentSchedule,
    new_amount: Decimal,
    original_total: Decimal,
) -> list[tuple[PaymentSchedule, Decimal]]:
    """Делит остаток договора поровну по следующим неоплаченным месяцам.

    Уже закрытые месяцы не трогает. Сумма графика остаётся прежней.
    """
    following = [item for item in schedules if item.month_number > schedule.month_number]
    locked = [
        item
        for item in following
        if item.paid_amount >= item.planned_amount and item.planned_amount > Decimal("0.00")
    ]
    locked_ids = {id(item) for item in locked}
    adjustable = [item for item in following if id(item) not in locked_ids]
    if not adjustable:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Нет следующих платежей, которые можно пересчитать",
        )

    fixed = Decimal("0.00")
    for item in schedules:
        if item is schedule:
            continue
        if item.month_number < schedule.month_number or id(item) in locked_ids:
            fixed += item.planned_amount
    fixed += new_amount
    pool = original_total - fixed
    floors = [item.paid_amount for item in adjustable]
    floor_sum = sum(floors, Decimal("0.00"))
    if pool < floor_sum:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Сумма слишком большая: на следующие платежи уже оплачено больше, чем останется",
        )

    extra_cents = _cents(pool - floor_sum)
    count = len(adjustable)
    each = extra_cents // count
    leftover = extra_cents - each * count
    planned: list[tuple[PaymentSchedule, Decimal]] = []
    for index, item in enumerate(adjustable):
        share = each + (leftover if index == count - 1 else 0)
        amount = _from_cents(_cents(floors[index]) + share)
        if amount <= Decimal("0.00"):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Нельзя перераспределить: на следующий платёж не остаётся суммы",
            )
        planned.append((item, amount))
    return planned


def update_schedule_item(
    db: Session,
    schedule: PaymentSchedule,
    *,
    planned_amount: Decimal | None = None,
    due_date: date | None = None,
    redistribute_remaining: bool = False,
) -> PaymentSchedule:
    _lock_plan(db, schedule.installment_plan)
    db.refresh(schedule)
    redistribution: list[tuple[PaymentSchedule, Decimal]] = []
    if planned_amount is not None:
        if planned_amount <= Decimal("0.00"):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Сумма платежа должна быть больше нуля",
            )
        if planned_amount < schedule.paid_amount:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Сумма месяца не может быть меньше уже оплаченного",
            )
        if redistribute_remaining:
            loaded = list(
                db.scalars(
                    select(PaymentSchedule)
                    .where(PaymentSchedule.installment_plan_id == schedule.installment_plan_id)
                    .order_by(PaymentSchedule.month_number)
                )
            )
            original_total = sum((item.planned_amount for item in loaded), Decimal("0.00"))
            redistribution = _plan_even_redistribution(
                loaded,
                schedule,
                planned_amount,
                original_total,
            )
        schedule.planned_amount = planned_amount

    for item, amount in redistribution:
        item.planned_amount = amount
        _refresh_schedule_status(item)

    if due_date is not None and due_date != schedule.due_date:
        schedule.due_date = due_date
        _shift_following_due_dates(db, schedule)
        if schedule.month_number == 1 and not getattr(schedule, "agreed_day", None):
            plan = schedule.installment_plan
            plan.start_date = due_date
            plan.client.contract_date = due_date

    _refresh_schedule_status(schedule)
    _sync_plan_totals(db, schedule.installment_plan)
    return schedule


def _lock_plan(db: Session, plan: InstallmentPlan) -> None:
    lock_finances(db, plan.client_id)
    current = single_plan(db, plan.client_id)
    if current is None or current.id != plan.id:
        raise HTTPException(409, "График изменился, обновите карточку")
    db.refresh(plan)


def add_schedule_month(
    db: Session,
    plan: InstallmentPlan,
    *,
    planned_amount: Decimal,
    due_date: date | None = None,
) -> PaymentSchedule:
    _lock_plan(db, plan)
    if planned_amount <= Decimal("0.00"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Сумма платежа должна быть больше нуля",
        )

    schedules = list(
        db.scalars(
            select(PaymentSchedule)
            .where(PaymentSchedule.installment_plan_id == plan.id)
            .order_by(PaymentSchedule.month_number)
        )
    )

    agreed_day = schedules[-1].agreed_day if schedules else None
    if due_date is None:
        if schedules:
            due_date = next_schedule_due_date(schedules[-1].due_date, agreed_day)
        else:
            due_date = plan.start_date

    month_number = (schedules[-1].month_number + 1) if schedules else 1
    item = PaymentSchedule(
        installment_plan_id=plan.id,
        month_number=month_number,
        due_date=due_date,
        agreed_day=agreed_day,
        planned_amount=planned_amount,
        paid_amount=Decimal("0.00"),
        status=PaymentScheduleStatus.PENDING,
    )
    db.add(item)
    db.flush()
    _sync_plan_totals(db, plan)
    return item


def delete_schedule_item(db: Session, schedule: PaymentSchedule) -> None:
    _lock_plan(db, schedule.installment_plan)
    db.refresh(schedule)
    if (
        schedule.paid_amount > Decimal("0.00")
        or db.scalar(select(Payment.id).where(Payment.payment_schedule_id == schedule.id))
        or db.scalar(select(PaymentAllocation.payment_id).where(PaymentAllocation.payment_schedule_id == schedule.id))
    ):
        raise HTTPException(
            status_code=422,
            detail="Нельзя удалить месяц с уже внесёнными платежами",
        )

    plan = schedule.installment_plan
    plan_id = plan.id
    db.delete(schedule)
    db.flush()

    remaining = list(
        db.scalars(
            select(PaymentSchedule)
            .where(PaymentSchedule.installment_plan_id == plan_id)
            .order_by(PaymentSchedule.month_number)
        )
    )
    _renumber_schedules(remaining)
    plan = db.get(InstallmentPlan, plan_id)
    if plan is not None:
        _sync_plan_totals(db, plan)


def get_plan_schedules(db: Session, plan_id: UUID) -> list[PaymentSchedule]:
    return list(
        db.scalars(
            select(PaymentSchedule)
            .where(PaymentSchedule.installment_plan_id == plan_id)
            .order_by(PaymentSchedule.month_number)
        )
    )
