"""Очередь просрочек, журнал звонков и уведомления по обещанной оплате."""

from datetime import date, datetime, timezone
from decimal import Decimal
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session, joinedload, selectinload

from app.core.time import local_today
from app.models.client import Client
from app.models.collection_event import CollectionEvent
from app.models.enums import AuditAction, ClientStatus, CollectionCallResult, UserRole
from app.models.installment_plan import InstallmentPlan
from app.models.payment_schedule import PaymentSchedule
from app.models.user import User
from app.schemas.overdue import (
    CollectionEventResponse,
    CollectionUpdate,
    OverdueInstallment,
    OverdueQueueItem,
    OverdueQueueResponse,
)
from app.schemas.payment_schedule import PaymentScheduleResponse
from app.services.access import (
    active_overdue_client_ids,
    apply_client_visibility_filter,
    ensure_client_read_access,
)
from app.services.audit import log_audit
from app.services.funnel import lock_collection_sync, reconcile_overdue_tasks
from app.services.notifications import notify
from app.services.schedule_dates import (
    effective_due_date,
    is_schedule_overdue,
    schedule_overdue_days,
    schedule_remainder,
)

# Как в clients_overdue_map: отменённые и завершённые не входят в просрочку.
_INACTIVE_OVERDUE_STATUSES = {ClientStatus.CANCELLED, ClientStatus.COMPLETED}

OVERDUE_STAFF_ROLES = {
    UserRole.OWNER,
    UserRole.MANAGER,
    UserRole.HEAD_MANAGER,
    UserRole.COLLECTOR,
}


def _aware_timestamp(value: datetime | None) -> float:
    """SQLite часто отдаёт naive datetime — нельзя сравнивать с aware."""
    if value is None:
        return float("-inf")
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.timestamp()


def _event_response(event: CollectionEvent) -> CollectionEventResponse:
    return CollectionEventResponse(
        id=event.id,
        client_id=event.client_id,
        payment_schedule_id=event.payment_schedule_id,
        author_id=event.author_id,
        author_name=event.author.full_name if event.author is not None else None,
        result=event.result,
        promised_pay_date=event.promised_pay_date,
        promised_amount=event.promised_amount,
        body=event.body,
        created_at=event.created_at,
    )


def schedule_to_response(
    schedule: PaymentSchedule,
    *,
    events: list[CollectionEvent] | None = None,
    events_limit: int = 5,
) -> PaymentScheduleResponse:
    source = events if events is not None else list(schedule.collection_events or [])
    recent = source[:events_limit]
    return PaymentScheduleResponse(
        id=schedule.id,
        installment_plan_id=schedule.installment_plan_id,
        month_number=schedule.month_number,
        due_date=schedule.due_date,
        agreed_day=getattr(schedule, "agreed_day", None),
        planned_amount=schedule.planned_amount,
        paid_amount=schedule.paid_amount,
        paid_date=schedule.paid_date,
        status=schedule.status,
        deferred_until=schedule.deferred_until,
        deferral_comment=schedule.deferral_comment,
        manager_note=schedule.manager_note,
        overdue_waived=schedule.overdue_waived,
        last_call_result=schedule.last_call_result,
        last_call_at=schedule.last_call_at,
        promised_pay_date=schedule.pending_promise_date,
        promised_amount=schedule.promised_amount if schedule.pending_promise_date else None,
        collection_events=[_event_response(item) for item in recent],
    )


