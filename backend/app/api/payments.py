from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_current_active_user, require_owner
from app.core.database import get_db
from app.models.client import Client
from app.models.enums import AuditAction, UserRole
from app.models.organization import Organization
from app.models.payment import Payment
from app.models.payment_schedule import PaymentSchedule
from app.models.user import User
from app.schemas.payment import PaymentCreate, PaymentResponse, PaymentUpdate, ReceiptSendResponse
from app.services.access import ensure_client_read_access, ensure_client_write_access
from app.services.agent_ranking import sync_agent_ranking_for_client
from app.services.audit import log_audit
from app.services.green_api import GreenApiError, GreenApiNotConfiguredError, send_file_message
from app.services.payment_sync import sync_client_payment_schedules
from app.services.receipt_pdf import (
    ReceiptData,
    ReceiptNotAvailable,
    build_receipt_pdf,
    receipt_caption,
    receipt_content_disposition,
    receipt_data_from_payment,
    receipt_filename,
)

router = APIRouter()


@router.get("", response_model=list[PaymentResponse])
def list_payments(
    client_id: UUID | None = Query(default=None),
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> list[Payment]:
    if current_user.role == UserRole.CALL_CENTER and client_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Недостаточно прав")

    stmt = select(Payment).where(Payment.is_deleted.is_(False))

    if client_id is not None:
        ensure_client_read_access(db, current_user, client_id)
        stmt = stmt.where(Payment.client_id == client_id)
    elif current_user.role == UserRole.MANAGER:
        stmt = stmt.join(Client, Client.id == Payment.client_id).where(
            Client.organization_id == current_user.organization_id,
            Client.assigned_manager_id == current_user.id,
            Client.is_deleted.is_(False),
        )
    else:
        stmt = stmt.join(Client, Client.id == Payment.client_id).where(
            Client.organization_id == current_user.organization_id,
            Client.is_deleted.is_(False),
        )

    return list(db.scalars(stmt.order_by(Payment.created_at.desc(), Payment.payment_date.desc())))


@router.post("", response_model=PaymentResponse, status_code=status.HTTP_201_CREATED)
def create_payment(
    payload: PaymentCreate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> Payment:
    ensure_client_write_access(db, current_user, payload.client_id)

    schedule: PaymentSchedule | None = None
    if payload.payment_schedule_id is not None:
        schedule = db.get(PaymentSchedule, payload.payment_schedule_id)
        if schedule is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Строка графика не найдена")
        if schedule.installment_plan.client_id != payload.client_id:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="График не принадлежит указанному клиенту",
            )
        if payload.is_refund and payload.amount > schedule.paid_amount:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Сумма возврата не может превышать оплаченную по выбранному месяцу",
            )

    payment = Payment(
        client_id=payload.client_id,
        payment_schedule_id=payload.payment_schedule_id,
        amount=payload.amount,
        payment_date=payload.payment_date,
        comment=payload.comment,
        created_by=current_user.id,
        is_refund=payload.is_refund,
    )
    db.add(payment)
    db.flush()

    sync_client_payment_schedules(db, payload.client_id)

    from app.services.funnel import _first_payment_already_recorded, complete_first_payment_tasks

    if not payload.is_refund and _first_payment_already_recorded(db, payload.client_id):
        complete_first_payment_tasks(
            db,
            payload.client_id,
            completed_by=current_user.id,
        )
    client = db.get(Client, payload.client_id)
    if client is not None:
        sync_agent_ranking_for_client(db, client)

    log_audit(
        db,
        user=current_user,
        entity_type="payment",
        entity_id=payment.id,
        action=AuditAction.CREATE,
        new_value=payload.amount,
    )
    db.commit()
    db.refresh(payment)
    return payment


@router.patch("/{payment_id}", response_model=PaymentResponse)
def update_payment(
    payment_id: UUID,
    payload: PaymentUpdate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> Payment:
    payment = db.get(Payment, payment_id)
    if payment is None or payment.is_deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Платёж не найден")

    ensure_client_write_access(db, current_user, payment.client_id)

    updates = payload.model_dump(exclude_unset=True)
    if not updates:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Нет данных для обновления")

    if "amount" in updates and payment.is_refund and payment.payment_schedule_id is not None:
        schedule = db.get(PaymentSchedule, payment.payment_schedule_id)
        if schedule is not None and updates["amount"] > schedule.paid_amount + payment.amount:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Сумма возврата не может превышать оплаченную по выбранному месяцу",
            )

    for field, value in updates.items():
        old_value = getattr(payment, field)
        if old_value != value:
            log_audit(
                db,
                user=current_user,
                entity_type="payment",
                entity_id=payment.id,
                action=AuditAction.UPDATE,
                field_name=field,
                old_value=old_value,
                new_value=value,
            )
            setattr(payment, field, value)

    db.flush()
    sync_client_payment_schedules(db, payment.client_id)
    db.commit()
    db.refresh(payment)
    return payment


def _live_payment(db: Session, payment_id: UUID) -> Payment:
    payment = db.get(Payment, payment_id)
    if payment is None or payment.is_deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Платёж не найден")
    return payment


def _receipt_bytes(payment: Payment, client: Client) -> tuple[bytes, ReceiptData]:
    try:
        data = receipt_data_from_payment(payment, client)
        content = build_receipt_pdf(data)
    except ReceiptNotAvailable as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Не удалось сформировать квитанцию",
        ) from exc
    return content, data


@router.get("/{payment_id}/receipt")
def download_payment_receipt(
    payment_id: UUID,
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> Response:
    payment = _live_payment(db, payment_id)
    client = ensure_client_read_access(db, current_user, payment.client_id)
    content, data = _receipt_bytes(payment, client)
    return Response(
        content=content,
        media_type="application/pdf",
        headers={"Content-Disposition": receipt_content_disposition(data)},
    )


@router.post("/{payment_id}/receipt/whatsapp", response_model=ReceiptSendResponse)
def send_payment_receipt_whatsapp(
    payment_id: UUID,
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> ReceiptSendResponse:
    payment = _live_payment(db, payment_id)
    client = ensure_client_write_access(db, current_user, payment.client_id)
    content, data = _receipt_bytes(payment, client)
    organization = db.get(Organization, client.organization_id)
    try:
        result = send_file_message(
            client.phone,
            content,
            receipt_filename(data),
            caption=receipt_caption(data),
            organization=organization,
        )
    except GreenApiNotConfiguredError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="WhatsApp не настроен. Укажите Green API в настройках организации.",
        ) from exc
    except GreenApiError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    return ReceiptSendResponse(id_message=result.id_message)


@router.get("/{payment_id}", response_model=PaymentResponse)
def get_payment(
    payment_id: UUID,
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> Payment:
    payment = db.get(Payment, payment_id)
    if payment is None or payment.is_deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Платёж не найден")

    ensure_client_read_access(db, current_user, payment.client_id)
    return payment


@router.delete("/{payment_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_payment(
    payment_id: UUID,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> None:
    payment = db.get(Payment, payment_id)
    if payment is None or payment.is_deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Платёж не найден")

    ensure_client_write_access(db, current_user, payment.client_id)

    payment.is_deleted = True
    db.flush()

    sync_client_payment_schedules(db, payment.client_id)

    log_audit(
        db,
        user=current_user,
        entity_type="payment",
        entity_id=payment.id,
        action=AuditAction.DELETE,
        field_name="is_deleted",
        old_value=False,
        new_value=True,
    )
    db.commit()
