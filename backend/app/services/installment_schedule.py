from datetime import date
from decimal import Decimal
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.client import Client
from app.models.enums import EngagementStage, PaymentScheduleStatus
from app.models.installment_plan import InstallmentPlan
from app.models.payment import Payment
from app.models.payment_schedule import PaymentSchedule
from app.models.pricing_tier import PricingTier
from app.services.schedule_dates import schedule_due_date as _month_due_date


def lock_finances(db: Session, client_id: UUID) -> Client:
    """Serialize all money and plan mutations, including the first plan insert."""
    if db.get_bind().dialect.name == "sqlite":
        # SQLite ignores FOR UPDATE; obtain its writer lock before reading totals.
        db.execute(
            update(Client).where(Client.id == client_id).values(updated_at=Client.updated_at)
            .execution_options(synchronize_session=False)
        )
    client = db.scalar(
        select(Client).where(Client.id == client_id, Client.is_deleted.is_(False))
        .with_for_update().execution_options(populate_existing=True)
    )
    if client is None:
        raise HTTPException(404, "Клиент не найден")
    if client.archived_at is not None:
        raise HTTPException(409, "Клиент в архиве. Сначала восстановите карточку.")
    return client


def single_plan(db: Session, client_id: UUID) -> InstallmentPlan | None:
    plans = list(db.scalars(
        select(InstallmentPlan).where(InstallmentPlan.client_id == client_id).limit(2)
    ))
    if len(plans) > 1:
        raise HTTPException(409, "Найдено несколько графиков. Нужна ручная сверка договоров")
    return plans[0] if plans else None


def create_tier_plan(
    db: Session,
    *,
    client: Client,
    tier: PricingTier,
    total_amount: Decimal | None = None,
    start_date: date | None = None,
    fill_empty_manual: bool = False,
) -> InstallmentPlan:
    """Call under lock_finances, or for a newly inserted client in this transaction."""
    if client.engagement_stage != EngagementStage.BANKRUPTCY:
        raise HTTPException(422, "График доступен только клиентам на банкротстве")
    if tier.organization_id != client.organization_id or not tier.is_active:
        raise HTTPException(422, "Тариф недоступен")
    if total_amount is not None and total_amount != tier.total_cost:
        raise HTTPException(422, "Сумма договора не совпадает с суммой платежей тарифа")
    plan = single_plan(db, client.id)
    if plan is not None:
        if (
            not fill_empty_manual or plan.pricing_tier_id is not None or plan.total_months
            or db.scalar(select(PaymentSchedule.id).where(PaymentSchedule.installment_plan_id == plan.id))
        ):
            raise HTTPException(409, "У клиента уже есть график рассрочки")
        if plan.total_amount and plan.total_amount != tier.total_cost:
            raise HTTPException(422, "Сумма договора не совпадает с суммой платежей тарифа")
    if db.scalar(select(Payment.id).where(Payment.client_id == client.id)) is not None:
        raise HTTPException(409, "У клиента есть история платежей. Требуется сверка графика")

    start = start_date or client.contract_date
    entries = build_payment_schedule_entries(pricing_tier=tier, start_date=start)
    if plan is None:
        plan = InstallmentPlan(client_id=client.id)
        db.add(plan)
    plan.pricing_tier_id = tier.id
    plan.total_amount = tier.total_cost
    plan.total_months = len(entries)
    plan.start_date = start
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        if single_plan(db, client.id) is not None:
            raise HTTPException(409, "У клиента уже есть график рассрочки") from exc
        raise
    db.add_all(PaymentSchedule(installment_plan_id=plan.id, **entry) for entry in entries)
    db.flush()
    return plan


def build_payment_schedule_entries(
    *,
    pricing_tier: PricingTier,
    start_date: date,
) -> list[dict]:
    entries: list[dict] = []
    amounts: list[Decimal] = [
        pricing_tier.first_month_payment,
        pricing_tier.second_month_payment,
    ]
    amounts.extend(
        [pricing_tier.remaining_month_payment] * pricing_tier.remaining_months_count
    )

    if any(amount <= 0 for amount in amounts):
        raise HTTPException(422, "Суммы платежей тарифа должны быть положительными")
    if len(amounts) != pricing_tier.total_months:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Количество месяцев в тарифе не совпадает с суммой платежей",
        )

    total = sum(amounts, Decimal("0.00"))
    if total != pricing_tier.total_cost:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Сумма графика ({total}) не равна total_cost тарифа ({pricing_tier.total_cost})",
        )

    for month_number, amount in enumerate(amounts, start=1):
        entries.append(
            {
                "month_number": month_number,
                "due_date": _month_due_date(start_date, month_number),
                "planned_amount": amount,
                "paid_amount": Decimal("0.00"),
                "status": PaymentScheduleStatus.PENDING,
            }
        )

    return entries


def create_payment_schedule_models(
    *,
    pricing_tier: PricingTier,
    start_date: date,
    installment_plan_id,
) -> list[PaymentSchedule]:
    entries = build_payment_schedule_entries(pricing_tier=pricing_tier, start_date=start_date)
    return [
        PaymentSchedule(installment_plan_id=installment_plan_id, **entry)
        for entry in entries
    ]


def apply_payment_to_schedule(schedule: PaymentSchedule, amount: Decimal, payment_date: date) -> None:
    schedule.paid_amount += amount
    if schedule.paid_amount >= schedule.planned_amount:
        schedule.status = PaymentScheduleStatus.PAID
        schedule.paid_date = payment_date
        schedule.paid_amount = schedule.planned_amount
    elif schedule.paid_amount > Decimal("0.00"):
        schedule.status = PaymentScheduleStatus.PARTIAL
    else:
        schedule.status = PaymentScheduleStatus.PENDING
        schedule.paid_date = None


def recalculate_schedule_from_payments(
    schedule: PaymentSchedule,
    payments: list,
) -> None:
    """Пересчитывает строку графика по всем активным платежам и возвратам."""
    net = Decimal("0.00")
    completion_date = None

    sorted_payments = sorted(payments, key=lambda item: (item.payment_date, item.created_at))
    for payment in sorted_payments:
        if payment.is_refund:
            net -= payment.amount
        else:
            previous = net
            net += payment.amount
            if previous < schedule.planned_amount <= net:
                completion_date = payment.payment_date

    net = max(Decimal("0.00"), net)
    if net > schedule.planned_amount:
        net = schedule.planned_amount

    schedule.paid_amount = net
    if net >= schedule.planned_amount:
        schedule.status = PaymentScheduleStatus.PAID
        schedule.paid_date = completion_date
    elif net > Decimal("0.00"):
        schedule.status = PaymentScheduleStatus.PARTIAL
        schedule.paid_date = None
    else:
        schedule.status = PaymentScheduleStatus.PENDING
        schedule.paid_date = None