def clients_overdue_summaries(
    db: Session,
    client_ids: list[UUID],
    *,
    today: date | None = None,
) -> dict[UUID, dict]:
    """Сводка просрочки по клиентам: сумма, дни, обещание, звонок, заметка.

    Единый источник для /overdues, дашборда владельца и дашборда коллектора.
    """
    if not client_ids:
        return {}

    check_date = today or local_today()
    active_ids = active_overdue_client_ids(db, client_ids)
    schedules_by_client: dict[UUID, list[PaymentSchedule]] = {}
    rows = db.execute(
        select(InstallmentPlan.client_id, PaymentSchedule)
        .join(PaymentSchedule, PaymentSchedule.installment_plan_id == InstallmentPlan.id)
        .where(InstallmentPlan.client_id.in_(active_ids), InstallmentPlan.is_current())
    )
    for client_id, schedule in rows:
        schedules_by_client.setdefault(client_id, []).append(schedule)

    summaries: dict[UUID, dict] = {}
    for client_id, schedules in schedules_by_client.items():
        overdue_items = [item for item in schedules if is_schedule_overdue(item, check_date)]
        if not overdue_items:
            continue
        overdue_items.sort(key=lambda item: effective_due_date(item))
        oldest = overdue_items[0]
        amount = sum((schedule_remainder(item) for item in overdue_items), Decimal("0.00"))
        # Звонок — с самого свежего контакта; обещание — ближайшая дата среди просроченных.
        called = [item for item in overdue_items if item.last_call_at is not None]
        contact = (
            max(called, key=lambda item: _aware_timestamp(item.last_call_at))
            if called
            else oldest
        )
        promised_items = [item for item in overdue_items if item.pending_promise_date]
        promised = (
            min(promised_items, key=lambda item: item.promised_pay_date or date.max)
            if promised_items
            else None
        )
        note_item = next(
            (item for item in reversed(overdue_items) if (item.manager_note or "").strip()),
            oldest,
        )
        summaries[client_id] = {
            "overdue_amount": amount,
            "overdue_days": schedule_overdue_days(oldest, check_date),
            "oldest_due_date": effective_due_date(oldest),
            "payment_schedule_id": (promised or oldest).id,
            "month_number": (promised or oldest).month_number,
            "overdue_items": overdue_items,
            "paid_amount": sum((item.paid_amount for item in overdue_items), Decimal("0.00")),
            "manager_note": note_item.manager_note,
            "last_call_result": contact.last_call_result,
            "last_call_at": contact.last_call_at,
            "promised_pay_date": promised.promised_pay_date if promised is not None else None,
            "promised_amount": promised.promised_amount if promised is not None else None,
        }
    return summaries


def total_overdue_amount(summaries: dict[UUID, dict]) -> Decimal:
    return sum((item["overdue_amount"] for item in summaries.values()), Decimal("0.00"))


def overdue_age_group(days: int) -> str:
    for limit, group in ((7, "1–7"), (15, "8–15"), (30, "16–30"), (60, "31–60")):
        if days <= limit:
            return group
    return "61+"


def _installment(item: PaymentSchedule, today: date) -> OverdueInstallment:
    promise = item.pending_promise_date
    received = None
    if promise and item.promise_paid_baseline is not None:
        received = max(item.paid_amount - item.promise_paid_baseline, Decimal("0.00"))
    return OverdueInstallment(
        payment_schedule_id=item.id,
        month_number=item.month_number,
        planned_amount=item.planned_amount,
        paid_amount=item.paid_amount,
        remainder=schedule_remainder(item),
        manager_note=item.manager_note,
        promised_pay_date=promise,
        promised_amount=item.promised_amount if promise else None,
        promise_received=received,
        promise_broken=promise is not None and promise < today,
    )


def list_overdue_queue(db: Session, user: User) -> OverdueQueueResponse:
    today = local_today()
    stmt = apply_client_visibility_filter(select(Client), user)
    clients = list(db.scalars(stmt).all())
    if not clients:
        return OverdueQueueResponse(
            items=[],
            total=0,
            total_overdue_amount=Decimal("0.00"),
        )

    summaries = clients_overdue_summaries(db, [client.id for client in clients], today=today)
    items: list[OverdueQueueItem] = []
    for client in clients:
        summary = summaries.get(client.id)
        if summary is None:
            continue
        items.append(
            OverdueQueueItem(
                client_id=client.id,
                full_name=client.full_name,
                phone=client.phone,
                status=client.status,
                age_group=overdue_age_group(summary["overdue_days"]),
                installments=[_installment(row, today) for row in summary["overdue_items"]],
                promise_broken=bool(
                    summary["promised_pay_date"] and summary["promised_pay_date"] < today
                ),
                **summary,
            )
        )

    items.sort(key=lambda item: (-item.overdue_days, item.full_name.lower()))
    return OverdueQueueResponse(
        items=items,
        total=len(items),
        total_overdue_amount=total_overdue_amount(summaries),
    )


