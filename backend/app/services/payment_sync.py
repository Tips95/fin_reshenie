from collections import defaultdict
from datetime import date
from decimal import Decimal
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.models.enums import AuditAction, PaymentScheduleStatus
from app.models.payment import Payment, PaymentAllocation
from app.models.payment_schedule import PaymentSchedule
from app.models.user import User
from app.services.audit import log_audit
from app.services.installment_schedule import single_plan
from app.services.schedule_management import carry_small_schedule_remainders, get_plan_schedules

ZERO = Decimal("0.00")
REVIEW = "История платежей не совпадает с графиком. Нужна ручная сверка"


def get_active_schedule_payments(db: Session, schedule_id: UUID) -> list[Payment]:
    return list(
        db.scalars(
            select(Payment)
            .where(
                Payment.allocations.any(PaymentAllocation.payment_schedule_id == schedule_id)
                | (~Payment.allocations.any() & (Payment.payment_schedule_id == schedule_id)),
                Payment.is_deleted.is_(False),
            )
            .order_by(Payment.payment_date, Payment.created_at)
        )
    )


def _set_schedule_status(schedule: PaymentSchedule, payment_date) -> None:
    if schedule.paid_amount == schedule.planned_amount:
        schedule.status = PaymentScheduleStatus.PAID
        schedule.paid_date = payment_date
    elif schedule.paid_amount > Decimal("0.00"):
        schedule.status = PaymentScheduleStatus.PARTIAL
        schedule.paid_date = None
    else:
        schedule.status = PaymentScheduleStatus.PENDING
        schedule.paid_date = None


def _split(amount: Decimal, capacity: dict[UUID, Decimal], error: str) -> dict[UUID, Decimal]:
    parts = {}
    for row_id, available in capacity.items():
        if not amount:
            break
        if available > 0:
            parts[row_id] = min(amount, available)
            amount -= parts[row_id]
    if amount:
        raise HTTPException(422, error)
    return parts


