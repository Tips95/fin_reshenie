from sqlalchemy.orm import Session

from app.models.client import Client
from app.services.payment_sync import PaymentLedger
from app.services.schedule_rebuild import rebuild_schedule_dates_from_contract


def realign_client_legacy_finances(db: Session, client: Client) -> tuple[int, int, int]:
    """Only link unambiguous old receipts. Never move actual cash movements to contract dates."""
    ledger = PaymentLedger(db, client.id)
    schedule_dates_updated = rebuild_schedule_dates_from_contract(db, client)
    linked = 0
    for payment in ledger.payments.values():
        if payment.operation_id or payment.payment_schedule_id or payment.is_refund:
            continue
        parts = ledger.parts[payment.id]
        if len(parts) == 1:
            payment.payment_schedule_id = next(iter(parts))
            linked += 1
    return schedule_dates_updated, linked, 0


def align_client_payment_dates(db: Session, client: Client) -> tuple[int, int]:
    _, schedule_updated, mandatory_updated = realign_client_legacy_finances(db, client)
    return schedule_updated, mandatory_updated
