from datetime import date, timezone
from decimal import Decimal
from hashlib import sha256
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import Date, Uuid, case, cast, func, literal, null, select, union_all
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.audit_log import AuditLog
from app.models.cash_balance import CashBalance
from app.models.cash_day_check import CashDayCheck
from app.models.civil_case import CivilCase, CivilCasePayment
from app.models.client import Client
from app.models.client_mandatory_payment import ClientMandatoryPayment as Mandatory
from app.models.client_mandatory_payment_record import ClientMandatoryPaymentRecord as Record
from app.models.document_collection import DocumentCollection
from app.models.enums import DocumentCollectionStatus, MandatoryPaymentType, UserRole
from app.models.notification import Notification
from app.models.expense_payment import ExpensePayment
from app.models.one_time_expense import OneTimeExpense
from app.models.operating_expense import OperatingExpense
from app.models.payment import Payment
from app.models.user import User
from app.schemas.dashboard import (
    CashDayChange, CashDayLine, CashDayReport, CashDaySnapshot, CashDayVersion,
)

LABELS = {
    "installment": "Рассрочка", "refund": "Возврат", "collection": "Сбор документов",
    "civil": "Гражданское", "fixed": "Постоянный расход", "one_time": "Разовый расход",
    "deposit": "Депозит", "financial_management": "Финансовое управление",
    "court_fee": "Госпошлина",
}
INCOME = {"installment", "refund", "collection", "civil"}
STALE = "Данные дня изменились. Обновите сверку и проверьте суммы."


def _money(value: Decimal) -> Decimal:
    return value.quantize(Decimal("0.01"))


def _movements(org_id: UUID):
    """Единый реестр со знаком: в остаток идут и приход, и расход."""
    client = (Client.organization_id == org_id) & Client.is_deleted.is_(False)
    mandatory = client & Mandatory.is_applicable.is_(True)
    mandatory_kind = case(
        (Mandatory.payment_type == MandatoryPaymentType.DEPOSIT, "deposit"),
        (Mandatory.payment_type == MandatoryPaymentType.FINANCIAL_MANAGEMENT, "financial_management"),
        else_="court_fee",
    )
    return union_all(
        select(
            Payment.id, Payment.payment_date.label("day"),
            case((Payment.is_refund, "refund"), else_="installment").label("kind"),
            Client.full_name.label("title"),
            case((Payment.is_refund, -Payment.amount), else_=Payment.amount).label("amount"),
            Payment.payment_method, Payment.comment, Payment.client_id,
            cast(null(), Uuid).label("civil_case_id"), cast(null(), Date).label("period_month"),
        ).join(Client, Client.id == Payment.client_id).where(client, Payment.is_deleted.is_(False)),
        select(
            DocumentCollection.id, DocumentCollection.paid_date, literal("collection"),
            Client.full_name, DocumentCollection.collection_fee, DocumentCollection.payment_method,
            null(), DocumentCollection.client_id, null(), null(),
        ).join(Client, Client.id == DocumentCollection.client_id).where(
            client, DocumentCollection.status == DocumentCollectionStatus.PAID,
            DocumentCollection.collection_fee > 0,
        ),
        select(
            CivilCasePayment.id, CivilCasePayment.payment_date, literal("civil"),
            CivilCase.full_name, CivilCasePayment.amount, CivilCasePayment.payment_method,
            CivilCasePayment.comment, null(), CivilCasePayment.civil_case_id, null(),
        ).join(CivilCase, CivilCase.id == CivilCasePayment.civil_case_id).where(
            CivilCasePayment.organization_id == org_id, CivilCase.organization_id == org_id,
        ),
        select(
            ExpensePayment.id, ExpensePayment.payment_date, literal("fixed"),
            OperatingExpense.name, -ExpensePayment.amount, literal("unknown"),
            ExpensePayment.comment, null(), null(), ExpensePayment.period_month,
        ).join(OperatingExpense, OperatingExpense.id == ExpensePayment.expense_id).where(
            OperatingExpense.organization_id == org_id,
        ),
        select(
            OneTimeExpense.id, OneTimeExpense.expense_date, literal("one_time"),
            OneTimeExpense.name, -OneTimeExpense.amount, literal("unknown"),
            OneTimeExpense.comment, null(), null(), OneTimeExpense.period_month,
        ).where(OneTimeExpense.organization_id == org_id),
        select(
            Record.id, Record.payment_date, mandatory_kind, Client.full_name, -Record.amount,
            literal("unknown"), Mandatory.comment, Mandatory.client_id, null(), null(),
        ).select_from(Record).join(Mandatory, Mandatory.id == Record.mandatory_payment_id)
        .join(Client, Client.id == Mandatory.client_id).where(mandatory),
        # У старых выплат без детализации единственный источник — сама строка.
        select(
            Mandatory.id, Mandatory.paid_date, mandatory_kind, Client.full_name, -Mandatory.paid_amount,
            literal("unknown"), Mandatory.comment, Mandatory.client_id, null(), null(),
        ).join(Client, Client.id == Mandatory.client_id).where(
            mandatory, Mandatory.paid_amount > 0, ~Mandatory.payment_records.any(),
        ),
    ).subquery()