def _promise_change(
    schedule: PaymentSchedule, payload: CollectionUpdate
) -> tuple[date | None, Decimal | None, Decimal | None]:
    if payload.clear_promised_pay_date:
        if payload.promised_pay_date or payload.promised_amount is not None:
            raise HTTPException(422, "Нельзя одновременно снять и установить обещание")
        return None, None, None

    pending = schedule.pending_promise_date
    deadline = payload.promised_pay_date or pending
    if not deadline:
        raise HTTPException(422, "Для суммы обещания нужна дата")
    if schedule.overdue_waived or schedule_remainder(schedule) <= 0:
        raise HTTPException(422, "Нельзя назначить обещание по закрытому платежу")

    # Перенос даты прежнего обещания не обнуляет уже поступившие в его счёт деньги.
    amount = schedule.promised_amount if pending else None
    baseline = schedule.promise_paid_baseline if pending else schedule.paid_amount
    if "promised_amount" in payload.model_fields_set and payload.promised_amount != amount:
        amount, baseline = payload.promised_amount, schedule.paid_amount
    if amount is not None and amount > schedule.planned_amount - (baseline or Decimal("0")):
        raise HTTPException(422, "Сумма обещания больше остатка за выбранный месяц")
    return deadline, amount, baseline


def record_collection(
    db: Session,
    user: User,
    schedule_id: UUID,
    payload: CollectionUpdate,
) -> PaymentScheduleResponse:
    edit_promise = bool(
        payload.clear_promised_pay_date
        or payload.promised_pay_date
        or "promised_amount" in payload.model_fields_set
    )
    if edit_promise:
        lock_collection_sync(db, user.organization_id)
    schedule = db.scalar(
        select(PaymentSchedule)
        .options(
            joinedload(PaymentSchedule.installment_plan),
            selectinload(PaymentSchedule.collection_events).joinedload(CollectionEvent.author),
        )
        .where(PaymentSchedule.id == schedule_id)
        .with_for_update(of=PaymentSchedule)
        .execution_options(populate_existing=True)
    )
    if schedule is None:
        raise HTTPException(status_code=404, detail="Платёж в графике не найден")

    client_id = schedule.installment_plan.client_id
    client = ensure_client_read_access(db, user, client_id)
    if client.archived_at or client.status in _INACTIVE_OVERDUE_STATUSES:
        raise HTTPException(422, "Клиент не в работе")

    note_changed = False
    call_changed = False
    event_body: str | None = None
    event_result: CollectionCallResult | None = None
    old_promise = (schedule.promised_pay_date, schedule.promised_amount, schedule.promise_paid_baseline)
    new_promise = _promise_change(schedule, payload) if edit_promise else old_promise
    promise_changed = new_promise != old_promise

    if payload.clear_manager_note:
        if schedule.manager_note:
            old_note = schedule.manager_note
            schedule.manager_note = None
            note_changed = True
            log_audit(
                db,
                user=user,
                entity_type="payment_schedule",
                entity_id=schedule.id,
                action=AuditAction.UPDATE,
                field_name="manager_note",
                old_value=old_note,
                new_value=None,
            )
    elif payload.manager_note is not None:
        normalized = payload.manager_note.strip() or None
        if normalized != schedule.manager_note:
            old_note = schedule.manager_note
            schedule.manager_note = normalized
            note_changed = True
            event_body = normalized
            log_audit(
                db,
                user=user,
                entity_type="payment_schedule",
                entity_id=schedule.id,
                action=AuditAction.UPDATE,
                field_name="manager_note",
                old_value=old_note,
                new_value=normalized,
            )

    if payload.call_result is not None:
        schedule.last_call_result = payload.call_result
        schedule.last_call_at = datetime.now(timezone.utc)
        call_changed = True
        event_result = payload.call_result
        log_audit(
            db,
            user=user,
            entity_type="payment_schedule",
            entity_id=schedule.id,
            action=AuditAction.UPDATE,
            field_name="last_call_result",
            old_value=None,
            new_value=payload.call_result.value,
        )

    if promise_changed:
        schedule.promised_pay_date, schedule.promised_amount, schedule.promise_paid_baseline = new_promise
        schedule.promised_notified_at = None
        for index, field in enumerate(("promised_pay_date", "promised_amount")):
            if old_promise[index] == new_promise[index]:
                continue
            log_audit(
                db,
                user=user,
                entity_type="payment_schedule",
                entity_id=schedule.id,
                action=AuditAction.UPDATE,
                field_name=field,
                old_value=old_promise[index],
                new_value=new_promise[index],
            )
        if payload.clear_promised_pay_date:
            event_body = "Обещание снято" + (f" · {event_body}" if event_body else "")
        db.flush()
        reconcile_overdue_tasks(
            db, user.organization_id, client_id=client_id,
            new_promise_id=schedule.id if schedule.promised_pay_date else None,
        )

    if not (note_changed or call_changed or promise_changed):
        raise HTTPException(
            status_code=422,
            detail="Укажите заметку, результат звонка или дату обещанной оплаты",
        )

    db.add(
        CollectionEvent(
            client_id=client_id,
            payment_schedule_id=schedule.id,
            author_id=user.id,
            result=event_result,
            promised_pay_date=schedule.promised_pay_date if promise_changed else None,
            promised_amount=schedule.promised_amount if promise_changed else None,
            body=event_body,
        )
    )

    db.commit()
    db.refresh(schedule)
    schedule = db.scalar(
        select(PaymentSchedule)
        .options(selectinload(PaymentSchedule.collection_events).joinedload(CollectionEvent.author))
        .where(PaymentSchedule.id == schedule.id)
    )
    assert schedule is not None
    return schedule_to_response(schedule)


