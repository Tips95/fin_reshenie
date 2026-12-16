"""Взыскание по месяцам графика, уже просроченным на начало интервала."""

from collections import defaultdict
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, ROUND_HALF_UP
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.core.time import local_day_bounds, local_today
from app.models.audit_log import AuditLog
from app.models.client import Client
from app.models.enums import ClientStatus
from app.models.installment_plan import InstallmentPlan
from app.models.payment import Payment
from app.models.payment_schedule import PaymentSchedule
from app.models.user import User
from app.schemas.overdue import CollectionMetrics, CollectionReport, ManagerCollectionMetrics
from app.services.access import apply_client_visibility_filter
from app.services.schedule_dates import effective_due_date, payment_window_end

ZERO = Decimal("0.00")


@dataclass
class _Totals:
    opening: Decimal = ZERO
    recovered: Decimal = ZERO
    closing: Decimal = ZERO

    def add(self, other: "_Totals") -> None:
        self.opening += other.opening
        self.recovered += other.recovered
        self.closing += other.closing

    def metrics(self) -> CollectionMetrics:
        change = self.closing - self.opening
        return CollectionMetrics(
            opening_debt=self.opening,
            recovered_amount=self.recovered,
            recovery_percent=(
                (100 * self.recovered / self.opening).quantize(Decimal(".01"), rounding=ROUND_HALF_UP)
                if self.opening else None
            ),
            added_debt=change + self.recovered,
            closing_debt=self.closing,
            debt_change=change,
        )


def _client_totals(
    rows: list[PaymentSchedule], payments: list[Payment], start: date, end: date
) -> _Totals | None:
    """Не приписываем начальной просрочке авансы, оплаты других месяцев или списания."""
    if len({row.installment_plan_id for row in rows}) != 1:
        return None
    paid = {row.id: ZERO for row in rows}
    before = defaultdict(Decimal)
    through_end = defaultdict(Decimal)
    for payment in payments:
        parts = [(a.payment_schedule_id, a.amount) for a in payment.allocations]
        # До появления распределений принимаем прямую привязку только при полной
        # сверке с сохранённым графиком. Не угадываем разбивку старых платежей.
        if not parts and payment.operation_id is None and payment.payment_schedule_id:
            parts = [(payment.payment_schedule_id, payment.amount)]
        if sum(value for _, value in parts) != payment.amount:
            return None
        for row_id, amount in parts:
            if row_id not in paid:
                return None
            signed = -amount if payment.is_refund else amount
            paid[row_id] += signed
            if payment.payment_date < start:
                before[row_id] += signed
            if payment.payment_date <= end:
                through_end[row_id] += signed

    result = _Totals()
    for row in rows:
        if paid[row.id] != row.paid_amount or not all(
            ZERO <= value <= row.planned_amount
            for value in (paid[row.id], before[row.id], through_end[row.id])
        ):
            return None
        last_day = payment_window_end(effective_due_date(row))
        if row.overdue_waived or last_day >= end:
            continue
        outstanding = row.planned_amount - through_end[row.id]
        result.closing += outstanding
        if last_day < start:
            opening = row.planned_amount - before[row.id]
            result.opening += opening
            # Возврат ранее полученных денег может увеличить долг, но не взыскание.
            result.recovered += max(ZERO, opening - outstanding)
    return result


def collection_report(db: Session, user: User, start: date, end: date) -> CollectionReport:
    if start > end or end > local_today():
        raise HTTPException(422, "Проверьте период: от начальной даты до сегодняшнего дня")

    visible = apply_client_visibility_filter(
        select(Client).where(Client.status != ClientStatus.CANCELLED, Client.contract_date <= end),
        user, include_archived=True,
    )
    # Исторические погашения не исчезают после архивации. Если исключение произошло
    # внутри периода, неизвестный остаток не считаем взысканным.
    start_at, _ = local_day_bounds(start)
    visible = visible.where(Client.archived_at.is_(None) | (Client.archived_at >= start_at))
    clients = {c.id: c for c in db.scalars(visible.options(selectinload(Client.assigned_manager)))}
    schedules = defaultdict(list)
    for client_id, row in db.execute(
        select(InstallmentPlan.client_id, PaymentSchedule)
        .join(PaymentSchedule, PaymentSchedule.installment_plan_id == InstallmentPlan.id)
        .where(InstallmentPlan.client_id.in_(clients), InstallmentPlan.is_current())
    ):
        schedules[client_id].append(row)

    payments = defaultdict(list)
    for payment in db.scalars(
        select(Payment).options(selectinload(Payment.allocations))
        .where(Payment.client_id.in_(schedules), Payment.is_deleted.is_(False))
    ):
        payments[payment.client_id].append(payment)

    # После переноса остатка или изменения графика текущий план уже не является
    # историческим. Не выдаём его за снимок на начало периода.
    changed = set(db.scalars(
        select(AuditLog.entity_id).where(
            AuditLog.organization_id == user.organization_id,
            AuditLog.entity_type == "payment_schedule",
            AuditLog.changed_at >= start_at,
            AuditLog.field_name.in_((
                "small_remainder_carried", "planned_amount", "due_date", "deferred_until",
                "overdue_waived", "month_number",
            )),
        )
    ))
    totals = _Totals()
    by_manager = defaultdict(_Totals)
    names = {}
    excluded = 0
    verified = 0
    for client_id, rows in schedules.items():
        if all(payment_window_end(effective_due_date(r)) >= end for r in rows) and not any(
            r.id in changed for r in rows
        ):
            continue
        client = clients[client_id]
        group = _client_totals(rows, payments[client_id], start, end)
        if group is None or any(r.id in changed for r in rows):
            excluded += 1
            continue
        if client.status == ClientStatus.COMPLETED and group.closing and any(
            r.paid_amount < r.planned_amount for r in rows
        ):
            excluded += 1
            continue
        verified += 1
        if group.opening or group.closing:
            totals.add(group)
            manager = client.assigned_manager
            manager_id = client.assigned_manager_id
            names[manager_id] = manager.full_name if manager else None
            by_manager[manager_id].add(group)
    return CollectionReport(
        start=start,
        end=end,
        totals=totals.metrics() if verified or not excluded else None,
        excluded_clients=excluded,
        by_manager=[
            ManagerCollectionMetrics(
                manager_id=manager_id, manager_name=names[manager_id], **value.metrics().model_dump()
            )
            for manager_id, value in sorted(by_manager.items(), key=lambda item: -item[1].opening)
        ],
    )