class PaymentLedger:
    """Validate a proposed mutation under the client lock before changing the ORM.

    Existing allocations never slide to a different month on a backdated payment,
    a refund, or a change of contract. For old receipts only, reproduce the old
    algorithm and require exact agreement with every saved month before use.
    """

    def __init__(self, db: Session, client_id: UUID):
        plan = single_plan(db, client_id)
        self.rows = get_plan_schedules(db, plan.id) if plan else []
        if plan and self.rows and sum(row.planned_amount for row in self.rows) != plan.total_amount:
            raise HTTPException(409, "Сумма графика не совпадает с договором. Нужна сверка")
        self.paid = {row.id: ZERO for row in self.rows}
        self.payments = {p.id: p for p in db.scalars(
            select(Payment)
            .options(selectinload(Payment.allocations))
            .where(Payment.client_id == client_id, Payment.is_deleted.is_(False))
            .order_by(Payment.payment_date, Payment.created_at, Payment.id)
        )}
        self.parts: dict[UUID, dict[UUID, Decimal]] = {}
        self.unlinked_months: set[UUID] = set()
        returned = defaultdict(Decimal)
        for p in self.payments.values():
            parts = {a.payment_schedule_id: a.amount for a in p.allocations}
            if not parts and p.operation_id is None:
                if p.is_refund:
                    if p.payment_schedule_id not in self.paid:
                        raise HTTPException(409, REVIEW)
                    parts = {p.payment_schedule_id: p.amount}
                else:
                    try:
                        parts = _split(p.amount, self._capacity(p.payment_schedule_id), REVIEW)
                    except HTTPException as exc:
                        raise HTTPException(409, REVIEW) from exc
            if sum(parts.values()) != p.amount or not parts.keys() <= self.paid.keys():
                raise HTTPException(409, REVIEW)
            if p.is_refund and p.refund_of_payment_id is None:
                self.unlinked_months.update(parts)
            elif p.is_refund:
                source = self.payments.get(p.refund_of_payment_id)
                if not source or source.is_refund or source.payment_date > p.payment_date:
                    raise HTTPException(409, REVIEW)
                for row_id, amount in parts.items():
                    returned[source.id, row_id] += amount
            self.parts[p.id] = parts
            for row_id, amount in parts.items():
                self.paid[row_id] += -amount if p.is_refund else amount
                if self.paid[row_id] < 0:
                    raise HTTPException(409, REVIEW)
        if any(self.paid[row.id] != row.paid_amount for row in self.rows):
            raise HTTPException(409, REVIEW)
        if any(value > self.parts[key].get(row_id, ZERO) for (key, row_id), value in returned.items()):
            raise HTTPException(409, REVIEW)

    def _capacity(self, start: UUID | None) -> dict[UUID, Decimal]:
        if start is not None and start not in self.paid:
            raise HTTPException(422, "Строка не принадлежит графику клиента")
        result = {}
        for row in self.rows:
            if start is None or result or row.id == start:
                result[row.id] = row.planned_amount - self.paid[row.id]
        return result

    def _refunded(self, source_id: UUID, exclude: UUID) -> dict[UUID, Decimal]:
        totals = defaultdict(Decimal)
        for p in self.payments.values():
            if p.refund_of_payment_id == source_id and p.id != exclude:
                for row_id, amount in self.parts[p.id].items():
                    totals[row_id] += amount
        return totals

    def _refund(self, p: Payment, amount: Decimal, on: date) -> dict[UUID, Decimal]:
        source = self.payments.get(p.refund_of_payment_id)
        if source is None or source.is_refund:
            raise HTTPException(422, "Укажите действующий исходный платёж этого клиента")
        if on < source.payment_date:
            raise HTTPException(422, "Дата возврата не может быть раньше даты исходного платежа")
        original = self.parts[source.id]
        if source.operation_id is None and self.unlinked_months.intersection(original):
            raise HTTPException(409, "Есть старый возврат без привязки к платежу. Нужна сверка")
        if p.id in self.parts and amount == p.amount:
            return self.parts[p.id]
        refunded = self._refunded(source.id, p.id)
        # Without an explicit month undo the last funded months first.
        capacity = {
            row.id: original[row.id] - refunded[row.id]
            for row in reversed(self.rows)
            if row.id in original and (not p.payment_schedule_id or row.id == p.payment_schedule_id)
        }
        return _split(amount, capacity, "Сумма превышает доступный возврат по исходному платежу")

    def _receipt(self, p: Payment, amount: Decimal, on: date) -> dict[UUID, Decimal]:
        previous = self.parts.get(p.id, {})
        if p.operation_id is None and self.unlinked_months.intersection(previous):
            raise HTTPException(409, "Есть старый возврат без привязки к платежу. Нужна сверка")
        if any(r.refund_of_payment_id == p.id and r.payment_date < on for r in self.payments.values()):
            raise HTTPException(422, "Дата оплаты не может быть позже связанного возврата")
        reserved = self._refunded(p.id, p.id)
        if amount < sum(reserved.values()):
            raise HTTPException(422, "Сначала отмените или уменьшите связанные возвраты")
        # Keep the part already refunded in its original month; never move
        # another receipt when adjusting this one.
        delta = amount - sum(previous.values())
        result = previous.copy()
        if delta > 0:
            extra = _split(delta, self._capacity(p.payment_schedule_id), "Сумма превышает доступный остаток графика")
            for key, value in extra.items():
                result[key] = result.get(key, ZERO) + value
        elif delta < 0:
            for row in reversed(self.rows):
                available = result.get(row.id, ZERO) - reserved[row.id]
                if available > 0:
                    removed = min(available, -delta)
                    result[row.id] -= removed
                    delta += removed
                if not delta:
                    break
        return {key: value for key, value in result.items() if value}

    def apply(
        self, db: Session, payment: Payment, *, user: User,
        amount: Decimal, payment_date: date, delete: bool = False,
    ) -> None:
        if payment.is_refund and not payment.refund_of_payment_id:
            raise HTTPException(409, "Возврат без исходного платежа требует ручной сверки")
        before = self.parts.get(payment.id, {})
        allocate = self._refund if payment.is_refund else self._receipt
        after = allocate(payment, ZERO if delete else amount, payment_date)
        for key in before.keys() | after.keys():
            delta = after.get(key, ZERO) - before.get(key, ZERO)
            self.paid[key] += -delta if payment.is_refund else delta
        if any(not ZERO <= self.paid[r.id] <= r.planned_amount for r in self.rows):
            raise HTTPException(422, "Изменение приведёт к переплате или отрицательной оплате месяца")

        self.parts[payment.id] = after
        self.payments[payment.id] = payment
        payment.amount = amount
        payment.payment_date = payment_date
        payment.is_deleted = delete
        db.add(payment)
        for p in self.payments.values():
            if not p.is_deleted and (p.id == payment.id or not p.allocations):
                if not p.allocations and p.operation_id is None:
                    log_audit(
                        db, user=user, entity_type="payment", entity_id=p.id,
                        action=AuditAction.UPDATE, field_name="legacy_allocations_verified",
                        new_value="; ".join(f"{key}: {value}" for key, value in self.parts[p.id].items()),
                    )
                p.allocations = [
                    PaymentAllocation(payment_schedule_id=key, amount=value)
                    for key, value in self.parts[p.id].items()
                ]
        for row in self.rows:
            if row.id not in before and row.id not in after:
                continue
            row.paid_amount = self.paid[row.id]
            last_date = max(
                (p.payment_date for p in self.payments.values()
                 if not p.is_refund and row.id in self.parts[p.id]),
                default=None,
            )
            _set_schedule_status(row, last_date)
        db.flush()
        # A refund reopens the original month; it is not a short instalment.
        if not payment.is_refund and not delete and before != after:
            changed_rows = {key for key in after.keys() | before.keys() if before.get(key) != after.get(key)}
            carry_small_schedule_remainders(
                db, self.rows, user=user, changed_rows=changed_rows, paid_on=payment_date,
            )


def sync_client_payment_schedules(db: Session, client_id: UUID) -> None:
    """Legacy date alignment may validate, but must not reallocate paid money."""
    PaymentLedger(db, client_id)


def sync_schedule_from_payments(db: Session, schedule: PaymentSchedule) -> None:
    client_id = schedule.installment_plan.client_id
    sync_client_payment_schedules(db, client_id)