def _overdue_staff_ids(db: Session, organization_id: UUID) -> list[UUID]:
    return list(
        db.scalars(
            select(User.id).where(
                User.organization_id == organization_id,
                User.is_active.is_(True),
                User.deleted_at.is_(None),
                User.role.in_(OVERDUE_STAFF_ROLES),
            )
        ).all()
    )


def sync_promised_pay_notifications(
    db: Session,
    *,
    organization_id: UUID | None = None,
    today: date | None = None,
) -> int:
    """Создаёт уведомления на день обещанной оплаты (один раз на дату)."""
    check_date = today or local_today()
    stmt = (
        select(PaymentSchedule, InstallmentPlan.client_id, Client)
        .join(InstallmentPlan, InstallmentPlan.id == PaymentSchedule.installment_plan_id)
        .join(Client, Client.id == InstallmentPlan.client_id)
        .where(
            InstallmentPlan.is_current(),
            PaymentSchedule.promised_pay_date.is_not(None),
            PaymentSchedule.promised_pay_date <= check_date,
            PaymentSchedule.promised_notified_at.is_(None),
            PaymentSchedule.overdue_waived.is_(False),
            Client.is_deleted.is_(False),
            Client.archived_at.is_(None),
            Client.status.not_in(_INACTIVE_OVERDUE_STATUSES),
        )
        .with_for_update(of=PaymentSchedule, skip_locked=True)
    )
    if organization_id is not None:
        stmt = stmt.where(Client.organization_id == organization_id)

    created = 0
    rows = db.execute(stmt).all()
    for schedule, _client_id, client in rows:
        if not schedule.pending_promise_date:
            continue
        recipients = _overdue_staff_ids(db, client.organization_id)
        if not recipients:
            continue
        amount = schedule.promised_amount or schedule_remainder(schedule)
        label = "обещание" if schedule.promised_amount else "остаток"
        deadline = "сегодня" if schedule.promised_pay_date == check_date else f"{schedule.promised_pay_date:%d.%m.%Y}"
        notify(
            db,
            recipient_ids=recipients,
            organization_id=client.organization_id,
            kind="promised_pay",
            title=f"Обещал оплатить {deadline} · {client.full_name}",
            body=f"{client.phone} · {label} {amount} ₽ · месяц {schedule.month_number}",
            link=f"/clients/{client.id}?tab=payments",
        )
        schedule.promised_notified_at = datetime.now(timezone.utc)
        created += 1

    if created:
        db.commit()
    return created