def _snapshot(db: Session, org_id: UUID, day: date) -> CashDaySnapshot:
    month = day.replace(day=1)
    movements = _movements(org_id)
    opening = select(CashBalance.opening_amount).where(
        CashBalance.organization_id == org_id, CashBalance.period_month == month
    ).scalar_subquery()
    prior = select(func.sum(movements.c.amount)).where(
        movements.c.day >= month, movements.c.day < day
    ).scalar_subquery()
    # Остаток и операции читаются одним запросом: перенос платежа на соседний
    # день во время чтения не должен привести к пропуску или двойному учёту.
    start = select((func.coalesce(opening, 0) + func.coalesce(prior, 0)).label("balance")).subquery()
    rows = select(start.c.balance, movements).select_from(
        start.outerjoin(movements, movements.c.day == day)
    ).order_by(movements.c.title, movements.c.kind, movements.c.id)
    lines, expenses = [], []
    methods = dict.fromkeys(("cash", "transfer", "bank", "unknown"), Decimal("0.00"))
    balance = Decimal("0.00")
    for row in db.execute(rows).mappings():
        balance = _money(row["balance"])
        if row["id"] is None:
            continue
        line = CashDayLine(kind_label=LABELS[row["kind"]], **row)
        if line.kind in INCOME:
            lines.append(line)
            methods[line.payment_method] += line.amount
        else:
            expenses.append(line)
    spent = -sum((line.amount for line in expenses), Decimal("0.00"))
    return CashDaySnapshot(
        lines=lines, expenses=expenses, by_method=methods,
        opening_balance=balance, expense_total=spent,
        closing_balance=balance + sum(methods.values()) - spent,
    )


def _version(check: CashDayCheck) -> CashDayVersion:
    checked_at = check.updated_at
    if checked_at.tzinfo is None:  # SQLite хранит UTC без смещения
        checked_at = checked_at.replace(tzinfo=timezone.utc)
    return CashDayVersion(
        version=check.version, system_total=check.system_total, counted_amount=check.counted_amount,
        difference=check.difference, note=check.note, reason=check.reason, checked_at=checked_at,
        checked_by=check.updated_by, checked_by_name=check.checked_by_name, snapshot=check.snapshot,
    )


def notify_cash_correction(db: Session, actor: User, *days: date | None) -> None:
    """Notify each owner once per affected closed day in the same transaction as the receipt."""
    dates = {day for day in days if day is not None}
    if not dates:
        return
    closed = db.scalars(select(CashDayCheck.day).where(
        CashDayCheck.organization_id == actor.organization_id, CashDayCheck.day.in_(dates),
    ).distinct()).all()
    if not closed:
        return
    owners = db.scalars(select(User.id).where(
        User.organization_id == actor.organization_id, User.role == UserRole.OWNER,
        User.is_active.is_(True), User.deleted_at.is_(None),
    )).all()
    for day in closed:
        for owner_id in owners:
            db.add(Notification(
                organization_id=actor.organization_id, recipient_id=owner_id, actor_id=actor.id,
                kind="cash_day_changed", title=f"Изменена касса за {day:%d.%m.%Y}",
                body=f"{actor.full_name} изменил(а) операции закрытого дня. Проверьте сверку.",
                link=f"/?cash_day={day.isoformat()}#dash-cash-day",
            ))


