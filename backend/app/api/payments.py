import hashlib
import json
from dataclasses import replace
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload

from app.api.deps import get_current_active_user, require_owner
from app.core.database import get_db
from app.models.client import Client
from app.models.enums import AuditAction, ClientStatus, EngagementStage, UserRole
from app.models.organization import Organization
from app.models.payment import Payment
from app.models.user import User
from app.schemas.payment import PaymentCreate, PaymentResponse, PaymentUpdate, ReceiptSendResponse
from app.services.access import ensure_client_read_access, ensure_client_write_access
from app.services.agent_ranking import sync_agent_ranking_for_client
from app.services.audit import log_audit
from app.services.cash_day import notify_cash_correction
from app.services.green_api import GreenApiError, GreenApiNotConfiguredError, send_file_message
from app.services.installment_schedule import lock_finances
from app.services.notifications import notify_first_contract_payment
from app.services.payment_sync import PaymentLedger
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

    stmt = select(Payment).options(selectinload(Payment.allocations)).where(Payment.is_deleted.is_(False))

    if client_id is not None:
        ensure_client_read_access(db, current_user, client_id)
        stmt = stmt.where(Payment.client_id == client_id)
    elif current_user.role == UserRole.MANAGER:
        stmt = stmt.join(Client, Client.id == Payment.client_id).where(
            Client.organization_id == current_user.organization_id,
            Client.assigned_manager_id == current_user.id,
            Client.is_deleted.is_(False),
            Client.archived_at.is_(None),
        )
    else:
        stmt = stmt.join(Client, Client.id == Payment.client_id).where(
            Client.organization_id == current_user.organization_id,
            Client.is_deleted.is_(False),
        )
        if current_user.role != UserRole.OWNER:
            stmt = stmt.where(Client.archived_at.is_(None))

    return list(db.scalars(stmt.order_by(Payment.created_at.desc(), Payment.payment_date.desc())))


def _operation_hash(payload: PaymentCreate) -> str:
    data = payload.model_dump(mode="json")
    data["amount"] = format(payload.amount, ".2f")
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def _repeat(db: Session, payload: PaymentCreate, fingerprint: str) -> Payment | None:
    existing = db.scalar(select(Payment).where(Payment.operation_id == payload.operation_id))
    if existing is not None and (
        existing.client_id != payload.client_id or existing.operation_hash != fingerprint or existing.is_deleted
    ):
        raise HTTPException(409, "Идентификатор операции уже использован или операция отменена")
    return existing


@router.post("", response_model=PaymentResponse, status_code=status.HTTP_201_CREATED)
def create_payment(
    payload: PaymentCreate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> Payment:
    ensure_client_write_access(db, current_user, payload.client_id)
    client = lock_finances(db, payload.client_id)
    fingerprint = _operation_hash(payload)
    existing = _repeat(db, payload, fingerprint)
    if existing is not None:
        return existing

    payment = Payment(
        id=uuid4(), created_by=current_user.id, operation_hash=fingerprint, **payload.model_dump(),
    )
    # Под блокировкой клиента, до добавления новой операции в реестр.
    ledger = PaymentLedger(db, client.id)
    first_receipt = (
        not payload.is_refund
        and client.engagement_stage == EngagementStage.BANKRUPTCY
        and client.status != ClientStatus.CANCELLED
        and not any(not p.is_refund for p in ledger.payments.values())
    )
    try:
        ledger.apply(
            db, payment, user=current_user, amount=payload.amount, payment_date=payload.payment_date,
        )
    except IntegrityError:
        db.rollback()
        existing = _repeat(db, payload, fingerprint)
        if existing is not None:
            return existing
        raise

    from app.services.funnel import _first_payment_already_recorded, complete_first_payment_tasks

    if first_receipt:
        notify_first_contract_payment(db, client, current_user, payment.payment_date)
    if not payload.is_refund and _first_payment_already_recorded(db, payload.client_id):
        complete_first_payment_tasks(
            db,
            payload.client_id,
            completed_by=current_user.id,
        )
    sync_agent_ranking_for_client(db, client)

    log_audit(
        db,
        user=current_user,
        entity_type="payment",
        entity_id=payment.id,
        action=AuditAction.CREATE,
        new_value=payload.amount,
    )
    notify_cash_correction(db, current_user, payment.payment_date)
    db.commit()
    db.refresh(payment)
    return payment


def _locked_payment(db: Session, user: User, payment_id: UUID) -> Payment:
    payment = _live_payment(db, payment_id)
    ensure_client_write_access(db, user, payment.client_id)
    lock_finances(db, payment.client_id)
    db.refresh(payment)
    if payment.is_deleted:
        raise HTTPException(404, "Платёж не найден")
    return payment


@router.patch("/{payment_id}", response_model=PaymentResponse)
def update_payment(
    payment_id: UUID,
    payload: PaymentUpdate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> Payment:
    payment = _locked_payment(db, current_user, payment_id)
    updates = payload.model_dump(exclude_unset=True)
    if not updates:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Нет данных для обновления")

    previous = {field: getattr(payment, field) for field in updates}
    if any(updates[key] != previous[key] for key in updates.keys() & {"amount", "payment_date"}):
        PaymentLedger(db, payment.client_id).apply(
            db, payment, user=current_user,
            amount=updates.get("amount", payment.amount),
            payment_date=updates.get("payment_date", payment.payment_date),
        )
    for field, value in updates.items():
        old_value = previous[field]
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

    if previous != updates:
        notify_cash_correction(db, current_user, previous.get("payment_date"), payment.payment_date)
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
        method = {"cash": "наличные", "transfer": "перевод", "bank": "банковский счёт"}.get(payment.payment_method)
        if method:
            comment = f"Способ оплаты: {method}"
            data = replace(data, comment=f"{comment}. {data.comment}" if data.comment else comment)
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
    payment = _locked_payment(db, current_user, payment_id)
    PaymentLedger(db, payment.client_id).apply(
        db, payment, user=current_user, amount=payment.amount, payment_date=payment.payment_date, delete=True,
    )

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
    notify_cash_correction(db, current_user, payment.payment_date)
    db.commit()
