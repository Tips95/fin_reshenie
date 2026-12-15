from datetime import date
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.cash_day_check import CashDayCheck
from app.models.civil_case import CivilCase, CivilCasePayment
from app.models.client import Client
from app.models.document_collection import DocumentCollection
from app.models.enums import DocumentCollectionStatus
from app.models.payment import Payment
from app.models.user import User
from app.schemas.dashboard import CashDayLine, CashDayReport


def _money(value: Decimal) -> Decimal:
    return value.quantize(Decimal("0.01"))


def _report(day: date, lines: list[CashDayLine], check: CashDayCheck | None) -> CashDayReport:
    total = _money(sum((line.amount for line in lines), Decimal("0.00")))
    counted = check.counted_amount if check is not None else None
    difference = _money(counted - total) if counted is not None else None
    editor = check.editor.full_name if check is not None and check.editor is not None else None
    return CashDayReport(
        day=day,
        lines=lines,
        system_total=total,
        counted_amount=counted,
        difference=difference,
        checked_by_name=editor,
    )


def cash_day_report(db: Session, user: User, day: date) -> CashDayReport:
    org_id = user.organization_id
    lines: list[CashDayLine] = []

    payments = db.execute(
        select(Payment, Client.full_name)
        .join(Client, Client.id == Payment.client_id)
        .where(
            Client.organization_id == org_id,
            Payment.payment_date == day,
            Payment.is_deleted.is_(False),
        )
        .order_by(Client.full_name, Payment.created_at)
    )
    for payment, full_name in payments:
        refund = bool(payment.is_refund)
        lines.append(
            CashDayLine(
                id=payment.id,
                kind="refund" if refund else "installment",
                kind_label="Возврат" if refund else "Рассрочка",
                title=full_name,
                amount=_money(-payment.amount if refund else payment.amount),
                comment=payment.comment,
                client_id=payment.client_id,
            )
        )

    collections = db.execute(
        select(DocumentCollection, Client.full_name)
        .join(Client, Client.id == DocumentCollection.client_id)
        .where(
            Client.organization_id == org_id,
            DocumentCollection.status == DocumentCollectionStatus.PAID,
            DocumentCollection.paid_date == day,
            DocumentCollection.collection_fee > 0,
        )
        .order_by(Client.full_name)
    )
    for collection, full_name in collections:
        lines.append(
            CashDayLine(
                id=collection.id,
                kind="collection",
                kind_label="Сбор документов",
                title=full_name,
                amount=_money(collection.collection_fee),
                client_id=collection.client_id,
            )
        )

    civil_rows = db.execute(
        select(CivilCasePayment, CivilCase.full_name)
        .join(CivilCase, CivilCase.id == CivilCasePayment.civil_case_id)
        .where(
            CivilCasePayment.organization_id == org_id,
            CivilCasePayment.payment_date == day,
        )
        .order_by(CivilCase.full_name, CivilCasePayment.created_at)
    )
    for payment, full_name in civil_rows:
        lines.append(
            CashDayLine(
                id=payment.id,
                kind="civil",
                kind_label="Гражданское",
                title=full_name,
                amount=_money(payment.amount),
                comment=payment.comment,
                civil_case_id=payment.civil_case_id,
            )
        )

    check = db.scalar(
        select(CashDayCheck).where(
            CashDayCheck.organization_id == org_id,
            CashDayCheck.day == day,
        )
    )
    return _report(day, lines, check)


def save_cash_day_count(
    db: Session,
    user: User,
    *,
    day: date,
    counted_amount: Decimal,
    note: str | None,
) -> CashDayReport:
    check = db.scalar(
        select(CashDayCheck).where(
            CashDayCheck.organization_id == user.organization_id,
            CashDayCheck.day == day,
        )
    )
    if check is None:
        check = CashDayCheck(
            organization_id=user.organization_id,
            day=day,
            counted_amount=counted_amount,
            note=(note or "").strip() or None,
            updated_by=user.id,
        )
        db.add(check)
    else:
        check.counted_amount = counted_amount
        check.note = (note or "").strip() or None
        check.updated_by = user.id
    db.commit()
    db.refresh(check)
    report = cash_day_report(db, user, day)
    report.checked_by_name = user.full_name
    return report