def _changes(db: Session, org: UUID, last: CashDayVersion, after: CashDaySnapshot) -> list[CashDayChange]:
    def index(snapshot):
        return {line.id: line for line in snapshot.lines + snapshot.expenses}

    if not last.snapshot:
        return []
    old, new = index(last.snapshot), index(after)
    changed = [key for key in sorted(old.keys() | new.keys()) if old.get(key) != new.get(key)]
    if not changed:
        return []
    authors = {}
    for key, name, at in db.execute(
        select(AuditLog.entity_id, User.full_name, AuditLog.changed_at)
        .join(User, User.id == AuditLog.changed_by)
        .where(AuditLog.organization_id == org, User.organization_id == org,
               AuditLog.entity_id.in_(changed), AuditLog.changed_at >= last.checked_at)
        .order_by(AuditLog.changed_at.desc())
    ):
        authors.setdefault(key, dict(changed_by_name=name, changed_at=at if at.tzinfo else at.replace(tzinfo=timezone.utc)))
    return [
        CashDayChange(before=old.get(key), after=new.get(key), **authors.get(key, {}))
        for key in changed
    ]


def cash_day_report(db: Session, user: User, day: date) -> CashDayReport:
    checks = select(CashDayCheck).where(
        CashDayCheck.organization_id == user.organization_id, CashDayCheck.day == day,
    ).order_by(CashDayCheck.version.desc())
    versions = [_version(check) for check in db.scalars(checks)]
    last = versions[0] if versions else None
    snapshot = _snapshot(db, user.organization_id, day)
    key = f"{user.organization_id}:{day}:{last.version if last else 0}:{snapshot.model_dump_json()}"
    return CashDayReport(
        **snapshot.model_dump(), day=day, system_total=sum(snapshot.by_method.values()),
        token=sha256(key.encode()).hexdigest(), versions=versions,
        changes=_changes(db, user.organization_id, last, snapshot) if last else [],
        counted_amount=last.counted_amount if last else None,
        difference=last.difference if last else None,
        checked_by_name=last.checked_by_name if last else None,
    )


def save_cash_day_count(
    db: Session,
    user: User,
    *,
    day: date,
    counted_amount: Decimal,
    note: str | None,
    token: str,
    action: str = "close",
    reason: str | None = None,
) -> CashDayReport:
    report = cash_day_report(db, user, day)
    if token != report.token:
        raise HTTPException(409, STALE)
    if action != ("recheck" if report.versions else "close"):
        message = "Для закрытого дня нужна повторная сверка" if report.versions else "День ещё не закрыт"
        raise HTTPException(409, message)
    reason = (reason or "").strip() or None
    note = (note or "").strip() or None
    if report.versions and not reason:
        raise HTTPException(422, "Укажите причину повторной сверки")
    if counted_amount != report.system_total and not (note or (report.versions and reason)):
        raise HTTPException(422, "Укажите причину расхождения сумм")
    version = report.versions[0].version + 1 if report.versions else 1
    db.add(CashDayCheck(
        organization_id=user.organization_id, day=day, version=version,
        system_total=report.system_total, counted_amount=counted_amount,
        difference=_money(counted_amount - report.system_total),
        updated_by=user.id, checked_by_name=user.full_name,
        note=note, reason=reason if version > 1 else None,
        snapshot=report.model_dump(mode="json", include=set(CashDaySnapshot.model_fields)),
    ))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        if db.scalar(select(CashDayCheck.id).where(
            CashDayCheck.organization_id == user.organization_id,
            CashDayCheck.day == day, CashDayCheck.version == version,
        )):
            raise HTTPException(409, STALE) from None
        raise
    return cash_day_report(db, user, day)
